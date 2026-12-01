import { afterEach, beforeEach, expect, test } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import { setConfig } from "../src/config";
import { generateEvalSet, runEval } from "../src/memory/eval";
import {
  closeMemoryDb,
  hideMessages,
  openMemoryDb,
  writeSleep,
} from "../src/memory";
import { testConfig } from "./helpers";
import {
  fakeEmbed,
  meta,
  promptText,
  seedChat,
  writeWithEpisodes,
} from "./memory-helpers";

beforeEach(() => {
  openMemoryDb(":memory:");
  setConfig(testConfig({ timezoneOffsetHours: 3 }));
});

afterEach(() => closeMemoryDb());

function seedEpisodes(): void {
  seedChat(1, 30);
  writeSleep(
    1,
    writeWithEpisodes([
      {
        tags: ["пельмени"],
        text: "лепили пельмени",
        firstMessageId: 10,
        lastMessageId: 20,
      },
    ]),
    meta({ toMessageId: 30 }),
  );
}

function mockQuestions(perWindow = 2): MockLanguageModelV3 {
  const model: MockLanguageModelV3 = new MockLanguageModelV3({
    doGenerate: async () => {
      const prompt = promptText(model, model.doGenerateCalls.length - 1);
      const ids = [...prompt.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1]));
      const questions = Array.from({ length: perWindow }, (_, i) => ({
        question: `вопрос ${i}`,
        kind: "what",
        messageIds: [ids[i]!],
      }));
      return {
        content: [{ type: "text", text: JSON.stringify({ questions }) }],
        finishReason: { unified: "stop", raw: "end_turn" },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 10, text: 10, reasoning: 0 },
        },
        warnings: [],
      };
    },
  });
  return model;
}

test("hit at 3 and abstention on a tiny set", async () => {
  seedEpisodes();
  const result = await runEval(
    "1",
    [
      { question: "кто заказывал пельмени", kind: "who", goldMessageIds: [15] },
      { question: "когда ездили в норвегию", kind: "none", goldMessageIds: [] },
    ],
    { channels: { fts: true, vector: false } },
  );
  expect(result.hitAt3).toBe(1);
  expect(result.abstention).toBe(1);
  expect(result.p95ms).toBeGreaterThanOrEqual(result.p50ms);
});

test("a gold message outside every recalled episode is a miss", async () => {
  seedEpisodes();
  const result = await runEval(
    "1",
    [{ question: "кто заказывал пельмени", kind: "who", goldMessageIds: [25] }],
    { channels: { fts: true, vector: true }, embed: fakeEmbed },
  );
  expect(result.hitAt3).toBe(0);
});

test("a none question that gets an item counts against abstention", async () => {
  seedEpisodes();
  const result = await runEval(
    "1",
    [{ question: "пельмени", kind: "none", goldMessageIds: [] }],
    { channels: { fts: true, vector: false } },
  );
  expect(result.abstention).toBe(0);
});

test("generate writes questions with gold ids from the archive", async () => {
  seedChat(1, 200);
  const questions = await generateEvalSet("1", {
    count: 4,
    model: mockQuestions(),
  });
  expect(questions.length).toBeGreaterThanOrEqual(4);
  expect(questions.some((q) => q.kind === "none")).toBe(true);
  expect(
    questions
      .filter((q) => q.kind !== "none")
      .every((q) => q.goldMessageIds.length > 0),
  ).toBe(true);
});

test("generate never shows hidden messages to the model", async () => {
  seedChat(1, 120);
  hideMessages(
    1,
    Array.from({ length: 60 }, (_, i) => i + 1),
  );
  const model = mockQuestions();
  await generateEvalSet("1", { count: 4, model });
  for (let i = 0; i < model.doGenerateCalls.length; i++) {
    const ids = [...promptText(model, i).matchAll(/^#(\d+) /gm)].map((m) =>
      Number(m[1]),
    );
    expect(ids.every((id) => id > 60)).toBe(true);
  }
});
