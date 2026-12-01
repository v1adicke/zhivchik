import { expect, test } from "bun:test";
import { chmod, stat } from "node:fs/promises";
import { join } from "node:path";
import { getConfig, initConfig, updateSettings } from "../src/config";
import { loadConfig } from "../src/config/load";
import type { ModelConfig } from "../src/config/types";
import {
  applySettings,
  isConfigured,
  loadSettings,
  saveSettings,
} from "../src/settings";
import { restoreEnvAfterAll, testConfig, writeConfigDir } from "./helpers";

restoreEnvAfterAll(["OPENROUTER_API_KEY", "TEST_MISSING_KEY"]);

test("loader marks what files set", async () => {
  const dir = await writeConfigDir({
    "bot.yaml": "name: Саша\nservice_models:\n  media_vision: { model: x/v }\n",
    "persona.md": "ЛОР",
  });
  const { locked } = await loadConfig(dir);
  expect(locked).toEqual(
    expect.arrayContaining(["name", "persona", "serviceModels.mediaVision"]),
  );
  expect(locked).not.toContain("aliases");
});

test("models in files lock the default model too", async () => {
  const dir = await writeConfigDir({
    "bot.yaml":
      "models:\n  - { id: a, label: A, provider: openrouter, model: x/a }\n",
  });
  expect((await loadConfig(dir)).locked).toEqual(
    expect.arrayContaining(["models", "defaultModel"]),
  );
});

test("settings fill only unlocked fields", () => {
  const config = testConfig({ name: "Саша", locked: ["name"] });
  const result = applySettings(config, {
    name: "Петя",
    aliases: ["петька"],
    features: { voice: false },
  });
  expect(result.name).toBe("Саша");
  expect(result.aliases).toEqual(["петька"]);
  expect(result.features).toEqual({ ...config.features, voice: false });
});

const extra: ModelConfig = {
  id: "x/m",
  label: "M",
  provider: "openrouter",
  model: "x/m",
  vision: true,
  tools: true,
};

test("added models join the list unless files own it", () => {
  const open = applySettings(testConfig(), {
    models: [extra],
    defaultModel: "x/m",
  });
  expect(open.models.map((model) => model.id)).toContain("x/m");
  expect(open.defaultModel).toBe("x/m");
  const owned = applySettings(
    testConfig({ locked: ["models", "defaultModel"] }),
    { models: [extra], defaultModel: "x/m" },
  );
  expect(owned.models.map((model) => model.id)).not.toContain("x/m");
  expect(owned.defaultModel).toBe("gemini-3.1-flash-lite");
});

test("unknown default model from settings is ignored", () => {
  expect(
    applySettings(testConfig(), { defaultModel: "gone/model" }).defaultModel,
  ).toBe("gemini-3.1-flash-lite");
});

test("settings file round trip is private", async () => {
  const path = join(await writeConfigDir({}), "settings.json");
  await saveSettings(path, { name: "Петя", openrouterApiKey: "k" });
  expect(await loadSettings(path)).toEqual({
    name: "Петя",
    openrouterApiKey: "k",
  });
  expect((await stat(path)).mode & 0o777).toBe(0o600);
});

test("missing settings file is empty, broken one names itself", async () => {
  const dir = await writeConfigDir({ "settings.json": "{oops" });
  expect(await loadSettings(join(dir, "nope.json"))).toEqual({});
  await expect(loadSettings(join(dir, "settings.json"))).rejects.toThrow(
    /settings\.json/,
  );
});

test("updateSettings rebuilds config and keeps it on a failed write", async () => {
  const dir = await writeConfigDir({});
  await initConfig(dir, join(dir, "settings.json"));
  await updateSettings({ name: "Петя" });
  expect(getConfig().name).toBe("Петя");
  await chmod(dir, 0o555);
  await expect(updateSettings({ name: "Вася" })).rejects.toThrow();
  await chmod(dir, 0o755);
  expect(getConfig().name).toBe("Петя");
});

test("configured needs key, name and persona", () => {
  delete process.env.OPENROUTER_API_KEY;
  const ready = testConfig({ name: "Саша", persona: "ЛОР" });
  expect(isConfigured(ready, {})).toBe(false);
  expect(isConfigured(ready, { openrouterApiKey: "k" })).toBe(true);
  expect(
    isConfigured(testConfig({ name: "Саша" }), { openrouterApiKey: "k" }),
  ).toBe(false);
});

test("provider keys are checked by initConfig, not loadConfig", async () => {
  delete process.env.TEST_MISSING_KEY;
  const dir = await writeConfigDir({
    "bot.yaml":
      "providers:\n  y: { type: openai-compatible, base_url: https://example.test/v1, api_key_env: TEST_MISSING_KEY }\n",
  });
  await expect(loadConfig(dir)).resolves.toBeDefined();
  await expect(initConfig(dir, join(dir, "settings.json"))).rejects.toThrow(
    /TEST_MISSING_KEY/,
  );
});

test("tts model and voice from /setup are kept together", async () => {
  const dir = await writeConfigDir({});
  await initConfig(dir, join(dir, "settings.json"));
  await updateSettings({ serviceModels: { tts: { model: "x/tts" } } });
  await updateSettings({ serviceModels: { tts: { voice: "Kore" } } });
  expect(getConfig().serviceModels.tts).toEqual({
    model: "x/tts",
    voice: "Kore",
  });
});
