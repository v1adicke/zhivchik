import { join } from "node:path";
import type { z } from "zod";
import { defaultConfig } from "./defaults";
import { botFileSchema, stickersFileSchema, type BotFile } from "./schema";
import type { BotConfig, ModelConfig, ServiceModelConfig } from "./types";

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
        .map((issue) => `${file}: ${issue.path.join(".")}: ${issue.message}`)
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

function checkModels(file: BotFile, config: BotConfig): void {
  const fail = (path: string, message: string) => {
    throw new ConfigError(`bot.yaml: ${path}: ${message}`);
  };

  const ids = new Set<string>();
  config.models.forEach((model, index) => {
    if (ids.has(model.id)) {
      fail(`models.${index}.id`, `duplicate id "${model.id}"`);
    }
    ids.add(model.id);
  });
  if (!ids.has(config.defaultModel)) {
    fail("default_model", `"${config.defaultModel}" is not one of models`);
  }

  const routed: Array<[string, ServiceModelConfig | ModelConfig]> = [
    ...config.models.map(
      (model, index) => [`models.${index}`, model] as [string, ModelConfig],
    ),
    ["service_models.classifier", config.serviceModels.classifier],
    ["service_models.sticker_picker", config.serviceModels.stickerPicker],
    ["service_models.vision", config.serviceModels.vision],
    ["service_models.media_vision", config.serviceModels.mediaVision],
  ];
  for (const [path, model] of routed) {
    if (model.provider !== "openrouter" && !config.providers[model.provider]) {
      fail(`${path}.provider`, `unknown provider "${model.provider}"`);
    }
    if (model.provider !== "openrouter" && model.providerOrder) {
      fail(`${path}.provider_order`, "only works with provider openrouter");
    }
    if (model.provider !== "openrouter" && model.reasoning) {
      fail(`${path}.reasoning`, "only works with provider openrouter");
    }
  }

  for (const [name, provider] of Object.entries(file.providers ?? {})) {
    if (!process.env[provider.api_key_env]) {
      fail(
        `providers.${name}.api_key_env`,
        `environment variable ${provider.api_key_env} is not set`,
      );
    }
  }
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
      "core.md: missing, but bot.yaml sets core_rules: file",
    );
  }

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
    },
    providers: Object.fromEntries(
      Object.entries(file.providers ?? {}).map(([name, provider]) => [
        name,
        {
          type: provider.type,
          baseUrl: provider.base_url,
          apiKeyEnv: provider.api_key_env,
        },
      ]),
    ),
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
      image: service?.image ?? base.serviceModels.image,
      tts: { ...base.serviceModels.tts, ...service?.tts },
    },
    persona: (await readText(dir, "persona.md")) ?? base.persona,
    decisionSteps: (await readText(dir, "decision.md")) ?? base.decisionSteps,
    stickers,
  };

  checkModels(file, config);
  return config;
}
