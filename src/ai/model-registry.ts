import type { EmbeddingModel, LanguageModel } from "ai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { getConfig, getSettings } from "../config";
import type {
  EmbeddingModelConfig,
  ModelConfig,
  ProviderConfig,
  ServiceKind,
  ServiceModelConfig,
} from "../config/types";
import { openRouterKey } from "../settings";

let openrouter: {
  key: string | undefined;
  provider: ReturnType<typeof createOpenRouter>;
} | null = null;
let openrouterEmbeddings: {
  key: string | undefined;
  client: ReturnType<typeof createOpenAICompatible>;
} | null = null;
const compatible = new Map<string, ReturnType<typeof createOpenAICompatible>>();
const anthropic = new Map<string, ReturnType<typeof createAnthropic>>();

export function getOpenRouterKey(): string | undefined {
  return openRouterKey(getSettings());
}

// ключ может появиться позже, через /setup, поэтому провайдер пересоздаётся
function openRouterProvider(): ReturnType<typeof createOpenRouter> {
  const key = getOpenRouterKey();
  if (!openrouter || openrouter.key !== key) {
    openrouter = { key, provider: createOpenRouter({ apiKey: key }) };
  }
  return openrouter.provider;
}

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
    return openRouterProvider().chat(model.model, {
      extraBody: openRouterExtraBody(model),
    });
  }

  const provider = getConfig().providers[model.provider];
  if (!provider) {
    throw new Error(`unknown provider "${model.provider}"`);
  }
  if (provider.type === "anthropic") {
    let client = anthropic.get(model.provider);
    if (!client) {
      client = createAnthropic({
        apiKey: process.env[provider.apiKeyEnv],
        baseURL: provider.baseUrl,
      });
      anthropic.set(model.provider, client);
    }
    return client(model.model);
  }
  return compatibleClient(model.provider, provider).chatModel(model.model);
}

function compatibleClient(
  name: string,
  provider: Extract<ProviderConfig, { type: "openai-compatible" }>,
): ReturnType<typeof createOpenAICompatible> {
  let client = compatible.get(name);
  if (!client) {
    client = createOpenAICompatible({
      name,
      baseURL: provider.baseUrl,
      apiKey: process.env[provider.apiKeyEnv],
    });
    compatible.set(name, client);
  }
  return client;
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

export function getServiceModel(kind: ServiceKind): LanguageModel {
  return resolveModel(getConfig().serviceModels[kind]);
}

export function getProviderType(
  name: string,
): "openrouter" | ProviderConfig["type"] {
  if (name === "openrouter") {
    return "openrouter";
  }
  const provider = getConfig().providers[name];
  if (!provider) {
    throw new Error(`unknown provider "${name}"`);
  }
  return provider.type;
}

export function getEmbeddingModel(
  override?: EmbeddingModelConfig,
): EmbeddingModel {
  const { provider: name, model } =
    override ?? getConfig().serviceModels.embedding;
  if (name === "openrouter") {
    const key = getOpenRouterKey();
    if (!openrouterEmbeddings || openrouterEmbeddings.key !== key) {
      openrouterEmbeddings = {
        key,
        client: createOpenAICompatible({
          name: "openrouter",
          baseURL: "https://openrouter.ai/api/v1",
          apiKey: key,
        }),
      };
    }
    return openrouterEmbeddings.client.embeddingModel(model);
  }

  const provider = getConfig().providers[name];
  if (provider?.type !== "openai-compatible") {
    throw new Error(`provider "${name}" has no embeddings`);
  }
  return compatibleClient(name, provider).embeddingModel(model);
}

export function getImageModelId(): string {
  return getConfig().serviceModels.image.model;
}

export function getTtsSettings(): { model: string; voice: string } {
  return { ...getConfig().serviceModels.tts };
}
