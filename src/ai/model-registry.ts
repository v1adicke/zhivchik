import {
  defaultSettingsMiddleware,
  wrapLanguageModel,
  type EmbeddingModel,
  type LanguageModelMiddleware,
  type Tool,
} from "ai";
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

export const MODEL_TIMEOUT_MS = 120_000;
// по этой метке OpenRouter держится одного провайдера, и правила бота,
// одинаковые во всех чатах, читаются у него из кэша
const CHAT_SESSION = "zhivchik-chat";

type Model = Parameters<typeof wrapLanguageModel>[0]["model"];

// Апдейты идут по одному, и зависший запрос держал бы весь чат. Время
// считается на каждый запрос к модели, тулы в него не входят.
const requestTimeout: LanguageModelMiddleware = {
  specificationVersion: "v3",
  transformParams: async ({ params }) => {
    const timeout = AbortSignal.timeout(MODEL_TIMEOUT_MS);
    return {
      ...params,
      abortSignal: params.abortSignal
        ? AbortSignal.any([params.abortSignal, timeout])
        : timeout,
    };
  },
};

function withTimeout(model: Model): Model {
  return wrapLanguageModel({ model, middleware: requestTimeout });
}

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

function resolveModel(model: ServiceModelConfig, session?: string): Model {
  if (model.provider === "openrouter") {
    return openRouterProvider().chat(model.model, {
      extraBody: {
        ...openRouterExtraBody(model),
        ...(session ? { session_id: session } : {}),
      },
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
    return model.reasoning
      ? wrapLanguageModel({
          model: client(model.model),
          middleware: defaultSettingsMiddleware({
            settings: {
              providerOptions: {
                anthropic:
                  model.reasoning === "none"
                    ? { thinking: { type: "disabled" } }
                    : { effort: model.reasoning },
              },
            },
          }),
        })
      : client(model.model);
  }
  return compatibleClient(model.provider, provider).chatModel(model.model);
}

// новые модели OpenAI на max_tokens отвечают ошибкой
function renameOutputLimit({
  max_tokens,
  ...body
}: Record<string, unknown>): Record<string, unknown> {
  return { ...body, max_completion_tokens: max_tokens };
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
      ...(new URL(provider.baseUrl).hostname === "api.openai.com"
        ? { transformRequestBody: renameOutputLimit }
        : {}),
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

/** Поиск в интернете ищет сам OpenRouter, поэтому он есть только у его моделей с тулами. */
export function webSearchEnabled(value: unknown): boolean {
  const model = findModel(getChatModelId(value));
  return (
    getConfig().features.webSearch &&
    model?.provider === "openrouter" &&
    model.tools
  );
}

export function getWebSearchTool(): Tool {
  // у ai своя копия @ai-sdk/provider-utils, поэтому Tool от провайдера
  // OpenRouter для TypeScript другой тип, хотя устроен так же
  return openRouterProvider().tools.webSearch({}) as unknown as Tool;
}

export function getChatModel(value: unknown): Model {
  const model = findModel(getChatModelId(value));
  if (!model) {
    throw new Error(`model "${String(value)}" is not configured`);
  }
  return withTimeout(resolveModel(model, CHAT_SESSION));
}

export function getServiceModel(kind: ServiceKind): Model {
  const model = resolveModel(getConfig().serviceModels[kind]);
  // сон идет в фоне и может думать долго
  return kind === "memory" ? model : withTimeout(model);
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
