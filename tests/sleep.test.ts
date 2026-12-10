import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { getConfig, setConfig } from "../src/config";
import {
  SLEEP_NIGHT_LIMITS,
  SLEEP_RULES,
  activeCard,
  addNote,
  clearMemory,
  closeMemoryDb,
  countDerived,
  formatSleepTranscript,
  getDigest,
  getMemoryDb,
  lastSleptMessageId,
  openMemoryDb,
  pendingNotes,
  recallMemory,
  refreshRareCards,
  rememberMessage,
  searchEpisodes,
  sleepChat,
  splitByDays,
  writeSleep,
  type SleepResult,
  sleepResultSchema,
} from "../src/memory";
import { searchTerms } from "../src/text-search";
import { testConfig } from "./helpers";
import {
  BOT_ID,
  emptySleepResult,
  emptyWrite,
  fakeEmbed,
  meta,
  mockSleep,
  mockSleepEach,
  mockThrows,
  msg,
  promptText,
  sampleWrite,
  seedChat,
  writeWithEpisodes,
} from "./memory-helpers";

const originalConfig = (() => {
  try {
    return getConfig();
  } catch {
    return undefined;
  }
})();

beforeEach(() => {
  openMemoryDb(":memory:");
  setConfig(testConfig({ timezoneOffsetHours: 3 }));
});

afterEach(() => {
  closeMemoryDb();
  if (originalConfig) {
    setConfig(originalConfig);
  }
});

function validResult(): SleepResult {
  return {
    episodes: [
      {
        text: "Аня и Боря лепили пельмени",
        tags: ["пельмени", "тесто"],
        participants: [7, 8],
        quotes: [
          { messageId: 3, text: "тесто готово" },
          { messageId: 4, text: "несу фарш" },
        ],
        firstMessageId: 2,
        lastMessageId: 20,
        importance: 3,
        sensitive: false,
      },
      {
        text: "Вера позвала всех в кино",
        tags: ["кино"],
        participants: [9],
        quotes: [{ messageId: 24, text: "идем в кино" }],
        firstMessageId: 21,
        lastMessageId: 40,
        importance: 2,
        sensitive: false,
      },
    ],
    cardLines: {
      add: [
        {
          personId: 7,
          text: "учится на третьем курсе",
          source: 7,
          kind: "fact",
          sensitive: false,
          messageIds: [7],
        },
      ],
      close: [],
    },
    lore: {
      add: [
        {
          text: "пельмени лепят по пятницам",
          source: "observation",
          subject: "chat",
          kind: "plan",
          triggers: ["пельмени"],
          sensitive: false,
          messageIds: [6],
          episodeIndex: 0,
        },
      ],
      close: [],
    },
    aliases: [{ personId: 8, alias: "Борян" }],
    notesDone: [],
    forgotten: [],
    digest: "В чате Аня, Боря и Вера, в ходу пельмени.",
  };
}

function anthropicWithFetch(
  bodies: Record<string, unknown>[],
  result: SleepResult,
  text = JSON.stringify(result),
) {
  const provider = createAnthropic({
    apiKey: "test",
    fetch: (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [{ type: "text", text }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 50 },
      });
    }) as typeof fetch,
  });
  return provider("claude-opus-5-5");
}

test("a night writes episodes, cards, lore and the digest and moves the pointer", async () => {
  seedChat(1, 40);
  const outcome = await sleepChat("1", {
    model: mockSleep(validResult()),
    embed: fakeEmbed,
  });
  expect(outcome).toMatchObject({ status: "done", sleeps: 1, messages: 40 });
  expect(getDigest(1)).toBe(validResult().digest);
  expect(lastSleptMessageId(1)).toBe(40);
  expect(countDerived(1)).toEqual({
    people: 1,
    episodes: validResult().episodes.length,
    lore: 1,
  });
  expect(activeCard(1, 7).map((line) => line.text)).toEqual([
    "учится на третьем курсе",
  ]);
  const [found] = searchEpisodes(1, searchTerms("пельмени"));
  expect(found?.episode).toMatchObject({ kind: "day", firstMessageId: 2 });
  const vectors = getMemoryDb()
    .query("SELECT COUNT(*) AS n FROM vectors WHERE chat_id = '1'")
    .get() as { n: number };
  expect(vectors.n).toBe(3);
});

test("the transcript shows ids, authors, replies and the bot", async () => {
  seedChat(1, 40);
  rememberMessage(
    1,
    msg({
      id: 41,
      fromId: 8,
      from: "Боря",
      replyToMessageId: 40,
      date: Math.floor(Date.now() / 1000),
    }),
  );
  const model = mockSleep(emptySleepResult());
  await sleepChat("1", { model, embed: fakeEmbed });
  const prompt = promptText(model);
  expect(prompt).toMatch(/^#2 \[\d\d:\d\d\] Вера \(id 9\): реплика 2$/m);
  expect(prompt).toMatch(/^#1 \[\d\d:\d\d\] Бот \(бот\): /m);
  expect(prompt).toMatch(/^#41 \[\d\d:\d\d\] Боря \(id 8\) ↩#40: привет$/m);
});

test("the transcript marks days, pauses, replies, media and the bot", () => {
  const at = Date.parse("2026-11-30T20:00:00Z") / 1000;
  const text = formatSleepTranscript(
    [
      msg({ id: 1, fromId: 7, date: at }),
      msg({
        id: 2,
        fromId: BOT_ID,
        from: "Бот",
        isBot: true,
        isFromMe: true,
        replyToMessageId: 1,
        text: "здарова",
        date: at + 60,
      }),
      msg({
        id: 3,
        fromId: 8,
        from: "Боря",
        media: "[фото]",
        text: undefined,
        date: at + 3 * 3600,
      }),
    ],
    { tzOffsetHours: 3 },
  );
  expect(text).toBe(
    [
      "=== 2026-11-30 ===",
      "#1 [23:00] Аня (id 7): привет",
      "#2 [23:01] Бот (бот) ↩#1: здарова",
      "--- пауза 3 ч ---",
      "=== 2026-12-01 ===",
      "#3 [02:00] Боря (id 8): [фото]",
    ].join("\n"),
  );
});

test("a big day is cut by time and every piece fits", () => {
  const start = Date.parse("2026-11-30T06:00:00Z") / 1000;
  const messages = Array.from({ length: 300 }, (_, i) =>
    msg({
      id: i + 1,
      fromId: 7,
      text: "слово ".repeat(20),
      date: start + i * 30,
    }),
  );
  messages.push(msg({ id: 301, fromId: 8, date: start + 86_400 }));
  const opts = { tzOffsetHours: 3 };
  const pieces = splitByDays(messages, { ...opts, maxChars: 5000 });
  expect(pieces.length).toBeGreaterThan(2);
  expect(pieces.flat().map((m) => m.id)).toEqual(messages.map((m) => m.id));
  expect(pieces.at(-1)!.map((m) => m.id)).toEqual([301]);
  for (const piece of pieces) {
    expect(formatSleepTranscript(piece, opts).length).toBeLessThanOrEqual(5000);
  }
});

test("a failing model writes nothing and keeps the pointer", async () => {
  seedChat(1, 40);
  const outcome = await sleepChat("1", {
    model: mockThrows(new Error("overloaded")),
  });
  expect(outcome.status).toBe("failed");
  expect(lastSleptMessageId(1)).toBeUndefined();
  expect(countDerived(1).episodes).toBe(0);
});

test("a chat that does not need sleep is skipped unless forced", async () => {
  seedChat(1, 10);
  writeSleep(1, emptyWrite(), meta({ toMessageId: 5 }));
  const model = mockSleep(emptySleepResult());
  expect((await sleepChat("1", { model, embed: fakeEmbed })).status).toBe(
    "skipped",
  );
  expect(model.doGenerateCalls).toHaveLength(0);
  const forced = await sleepChat("1", { model, embed: fakeEmbed, force: true });
  expect(forced).toMatchObject({ status: "done", messages: 5 });
  expect(lastSleptMessageId(1)).toBe(10);
});

test("items pointing to unknown messages or people are dropped, the rest is written", async () => {
  seedChat(1, 40);
  const result = validResult();
  result.episodes.push({
    ...result.episodes[0]!,
    quotes: [{ messageId: 9999, text: "x" }],
    firstMessageId: 9000,
    lastMessageId: 9999,
  });
  result.episodes[1]!.quotes.push({ messageId: 9999, text: "чужая" });
  result.cardLines.add.push({
    personId: 424242,
    text: "чужой",
    source: "observation",
    kind: "fact",
    sensitive: false,
    messageIds: [1],
  });
  result.cardLines.add.push({
    personId: 8,
    text: "из другой части",
    source: 8,
    kind: "fact",
    sensitive: false,
    messageIds: [500],
  });
  result.cardLines.close.push({ id: 777, reason: "нет такой строки" });
  result.lore.add.push({
    ...result.lore.add[0]!,
    text: "ссылка на чужой эпизод",
    episodeIndex: 5,
  });
  result.aliases.push({ personId: 424242, alias: "призрак" });
  const outcome = await sleepChat("1", {
    model: mockSleep(result),
    embed: fakeEmbed,
  });
  expect(outcome.status).toBe("done");
  expect(countDerived(1)).toEqual({
    people: 1,
    episodes: validResult().episodes.length,
    lore: 1,
  });
  expect(activeCard(1, 424242)).toEqual([]);
  expect(activeCard(1, 8)).toEqual([]);
  const [found] = searchEpisodes(1, searchTerms("кино"));
  expect(found?.episode.quotes.map((quote) => quote.messageId)).toEqual([24]);
});

test("a huge backlog is split into several sleeps", async () => {
  seedChat(1, 9000, { textLength: 60 });
  const outcome = await sleepChat("1", {
    model: mockSleepEach(validResult()),
    embed: fakeEmbed,
  });
  expect(outcome.status).toBe("done");
  expect(outcome.sleeps).toBeGreaterThan(1);
  expect(outcome.messages).toBe(9000);
  expect(lastSleptMessageId(1)).toBe(9000);
  expect(countDerived(1).episodes).toBe(
    outcome.sleeps * validResult().episodes.length,
  );
  const digests = getMemoryDb()
    .query("SELECT COUNT(*) AS n FROM digests WHERE chat_id = '1'")
    .get() as { n: number };
  expect(digests.n).toBe(1);
});

test("a night stops at its cap and the rest waits for the next night", async () => {
  seedChat(1, 9000, { textLength: 60 });
  const limits = { ...SLEEP_NIGHT_LIMITS };
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    SLEEP_NIGHT_LIMITS.inputTokens = 1500;
    const capped = await sleepChat("1", {
      model: mockSleepEach(validResult()),
      embed: fakeEmbed,
    });
    expect(capped).toMatchObject({ status: "done", sleeps: 2 });
    const pointer = lastSleptMessageId(1)!;
    expect(pointer).toBeLessThan(9000);
    expect(warn.mock.calls.flat().join("\n")).toContain(
      `еще ${9000 - pointer} сообщений подождут следующей ночи`,
    );

    Object.assign(SLEEP_NIGHT_LIMITS, limits, { parts: 1 });
    const next = await sleepChat("1", {
      model: mockSleepEach(validResult()),
      embed: fakeEmbed,
    });
    expect(next.sleeps).toBe(1);
    expect(lastSleptMessageId(1)).toBeGreaterThan(pointer);
  } finally {
    Object.assign(SLEEP_NIGHT_LIMITS, limits);
    warn.mockRestore();
  }
});

test("a sleep after clearing memory does not reread the slept archive", async () => {
  seedChat(1, 40);
  writeSleep(1, sampleWrite(), meta({ fromMessageId: 1, toMessageId: 35 }));
  clearMemory(1);
  expect(countDerived(1).episodes).toBe(0);
  expect(lastSleptMessageId(1)).toBe(35);
  const model = mockSleep(emptySleepResult());
  const outcome = await sleepChat("1", {
    model,
    embed: fakeEmbed,
    force: true,
  });
  expect(outcome).toMatchObject({ status: "done", messages: 5 });
  expect(promptText(model)).not.toContain("#35 [");
});

test("anthropic gets the schema as text, its grammar cannot hold it", async () => {
  const bodies: Record<string, unknown>[] = [];
  seedChat(1, 40);
  const outcome = await sleepChat("1", {
    model: anthropicWithFetch(bodies, validResult()),
    embed: fakeEmbed,
  });
  expect(outcome.status).toBe("done");
  const body = bodies[0]!;
  expect(body.temperature).toBeUndefined();
  expect(
    (body.tool_choice as { type?: string } | undefined)?.type ?? "auto",
  ).not.toMatch(/^(any|tool)$/);
  expect(body).not.toHaveProperty("output_config.format");
  const [schema] = body.system as { text: string }[];
  for (const field of Object.keys(sleepResultSchema.shape)) {
    expect(schema!.text).toContain(`"${field}"`);
  }
  const tools = (body.tools as { name: string }[]).map((tool) => tool.name);
  expect(tools.sort()).toEqual(["searchArchive", "searchMemory"]);
});

test("anthropic may wrap its json in a code block", async () => {
  seedChat(1, 40);
  const result = validResult();
  const text = `\`\`\`json\n${JSON.stringify(result)}\n\`\`\``;
  const outcome = await sleepChat("1", {
    model: anthropicWithFetch([], result, text),
    embed: fakeEmbed,
  });
  expect(outcome.status).toBe("done");
});

function compatibleWithFetch(
  bodies: Record<string, unknown>[],
  result: SleepResult,
) {
  const provider = createOpenAICompatible({
    name: "compatible",
    baseURL: "https://llm.test/v1",
    apiKey: "test",
    fetch: (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 0,
        model: "some-model",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: JSON.stringify(result) },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      });
    }) as typeof fetch,
  });
  return provider.chatModel("some-model");
}

test("the sleep marks its stable prefix for the anthropic cache only", async () => {
  seedChat(1, 40);
  const anthropic: Record<string, unknown>[] = [];
  await sleepChat("1", {
    model: anthropicWithFetch(anthropic, validResult()),
    embed: fakeEmbed,
  });
  const body = anthropic[0]!;
  const system = body.system as { text: string; cache_control?: unknown }[];
  expect(system.at(-1)!.text).toBe(SLEEP_RULES);
  expect(system.at(-1)!.cache_control).toEqual({ type: "ephemeral" });
  const [user] = body.messages as {
    content: { text: string; cache_control?: unknown }[];
  }[];
  expect(user!.content.at(-1)!.text).toContain("[РАЗГОВОР]");
  expect(user!.content.at(-1)!.cache_control).toEqual({ type: "ephemeral" });

  getMemoryDb().run("DELETE FROM sleeps");
  const compatible: Record<string, unknown>[] = [];
  const outcome = await sleepChat("1", {
    model: compatibleWithFetch(compatible, validResult()),
    embed: fakeEmbed,
    force: true,
  });
  expect(outcome.status).toBe("done");
  expect(JSON.stringify(compatible[0])).toContain("[РАЗГОВОР]");
  expect(JSON.stringify(compatible[0])).not.toContain("cache_control");
});

test("the prompt carries notes with authors and the forget list", async () => {
  seedChat(1, 40);
  const remember = addNote({
    chatId: 1,
    kind: "remember",
    text: "Аня любит пиццу",
    authorId: 7,
  });
  const forget = addNote({
    chatId: 1,
    kind: "forget",
    text: "про вписку",
    authorId: 8,
  });
  getMemoryDb().run(
    "INSERT INTO forgets (chat_id, text, author_id, created_at) VALUES ('1', 'старая ссора', 8, '2026-11-01')",
  );
  const model = mockSleep({
    ...validResult(),
    notesDone: [remember.id, forget.id],
  });
  await sleepChat("1", {
    model,
    embed: fakeEmbed,
    isAdmin: (id) => id === 8,
  });
  const lines = promptText(model).split("\n");
  const line = (id: number) =>
    lines.find((text) => text.includes(`заметка ${id}`)) ?? "";
  expect(line(remember.id)).toContain("Аня любит пиццу");
  expect(line(remember.id)).toContain("id 7");
  expect(line(remember.id)).not.toContain("админ");
  expect(line(forget.id)).toContain("про вписку");
  expect(line(forget.id)).toContain("админ");
  expect(lines).toContain("- старая ссора");
  expect(pendingNotes(1).map((note) => note.id)).toEqual([forget.id]);
});

test("the prompt shows recently closed lore, but not forgotten lore", async () => {
  seedChat(1, 40);
  const item = (text: string) => ({
    text,
    source: 7,
    subject: "chat" as const,
    kind: "joke" as const,
    triggers: ["шутка"],
    since: new Date().toISOString().slice(0, 10),
    sensitive: false,
    messageIds: [],
  });
  const { loreIds } = writeSleep(
    1,
    {
      ...emptyWrite(),
      lore: { add: [item("закрытая шутка"), item("забытая шутка")], close: [] },
    },
    meta({ toMessageId: 0 }),
  );
  const close = getMemoryDb().query(
    "UPDATE lore SET until = '2026-11-30', closed_by = 1, close_reason = ? WHERE id = ?",
  );
  close.run("outdated", loreIds[0]!);
  close.run("forgotten", loreIds[1]!);
  const model = mockSleep(emptySleepResult());
  await sleepChat("1", { model, embed: fakeEmbed });
  const prompt = promptText(model);
  expect(prompt).toContain("закрытая шутка");
  expect(prompt).not.toContain("забытая шутка");
});

test("a closed month asks for its summary", async () => {
  const october = Date.parse("2026-10-30T12:00:00Z") / 1000;
  const november = Date.parse("2026-11-03T12:00:00Z") / 1000;
  rememberMessage(
    1,
    msg({
      id: 1,
      fromId: BOT_ID,
      from: "Бот",
      isBot: true,
      isFromMe: true,
      date: october,
    }),
  );
  for (let id = 2; id <= 10; id++) {
    rememberMessage(1, msg({ id, fromId: 7, date: october + id * 60 }));
  }
  writeSleep(
    1,
    writeWithEpisodes([
      {
        date: "2026-10-30",
        text: "октябрьские посиделки",
        firstMessageId: 2,
        lastMessageId: 10,
      },
    ]),
    meta({ toMessageId: 10 }),
  );
  for (let id = 11; id <= 50; id++) {
    rememberMessage(1, msg({ id, fromId: 7, date: november + id * 60 }));
  }
  const model = mockSleep({
    ...emptySleepResult(),
    monthSummary: {
      month: "2026-10",
      text: "итог октября: посиделки",
      tags: ["посиделки"],
      sensitive: true,
    },
  });
  await sleepChat("1", { model, embed: fakeEmbed });
  const prompt = promptText(model);
  expect(prompt).toContain("monthSummary за 2026-10");
  expect(prompt).toContain("октябрьские посиделки");
  const month = searchEpisodes(1, searchTerms("итог октября")).find(
    ({ episode }) => episode.kind === "month",
  );
  expect(month?.episode).toMatchObject({
    date: "2026-10-01",
    firstMessageId: 2,
    lastMessageId: 10,
    sensitive: true,
  });
  const recalled = async (chatType: string) =>
    (
      await recallMemory({
        chatId: 1,
        chatType,
        text: "итог октября про посиделки",
        recent: [],
        transcriptIds: new Set(),
        now: new Date("2026-11-04T12:00:00Z"),
      })
    ).items.map((item) => item.ref);
  const ref = `episode:${month!.episode.id}`;
  expect(await recalled("supergroup")).not.toContain(ref);
  expect(await recalled("private")).toContain(ref);
});

test("the digest and month summaries leave sensitive things out", () => {
  expect(SLEEP_RULES).toContain(
    "Выжимку и итог месяца бот держит в голове при всех, поэтому чувствительного в них не пиши",
  );
  expect(SLEEP_RULES).toContain("поставь ему sensitive: true");
});

test("a month summary nobody asked for is dropped", async () => {
  seedChat(1, 40);
  await sleepChat("1", {
    model: mockSleep({
      ...emptySleepResult(),
      monthSummary: {
        month: "2026-10",
        text: "лишний итог",
        tags: [],
        sensitive: false,
      },
    }),
    embed: fakeEmbed,
  });
  expect(countDerived(1).episodes).toBe(0);
});

/** Аня и Боря пишут много, Вера редко. */
function seedRareChat(): { now: Date; rare: number[]; lastId: number } {
  const now = new Date("2026-11-29T09:00:00Z");
  const start = Math.floor(now.getTime() / 1000) - 6 * 86_400;
  let id = 1;
  rememberMessage(
    1,
    msg({
      id: id++,
      fromId: BOT_ID,
      from: "Бот",
      isBot: true,
      isFromMe: true,
      date: start,
    }),
  );
  for (let i = 0; i < 100; i++) {
    const date = start + i * 600;
    rememberMessage(
      1,
      msg({ id: id++, fromId: 7, from: "Аня", text: "аня пишет", date }),
    );
    rememberMessage(
      1,
      msg({ id: id++, fromId: 8, from: "Боря", text: "боря пишет", date }),
    );
  }
  const rare: number[] = [];
  for (let i = 0; i < 5; i++) {
    rare.push(id);
    rememberMessage(
      1,
      msg({
        id: id++,
        fromId: 9,
        from: "Вера",
        text: `редкая реплика ${i}`,
        date: start + i * 3600,
      }),
    );
  }
  writeSleep(1, emptyWrite(), meta({ toMessageId: id - 1 }));
  return { now, rare, lastId: id - 1 };
}

test("rare members get their cards refreshed", async () => {
  const { now, rare, lastId } = seedRareChat();
  const model = mockSleep({
    cardLines: {
      add: [
        {
          personId: 9,
          text: "любит кино",
          source: 9,
          kind: "fact",
          sensitive: false,
          messageIds: [rare[0]!],
        },
        {
          personId: 7,
          text: "не из этого освежения",
          source: 7,
          kind: "fact",
          sensitive: false,
          messageIds: [rare[0]!],
        },
      ],
      close: [],
    },
    aliases: [],
  });
  expect(await refreshRareCards("1", { model, now: () => now })).toBe(true);
  const prompt = promptText(model);
  expect(prompt).toContain("редкая реплика 4");
  expect(prompt).not.toContain("аня пишет");
  expect(prompt).not.toContain("боря пишет");
  expect(activeCard(1, 9).map((line) => line.text)).toEqual(["любит кино"]);
  expect(activeCard(1, 7)).toEqual([]);
  expect(lastSleptMessageId(1)).toBe(lastId);
});

test("the card refresh honours the forget list", async () => {
  const { now } = seedRareChat();
  getMemoryDb().run(
    `INSERT INTO forgets (chat_id, text, author_id, created_at)
     VALUES ('1', 'старая ссора', 8, '2026-11-01'),
            ('1', 'про долги', 9, '2026-11-01')`,
  );
  const model = mockSleep({ cardLines: { add: [], close: [] }, aliases: [] });
  await refreshRareCards("1", {
    model,
    now: () => now,
    isAdmin: (id) => id === 8,
  });
  const lines = promptText(model).split("\n");
  expect(lines).toContain("[ЗАБЫТОЕ]");
  expect(lines).toContain("- старая ссора");
  expect(lines).toContain("- про долги (только о Вера, id 9)");
});
