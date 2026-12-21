import {
  jsonSchema,
  stepCountIs,
  streamText,
  tool,
  type ModelMessage,
  type StopCondition,
  type ToolSet,
} from "ai";
import {
  applyTextProtocol,
  createTelegramTools,
  TELEGRAM_TOOL_DEFINITIONS,
  type TelegramToolContext,
} from "../tools";
import type { PluginReply } from "../plugins";
import {
  getChatModel,
  getServiceModel,
  getWebSearchTool,
  MODEL_TIMEOUT_MS,
  supportsTools,
  webSearchEnabled,
} from "./model-registry";
import { getConfig } from "../config";
import { buildMessages, type PromptImage } from "./prompt";
import type { ChatContext } from "../context";
import {
  isAiTelemetryEnabled,
  shouldRecordAiTelemetryInputs,
  shouldRecordAiTelemetryOutputs,
} from "../telemetry";

// вместе с размышлениями, иначе модель может думать почти без конца
const MAX_OUTPUT_TOKENS = 8000;

/**
 * Тулы, после которых текстовый ответ не нужен: голосовое самодостаточно,
 * sendNoMessage — это и есть решение промолчать. Источник правды —
 * декларации тулов, чтобы список не расползался по двум местам.
 */
const TEXT_SUPPRESSING_TOOLS = new Set<string>(
  TELEGRAM_TOOL_DEFINITIONS.filter(
    (definition) => definition.suppressesTextResponse,
  ).map((definition) => definition.name),
);

const TOOL_NAMES = TELEGRAM_TOOL_DEFINITIONS.map((definition) =>
  definition.name.toLowerCase(),
);

// Модель иногда пишет имя тула текстом вместо вызова, в чат такое не отправляем
function isToolNameOnly(text: string, names: Set<string>): boolean {
  return names.has(text.replace(/[\s`'"*()[\]{}.,!?:;]/g, "").toLowerCase());
}

/**
 * Эти же тулы завершают шаг. Без них SDK после тула отправляет его
 * результат обратно и ждёт ещё один ответ модели — за полный промпт,
 * хотя текст мы всё равно выбрасываем ниже. В незваном режиме оба
 * возможных исхода терминальные, так что это ровно половина расхода.
 *
 * Тул успевает выполниться до остановки: намерение в outbox попадает.
 * Упавший тул шаг не завершает — ошибку модель должна увидеть и ответить.
 */
function stopAfterTerminalTool(
  terminal: Set<string>,
  final: Set<string>,
): StopCondition<ToolSet> {
  return ({ steps }) => {
    const step = steps.at(-1);
    if (!step) {
      return false;
    }
    // финальный тул плагина это уже решение, чужая ошибка рядом его не отменяет
    if (step.toolResults.some((result) => final.has(result.toolName))) {
      return true;
    }

    const failed = step.content.some(
      (part) => part.type === "tool-error" && terminal.has(part.toolName),
    );
    return (
      !failed &&
      step.toolResults.some((result) => terminal.has(result.toolName))
    );
  };
}

function pluginTools(definitions: PluginReply["tools"]): ToolSet {
  return Object.fromEntries(
    Object.entries(definitions).map(([name, definition]) => [
      name,
      tool({
        description: definition.description,
        inputSchema: jsonSchema<Record<string, unknown>>(
          definition.input as Parameters<typeof jsonSchema>[0],
        ),
        execute: async (input) => (await definition.run(input)) ?? { ok: true },
      }),
    ]),
  );
}

type AskChatParams = {
  userName: string;
  userMessage: string;
  context?: ChatContext;
  modelId?: string;
  telegramToolContext?: TelegramToolContext;
  images?: PromptImage[];
  chatTitle?: string;
  chatType?: string;
  /** Бот влезает без приглашения: доступен только стикер или тишина. */
  unprompted?: boolean;
  /** Заметки, тулы и проверка ответа от плагинов. */
  plugin?: PluginReply;
};

function getErrorText(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  if (typeof error === "string") {
    return error;
  }

  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export async function* askChatStream({
  userName,
  userMessage,
  context,
  modelId,
  telegramToolContext,
  images,
  chatTitle,
  chatType,
  unprompted,
  plugin: pluginReply,
}: AskChatParams): AsyncGenerator<string> {
  const plugin = unprompted ? undefined : pluginReply;
  // Эндпоинт может не уметь тулы: тогда он вместо вызова возвращает его
  // пересказ текстом. Таким моделям не даём ни тулов, ни упоминаний о них.
  const toolsEnabled = unprompted || supportsTools(modelId);
  // Модель без тулов просит действия текстовыми маркерами. Разобрать их
  // можно только по целому ответу, поэтому такой ответ не стримим.
  const textProtocol = !toolsEnabled && telegramToolContext != null;
  const webSearch =
    !unprompted && webSearchEnabled(modelId) ? getWebSearchTool() : undefined;
  const messagesWith = (notes: string[]) =>
    buildMessages({
      config: getConfig(),
      userName,
      userMessage,
      context,
      images,
      chatTitle,
      chatType,
      unprompted,
      tools: toolsEnabled,
      webSearch: webSearch != null,
      stickerCandidates: textProtocol
        ? telegramToolContext.stickerCandidates
        : undefined,
      notes,
    });
  const telegramTools =
    telegramToolContext && toolsEnabled
      ? createTelegramTools({
          ...telegramToolContext,
          mode: unprompted ? "unprompted" : "invited",
        })
      : undefined;
  const extraTools =
    plugin && toolsEnabled && Object.keys(plugin.tools).length > 0
      ? plugin.tools
      : undefined;
  const tools =
    webSearch || extraTools
      ? {
          ...telegramTools,
          ...(extraTools && pluginTools(extraTools)),
          ...(webSearch && { web_search: webSearch }),
        }
      : telegramTools;

  const extraNames = Object.keys(extraTools ?? {});
  const final = new Set(extraNames.filter((name) => extraTools?.[name]?.final));
  const terminal = new Set([...TEXT_SUPPRESSING_TOOLS, ...final]);
  const toolNames = new Set([
    ...TOOL_NAMES,
    ...extraNames.map((name) => name.toLowerCase()),
  ]);
  // проверить ответ можно только целиком
  const buffered = Boolean(tools || textProtocol || plugin?.review);
  let calledTools = false;

  // Возвращает текст для отправки. Без буфера он уже ушел по кускам.
  async function* attempt(
    messages: ModelMessage[],
  ): AsyncGenerator<string, string[] | undefined> {
    const result = streamText({
      model: unprompted
        ? getServiceModel("stickerPicker")
        : getChatModel(modelId),
      messages,
      tools,
      // searchStickers → sendSticker → ответ съедают три шага, плюс запас
      // на реакцию или запоминание факта.
      stopWhen: [stepCountIs(5), stopAfterTerminalTool(terminal, final)],
      temperature: 1,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      experimental_telemetry: {
        isEnabled: isAiTelemetryEnabled(),
        functionId: "zhivchik.chat",
        recordInputs: shouldRecordAiTelemetryInputs(),
        recordOutputs: shouldRecordAiTelemetryOutputs(),
        metadata: {
          modelId: unprompted
            ? getConfig().serviceModels.stickerPicker.model
            : (modelId ?? "default"),
          chatType: chatType ?? "unknown",
          hasImages: Boolean(images?.length),
          hasTools: Boolean(tools),
          textProtocol,
        },
      },
      experimental_onToolCallFinish: async (event) => {
        if (event.success || !telegramToolContext) {
          return;
        }

        const toolName = event.toolCall.toolName;
        const errorText = getErrorText(event.error);
        console.error(`[tool ${toolName}] error:`, errorText);
      },
    });

    let suppressTextResponse = false;
    let terminalToolFailed = false;
    let finished = false;
    let hasText = false;
    const bufferedText: string[] = [];

    for await (const part of result.fullStream) {
      if (part.type === "error") {
        // голосовое уже ушло, а модель не может остановиться
        if (suppressTextResponse) {
          console.error(
            "[chat] ошибка после ответа:",
            getErrorText(part.error),
          );
          return undefined;
        }
        if (part.error instanceof Error && part.error.name === "TimeoutError") {
          throw new Error(
            `модель не ответила за ${MODEL_TIMEOUT_MS / 1000} секунд`,
          );
        }
        throw new Error(getErrorText(part.error));
      }

      // поиск OpenRouter делается на его стороне и оставляет только источники
      if (part.type === "tool-call" || part.type === "source") {
        calledTools = true;
      }

      if (
        (part.type === "tool-call" || part.type === "tool-result") &&
        terminal.has(part.toolName)
      ) {
        // "щас нарисую" перед вызовом не нужен ни при успехе, ни при ошибке
        bufferedText.length = 0;
        hasText = false;
        if (part.type === "tool-result") {
          suppressTextResponse = true;
          finished ||= final.has(part.toolName);
        }
        continue;
      }

      if (part.type === "tool-error" && terminal.has(part.toolName)) {
        terminalToolFailed = true;
        continue;
      }

      // если в шаге что-то упало, модель ответит текстом в следующем
      if (part.type === "finish-step") {
        if (terminalToolFailed && !finished) {
          suppressTextResponse = false;
        }
        terminalToolFailed = false;
        continue;
      }

      if (part.type !== "text-delta") {
        continue;
      }
      if (suppressTextResponse) {
        continue;
      }

      hasText ||= part.text.trim().length > 0;
      if (buffered) {
        bufferedText.push(part.text);
      } else {
        yield part.text;
      }
    }

    if (suppressTextResponse) {
      return undefined;
    }

    if (!hasText && (await result.finishReason) === "length") {
      throw new Error("модель не уложилась в лимит ответа");
    }

    // в личке длинный ответ режется между кусками, поэтому склеивать их нельзя
    const chunks = textProtocol
      ? [
          await applyTextProtocol({
            text: bufferedText.join(""),
            context: telegramToolContext,
          }),
        ]
      : bufferedText;
    const text = chunks.join("");
    return text.length > 0 && !isToolNameOnly(text, toolNames)
      ? chunks
      : undefined;
  }

  const notes = plugin?.notes ?? [];
  const first = yield* attempt(messagesWith(notes));
  if (first === undefined) {
    return;
  }

  const hint = rejection(plugin, first);
  if (hint === undefined) {
    yield* first;
    return;
  }
  // Переспрашивать после тула или маркеров нельзя: реакция или поиск
  // случились бы дважды. Сам текст в лог не пишем, это переписка чата.
  if (calledTools || textProtocol) {
    console.log("[plugins] ответ отклонен, бот промолчит");
    return;
  }
  console.log("[plugins] ответ отклонен, спрашиваю модель еще раз");

  const second = yield* attempt(messagesWith([...notes, hint]));
  if (second === undefined) {
    return;
  }
  if (rejection(plugin, second) !== undefined) {
    console.log("[plugins] второй ответ тоже отклонен, бот промолчит");
    return;
  }
  yield* second;
}

function rejection(
  plugin: PluginReply | undefined,
  chunks: string[],
): string | undefined {
  const text = chunks.join("");
  const hint = text.trim() ? plugin?.review?.(text) : undefined;
  return hint?.trim() ? hint : undefined;
}
