import { afterAll, expect, test } from "bun:test";
import { setConfig } from "../src/config";
import { clearCatalogCache } from "../src/openrouter-catalog";
import {
  fieldLocked,
  modelSetting,
  parseSetupValue,
  setupGate,
  setupSummary,
  SetupError,
  startSetupInput,
  takeSetupInput,
} from "../src/setup";
import type { MyContext } from "../src/types";
import { restoreEnvAfterAll, testConfig } from "./helpers";

restoreEnvAfterAll(["ADMIN_IDS", "OPENROUTER_API_KEY"]);

const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
});

function mockCatalog(models: object[] | "offline"): void {
  clearCatalogCache();
  globalThis.fetch = (async () => {
    if (models === "offline") {
      throw new Error("offline");
    }
    return Response.json({ data: models });
  }) as unknown as typeof fetch;
}

const catalogModel = (id: string, image: boolean, reasoning = false) => ({
  id,
  name: id,
  architecture: { input_modalities: image ? ["text", "image"] : ["text"] },
  supported_parameters: reasoning ? ["tools", "reasoning"] : ["tools"],
});

test("text fields parse", () => {
  expect(parseSetupValue("aliases", "саша, санёк")).toEqual({
    aliases: ["саша", "санёк"],
  });
  expect(parseSetupValue("aliases", "нет")).toEqual({ aliases: [] });
  expect(parseSetupValue("timezoneOffsetHours", "5.5")).toEqual({
    timezoneOffsetHours: 5.5,
  });
  expect(() => parseSetupValue("timezoneOffsetHours", "abc")).toThrow(
    SetupError,
  );
  expect(() => parseSetupValue("name", "   ")).toThrow(SetupError);
  expect(() => parseSetupValue("persona", "x".repeat(32 * 1024 + 1))).toThrow(
    SetupError,
  );
});

test("persona from a windows file is cleaned", () => {
  expect(parseSetupValue("persona", "\uFEFFстрока 1\r\nстрока 2\r\n")).toEqual({
    persona: "строка 1\nстрока 2",
  });
});

test("default model comes from the catalog", async () => {
  mockCatalog([catalogModel("x/m", true), catalogModel("x/text-only", false)]);
  const patch = await modelSetting("defaultModel", "x/m", testConfig(), {});
  expect(patch.defaultModel).toBe("x/m");
  expect(patch.models?.[0]).toMatchObject({
    id: "x/m",
    provider: "openrouter",
    vision: true,
    tools: true,
  });
});

test("a model already in the list is reused", async () => {
  mockCatalog([catalogModel("google/gemini-3.1-flash-lite", true)]);
  expect(
    await modelSetting(
      "defaultModel",
      "google/gemini-3.1-flash-lite",
      testConfig(),
      {},
    ),
  ).toEqual({ defaultModel: "gemini-3.1-flash-lite" });
});

test("service models keep low reasoning only when supported", async () => {
  mockCatalog([catalogModel("x/r", false, true), catalogModel("x/n", false)]);
  expect(await modelSetting("classifier", "x/r", testConfig(), {})).toEqual({
    serviceModels: {
      classifier: { provider: "openrouter", model: "x/r", reasoning: "low" },
    },
  });
  expect(await modelSetting("classifier", "x/n", testConfig(), {})).toEqual({
    serviceModels: { classifier: { provider: "openrouter", model: "x/n" } },
  });
});

test("model setting errors", async () => {
  mockCatalog([catalogModel("x/m", true), catalogModel("x/text-only", false)]);
  await expect(
    modelSetting("defaultModel", "не модель", testConfig(), {}),
  ).rejects.toThrow(SetupError);
  await expect(
    modelSetting("vision", "x/text-only", testConfig(), {}),
  ).rejects.toThrow(/картинки/);
  await expect(
    modelSetting("defaultModel", "x/missing", testConfig(), {}),
  ).rejects.toThrow(/x\/missing/);
  await expect(
    modelSetting(
      "defaultModel",
      "x/m",
      testConfig({ locked: ["models", "defaultModel"] }),
      {},
    ),
  ).rejects.toThrow(/конфиге/);
  mockCatalog("offline");
  await expect(
    modelSetting("defaultModel", "x/m", testConfig(), {}),
  ).rejects.toThrow(/каталоге/);
});

test("summary never shows the key", () => {
  delete process.env.OPENROUTER_API_KEY;
  const text = setupSummary(testConfig({ name: "Саша", locked: ["name"] }), {
    openrouterApiKey: "sk-secret",
  });
  expect(text).not.toContain("sk-secret");
  expect(text).toContain("(из конфига)");
  process.env.OPENROUTER_API_KEY = "sk-env";
  expect(setupSummary(testConfig(), {})).toContain("из окружения");
  expect(setupSummary(testConfig(), {})).not.toContain("sk-env");
});

test("setup input only from the admin in private", () => {
  startSetupInput(5, 5, "name");
  expect(takeSetupInput(5, -100, "supergroup")).toBeUndefined();
  expect(takeSetupInput(9, 9, "private")).toBeUndefined();
  expect(takeSetupInput(5, 5, "private")).toBe("name");
  expect(takeSetupInput(5, 5, "private")).toBeUndefined();
});

test("gate keeps an unconfigured bot quiet", async () => {
  const replies: string[] = [];
  const ctx = (fromId: number, text: string, chatType = "private") =>
    ({
      from: { id: fromId },
      chat: { id: fromId, type: chatType },
      msg: { text },
      message: { text },
      reply: async (value: string) => void replies.push(value),
    }) as unknown as MyContext;
  let nexts = 0;
  const next = async () => void nexts++;
  process.env.ADMIN_IDS = "5";
  setConfig(testConfig({ name: "Саша", persona: "" }));
  await setupGate()(ctx(5, "привет"), next);
  expect(replies.at(-1)).toContain("/setup");
  await setupGate()(ctx(9, "привет"), next);
  await setupGate()(ctx(9, "привет", "supergroup"), next);
  expect([replies.length, nexts]).toEqual([1, 0]);
  await setupGate()(ctx(9, "/setup"), next);
  expect(nexts).toBe(1);
});

test("a long persona pasted as text must come as a file", () => {
  const long = "x".repeat(4000);
  expect(() => parseSetupValue("persona", long)).toThrow(/файлом/);
  expect(parseSetupValue("persona", long, { fromFile: true })).toEqual({
    persona: long,
  });
});

test("memory model comes from the catalog", async () => {
  mockCatalog([catalogModel("x/strong", false, true)]);
  expect(await modelSetting("memory", "x/strong", testConfig(), {})).toEqual({
    serviceModels: {
      memory: { provider: "openrouter", model: "x/strong", reasoning: "low" },
    },
  });
  await expect(
    modelSetting("memory", "x/missing", testConfig(), {}),
  ).rejects.toThrow(/x\/missing/);
});

test("embedding model is checked with one embedding call", async () => {
  const probed: string[] = [];
  const works = async (model: { model: string }) =>
    void probed.push(model.model);
  expect(
    await modelSetting("embedding", "x/embed", testConfig(), {}, works),
  ).toEqual({
    serviceModels: { embedding: { provider: "openrouter", model: "x/embed" } },
  });
  expect(probed).toEqual(["x/embed"]);

  const broken = async () => {
    throw new Error("no embeddings");
  };
  await expect(
    modelSetting("embedding", "x/chat", testConfig(), {}, broken),
  ).rejects.toThrow("Эта модель не считает эмбеддинги");
});

test("memory models are locked by the config", () => {
  const config = testConfig({
    locked: ["serviceModels.memory", "serviceModels.embedding"],
  });
  expect(fieldLocked("memory", config)).toBe(true);
  expect(fieldLocked("embedding", config)).toBe(true);
  expect(fieldLocked("memory", testConfig())).toBe(false);
  expect(setupSummary(config, {})).toContain(
    "Эмбеддинги: qwen/qwen3-embedding-8b (из конфига)",
  );
});
