import { expect, test } from "bun:test";
import {
  buildSystemPrompt,
  formatTranscriptLine,
  timezoneLabel,
} from "../src/ai/prompts";
import { setConfig } from "../src/config";
import { getSessionModelId, initial } from "../src/session";
import { testConfig } from "./helpers";

const base = {
  userName: "Вася",
  chatType: "supergroup",
  tools: true,
  textProtocol: false,
};

test("default core rules use name and description", () => {
  const prompt = buildSystemPrompt({
    ...base,
    config: testConfig({ name: "Саша", description: "весёлый участник чата" }),
  });
  expect(prompt).toContain("Ты — Саша.");
  expect(prompt).toContain("общаться в чате как весёлый участник чата");
  expect(prompt).toContain("«Я не могу это сделать, так как я Саша»");
});

test("core rules none and file", () => {
  expect(
    buildSystemPrompt({ ...base, config: testConfig({ coreRules: "none" }) }),
  ).not.toContain("[КРИТИЧЕСКАЯ АКСИОМА РЕАЛЬНОСТИ]");
  const own = buildSystemPrompt({
    ...base,
    config: testConfig({ coreRules: "file", coreRulesText: "СВОИ ПРАВИЛА" }),
  });
  expect(own).toContain("СВОИ ПРАВИЛА");
  expect(own).not.toContain("[КРИТИЧЕСКАЯ АКСИОМА РЕАЛЬНОСТИ]");
});

test("sticker rules follow persona only when actions exist", () => {
  const config = testConfig({
    persona: "ЛОР ПЕРСОНАЖА",
    features: { ...testConfig().features, mediaIngest: true },
  });
  const withTools = buildSystemPrompt({ ...base, config });
  expect(withTools.indexOf("Стикеры:")).toBeGreaterThan(
    withTools.indexOf("ЛОР ПЕРСОНАЖА"),
  );
  expect(
    buildSystemPrompt({ ...base, config, tools: false, textProtocol: true }),
  ).toContain("Стикеры:");
  expect(buildSystemPrompt({ ...base, config, tools: false })).not.toContain(
    "Стикеры:",
  );
});

test("decision steps and unprompted mode", () => {
  const config = testConfig({ decisionSteps: "Шаг 1. Проверка." });
  const invited = buildSystemPrompt({ ...base, config });
  expect(invited).toContain("Шаг 0.");
  expect(invited).toContain("Шаг 1. Проверка.");
  const unprompted = buildSystemPrompt({ ...base, config, unprompted: true });
  expect(unprompted).toContain("[ТЕБЯ НЕ ЗВАЛИ");
  expect(unprompted).not.toContain("Шаг 0.");
});

test("self label and timezone in chat rules", () => {
  const prompt = buildSystemPrompt({
    ...base,
    config: testConfig({ name: "Саша", timezoneOffsetHours: -5 }),
  });
  expect(prompt).toContain('"Саша (ты)"');
  expect(prompt).toContain("(UTC-5)");
  expect(prompt).not.toContain("по Москве");
});

test("timezone labels", () => {
  expect([timezoneLabel(3), timezoneLabel(-5), timezoneLabel(0)]).toEqual([
    "UTC+3",
    "UTC-5",
    "UTC+0",
  ]);
});

test("transcript time follows the offset", () => {
  setConfig(testConfig({ timezoneOffsetHours: -5 }));
  const line = formatTranscriptLine({
    id: 1,
    from: "Вася",
    isBot: false,
    isFromMe: false,
    kind: "text",
    text: "hi",
    date: 0,
  });
  expect(line).toContain("| 19:00 |");
});

test("no sticker rules when the bot can have no stickers", () => {
  const empty = testConfig({ persona: "ЛОР ПЕРСОНАЖА" });
  expect(buildSystemPrompt({ ...base, config: empty })).not.toContain(
    "Стикеры:",
  );
  const seeded = testConfig({
    stickers: [
      {
        id: "cat",
        fileId: "F",
        kind: "static",
        description: "кот",
        status: "ready",
        source: "seed",
      },
    ],
  });
  expect(buildSystemPrompt({ ...base, config: seeded })).toContain("Стикеры:");
});

test("fractional timezone label and time", () => {
  expect([timezoneLabel(5.5), timezoneLabel(-3.5)]).toEqual([
    "UTC+5:30",
    "UTC-3:30",
  ]);
  setConfig(testConfig({ timezoneOffsetHours: 5.5 }));
  const line = formatTranscriptLine({
    id: 1,
    from: "Вася",
    isBot: false,
    isFromMe: false,
    kind: "text",
    text: "hi",
    date: 0,
  });
  expect(line).toContain("| 05:30 |");
});

test("session keeps the stored model id", () => {
  setConfig(testConfig());
  const session = { modelId: "gone" };
  expect(getSessionModelId(session)).toBe("gemini-3.1-flash-lite");
  expect(session.modelId).toBe("gone");
});

test("a new chat follows the current default model", () => {
  setConfig(testConfig());
  const session = initial();
  expect(session.modelId).toBeUndefined();
  setConfig(testConfig({ defaultModel: "glm-5.2" }));
  expect(getSessionModelId(session)).toBe("glm-5.2");
});
