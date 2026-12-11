import { embedMany } from "ai";
import { InlineKeyboard, type Bot, type MiddlewareFn } from "grammy";
import { isAdmin } from "./admin";
import { getEmbeddingModel } from "./ai/model-registry";
import { getConfig, getSettings, updateSettings } from "./config";
import type {
  BotConfig,
  EmbeddingModelConfig,
  ModelConfig,
  ServiceKind,
  SettingField,
} from "./config/types";
import { lookupModel } from "./openrouter-catalog";
import { isConfigured, type BotSettings } from "./settings";
import type { MyContext } from "./types";

export type TextField =
  | "openrouterApiKey"
  | "name"
  | "aliases"
  | "description"
  | "persona"
  | "startMessage"
  | "timezoneOffsetHours"
  | "ttsVoice";

export type ModelField =
  | "defaultModel"
  | ServiceKind
  | "embedding"
  | "image"
  | "ttsModel";

type Field = TextField | ModelField;
type Feature = keyof BotConfig["features"];

export class SetupError extends Error {}

const PERSONA_LIMIT = 32 * 1024;

const MODEL_FIELDS: ModelField[] = [
  "defaultModel",
  "classifier",
  "stickerPicker",
  "vision",
  "mediaVision",
  "memory",
  "embedding",
  "image",
  "ttsModel",
];

const LABELS: Record<Field, string> = {
  openrouterApiKey: "Ключ OpenRouter",
  name: "Имя",
  aliases: "Обращения",
  description: "Описание",
  persona: "Персона",
  startMessage: "Ответ на /start",
  timezoneOffsetHours: "Часовой пояс",
  ttsVoice: "Голос",
  defaultModel: "Модель ответов",
  classifier: "Классификатор",
  stickerPicker: "Подбор стикеров",
  vision: "Описание картинок",
  mediaVision: "Описание медиа",
  memory: "Модель памяти",
  embedding: "Эмбеддинги",
  image: "Генерация картинок",
  ttsModel: "Модель голоса",
};

const FEATURE_LABELS: Record<Feature, string> = {
  images: "Картинки",
  voice: "Голосовые",
  unpromptedStickers: "Незваные стикеры",
  mediaIngest: "Сбор медиа",
  webSearch: "Поиск в интернете",
};

const HINTS: Record<Field, string> = {
  openrouterApiKey: "Пришли ключ OpenRouter. Сообщение с ним я удалю.",
  name: "Пришли имя, на которое бот откликается в группе.",
  aliases: "Пришли другие обращения через запятую или «нет».",
  description: "Одной строкой: кто этот бот, например «весёлый участник чата».",
  persona: "Пришли персону текстом или файлом .txt до 32 КБ.",
  startMessage: "Пришли ответ на /start.",
  timezoneOffsetHours: "Пришли сдвиг от UTC, например 3 или 5.5.",
  ttsVoice: "Пришли имя голоса для голосовых.",
  defaultModel:
    "Пришли id модели из каталога OpenRouter, например google/gemini-3.1-flash-lite.",
  classifier: "Пришли id модели для решения, влезать ли в разговор.",
  stickerPicker: "Пришли id модели для подбора стикеров.",
  vision: "Пришли id модели, которая описывает картинки.",
  mediaVision: "Пришли id модели, которая описывает медиа для памяти.",
  memory: "Пришли id модели, которая по ночам разбирает память чата.",
  embedding: "Пришли id модели эмбеддингов для поиска по памяти.",
  image: "Пришли id модели для генерации картинок.",
  ttsModel: "Пришли id модели для голосовых.",
};

const LOCKS: Record<Field, SettingField | undefined> = {
  openrouterApiKey: undefined,
  name: "name",
  aliases: "aliases",
  description: "description",
  persona: "persona",
  startMessage: "startMessage",
  timezoneOffsetHours: "timezoneOffsetHours",
  ttsVoice: "serviceModels.tts",
  defaultModel: "defaultModel",
  classifier: "serviceModels.classifier",
  stickerPicker: "serviceModels.stickerPicker",
  vision: "serviceModels.vision",
  mediaVision: "serviceModels.mediaVision",
  memory: "serviceModels.memory",
  embedding: "serviceModels.embedding",
  image: "serviceModels.image",
  ttsModel: "serviceModels.tts",
};

export function fieldLocked(
  field: Field | "features",
  config: BotConfig,
): boolean {
  if (field === "openrouterApiKey") {
    return Boolean(process.env.OPENROUTER_API_KEY);
  }
  if (field === "features") {
    return config.locked.includes("features");
  }
  const lock = LOCKS[field];
  return lock !== undefined && config.locked.includes(lock);
}

function normalize(text: string): string {
  return text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .trim();
}

export function parseSetupValue(
  field: TextField,
  text: string,
  { fromFile = false }: { fromFile?: boolean } = {},
): BotSettings {
  const value = normalize(text);
  if (!value) {
    throw new SetupError("Пустое значение не сохранил");
  }

  switch (field) {
    case "aliases":
      return {
        aliases:
          value.toLowerCase() === "нет"
            ? []
            : value
                .split(",")
                .map((alias) => alias.trim())
                .filter(Boolean),
      };
    case "timezoneOffsetHours": {
      const hours = Number(value.replace(",", "."));
      if (
        !Number.isFinite(hours) ||
        hours < -12 ||
        hours > 14 ||
        (hours * 4) % 1 !== 0
      ) {
        throw new SetupError(
          "Нужно число от -12 до 14 с шагом 0.25, например 3 или 5.5",
        );
      }
      return { timezoneOffsetHours: hours };
    }
    case "persona":
      if (!fromFile && value.length >= 4000) {
        throw new SetupError(
          "Telegram режет длинные сообщения, пришли персону файлом .txt",
        );
      }
      if (Buffer.byteLength(value) > PERSONA_LIMIT) {
        throw new SetupError("Персона длиннее 32 КБ");
      }
      return { persona: value };
    case "name":
      if (value.length > 100) {
        throw new SetupError("Имя длиннее 100 символов");
      }
      return { name: value };
    case "ttsVoice":
      return { serviceModels: { tts: { voice: value } } };
    default:
      return { [field]: value };
  }
}

async function probeEmbedding(model: EmbeddingModelConfig): Promise<void> {
  await embedMany({ model: getEmbeddingModel(model), values: ["проверка"] });
}

export async function modelSetting(
  field: ModelField,
  id: string,
  config: BotConfig,
  settings: BotSettings,
  probe: (model: EmbeddingModelConfig) => Promise<unknown> = probeEmbedding,
): Promise<BotSettings> {
  const modelId = id.trim();
  if (!/^[\w.-]+\/[\w.:-]+$/.test(modelId)) {
    throw new SetupError(
      "Нужен id модели из каталога OpenRouter, например google/gemini-3.1-flash-lite",
    );
  }
  if (field === "defaultModel" && fieldLocked("defaultModel", config)) {
    throw new SetupError(
      "Модели заданы в конфиге, выбрать модель можно только там",
    );
  }

  if (field === "embedding") {
    const embedding = {
      provider: config.serviceModels.embedding.provider,
      model: modelId,
    };
    try {
      await probe(embedding);
    } catch {
      throw new SetupError("Эта модель не считает эмбеддинги");
    }
    return { serviceModels: { embedding } };
  }

  let model;
  try {
    model = await lookupModel(modelId);
  } catch {
    throw new SetupError(
      "Не удалось проверить модель в каталоге OpenRouter, попробуй позже",
    );
  }
  if (!model) {
    throw new SetupError(`Модели ${modelId} нет в каталоге OpenRouter`);
  }

  switch (field) {
    case "defaultModel": {
      const known = config.models.find(
        (entry) => entry.provider === "openrouter" && entry.model === model.id,
      );
      if (known) {
        return { defaultModel: known.id };
      }
      const entry: ModelConfig = {
        id: model.id,
        label: model.name,
        provider: "openrouter",
        model: model.id,
        vision: model.vision,
        tools: model.tools,
      };
      const others = (settings.models ?? []).filter((m) => m.id !== model.id);
      return { models: [...others, entry], defaultModel: model.id };
    }
    case "vision":
    case "mediaVision":
      if (!model.vision) {
        throw new SetupError("Эта модель не принимает картинки");
      }
      return {
        serviceModels: { [field]: { provider: "openrouter", model: model.id } },
      };
    case "classifier":
    case "stickerPicker":
    case "memory":
      return {
        serviceModels: {
          [field]: {
            provider: "openrouter",
            model: model.id,
            ...(model.reasoning ? { reasoning: "low" as const } : {}),
          },
        },
      };
    case "image":
      return { serviceModels: { image: { model: model.id } } };
    case "ttsModel":
      return { serviceModels: { tts: { model: model.id } } };
  }
}

function keyState(settings: BotSettings): string {
  if (process.env.OPENROUTER_API_KEY) {
    return "из окружения";
  }
  return settings.openrouterApiKey ? "задан" : "не задан";
}

function fieldValue(field: Field, config: BotConfig): string {
  switch (field) {
    case "name":
      return config.name || "не задано";
    case "aliases":
      return config.aliases.join(", ") || "нет";
    case "description":
      return config.description;
    case "persona":
      return config.persona ? `${config.persona.length} символов` : "не задана";
    case "startMessage":
      return config.startMessage;
    case "timezoneOffsetHours":
      return String(config.timezoneOffsetHours);
    case "ttsVoice":
      return config.serviceModels.tts.voice;
    case "defaultModel":
      return (
        config.models.find((model) => model.id === config.defaultModel)
          ?.label ?? config.defaultModel
      );
    case "image":
      return config.serviceModels.image.model;
    case "ttsModel":
      return config.serviceModels.tts.model;
    case "openrouterApiKey":
      return "";
    default:
      return config.serviceModels[field].model;
  }
}

export function setupSummary(config: BotConfig, settings: BotSettings): string {
  const lines = [
    isConfigured(config, settings)
      ? "Бот готов"
      : "Нужны ключ, имя и персона, пока бот молчит",
    `${LABELS.openrouterApiKey}: ${keyState(settings)}`,
  ];
  for (const field of Object.keys(LABELS) as Field[]) {
    if (field === "openrouterApiKey") {
      continue;
    }
    const locked = fieldLocked(field, config) ? " (из конфига)" : "";
    lines.push(`${LABELS[field]}: ${fieldValue(field, config)}${locked}`);
  }
  const features = (Object.keys(FEATURE_LABELS) as Feature[])
    .map(
      (name) =>
        `${FEATURE_LABELS[name]} ${config.features[name] ? "вкл" : "выкл"}`,
    )
    .join(", ");
  lines.push(
    `Функции: ${features}${fieldLocked("features", config) ? " (из конфига)" : ""}`,
  );
  return lines.join("\n");
}

function keyboard(config: BotConfig): InlineKeyboard {
  const button = (field: Field) =>
    `${fieldLocked(field, config) ? "🔒 " : ""}${LABELS[field]}`;
  const rows: Field[][] = [
    ["openrouterApiKey", "persona"],
    ["name", "aliases"],
    ["description", "startMessage"],
    ["timezoneOffsetHours", "defaultModel"],
    ["classifier", "stickerPicker"],
    ["vision", "mediaVision"],
    ["memory", "embedding"],
    ["image", "ttsModel"],
    ["ttsVoice"],
  ];
  const result = new InlineKeyboard();
  for (const row of rows) {
    for (const field of row) {
      result.text(button(field), `setup:${field}`);
    }
    result.row();
  }
  for (const name of Object.keys(FEATURE_LABELS) as Feature[]) {
    result
      .text(
        `${FEATURE_LABELS[name]}: ${config.features[name] ? "вкл" : "выкл"}`,
        `setup:feature:${name}`,
      )
      .row();
  }
  return result;
}

const pending = new Map<number, { chatId: number; field: Field }>();

export function startSetupInput(
  userId: number,
  chatId: number,
  field: Field,
): void {
  pending.set(userId, { chatId, field });
}

export function takeSetupInput(
  userId: number,
  chatId: number,
  chatType: string,
): Field | undefined {
  const entry = pending.get(userId);
  if (!entry || chatType !== "private" || entry.chatId !== chatId) {
    return undefined;
  }
  pending.delete(userId);
  return entry.field;
}

async function readPersonaFile(ctx: MyContext): Promise<string | undefined> {
  const document = ctx.msg?.document;
  if (!document) {
    return undefined;
  }
  if (
    !document.file_name?.toLowerCase().endsWith(".txt") ||
    (document.file_size ?? 0) > PERSONA_LIMIT
  ) {
    throw new SetupError("Нужен текстовый файл .txt до 32 КБ");
  }
  const file = await ctx.api.getFile(document.file_id);
  const response = await fetch(
    `https://api.telegram.org/file/bot${ctx.api.token}/${file.file_path}`,
  );
  if (!response.ok) {
    throw new SetupError("Не удалось скачать файл из Telegram");
  }
  return response.text();
}

async function showMenu(ctx: MyContext, prefix = ""): Promise<void> {
  const config = getConfig();
  await ctx.reply(`${prefix}${setupSummary(config, getSettings())}`, {
    reply_markup: keyboard(config),
  });
}

function isPrivateAdmin(ctx: MyContext): boolean {
  return ctx.chat?.type === "private" && isAdmin(ctx.from);
}

export function registerSetup(bot: Bot<MyContext>): void {
  // раньше команд: любая команда отменяет ожидание ввода
  bot.use(async (ctx, next) => {
    if (!ctx.from || !ctx.chat || !ctx.msg) {
      await next();
      return;
    }
    if (ctx.msg.text?.startsWith("/")) {
      pending.delete(ctx.from.id);
      await next();
      return;
    }
    const field = isAdmin(ctx.from)
      ? takeSetupInput(ctx.from.id, ctx.chat.id, ctx.chat.type)
      : undefined;
    if (!field) {
      await next();
      return;
    }

    try {
      const fileText =
        field === "persona" ? await readPersonaFile(ctx) : undefined;
      const text = fileText ?? ctx.msg.text ?? "";
      const patch = MODEL_FIELDS.includes(field as ModelField)
        ? await modelSetting(
            field as ModelField,
            text,
            getConfig(),
            getSettings(),
          )
        : parseSetupValue(field as TextField, text, {
            fromFile: fileText !== undefined,
          });
      await updateSettings(patch);
    } catch (error) {
      const message =
        error instanceof SetupError
          ? error.message
          : `Не удалось сохранить: ${error instanceof Error ? error.message : String(error)}`;
      await ctx.reply(message);
      return;
    } finally {
      if (field === "openrouterApiKey") {
        await ctx.deleteMessage().catch(() => {});
      }
    }
    await showMenu(ctx, "Сохранено.\n\n");
  });

  bot.command("myid", async (ctx) => {
    await ctx.reply(`Твой Telegram id: ${ctx.from?.id ?? "неизвестен"}`);
  });

  bot.command("setup", async (ctx) => {
    if (!isPrivateAdmin(ctx)) {
      await ctx.reply(
        "Настройка доступна админам в личке с ботом. Свой id покажет /myid.",
      );
      return;
    }
    await showMenu(ctx);
  });

  bot.callbackQuery(/^setup:(.+)$/, async (ctx) => {
    if (!isPrivateAdmin(ctx) || !ctx.from || !ctx.chat) {
      await ctx.answerCallbackQuery();
      return;
    }
    const config = getConfig();
    const target = ctx.match[1] ?? "";

    if (target.startsWith("feature:")) {
      const name = target.slice("feature:".length) as Feature;
      if (!(name in FEATURE_LABELS) || fieldLocked("features", config)) {
        await ctx.answerCallbackQuery("Задано в конфиге, меняется в файле");
        return;
      }
      try {
        await updateSettings({
          features: { [name]: !config.features[name] },
        });
      } catch (error) {
        await ctx.answerCallbackQuery();
        await ctx.reply(`Не удалось сохранить: ${String(error)}`);
        return;
      }
      await ctx.answerCallbackQuery("Сохранено");
      await showMenu(ctx);
      return;
    }

    if (!(target in LABELS)) {
      await ctx.answerCallbackQuery();
      return;
    }
    const field = target as Field;
    if (fieldLocked(field, config)) {
      await ctx.answerCallbackQuery("Задано в конфиге, меняется в файле");
      return;
    }
    startSetupInput(ctx.from.id, ctx.chat.id, field);
    await ctx.answerCallbackQuery();
    await ctx.reply(HINTS[field]);
  });
}

// пока нет ключа, имени и персоны, бот только подсказывает админу про /setup
export function setupGate(): MiddlewareFn<MyContext> {
  return async (ctx, next) => {
    if (isConfigured(getConfig(), getSettings())) {
      await next();
      return;
    }
    if (ctx.callbackQuery || ctx.msg?.text?.startsWith("/")) {
      await next();
      return;
    }
    if (ctx.msg && isPrivateAdmin(ctx)) {
      await ctx.reply("Бот ещё не настроен: открой /setup");
    }
  };
}
