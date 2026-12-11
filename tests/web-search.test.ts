import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Api } from "grammy";
import { join } from "node:path";
import { askChatStream } from "../src/ai/chat";
import { WEB_SEARCH_RULES } from "../src/ai/prompts";
import { initConfig, setConfig } from "../src/config";
import { loadConfig } from "../src/config/load";
import type { BotConfig, ModelConfig } from "../src/config/types";
import { restoreEnvAfterAll, testConfig, writeConfigDir } from "./helpers";

restoreEnvAfterAll(["OPENROUTER_API_KEY", "TEST_Y_KEY"]);

const realFetch = globalThis.fetch;
let bodies: Array<Record<string, unknown>> = [];

beforeEach(async () => {
  const dir = await writeConfigDir({});
  await initConfig(dir, join(dir, "settings.json"));
  process.env.OPENROUTER_API_KEY = "or-test";
  process.env.TEST_Y_KEY = "y-test";
  bodies = [];
  globalThis.fetch = (async (_: unknown, init: RequestInit = {}) => {
    bodies.push(JSON.parse(String(init.body)));
    const data = {
      id: "gen",
      model: "test",
      choices: [{ index: 0, delta: { content: "ок" }, finish_reason: "stop" }],
    };
    return new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function withSearch(overrides: Partial<BotConfig> = {}): BotConfig {
  const config = testConfig(overrides);
  return { ...config, features: { ...config.features, webSearch: true } };
}

async function ask(unprompted = false): Promise<void> {
  for await (const _ of askChatStream({
    userName: "Аня",
    userMessage: "что нового?",
    unprompted,
    telegramToolContext: {
      api: { sendChatAction: async () => true } as unknown as Api,
      chatId: 1,
      messageId: 1,
      fromId: 1,
      outbox: {},
    },
  })) {
    // ответ не важен, смотрим только на запрос
  }
}

function sentTools(): Array<{ type: string }> {
  return (bodies[0]!.tools as Array<{ type: string }> | undefined) ?? [];
}

function systemPrompt(): string {
  const messages = bodies[0]!.messages as Array<{ content: unknown }>;
  const content = messages[0]!.content;
  return typeof content === "string"
    ? content
    : (content as Array<{ text?: string }>).map((part) => part.text).join("");
}

const openaiModel: ModelConfig = {
  id: "y",
  label: "Y",
  provider: "y",
  model: "y-model",
  vision: false,
  tools: true,
};

test("web search goes to openrouter along with the chat tools", async () => {
  setConfig(withSearch());
  await ask();
  expect(sentTools()).toContainEqual({ type: "openrouter:web_search" });
  expect(sentTools().some((tool) => tool.type === "function")).toBe(true);
  expect(systemPrompt()).toContain(WEB_SEARCH_RULES);
});

test("no web search when the feature is off", async () => {
  setConfig(testConfig());
  await ask();
  expect(sentTools()).not.toContainEqual({ type: "openrouter:web_search" });
  expect(systemPrompt()).not.toContain(WEB_SEARCH_RULES);
});

test("no web search for models outside openrouter", async () => {
  setConfig(
    withSearch({
      models: [openaiModel],
      defaultModel: "y",
      providers: {
        y: {
          type: "openai-compatible",
          baseUrl: "https://llm.example.test/v1",
          apiKeyEnv: "TEST_Y_KEY",
        },
      },
    }),
  );
  await ask();
  expect(sentTools()).not.toContainEqual({ type: "openrouter:web_search" });
  expect(systemPrompt()).not.toContain(WEB_SEARCH_RULES);
});

test("no web search for models without tools", async () => {
  const config = testConfig();
  setConfig(
    withSearch({
      models: config.models.map((model) => ({ ...model, tools: false })),
    }),
  );
  await ask();
  expect(sentTools()).not.toContainEqual({ type: "openrouter:web_search" });
  expect(systemPrompt()).not.toContain(WEB_SEARCH_RULES);
});

test("no web search for unprompted stickers", async () => {
  setConfig(withSearch());
  await ask(true);
  expect(sentTools()).not.toContainEqual({ type: "openrouter:web_search" });
  expect(systemPrompt()).not.toContain(WEB_SEARCH_RULES);
});

test("web_search in bot.yaml turns the feature on", async () => {
  const dir = await writeConfigDir({
    "bot.yaml": "features:\n  web_search: true\n",
  });
  const config = await loadConfig(dir);
  expect(config.features.webSearch).toBe(true);
});
