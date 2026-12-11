import { readFile } from "node:fs/promises";
import { z } from "zod";
import { ConfigError } from "./config/load";
import type {
  BotConfig,
  EmbeddingModelConfig,
  ModelConfig,
  ServiceKind,
  ServiceModelConfig,
  SettingField,
} from "./config/types";
import { writeJsonFile } from "./json-file";

export type BotSettings = {
  openrouterApiKey?: string;
  name?: string;
  aliases?: string[];
  description?: string;
  persona?: string;
  startMessage?: string;
  timezoneOffsetHours?: number;
  features?: Partial<BotConfig["features"]>;
  models?: ModelConfig[];
  defaultModel?: string;
  serviceModels?: Partial<Record<ServiceKind, ServiceModelConfig>> & {
    embedding?: EmbeddingModelConfig;
    image?: { model: string };
    tts?: { model?: string; voice?: string };
  };
};

const reasoning = z.enum(["none", "low", "medium", "high"]);

const serviceModel = z.object({
  provider: z.string(),
  model: z.string(),
  providerOrder: z.array(z.string()).optional(),
  reasoning: reasoning.optional(),
});

const settingsSchema = z.object({
  openrouterApiKey: z.string().optional(),
  name: z.string().optional(),
  aliases: z.array(z.string()).optional(),
  description: z.string().optional(),
  persona: z.string().optional(),
  startMessage: z.string().optional(),
  timezoneOffsetHours: z.number().optional(),
  features: z
    .object({
      images: z.boolean().optional(),
      voice: z.boolean().optional(),
      unpromptedStickers: z.boolean().optional(),
      mediaIngest: z.boolean().optional(),
      webSearch: z.boolean().optional(),
    })
    .optional(),
  models: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        provider: z.string(),
        model: z.string(),
        vision: z.boolean(),
        tools: z.boolean(),
        providerOrder: z.array(z.string()).optional(),
        reasoning: reasoning.optional(),
      }),
    )
    .optional(),
  defaultModel: z.string().optional(),
  serviceModels: z
    .object({
      classifier: serviceModel.optional(),
      stickerPicker: serviceModel.optional(),
      vision: serviceModel.optional(),
      mediaVision: serviceModel.optional(),
      memory: serviceModel.optional(),
      embedding: z
        .object({ provider: z.string(), model: z.string() })
        .optional(),
      image: z.object({ model: z.string() }).optional(),
      tts: z
        .object({ model: z.string().optional(), voice: z.string().optional() })
        .optional(),
    })
    .optional(),
});

export async function loadSettings(path: string): Promise<BotSettings> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }

  try {
    return settingsSchema.parse(JSON.parse(raw));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`${path}: ${message}`);
  }
}

// в файле лежит ключ OpenRouter, поэтому читать его может только владелец
export function saveSettings(
  path: string,
  settings: BotSettings,
): Promise<void> {
  return writeJsonFile(path, settings, { mode: 0o600 });
}

const SIMPLE_FIELDS = [
  "name",
  "aliases",
  "description",
  "persona",
  "startMessage",
  "timezoneOffsetHours",
] as const;

const SERVICE_KINDS: ServiceKind[] = [
  "classifier",
  "stickerPicker",
  "vision",
  "mediaVision",
  "memory",
];

export function applySettings(
  config: BotConfig,
  settings: BotSettings,
): BotConfig {
  const open = (field: SettingField) => !config.locked.includes(field);
  const next: BotConfig = {
    ...config,
    features: { ...config.features },
    serviceModels: { ...config.serviceModels },
  };

  for (const field of SIMPLE_FIELDS) {
    const value = settings[field];
    if (value !== undefined && open(field)) {
      Object.assign(next, { [field]: value });
    }
  }

  if (settings.features && open("features")) {
    next.features = { ...next.features, ...settings.features };
  }

  if (settings.models && open("models")) {
    const known = new Set(config.models.map((model) => model.id));
    next.models = [
      ...config.models,
      ...settings.models.filter((model) => !known.has(model.id)),
    ];
  }
  if (
    settings.defaultModel &&
    open("defaultModel") &&
    next.models.some((model) => model.id === settings.defaultModel)
  ) {
    next.defaultModel = settings.defaultModel;
  }

  const services = settings.serviceModels ?? {};
  for (const kind of SERVICE_KINDS) {
    const value = services[kind];
    if (value && open(`serviceModels.${kind}`)) {
      next.serviceModels[kind] = value;
    }
  }
  if (services.embedding && open("serviceModels.embedding")) {
    next.serviceModels.embedding = services.embedding;
  }
  if (services.image && open("serviceModels.image")) {
    next.serviceModels.image = services.image;
  }
  if (services.tts && open("serviceModels.tts")) {
    next.serviceModels.tts = { ...next.serviceModels.tts, ...services.tts };
  }

  return next;
}

export function openRouterKey(settings: BotSettings): string | undefined {
  return process.env.OPENROUTER_API_KEY || settings.openrouterApiKey;
}

export function isConfigured(
  config: BotConfig,
  settings: BotSettings,
): boolean {
  return Boolean(
    openRouterKey(settings) && config.name.trim() && config.persona.trim(),
  );
}
