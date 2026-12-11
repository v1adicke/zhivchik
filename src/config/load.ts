import { join } from "node:path";
import type { z } from "zod";
import { defaultConfig } from "./defaults";
import { botFileSchema, stickersFileSchema, type BotFile } from "./schema";
import type {
  BotConfig,
  ModelConfig,
  ServiceModelConfig,
  SettingField,
} from "./types";

export class ConfigError extends Error {}

function normalize(text: string): string {
  return text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .trim();
}

async function readText(
  dir: string,
  name: string,
): Promise<string | undefined> {
  const file = Bun.file(join(dir, name));
  if (!(await file.exists())) {
    return undefined;
  }
  return normalize(await file.text());
}

function parseWith<T>(file: string, schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues
        .map((issue) =>
          issue.path.length > 0
            ? `${file}: ${issue.path.join(".")}: ${issue.message}`
            : `${file}: ${issue.message}`,
        )
        .join("\n"),
    );
  }
  return result.data;
}

function parseText(
  file: string,
  text: string,
  parse: (text: string) => unknown,
) {
  try {
    return parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`${file}: ${message}`);
  }
}

type FileModel = NonNullable<BotFile["models"]>[number];
type FileServiceModel = NonNullable<
  NonNullable<BotFile["service_models"]>["classifier"]
>;

function toModel(model: FileModel): ModelConfig {
  return {
    id: model.id,
    label: model.label,
    provider: model.provider,
    model: model.model,
    vision: model.vision,
    tools: model.tools,
    ...(model.provider_order ? { providerOrder: model.provider_order } : {}),
    ...(model.reasoning ? { reasoning: model.reasoning } : {}),
  };
}

function toServiceModel(
  model: FileServiceModel | undefined,
  fallback: ServiceModelConfig,
): ServiceModelConfig {
  if (!model) {
    return fallback;
  }
  return {
    provider: model.provider,
    model: model.model,
    ...(model.provider_order ? { providerOrder: model.provider_order } : {}),
    ...(model.reasoning ? { reasoning: model.reasoning } : {}),
  };
}

function checkModels(config: BotConfig): void {
  const fail = (path: string, message: string) => {
    throw new ConfigError(`bot.yaml: ${path}: ${message}`);
  };

  const ids = new Set<string>();
  config.models.forEach((model, index) => {
    if (ids.has(model.id)) {
      fail(`models.${index}.id`, `id "${model.id}" повторяется`);
    }
    ids.add(model.id);
  });
  if (!ids.has(config.defaultModel)) {
    fail("default_model", `"${config.defaultModel}" нет среди models`);
  }

  const routed: Array<[string, ServiceModelConfig | ModelConfig]> = [
    ...config.models.map(
      (model, index) => [`models.${index}`, model] as [string, ModelConfig],
    ),
    ["service_models.classifier", config.serviceModels.classifier],
    ["service_models.sticker_picker", config.serviceModels.stickerPicker],
    ["service_models.vision", config.serviceModels.vision],
    ["service_models.media_vision", config.serviceModels.mediaVision],
    ["service_models.memory", config.serviceModels.memory],
  ];
  for (const [path, model] of routed) {
    if (model.provider !== "openrouter" && !config.providers[model.provider]) {
      fail(`${path}.provider`, `неизвестный провайдер "${model.provider}"`);
    }
    if (model.provider !== "openrouter" && model.providerOrder) {
      fail(`${path}.provider_order`, "работает только с openrouter");
    }
    if (
      model.reasoning &&
      config.providers[model.provider]?.type === "openai-compatible"
    ) {
      fail(`${path}.reasoning`, "работает только с openrouter и anthropic");
    }
  }

  const embedding = config.serviceModels.embedding;
  if (embedding.provider !== "openrouter") {
    const own = config.providers[embedding.provider];
    if (!own) {
      fail(
        "service_models.embedding.provider",
        `неизвестный провайдер "${embedding.provider}"`,
      );
    } else if (own.type !== "openai-compatible") {
      fail(
        "service_models.embedding.provider",
        "эмбеддинги умеют только openrouter и openai-compatible",
      );
    }
  }

  const image = config.serviceModels.image;
  const ownImage = image.provider && image.provider !== "openrouter";
  if (ownImage && !config.providers[image.provider!]) {
    fail(
      "service_models.image.provider",
      `неизвестный провайдер "${image.provider}"`,
    );
  }
  if (
    ownImage &&
    config.providers[image.provider!]!.type !== "openai-compatible"
  ) {
    fail(
      "service_models.image.provider",
      "картинки умеют только openai-compatible",
    );
  }
  if (image.quality && !ownImage) {
    fail(
      "service_models.image.quality",
      "работает только со своим провайдером",
    );
  }
}

function lockedFields(file: BotFile, hasPersona: boolean): SettingField[] {
  const locked: SettingField[] = [];
  const keys: Array<[unknown, SettingField]> = [
    [file.name, "name"],
    [file.aliases, "aliases"],
    [file.description, "description"],
    [file.start_message, "startMessage"],
    [file.timezone_offset_hours, "timezoneOffsetHours"],
    [file.features, "features"],
    [file.service_models?.classifier, "serviceModels.classifier"],
    [file.service_models?.sticker_picker, "serviceModels.stickerPicker"],
    [file.service_models?.vision, "serviceModels.vision"],
    [file.service_models?.media_vision, "serviceModels.mediaVision"],
    [file.service_models?.memory, "serviceModels.memory"],
    [file.service_models?.embedding, "serviceModels.embedding"],
    [file.service_models?.image, "serviceModels.image"],
    [file.service_models?.tts, "serviceModels.tts"],
  ];
  for (const [value, field] of keys) {
    if (value !== undefined) {
      locked.push(field);
    }
  }
  if (hasPersona) {
    locked.push("persona");
  }
  if (file.models || file.default_model) {
    locked.push("models", "defaultModel");
  }
  return locked;
}

export async function loadConfig(dir: string): Promise<BotConfig> {
  const base = defaultConfig();

  const yaml = await readText(dir, "bot.yaml");
  const file = parseWith(
    "bot.yaml",
    botFileSchema,
    (yaml
      ? parseText("bot.yaml", yaml, (text) => Bun.YAML.parse(text))
      : null) ?? {},
  );

  const stickersText = await readText(dir, "stickers.json");
  const stickers = stickersText
    ? parseWith(
        "stickers.json",
        stickersFileSchema,
        parseText("stickers.json", stickersText, JSON.parse),
      )
    : [];

  const coreRules = file.core_rules ?? base.coreRules;
  const coreRulesText = (await readText(dir, "core.md")) ?? "";
  if (coreRules === "file" && !coreRulesText) {
    throw new ConfigError(
      "core.md: файла нет, а в bot.yaml стоит core_rules: file",
    );
  }

  const persona = await readText(dir, "persona.md");
  const service = file.service_models;
  const config: BotConfig = {
    name: file.name ?? base.name,
    aliases: file.aliases ?? base.aliases,
    description: file.description ?? base.description,
    admins: file.admins ?? base.admins,
    startMessage: file.start_message ?? base.startMessage,
    timezoneOffsetHours: file.timezone_offset_hours ?? base.timezoneOffsetHours,
    refusalPhrases: file.refusal_phrases ?? base.refusalPhrases,
    coreRules,
    coreRulesText,
    features: {
      images: file.features?.images ?? base.features.images,
      voice: file.features?.voice ?? base.features.voice,
      unpromptedStickers:
        file.features?.unprompted_stickers ?? base.features.unpromptedStickers,
      mediaIngest: file.features?.media_ingest ?? base.features.mediaIngest,
      webSearch: file.features?.web_search ?? base.features.webSearch,
    },
    providers: Object.fromEntries(
      Object.entries(file.providers ?? {}).map(([name, provider]) => [
        name,
        provider.type === "anthropic"
          ? {
              type: provider.type,
              ...(provider.base_url ? { baseUrl: provider.base_url } : {}),
              apiKeyEnv: provider.api_key_env,
            }
          : {
              type: provider.type,
              baseUrl: provider.base_url,
              apiKeyEnv: provider.api_key_env,
            },
      ]),
    ),
    memory: { sleepHour: file.memory?.sleep_hour ?? base.memory.sleepHour },
    models: file.models ? file.models.map(toModel) : base.models,
    defaultModel:
      file.default_model ?? file.models?.[0]?.id ?? base.defaultModel,
    serviceModels: {
      classifier: toServiceModel(
        service?.classifier,
        base.serviceModels.classifier,
      ),
      stickerPicker: toServiceModel(
        service?.sticker_picker,
        base.serviceModels.stickerPicker,
      ),
      vision: toServiceModel(service?.vision, base.serviceModels.vision),
      mediaVision: toServiceModel(
        service?.media_vision,
        base.serviceModels.mediaVision,
      ),
      memory: toServiceModel(service?.memory, base.serviceModels.memory),
      embedding: service?.embedding ?? base.serviceModels.embedding,
      image: service?.image ?? base.serviceModels.image,
      tts: { ...base.serviceModels.tts, ...service?.tts },
    },
    persona: persona ?? base.persona,
    decisionSteps: (await readText(dir, "decision.md")) ?? base.decisionSteps,
    stickers,
    locked: lockedFields(file, persona !== undefined),
  };

  checkModels(config);
  return config;
}
