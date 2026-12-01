import { stepCountIs, streamText, type StopCondition, type ToolSet } from "ai";
import {
  applyTextProtocol,
  createTelegramTools,
  TELEGRAM_TOOL_DEFINITIONS,
  type TelegramToolContext,
} from "../tools";
import {
  getChatModel,
  supportsSmartFeatures,
  supportsTools,
  unpromptedModel,
  UNPROMPTED_MODEL_ID,
  type ChatModelId,
} from "./model-registry";
import { buildMessages, type PromptImage } from "./prompt";
import type { ChatContext } from "../context";
import {
  isAiTelemetryEnabled,
  shouldRecordAiTelemetryInputs,
  shouldRecordAiTelemetryOutputs,
} from "../telemetry";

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

/**
 * Эти же тулы завершают шаг. Без них SDK после тула отправляет его
 * результат обратно и ждёт ещё один ответ модели — за полный промпт,
 * хотя текст мы всё равно выбрасываем ниже. В незваном режиме оба
 * возможных исхода терминальные, так что это ровно половина расхода.
 *
 * Тул успевает выполниться до остановки: намерение в outbox попадает.
 * Упавший тул шаг не завершает — ошибку модель должна увидеть и ответить.
 */
const stopAfterTerminalTool: StopCondition<ToolSet> = ({ steps }) => {
  const step = steps.at(-1);
  if (!step) {
    return false;
  }

  const failed = step.content.some(
    (part) =>
      part.type === "tool-error" && TEXT_SUPPRESSING_TOOLS.has(part.toolName),
  );
  return (
    !failed &&
    step.toolResults.some((result) =>
      TEXT_SUPPRESSING_TOOLS.has(result.toolName),
    )
  );
};

type AskChatParams = {
  userName: string;
  userMessage: string;
  context?: ChatContext;
  modelId?: ChatModelId;
  telegramToolContext?: TelegramToolContext;
  images?: PromptImage[];
  chatTitle?: string;
  chatType?: string;
  /** Бот влезает без приглашения: доступен только стикер или тишина. */
  unprompted?: boolean;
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
}: AskChatParams): AsyncGenerator<string> {
  // Незваный стикер идёт своей дешёвой моделью и не зависит от выбора
  // в /settings: тулы там нужны всегда, иначе стикер нечем отправить.
  const smartFeaturesEnabled = unprompted || supportsSmartFeatures(modelId);
  // Эндпоинт может не уметь тулы: тогда он вместо вызова возвращает его
  // пересказ текстом. Таким моделям не даём ни тулов, ни упоминаний о них.
  const toolsEnabled = unprompted || supportsTools(modelId);
  // Модель без тулов просит действия текстовыми маркерами. Разобрать их
  // можно только по целому ответу, поэтому такой ответ не стримим.
  const textProtocol =
    smartFeaturesEnabled && !toolsEnabled && telegramToolContext != null;
  const messages = buildMessages({
    userName,
    userMessage,
    context,
    images: smartFeaturesEnabled ? images : undefined,
    useSmartPrompt: smartFeaturesEnabled,
    chatTitle,
    chatType,
    unprompted,
    tools: toolsEnabled,
    stickerCandidates: textProtocol
      ? telegramToolContext.stickerCandidates
      : undefined,
  });
  const tools =
    telegramToolContext && smartFeaturesEnabled && toolsEnabled
      ? createTelegramTools({
          ...telegramToolContext,
          mode: unprompted ? "unprompted" : "invited",
        })
      : undefined;

  const result = streamText({
    model: unprompted ? unpromptedModel : getChatModel(modelId),
    messages,
    tools,
    // searchStickers → sendSticker → ответ съедают три шага, плюс запас
    // на реакцию или запоминание факта.
    stopWhen: [stepCountIs(5), stopAfterTerminalTool],
    temperature: 1,
    experimental_telemetry: {
      isEnabled: isAiTelemetryEnabled(),
      functionId: "persona-bot.chat",
      recordInputs: shouldRecordAiTelemetryInputs(),
      recordOutputs: shouldRecordAiTelemetryOutputs(),
      metadata: {
        modelId: unprompted ? UNPROMPTED_MODEL_ID : (modelId ?? "default"),
        smartFeaturesEnabled,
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
  const bufferedText: string[] = [];

  for await (const part of result.fullStream) {
    if (part.type === "error") {
      throw new Error(getErrorText(part.error));
    }

    if (
      (part.type === "tool-call" || part.type === "tool-result") &&
      TEXT_SUPPRESSING_TOOLS.has(part.toolName)
    ) {
      // "щас нарисую" перед вызовом не нужен ни при успехе, ни при ошибке
      bufferedText.length = 0;
      if (part.type === "tool-result") {
        suppressTextResponse = true;
      }
      continue;
    }

    if (
      part.type === "tool-error" &&
      TEXT_SUPPRESSING_TOOLS.has(part.toolName)
    ) {
      terminalToolFailed = true;
      continue;
    }

    // если в шаге что-то упало, модель ответит текстом в следующем
    if (part.type === "finish-step") {
      if (terminalToolFailed) {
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

    if (tools || textProtocol) {
      bufferedText.push(part.text);
    } else {
      yield part.text;
    }
  }

  if (suppressTextResponse) {
    return;
  }

  if (!textProtocol) {
    yield* bufferedText;
    return;
  }

  const cleaned = await applyTextProtocol({
    text: bufferedText.join(""),
    context: telegramToolContext,
  });
  if (cleaned.length > 0) {
    yield cleaned;
  }
}
