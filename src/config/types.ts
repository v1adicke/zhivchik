import type { StickerEntry } from "../stickers/library";

export type CoreRulesMode = "default" | "none" | "file";

export type Reasoning = "low" | "medium" | "high";

export type ProviderConfig = {
  type: "openai-compatible";
  baseUrl: string;
  apiKeyEnv: string;
};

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
  };
  providers: Record<string, ProviderConfig>;
  models: ModelConfig[];
  defaultModel: string;
  serviceModels: {
    classifier: ServiceModelConfig;
    stickerPicker: ServiceModelConfig;
    vision: ServiceModelConfig;
    mediaVision: ServiceModelConfig;
    image: { model: string };
    tts: { model: string; voice: string };
  };
  persona: string;
  decisionSteps: string;
  stickers: SeedSticker[];
};
