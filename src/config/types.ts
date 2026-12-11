import type { StickerEntry } from "../stickers/library";

export type ImageQuality = "low" | "medium" | "high" | "auto";

export type CoreRulesMode = "default" | "none" | "file";

export type ServiceKind =
  | "classifier"
  | "stickerPicker"
  | "vision"
  | "mediaVision"
  | "memory";

export type SettingField =
  | "name"
  | "aliases"
  | "description"
  | "persona"
  | "startMessage"
  | "timezoneOffsetHours"
  | "features"
  | "models"
  | "defaultModel"
  | `serviceModels.${ServiceKind | "image" | "tts" | "embedding"}`;

export type Reasoning = "none" | "low" | "medium" | "high";

export type ProviderConfig =
  | { type: "openai-compatible"; baseUrl: string; apiKeyEnv: string }
  | { type: "anthropic"; baseUrl?: string; apiKeyEnv: string };

export type ModelConfig = {
  id: string;
  label: string;
  provider: string;
  model: string;
  vision: boolean;
  tools: boolean;
  providerOrder?: string[];
  reasoning?: Reasoning;
};

export type ServiceModelConfig = {
  provider: string;
  model: string;
  providerOrder?: string[];
  reasoning?: Reasoning;
};

export type EmbeddingModelConfig = {
  provider: string;
  model: string;
};

export type SeedSticker = Pick<
  StickerEntry,
  | "id"
  | "fileId"
  | "fileUniqueId"
  | "emoji"
  | "kind"
  | "description"
  | "status"
  | "source"
>;

export type BotConfig = {
  name: string;
  aliases: string[];
  description: string;
  admins: number[];
  startMessage: string;
  timezoneOffsetHours: number;
  refusalPhrases: string[];
  coreRules: CoreRulesMode;
  coreRulesText: string;
  features: {
    images: boolean;
    voice: boolean;
    unpromptedStickers: boolean;
    mediaIngest: boolean;
    webSearch: boolean;
  };
  memory: { sleepHour: number };
  providers: Record<string, ProviderConfig>;
  models: ModelConfig[];
  defaultModel: string;
  serviceModels: {
    classifier: ServiceModelConfig;
    stickerPicker: ServiceModelConfig;
    vision: ServiceModelConfig;
    mediaVision: ServiceModelConfig;
    memory: ServiceModelConfig;
    embedding: EmbeddingModelConfig;
    // без provider картинки идут через OpenRouter
    image: { model: string; provider?: string; quality?: ImageQuality };
    tts: { model: string; voice: string };
  };
  persona: string;
  decisionSteps: string;
  stickers: SeedSticker[];
  // поля, которые задали файлы: из Telegram их не поменять
  locked: SettingField[];
};
