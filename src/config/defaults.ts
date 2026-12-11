import type { BotConfig, ModelConfig } from "./types";

export const DEFAULT_IMAGE_MODEL = "microsoft/mai-image-2.7-flash";

export const DEFAULT_MODELS: ModelConfig[] = [
  {
    id: "gemini-3.1-flash-lite",
    label: "Gemini 3.1 Flash Lite",
    provider: "openrouter",
    model: "google/gemini-3.1-flash-lite",
    vision: true,
    tools: true,
  },
  {
    id: "glm-5.2",
    label: "GLM 5.2",
    provider: "openrouter",
    model: "z-ai/glm-5.2",
    vision: false,
    tools: true,
  },
  {
    id: "grok-4.3",
    label: "Grok 4.3",
    provider: "openrouter",
    model: "x-ai/grok-4.3",
    vision: true,
    tools: true,
  },
];

export function defaultConfig(): BotConfig {
  return {
    name: "",
    aliases: [],
    description: "дружелюбный участник чата",
    admins: [],
    startMessage: "Привет!",
    timezoneOffsetHours: 0,
    refusalPhrases: [],
    coreRules: "default",
    coreRulesText: "",
    features: {
      images: true,
      voice: true,
      unpromptedStickers: true,
      mediaIngest: false,
      webSearch: false,
    },
    memory: { sleepHour: 4 },
    providers: {},
    models: structuredClone(DEFAULT_MODELS),
    defaultModel: "gemini-3.1-flash-lite",
    serviceModels: {
      classifier: {
        provider: "openrouter",
        model: "openai/gpt-oss-120b",
        reasoning: "low",
      },
      stickerPicker: {
        provider: "openrouter",
        model: "openai/gpt-oss-120b",
        reasoning: "low",
      },
      vision: { provider: "openrouter", model: "google/gemini-3.1-flash-lite" },
      mediaVision: {
        provider: "openrouter",
        model: "google/gemini-3.1-flash-lite",
      },
      memory: {
        provider: "openrouter",
        model: "google/gemini-3.1-flash-lite",
      },
      embedding: { provider: "openrouter", model: "qwen/qwen3-embedding-8b" },
      image: { model: DEFAULT_IMAGE_MODEL },
      tts: { model: "google/gemini-3.8-flash-tts", voice: "Achird" },
    },
    persona: "",
    decisionSteps: "",
    stickers: [],
    locked: [],
  };
}
