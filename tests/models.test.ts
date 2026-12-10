import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateText } from "ai";
import { join } from "node:path";
import {
  getChatModel,
  getChatModelId,
  getChatModels,
  getEmbeddingModel,
  getProviderType,
  getImageModelId,
  getServiceModel,
  getTtsSettings,
  supportsTools,
  supportsVision,
} from "../src/ai/model-registry";
import { initConfig, setConfig, updateSettings } from "../src/config";
import type {
  ModelConfig,
  ProviderConfig,
  Reasoning,
} from "../src/config/types";
import { restoreEnvAfterAll, testConfig, writeConfigDir } from "./helpers";

restoreEnvAfterAll(["TEST_Y_KEY", "TEST_CLAUDE_KEY", "OPENROUTER_API_KEY"]);

type Body = {
  model?: string;
  provider?: Record<string, unknown>;
  reasoning?: unknown;
  max_tokens?: number;
  max_completion_tokens?: number;
  thinking?: unknown;
  output_config?: unknown;
  session_id?: string;
};
type Request = {
  url: string;
  headers: Headers;
  body: Body;
  signal?: AbortSignal | null;
};
let last: Request;
const realFetch = globalThis.fetch;

beforeAll(() => {
  process.env.OPENROUTER_API_KEY ??= "test";
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    last = {
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? "{}")),
      signal: init?.signal,
    };
    return Response.json({
      id: "gen",
      object: "chat.completion",
      created: 1,
      model: last.body.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "ok" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

const models: ModelConfig[] = [
  {
    id: "glm",
    label: "GLM",
    provider: "openrouter",
    model: "z-ai/glm-5.2",
    vision: false,
    tools: true,
    providerOrder: ["baidu/fp8"],
  },
  {
    id: "y",
    label: "Y",
    provider: "yandex",
    model: "gpt://folder/model",
    vision: false,
    tools: false,
  },
];
const providers = {
  yandex: {
    type: "openai-compatible" as const,
    baseUrl: "https://llm.example.test/v1",
    apiKeyEnv: "TEST_Y_KEY",
  },
};

test("model list, fallback and flags", () => {
  setConfig(testConfig({ models, providers, defaultModel: "glm" }));
  expect(getChatModels().map((model) => model.id)).toEqual(["glm", "y"]);
  expect(getChatModelId("removed-model")).toBe("glm");
  expect(getChatModelId("y")).toBe("y");
  expect([supportsTools("y"), supportsTools("glm")]).toEqual([false, true]);
  expect(supportsVision("glm")).toBe(false);
});

test("openrouter model sends provider order", async () => {
  setConfig(testConfig({ models, providers, defaultModel: "glm" }));
  await generateText({ model: getChatModel("glm"), prompt: "hi" });
  expect(last.url).toBe("https://openrouter.ai/api/v1/chat/completions");
  expect(last.body.model).toBe("z-ai/glm-5.2");
  expect(last.body.provider).toEqual({
    order: ["baidu/fp8"],
    allow_fallbacks: false,
  });
});

test("chat requests ask openrouter for the same provider every time", async () => {
  setConfig(testConfig({ models, providers, defaultModel: "glm" }));
  await generateText({ model: getChatModel("glm"), prompt: "hi" });
  expect(last.body.session_id).toBe("zhivchik-chat");
  await generateText({ model: getServiceModel("classifier"), prompt: "hi" });
  expect(last.body).not.toHaveProperty("session_id");
});

test("openai-compatible model hits its base url with its key", async () => {
  process.env.TEST_Y_KEY = "secret";
  setConfig(testConfig({ models, providers, defaultModel: "glm" }));
  await generateText({ model: getChatModel("y"), prompt: "hi" });
  expect(last.url).toBe("https://llm.example.test/v1/chat/completions");
  expect(last.headers.get("authorization")).toBe("Bearer secret");
  expect(last.body.model).toBe("gpt://folder/model");
});

test("openai itself gets the output limit under its new name", async () => {
  process.env.TEST_Y_KEY = "secret";
  const ask = async (baseUrl: string) => {
    const y = { type: "openai-compatible", baseUrl, apiKeyEnv: "TEST_Y_KEY" };
    setConfig(
      testConfig({
        models: [{ ...models[1]!, id: baseUrl, provider: baseUrl }],
        providers: { [baseUrl]: y as ProviderConfig },
        defaultModel: baseUrl,
      }),
    );
    await generateText({
      model: getChatModel(baseUrl),
      prompt: "hi",
      maxOutputTokens: 50,
    });
    return [last.body.max_tokens, last.body.max_completion_tokens];
  };
  expect(await ask("https://api.openai.com/v1")).toEqual([undefined, 50]);
  expect(await ask("https://llm.example.test/v1")).toEqual([50, undefined]);
});

test("service model with low reasoning requires parameters", async () => {
  setConfig(testConfig());
  await generateText({ model: getServiceModel("classifier"), prompt: "hi" });
  expect(last.body.model).toBe("openai/gpt-oss-120b");
  expect(last.body.reasoning).toEqual({ effort: "low" });
  expect(last.body.provider?.require_parameters).toBe(true);
});

test("image and tts models come from config", () => {
  setConfig(
    testConfig({
      serviceModels: {
        ...testConfig().serviceModels,
        image: { model: "x/image" },
        tts: { model: "x/tts", voice: "Voice" },
      },
    }),
  );
  expect(getImageModelId()).toBe("x/image");
  expect(getTtsSettings()).toEqual({ model: "x/tts", voice: "Voice" });
});

test("settings key is used when env has none, env wins otherwise", async () => {
  delete process.env.OPENROUTER_API_KEY;
  const dir = await writeConfigDir({});
  await initConfig(dir, join(dir, "settings.json"));
  await updateSettings({ openrouterApiKey: "from-settings" });
  await generateText({
    model: getChatModel("gemini-3.1-flash-lite"),
    prompt: "hi",
  });
  expect(last.headers.get("authorization")).toBe("Bearer from-settings");
  process.env.OPENROUTER_API_KEY = "from-env";
  await generateText({
    model: getChatModel("gemini-3.1-flash-lite"),
    prompt: "hi",
  });
  expect(last.headers.get("authorization")).toBe("Bearer from-env");
});

test("memory model can be anthropic", () => {
  process.env.TEST_CLAUDE_KEY = "k";
  setConfig(
    testConfig({
      providers: {
        claude: { type: "anthropic", apiKeyEnv: "TEST_CLAUDE_KEY" },
      },
      serviceModels: {
        ...testConfig().serviceModels,
        memory: { provider: "claude", model: "claude-opus-5-5" },
      },
    }),
  );
  const model = getServiceModel("memory");
  expect(typeof model === "string" ? model : model.provider).toBe(
    "anthropic.messages",
  );
  expect(typeof model === "string" ? model : model.modelId).toBe(
    "claude-opus-5-5",
  );
});

test("embedding model defaults to openrouter qwen", () => {
  setConfig(testConfig());
  const model = getEmbeddingModel();
  expect(typeof model === "string" ? model : model.modelId).toBe(
    "qwen/qwen3-embedding-8b",
  );
});

test("provider type comes from config, openrouter is built in", () => {
  setConfig(testConfig({ providers }));
  expect(getProviderType("openrouter")).toBe("openrouter");
  expect(getProviderType("yandex")).toBe("openai-compatible");
  expect(() => getProviderType("nope")).toThrow(/unknown provider "nope"/);
});

test("only the memory model may think without a time limit", async () => {
  setConfig(testConfig());
  for (const kind of ["classifier", "stickerPicker", "mediaVision"] as const) {
    await generateText({ model: getServiceModel(kind), prompt: "hi" });
    expect(last.signal).toBeInstanceOf(AbortSignal);
  }
  await generateText({ model: getServiceModel("memory"), prompt: "hi" });
  expect(last.signal).toBeUndefined();
});

test("claude models take the reasoning setting", async () => {
  process.env.TEST_CLAUDE_KEY = "secret";
  const ask = async (reasoning?: Reasoning) => {
    setConfig(
      testConfig({
        providers: {
          claude: { type: "anthropic", apiKeyEnv: "TEST_CLAUDE_KEY" },
        },
        serviceModels: {
          ...testConfig().serviceModels,
          mediaVision: {
            provider: "claude",
            model: "claude-haiku-5-5",
            reasoning,
          },
        },
      }),
    );
    // ответ в формате OpenAI, важен только запрос
    await generateText({
      model: getServiceModel("mediaVision"),
      prompt: "hi",
    }).catch(() => {});
    return last.body;
  };
  expect((await ask("none")).thinking).toEqual({ type: "disabled" });
  expect((await ask("low")).output_config).toEqual({ effort: "low" });
  expect(await ask()).not.toHaveProperty("thinking");
});

test("openrouter can be told not to think", async () => {
  const { serviceModels } = testConfig();
  const classifier = {
    ...serviceModels.classifier,
    reasoning: "none" as const,
  };
  setConfig(testConfig({ serviceModels: { ...serviceModels, classifier } }));
  await generateText({ model: getServiceModel("classifier"), prompt: "hi" });
  expect(last.body.reasoning).toEqual({ effort: "none" });
});
