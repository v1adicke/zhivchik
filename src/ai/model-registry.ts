import type { LanguageModel } from "ai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { getConfig } from "../config";
import type { ModelConfig, ServiceModelConfig } from "../config/types";

type ServiceModelKind =
  | "classifier"
  | "stickerPicker"
  | "vision"
  | "mediaVision";

// ключ OpenRouter провайдер берёт из OPENROUTER_API_KEY в момент запроса
const openrouter = createOpenRouter();
const compatible = new Map<string, ReturnType<typeof createOpenAICompatible>>();

function openRouterExtraBody(
  model: ServiceModelConfig,
): Record<string, unknown> {
  const provider: Record<string, unknown> = {};
  if (model.providerOrder) {
    provider.order = model.providerOrder;
    provider.allow_fallbacks = false;
  }
  // без require_parameters запрос мог уехать к провайдеру, который молча
  // выкидывает reasoning и structured outputs
  if (model.reasoning) {
    provider.require_parameters = true;
  }
  return {
    ...(Object.keys(provider).length > 0 ? { provider } : {}),
    ...(model.reasoning ? { reasoning: { effort: model.reasoning } } : {}),
  };
}

function resolveModel(model: ServiceModelConfig): LanguageModel {
  if (model.provider === "openrouter") {
    return openrouter.chat(model.model, {
      extraBody: openRouterExtraBody(model),
    });
  }

  const provider = getConfig().providers[model.provider];
  if (!provider) {
    throw new Error(`unknown provider "${model.provider}"`);
  }
  let client = compatible.get(model.provider);
  if (!client) {
    client = createOpenAICompatible({
      name: model.provider,
      baseURL: provider.baseUrl,
      apiKey: process.env[provider.apiKeyEnv],
    });
    compatible.set(model.provider, client);
  }
  return client.chatModel(model.model);
}

function findModel(value: unknown): ModelConfig | undefined {
  return getConfig().models.find((model) => model.id === value);
}

export function getChatModels(): ModelConfig[] {
  return getConfig().models;
}

export function getChatModelId(value: unknown): string {
  return findModel(value)?.id ?? getConfig().defaultModel;
}

export function getChatModelLabel(value: unknown): string {
  const id = getChatModelId(value);
  return findModel(id)?.label ?? id;
}

export function supportsVision(value: unknown): boolean {
  return findModel(getChatModelId(value))?.vision ?? false;
}

/** Умеет ли модель вызывать тулы. Без этого промпт про них молчит. */
export function supportsTools(value: unknown): boolean {
  return findModel(getChatModelId(value))?.tools ?? false;
}

export function getChatModel(value: unknown): LanguageModel {
  const model = findModel(getChatModelId(value));
  if (!model) {
    throw new Error(`model "${String(value)}" is not configured`);
  }
  return resolveModel(model);
}

export function getServiceModel(kind: ServiceModelKind): LanguageModel {
  return resolveModel(getConfig().serviceModels[kind]);
}

export function getImageModelId(): string {
  return getConfig().serviceModels.image.model;
}

export function getTtsSettings(): { model: string; voice: string } {
  return { ...getConfig().serviceModels.tts };
}
