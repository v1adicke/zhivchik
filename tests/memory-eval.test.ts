import { afterEach, beforeEach, expect, test } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import { setConfig } from "../src/config";
import {
  generateEvalSet,
  noiseSamples,
  recallProbes,
  runEval,
} from "../src/memory/eval";
import {
  closeMemoryDb,
  hideMessages,
  openMemoryDb,
  rememberMessage,
  writeSleep,
} from "../src/memory";
import { testConfig } from "./helpers";
import {
  BOT_ID,
  fakeEmbed,
  meta,
  msg,
  promptText,
  seedChat,
  writeWithEpisodes,
} from "./memory-helpers";

beforeEach(() => {
  openMemoryDb(":memory:");
  setConfig(testConfig({ timezoneOffsetHours: 3, name: "Бублик" }));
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

// 10 ноября по местному времени
const NOV_10 = Date.parse("2026-11-10T09:00:00Z") / 1000;

/** День переписки: одно сообщение бота, ответ ему, обращение по имени и обычные реплики. */
function seedDay(): void {
  const lines: [number, string, number?][] = [
    [7, "кто поедет на байдарках в субботу"],
    [8, "я опять застрял в пробке на мосту"],
    [9, "на работе завал, вечером созвонимся"],
    [7, "ага"],
    [8, "Бублик, нарисуй кота в шляпе"],
    [9, "а палатку кто-нибудь брал с собой", 1],
    [7, "в магазине кончился хлеб и молоко"],
    [8, "смотрел вчера новый сериал про космос"],
  ];
  rememberMessage(
    1,
    msg({
      id: 1,
      fromId: BOT_ID,
      from: "Бублик",
      isBot: true,
      isFromMe: true,
      text: "скоро лето, пора собираться в поход",
      date: NOV_10,
    }),
  );
  lines.forEach(([fromId, text, replyTo], index) =>
    rememberMessage(
      1,
      msg({
        id: index + 2,
        fromId,
        from: `участник ${fromId}`,
        text,
        replyToMessageId: replyTo,
        date: NOV_10 + (index + 1) * 60,
      }),
    ),
  );
}

const noiseOnly = { channels: { fts: true, vector: false }, botId: BOT_ID };

test("noise counts only items from earlier days", async () => {
  seedDay();
  writeSleep(
    1,
    writeWithEpisodes([
      { date: "2026-11-10", tags: ["байдарка"], text: "собирались на сплав" },
      { date: "2026-11-10", tags: ["палатка"], text: "искали палатку" },
    ]),
    meta(),
  );
  const sameDay = await runEval("1", [], noiseOnly);
  expect(sameDay.noise).toBe(0);
  expect(sameDay.noiseToBot).toBe(0);

  writeSleep(
    1,
    writeWithEpisodes([
      { date: "2026-10-01", tags: ["палатка"], text: "забыли палатку" },
      // запись из будущего тогда еще не существовала
      { date: "2026-11-20", tags: ["байдарка"], text: "снова на сплав" },
    ]),
    meta(),
  );
  const otherDay = await runEval("1", [], noiseOnly);
  // семь длинных сообщений не от бота, к боту два: ответ ему и обращение по имени
  expect(otherDay.noise).toBeCloseTo(1 / 7);
  expect(otherDay.noiseToBot).toBe(1 / 2);
});

test("noise samples are the same for a seed", () => {
  seedDay();
  const ids = (seed: number) => {
    const { all, toBot } = noiseSamples("1", { count: 3, seed, botId: BOT_ID });
    return { all: all.map((s) => s.id), toBot: toBot.map((s) => s.id) };
  };
  expect(ids(1)).toEqual(ids(1));
  expect(ids(1).all).not.toEqual(ids(2).all);
  expect(ids(1).all).toHaveLength(3);
  expect(ids(1).toBot.sort()).toEqual([6, 7]);

  const every = noiseSamples("1", { count: 100, seed: 1, botId: BOT_ID });
  expect(every.all.map((s) => s.id).sort()).toEqual([2, 3, 4, 6, 7, 8, 9]);
  expect(every.all.find((s) => s.id === 7)?.parent).toBe(
    "скоро лето, пора собираться в поход",
  );
});

test("the recall probe asks for the rarest one-word tag", async () => {
  seedChat(1, 30);
  const { episodeIds } = writeSleep(
    1,
    writeWithEpisodes([
      { tags: ["реплика", "пельмени", "привет как дела"], text: "лепили" },
      {
        tags: ["привет как дела"],
        text: "здоровались",
        firstMessageId: 11,
        lastMessageId: 20,
      },
      {
        tags: ["ссора"],
        text: "поссорились",
        sensitive: true,
        firstMessageId: 21,
        lastMessageId: 30,
      },
    ]),
    meta(),
  );
  const probes = recallProbes("1", { count: 10, seed: 1 });
  expect(probes).toEqual([
    { episodeId: episodeIds[0]!, text: "помнишь пельмени?" },
  ]);
  expect(recallProbes("1", { count: 10, seed: 2 })).toEqual(probes);
  const result = await runEval("1", [], {
    channels: { fts: true, vector: false },
  });
  expect(result.recallProbe).toBe(1);
});
