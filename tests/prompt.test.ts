import { expect, setSystemTime, spyOn, test } from "bun:test";
import { buildMessages } from "../src/ai/prompt";
import {
  buildSystemPrompt,
  formatTranscriptLine,
  timezoneLabel,
} from "../src/ai/prompts";
import { setConfig } from "../src/config";
import { buildChatContext, type ChatContext } from "../src/context";
import {
  closeMemoryDb,
  digestBlock,
  getMemoryDb,
  openMemoryDb,
  rememberMessage,
  writeSleep,
  type MemoryBlock,
} from "../src/memory";
import { MEMORY_RULES, SLEEP_RULES } from "../src/memory/prompts";
import { buildTextProtocolPrompt } from "../src/tools/text-protocol";
import { getSessionModelId, initial } from "../src/session";
import { testConfig } from "./helpers";
import { meta, msg, sampleWrite, writeWithEpisodes } from "./memory-helpers";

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

function memory(partial: Partial<MemoryBlock> = {}): MemoryBlock {
  return {
    digest: "выжимка чата",
    cards: [{ name: "Федя", lines: ["держит фикус на окне"] }],
    items: [
      {
        ref: "episode:1",
        date: "2026-05-03",
        text: "лепили пельмени",
        reason: "слово «пельмени»",
        quotes: ["Федя: тесто уже готово"],
        triggers: ["пельмени"],
      },
    ],
    today: [msg({ id: 40, text: "шашлык в субботу" })],
    remember: ["Федя: у меня новый номер"],
    forget: [],
    injected: ["episode:1"],
    ...partial,
  };
}

function contents(context?: ChatContext): string[] {
  return buildMessages({
    config: testConfig(),
    userName: "Вася",
    userMessage: "привет",
    context,
    tools: true,
  }).map((message) =>
    typeof message.content === "string" ? message.content : "",
  );
}

function chatContext(partial: Partial<ChatContext> = {}): ChatContext {
  return {
    transcript: [msg({ id: 50, text: "привет" })],
    participants: [],
    totalMessages: 1,
    ...partial,
  };
}

test("the memory block goes before the transcript with the digest first", () => {
  setConfig(testConfig());
  const all = contents(chatContext({ memory: memory() }));
  const memoryAt = all.findIndex((text) => text.includes(MEMORY_RULES));
  const transcriptAt = all.findIndex((text) =>
    text.startsWith("[ТРАНСКРИПТ ЧАТА"),
  );
  expect(memoryAt).toBeGreaterThan(0);
  expect(memoryAt).toBeLessThan(transcriptAt);

  const block = all[memoryAt]!;
  const order = [
    "выжимка чата",
    "Люди в разговоре",
    "держит фикус на окне",
    "Может пригодиться",
    "Федя: тесто уже готово",
    "Раньше сегодня",
    "шашлык в субботу",
    "у меня новый номер",
  ].map((part) => block.indexOf(part));
  expect(order.every((at) => at > -1)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
});

test("no memory, no block, and the old headers are gone", () => {
  setConfig(testConfig());
  const empty = memory({
    digest: undefined,
    cards: [],
    items: [],
    today: [],
    remember: [],
    injected: [],
  });
  for (const context of [chatContext(), chatContext({ memory: empty })]) {
    expect(contents(context).join("\n")).not.toContain(MEMORY_RULES);
  }
  const all = contents(chatContext({ memory: memory() })).join("\n");
  expect(all).not.toContain("[ДОЛГОСРОЧНАЯ ПАМЯТЬ ЧАТА");
  expect(all).not.toContain("[ИЗ АРХИВА ЧАТА");
});

test("the unprompted mode gets the digest only", async () => {
  setConfig(testConfig());
  openMemoryDb(":memory:");
  try {
    rememberMessage(
      1,
      msg({ id: 1, fromId: 7, from: "Федя", text: "опять пельмени" }),
    );
    writeSleep(1, sampleWrite(), meta());
    const ask = {
      chatId: 1,
      targetMessageId: 1,
      query: "пельмени",
      speakerId: 7,
    };

    const unprompted = await buildChatContext({ ...ask, mode: "unprompted" });
    expect(unprompted.memory).toEqual(digestBlock(1));
    const block = contents(unprompted).find((text) =>
      text.includes(MEMORY_RULES),
    )!;
    expect(block).toContain("выжимка");
    expect(block).not.toContain("Люди в разговоре");
    expect(block).not.toContain("Может пригодиться");

    const reply = await buildChatContext({ ...ask, mode: "reply" });
    expect(reply.memory!.cards.map((card) => card.name)).toEqual(["Федя"]);
    expect(reply.memory!.items).toHaveLength(1);
  } finally {
    closeMemoryDb();
  }
});

test("recall hears the message the target replies to", async () => {
  setConfig(testConfig());
  openMemoryDb(":memory:");
  try {
    writeSleep(
      1,
      writeWithEpisodes([{ tags: ["шашлык"], text: "жарили шашлык" }]),
      meta(),
    );
    rememberMessage(1, msg({ id: 1, text: "кто везет шашлык?" }));
    for (let id = 2; id <= 5; id++) {
      rememberMessage(1, msg({ id }));
    }
    rememberMessage(1, msg({ id: 6, text: "я", replyToMessageId: 1 }));
    const context = await buildChatContext({
      chatId: 1,
      targetMessageId: 6,
      query: "я",
      mode: "reply",
    });
    expect(context.memory!.items.map((item) => item.text)).toEqual([
      "жарили шашлык",
    ]);
  } finally {
    closeMemoryDb();
  }
});

test("a failing recall still gives a reply context, just without memory", async () => {
  setConfig(testConfig());
  openMemoryDb(":memory:");
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    writeSleep(1, sampleWrite(), meta());
    rememberMessage(1, msg({ id: 1, fromId: 7, text: "опять пельмени" }));
    getMemoryDb().run("DROP TABLE mentions");
    const context = await buildChatContext({
      chatId: 1,
      targetMessageId: 1,
      query: "опять пельмени",
      mode: "reply",
    });
    expect(context.transcript.map((message) => message.id)).toEqual([1]);
    expect(context.memory).toBeUndefined();
    expect(errors.mock.calls.flat().join(" ")).toContain("mentions");
  } finally {
    errors.mockRestore();
    closeMemoryDb();
  }
});

test("the sleep rules and the text protocol know how to forget", () => {
  expect(SLEEP_RULES).toContain("forgotten");
  expect(SLEEP_RULES).toContain("и не записывай того, о чем просят забыть");
  expect(SLEEP_RULES).toContain("только о");
  expect(buildTextProtocolPrompt([])).toContain("[[забыть:");
});

test("prompt tells the model today's date with the year in chat time", () => {
  setSystemTime(new Date("2026-12-11T20:00:00Z"));
  try {
    const config = testConfig({ timezoneOffsetHours: 3 });
    expect(buildSystemPrompt({ ...base, config })).toContain(
      "Сегодня 11 декабря 2026 (пт).",
    );
    setSystemTime(new Date("2026-12-11T22:30:00Z"));
    expect(buildSystemPrompt({ ...base, config })).toContain(
      "Сегодня 12 декабря 2026 (сб).",
    );
  } finally {
    setSystemTime();
  }
});
