import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  checkProviderKeys,
  describeConfig,
  getConfig,
  initConfig,
} from "../src/config";
import { defaultConfig } from "../src/config/defaults";
import { loadConfig } from "../src/config/load";
import { restoreEnvAfterAll, writeConfigDir } from "./helpers";

restoreEnvAfterAll([
  "TEST_Y_KEY",
  "TEST_MISSING_KEY",
  "TEST_IMAGES_KEY",
  "TEST_CLAUDE_KEY",
]);

test("no config dir gives defaults", async () => {
  const config = await loadConfig("/nonexistent/zhivchik-config");
  expect(config.defaultModel).toBe("gemini-3.1-flash-lite");
  expect(config.features).toEqual({
    images: true,
    voice: true,
    unpromptedStickers: true,
    mediaIngest: false,
    webSearch: false,
  });
});

test("snake_case keys map to camelCase", async () => {
  const dir = await writeConfigDir({
    "bot.yaml": "name: Саша\nstart_message: Йо\ntimezone_offset_hours: -5\n",
  });
  const config = await loadConfig(dir);
  expect([
    config.name,
    config.startMessage,
    config.timezoneOffsetHours,
  ]).toEqual(["Саша", "Йо", -5]);
});

test("unknown key names the file and the key", async () => {
  const dir = await writeConfigDir({ "bot.yaml": "colour: red\n" });
  await expect(loadConfig(dir)).rejects.toThrow(/bot\.yaml.*colour/);
});

test("persona.md loses BOM and CRLF", async () => {
  const dir = await writeConfigDir({
    "persona.md": "\uFEFFстрока 1\r\nстрока 2\r\n",
  });
  expect((await loadConfig(dir)).persona).toBe("строка 1\nстрока 2");
});

test("core_rules file needs core.md", async () => {
  const dir = await writeConfigDir({ "bot.yaml": "core_rules: file\n" });
  await expect(loadConfig(dir)).rejects.toThrow(/core\.md/);
});

test("core_rules file reads core.md", async () => {
  const dir = await writeConfigDir({
    "bot.yaml": "core_rules: file\n",
    "core.md": "СВОИ ПРАВИЛА\n",
  });
  expect((await loadConfig(dir)).coreRulesText).toBe("СВОИ ПРАВИЛА");
});

test("models replace defaults and default_model must exist", async () => {
  const dir = await writeConfigDir({
    "bot.yaml":
      "models:\n  - { id: a, label: A, provider: openrouter, model: x/a, vision: false, tools: true }\ndefault_model: b\n",
  });
  await expect(loadConfig(dir)).rejects.toThrow(/default_model/);
});

test("models replace defaults", async () => {
  const dir = await writeConfigDir({
    "bot.yaml":
      "models:\n  - { id: a, label: A, provider: openrouter, model: x/a, vision: false, tools: true, provider_order: [p] }\ndefault_model: a\n",
  });
  const config = await loadConfig(dir);
  expect(config.models).toEqual([
    {
      id: "a",
      label: "A",
      provider: "openrouter",
      model: "x/a",
      vision: false,
      tools: true,
      providerOrder: ["p"],
    },
  ]);
  expect(config.defaultModel).toBe("a");
});

test("provider_order only on openrouter", async () => {
  process.env.TEST_Y_KEY = "x";
  const dir = await writeConfigDir({
    "bot.yaml":
      "providers:\n  y: { type: openai-compatible, base_url: https://example.test/v1, api_key_env: TEST_Y_KEY }\nmodels:\n  - { id: a, label: A, provider: y, model: m, vision: false, tools: false, provider_order: [p] }\ndefault_model: a\n",
  });
  await expect(loadConfig(dir)).rejects.toThrow(/provider_order/);
});

test("model provider must be declared", async () => {
  const dir = await writeConfigDir({
    "bot.yaml":
      "models:\n  - { id: a, label: A, provider: nope, model: m, vision: false, tools: true }\ndefault_model: a\n",
  });
  await expect(loadConfig(dir)).rejects.toThrow(/nope/);
});

test("service models merge with defaults", async () => {
  const dir = await writeConfigDir({
    "bot.yaml":
      "service_models:\n  media_vision: { provider: openrouter, model: x-ai/grok-4.3 }\n",
  });
  const config = await loadConfig(dir);
  expect(config.serviceModels.mediaVision.model).toBe("x-ai/grok-4.3");
  expect(config.serviceModels.classifier).toEqual({
    provider: "openrouter",
    model: "openai/gpt-oss-120b",
    reasoning: "low",
  });
});

test("reasoning works with openrouter and anthropic only", async () => {
  const load = async (type: string) =>
    loadConfig(
      await writeConfigDir({
        "bot.yaml": `providers:\n  own: { type: ${type}, base_url: https://example.test/v1, api_key_env: TEST_Y_KEY }\nservice_models:\n  media_vision: { provider: own, model: m, reasoning: none }\n`,
      }),
    );
  expect((await load("anthropic")).serviceModels.mediaVision.reasoning).toBe(
    "none",
  );
  await expect(load("openai-compatible")).rejects.toThrow(/reasoning/);
});

test("seed stickers get ready and seed", async () => {
  const dir = await writeConfigDir({
    "stickers.json":
      '[{"id":"cat","fileId":"F","kind":"static","description":"кот"}]',
  });
  expect((await loadConfig(dir)).stickers[0]).toMatchObject({
    id: "cat",
    status: "ready",
    source: "seed",
  });
});

test("startup summary says where the config came from", async () => {
  const missing = await describeConfig(
    "/nonexistent/zhivchik-config",
    defaultConfig(),
    true,
  );
  expect(missing).toContain("конфига нет");
  const dir = await writeConfigDir({
    "bot.yaml": "name: Саша\n",
    "persona.md": "ЛОР",
  });
  const summary = await describeConfig(dir, await loadConfig(dir), true);
  expect(summary).toContain("bot.yaml, persona.md");
  expect(summary).toContain("имя «Саша»");
  expect(summary).toContain("модель gemini-3.1-flash-lite");
});

test("root-level error has no empty path", async () => {
  const dir = await writeConfigDir({ "bot.yaml": "colour: red\n" });
  const error = await loadConfig(dir).catch((e: Error) => e);
  expect(String(error)).toContain("colour");
  expect(String(error)).not.toContain(": :");
});

test("own messages are in Russian", async () => {
  const dir = await writeConfigDir({
    "bot.yaml":
      "models:\n  - { id: a, label: A, provider: openrouter, model: x/a }\ndefault_model: b\n",
  });
  await expect(loadConfig(dir)).rejects.toThrow(/нет среди models/);
});

test("openrouter cannot be declared as a provider", async () => {
  const dir = await writeConfigDir({
    "bot.yaml":
      "providers:\n  openrouter: { type: openai-compatible, base_url: https://x.test/v1, api_key_env: K }\n",
  });
  await expect(loadConfig(dir)).rejects.toThrow(/openrouter встроен/);
});

test("blank name and aliases are rejected", async () => {
  for (const yaml of ['name: "  "\n', 'aliases: ["  "]\n']) {
    await expect(
      loadConfig(await writeConfigDir({ "bot.yaml": yaml })),
    ).rejects.toThrow(/bot\.yaml/);
  }
});

test("timezone in quarter hours", async () => {
  const ok = await writeConfigDir({
    "bot.yaml": "timezone_offset_hours: 5.5\n",
  });
  expect((await loadConfig(ok)).timezoneOffsetHours).toBe(5.5);
  const bad = await writeConfigDir({
    "bot.yaml": "timezone_offset_hours: 5.3\n",
  });
  await expect(loadConfig(bad)).rejects.toThrow(/timezone_offset_hours/);
});

test("startup summary warns about a missing openrouter key", async () => {
  const dir = await writeConfigDir({ "bot.yaml": "name: Саша\n" });
  const config = await loadConfig(dir);
  expect(await describeConfig(dir, config, false)).toContain(
    "ключ OpenRouter не задан",
  );
  expect(await describeConfig(dir, config, true)).not.toContain(
    "ключ OpenRouter",
  );
});

const ownImageProvider = `providers:
  openai_images:
    type: openai-compatible
    base_url: https://api.openai.com/v1
    api_key_env: TEST_IMAGES_KEY
service_models:
  image: { provider: openai_images, model: gpt-image-2.6-flare, quality: medium }
`;

test("image can go through an own provider", async () => {
  const dir = await writeConfigDir({ "bot.yaml": ownImageProvider });
  expect((await loadConfig(dir)).serviceModels.image).toEqual({
    provider: "openai_images",
    model: "gpt-image-2.6-flare",
    quality: "medium",
  });
});

test("an old image config still loads", async () => {
  const dir = await writeConfigDir({
    "bot.yaml": "service_models:\n  image: { model: x/y }\n",
  });
  expect((await loadConfig(dir)).serviceModels.image).toEqual({ model: "x/y" });
});

test("image provider must be declared", async () => {
  const dir = await writeConfigDir({
    "bot.yaml": "service_models:\n  image: { provider: nope, model: x/y }\n",
  });
  await expect(loadConfig(dir)).rejects.toThrow(
    /service_models\.image\.provider.*nope/,
  );
});

test("image quality needs an own provider", async () => {
  const dir = await writeConfigDir({
    "bot.yaml": "service_models:\n  image: { model: x/y, quality: high }\n",
  });
  await expect(loadConfig(dir)).rejects.toThrow(
    /service_models\.image\.quality/,
  );
});

test("the image provider key is checked at start", async () => {
  delete process.env.TEST_IMAGES_KEY;
  const dir = await writeConfigDir({ "bot.yaml": ownImageProvider });
  const config = await loadConfig(dir);
  expect(() => checkProviderKeys(config)).toThrow(/TEST_IMAGES_KEY/);
});

test("anthropic provider loads and needs its key", async () => {
  const dir = await writeConfigDir({
    "bot.yaml": `providers:\n  claude:\n    type: anthropic\n    api_key_env: TEST_CLAUDE_KEY\nservice_models:\n  memory:\n    provider: claude\n    model: claude-opus-5-5\n`,
  });
  delete process.env.TEST_CLAUDE_KEY;
  await expect(initConfig(dir, join(dir, "s.json"))).rejects.toThrow(
    /TEST_CLAUDE_KEY/,
  );
  process.env.TEST_CLAUDE_KEY = "k";
  await initConfig(dir, join(dir, "s.json"));
  expect(getConfig().providers.claude).toEqual({
    type: "anthropic",
    apiKeyEnv: "TEST_CLAUDE_KEY",
  });
  expect(getConfig().serviceModels.memory).toEqual({
    provider: "claude",
    model: "claude-opus-5-5",
  });
});

test("memory defaults", () => {
  const config = defaultConfig();
  expect(config.serviceModels.memory).toEqual({
    provider: "openrouter",
    model: "google/gemini-3.1-flash-lite",
  });
  expect(config.serviceModels.embedding).toEqual({
    provider: "openrouter",
    model: "qwen/qwen3-embedding-8b",
  });
  expect(config.memory.sleepHour).toBe(4);
});

test("memory.sleep_hour must be 0..23", async () => {
  const dir = await writeConfigDir({
    "bot.yaml": "memory:\n  sleep_hour: 24\n",
  });
  await expect(loadConfig(dir)).rejects.toThrow(/memory\.sleep_hour/);
});

test("embedding provider can not be anthropic", async () => {
  // у Anthropic нет API эмбеддингов
  const dir = await writeConfigDir({
    "bot.yaml": `providers:\n  claude:\n    type: anthropic\n    api_key_env: TEST_CLAUDE_KEY\nservice_models:\n  embedding:\n    provider: claude\n    model: x\n`,
  });
  await expect(loadConfig(dir)).rejects.toThrow(
    /service_models\.embedding\.provider/,
  );
});

test("image provider can not be anthropic", async () => {
  const dir = await writeConfigDir({
    "bot.yaml": `providers:\n  claude:\n    type: anthropic\n    api_key_env: TEST_CLAUDE_KEY\nservice_models:\n  image:\n    provider: claude\n    model: x\n`,
  });
  await expect(loadConfig(dir)).rejects.toThrow(
    /service_models\.image\.provider: картинки умеют только openai-compatible/,
  );
});
