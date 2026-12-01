import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Api } from "grammy";
import { getConfig, setConfig } from "../src/config";
import {
  activeCard,
  addNote,
  closeMemoryDb,
  embedItems,
  forgetList,
  getDigest,
  getLoreItem,
  getMemoryDb,
  openMemoryDb,
  pendingNotes,
  recallMemory,
  rememberMessage,
  searchArchive,
  searchEpisodes,
  sleepChat,
  undoLastSleep,
  writeSleep,
  type MemoryWrite,
  type SleepResult,
} from "../src/memory";
import { searchTerms } from "../src/text-search";
import { createTelegramTools } from "../src/tools";
import { applyTextProtocol } from "../src/tools/text-protocol";
import { testConfig } from "./helpers";
import {
  emptySleepResult,
  emptyWrite,
  fakeEmbed,
  meta,
  mockSleep,
  msg,
  promptText,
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

const toolOptions = { toolCallId: "1", messages: [] };

function toolsFor(fromId?: number) {
  return createTelegramTools({
    api: {} as Api,
    chatId: 1,
    messageId: 1,
    fromId,
  });
}

type LoreInput = MemoryWrite["lore"]["add"][number];

function lore(about: number, messageId: number): LoreInput {
  return {
    text: `вписка у ${about}`,
    source: about,
    subject: about,
    kind: "fact",
    triggers: ["вписка"],
    since: "2026-11-01",
    sensitive: false,
    messageIds: [messageId],
  };
}

function seedLore() {
  seedChat(1, 40);
  rememberMessage(
    1,
    msg({ id: 50, fromId: 7, from: "Аня", text: "вписка у меня была огонь" }),
  );
  rememberMessage(
    1,
    msg({ id: 51, fromId: 8, from: "Боря", text: "вписка у меня тоже" }),
  );
  const { loreIds } = writeSleep(
    1,
    { ...emptyWrite(), lore: { add: [lore(7, 50), lore(8, 51)], close: [] } },
    meta({ toMessageId: 0 }),
  );
  return { aboutSeven: loreIds[0]!, aboutEight: loreIds[1]! };
}

function forgetting(
  noteId: number,
  ids: Partial<SleepResult["forgotten"][number]>,
): SleepResult {
  return {
    ...emptySleepResult(),
    forgotten: [
      {
        noteId,
        cardLineIds: [],
        loreIds: [],
        episodeIds: [],
        summary: "вписка",
        ...ids,
      },
    ],
  };
}

const night = (result: SleepResult, isAdmin: (id: number) => boolean) =>
  sleepChat("1", {
    model: mockSleep(result),
    embed: fakeEmbed,
    isAdmin,
    force: true,
  });

const isForgotten = (id: number) =>
  (
    getMemoryDb()
      .query("SELECT forgotten FROM episodes WHERE id = ?")
      .get(id) as { forgotten: number }
  ).forgotten === 1;

test("the tool saves a note with its author", async () => {
  await toolsFor(7).noteForMemory!.execute!(
    { kind: "forget", text: "про вписку" },
    toolOptions,
  );
  expect(pendingNotes(1)[0]).toMatchObject({
    kind: "forget",
    text: "про вписку",
    authorId: 7,
  });
  expect(toolsFor(7)).not.toHaveProperty("rememberChatFact");
});

test("text protocol markers save notes", async () => {
  const text = await applyTextProtocol({
    text: "ладно [[забыть: про вписку]] как скажешь [[запомнить: Аня любит чай]]",
    context: { api: {} as Api, chatId: 1, messageId: 1, fromId: 7 },
  });
  expect(text).toBe("ладно как скажешь");
  expect(pendingNotes(1)).toMatchObject([
    { kind: "forget", text: "про вписку", authorId: 7 },
    { kind: "remember", text: "Аня любит чай", authorId: 7 },
  ]);
});

test("before the night a forget hides what it finds, within the rules", async () => {
  const { aboutEight } = seedLore();
  addNote({ chatId: 1, kind: "forget", text: "вписка", authorId: 7 });
  const block = await recallMemory(
    {
      chatId: 1,
      chatType: "supergroup",
      speakerId: 9,
      text: "вписка",
      recent: [],
      transcriptIds: new Set(),
      now: new Date(),
    },
    { embed: fakeEmbed },
  );
  expect(block.items.map((item) => item.ref)).toEqual([`lore:${aboutEight}`]);
});

test("before the night an admin forgets everything it finds", async () => {
  seedLore();
  setConfig(testConfig({ timezoneOffsetHours: 3, admins: [7] }));
  addNote({ chatId: 1, kind: "forget", text: "вписка", authorId: 7 });
  const block = await recallMemory(
    {
      chatId: 1,
      speakerId: 9,
      text: "вписка",
      recent: [],
      transcriptIds: new Set(),
      now: new Date(),
    },
    { embed: fakeEmbed },
  );
  expect(block.items).toEqual([]);
});

test("before the night a forget hides own card lines only", async () => {
  writeSleep(
    1,
    {
      ...emptyWrite(),
      cardLines: {
        add: [7, 8].map((personId) => ({
          personId,
          text: "ездит на вписки",
          source: personId,
          kind: "fact" as const,
          since: "2026-11-01",
          sensitive: false,
          messageIds: [],
        })),
        close: [],
      },
    },
    meta(),
  );
  addNote({ chatId: 1, kind: "forget", text: "вписки", authorId: 7 });
  const block = await recallMemory(
    {
      chatId: 1,
      speakerId: 7,
      addresseeId: 8,
      text: "привет",
      recent: [],
      transcriptIds: new Set(),
      now: new Date(),
    },
    { embed: fakeEmbed },
  );
  expect(block.cards.map((card) => card.lines)).toEqual([["ездит на вписки"]]);
});

test("the night closes allowed items, hides their messages and keeps the forget list", async () => {
  const { aboutSeven, aboutEight } = seedLore();
  const note = addNote({
    chatId: 1,
    kind: "forget",
    text: "вписка",
    authorId: 7,
  });
  await night(
    forgetting(note.id, { loreIds: [aboutSeven, aboutEight] }),
    () => false,
  );
  expect(getLoreItem(aboutSeven)).toMatchObject({ until: expect.any(String) });
  expect(getLoreItem(aboutEight)!.until).toBeUndefined();
  const closed = getMemoryDb()
    .query("SELECT close_reason FROM lore WHERE id = ?")
    .get(aboutSeven) as { close_reason: string };
  expect(closed.close_reason).toBe("forgotten");
  const found = searchArchive(1, searchTerms("вписка"), { limit: 5 }).map(
    (message) => message.id,
  );
  expect(found).not.toContain(50);
  expect(found).toContain(51);
  expect(forgetList(1)).toMatchObject([{ text: "вписка", authorId: 7 }]);
  expect(pendingNotes(1)).toEqual([]);
});

test("a card line of the author is forgotten, another one is not", async () => {
  seedChat(1, 40);
  const { sleepId } = writeSleep(
    1,
    {
      ...emptyWrite(),
      cardLines: {
        add: [7, 8].map((personId) => ({
          personId,
          text: "ездит на вписки",
          source: personId,
          kind: "fact" as const,
          since: "2026-11-01",
          sensitive: false,
          messageIds: [personId],
        })),
        close: [],
      },
    },
    meta({ toMessageId: 0 }),
  );
  expect(sleepId).toBeGreaterThan(0);
  const [mine, other] = [7, 8].map((id) => activeCard(1, id)[0]!.id);
  const note = addNote({
    chatId: 1,
    kind: "forget",
    text: "вписки",
    authorId: 7,
  });
  await night(
    forgetting(note.id, { cardLineIds: [mine!, other!] }),
    () => false,
  );
  expect(activeCard(1, 7)).toEqual([]);
  expect(activeCard(1, 8)).toHaveLength(1);
  const hidden = getMemoryDb()
    .query("SELECT id FROM messages WHERE hidden = 1 AND chat_id = '1'")
    .all() as { id: number }[];
  expect(hidden.map((row) => row.id)).toEqual([7]);
});

test("episodes are forgotten only by an admin", async () => {
  seedChat(1, 40);
  const { episodeIds } = writeSleep(
    1,
    writeWithEpisodes([
      {
        tags: ["вписка"],
        text: "вписка у Ани",
        participants: [7],
        quotes: [{ messageId: 5, text: "ну и вписка" }],
        firstMessageId: 3,
        lastMessageId: 10,
      },
    ]),
    meta({ toMessageId: 0 }),
  );
  const episode = episodeIds[0]!;
  const note = addNote({
    chatId: 1,
    kind: "forget",
    text: "вписка",
    authorId: 7,
  });
  await night(forgetting(note.id, { episodeIds: [episode] }), () => false);
  expect(isForgotten(episode)).toBe(false);
  expect(forgetList(1)).toEqual([]);
  expect(pendingNotes(1)).toEqual([]);

  const adminNote = addNote({
    chatId: 1,
    kind: "forget",
    text: "вписка",
    authorId: 8,
  });
  rememberMessage(1, msg({ id: 60, fromId: 8, from: "Боря" }));
  await night(
    forgetting(adminNote.id, { episodeIds: [episode] }),
    (id) => id === 8,
  );
  expect(isForgotten(episode)).toBe(true);
  expect(searchEpisodes(1, searchTerms("вписка"))).toEqual([]);
  const hidden = getMemoryDb()
    .query("SELECT id FROM messages WHERE hidden = 1 AND chat_id = '1'")
    .all() as { id: number }[];
  expect(hidden.map((row) => row.id)).toEqual([5]);
});

test("a forgotten episode stays out of vector hits", async () => {
  const { episodeIds } = writeSleep(
    1,
    writeWithEpisodes([{ tags: ["вписка"], text: "вписка у Ани" }]),
    meta(),
  );
  const ref = `episode:${episodeIds[0]}`;
  await embedItems(1, [ref], fakeEmbed);
  const ask = async () =>
    (
      await recallMemory(
        {
          chatId: 1,
          text: "помнишь вписка у Ани",
          recent: [],
          transcriptIds: new Set(),
          now: new Date(),
        },
        { embed: fakeEmbed, channels: { fts: false, vector: true } },
      )
    ).items.map((item) => item.ref);
  expect(await ask()).toEqual([ref]);
  getMemoryDb().run("UPDATE episodes SET forgotten = 1");
  expect(await ask()).toEqual([]);
});

test("a forgotten episode is left out of the month summary input", async () => {
  const october = Date.parse("2026-10-30T12:00:00Z") / 1000;
  const november = Date.parse("2026-11-03T12:00:00Z") / 1000;
  rememberMessage(
    1,
    msg({
      id: 1,
      fromId: 100,
      from: "Бот",
      isBot: true,
      isFromMe: true,
      date: october,
    }),
  );
  for (let id = 2; id <= 10; id++) {
    rememberMessage(1, msg({ id, fromId: 7, date: october + id * 60 }));
  }
  const { episodeIds } = writeSleep(
    1,
    writeWithEpisodes([
      {
        date: "2026-10-30",
        text: "забытая вписка",
        firstMessageId: 2,
        lastMessageId: 5,
      },
      {
        date: "2026-10-30",
        text: "прочие посиделки",
        firstMessageId: 6,
        lastMessageId: 10,
      },
    ]),
    meta({ toMessageId: 10 }),
  );
  getMemoryDb().run("UPDATE episodes SET forgotten = 1 WHERE id = ?", [
    episodeIds[0]!,
  ]);
  for (let id = 11; id <= 50; id++) {
    rememberMessage(1, msg({ id, fromId: 7, date: november + id * 60 }));
  }
  const model = mockSleep(emptySleepResult());
  await sleepChat("1", { model, embed: fakeEmbed });
  const prompt = promptText(model);
  expect(prompt).toContain("прочие посиделки");
  expect(prompt).not.toContain("забытая вписка");
});

test("a forget note is done only through a forgotten entry", async () => {
  const { aboutSeven } = seedLore();
  const note = addNote({
    chatId: 1,
    kind: "forget",
    text: "вписка",
    authorId: 7,
  });
  const remember = addNote({
    chatId: 1,
    kind: "remember",
    text: "Аня любит чай",
    authorId: 7,
  });
  await night({ ...emptySleepResult(), notesDone: [note.id] }, () => false);
  expect(pendingNotes(1).map((n) => n.id)).toEqual([note.id, remember.id]);

  await night(forgetting(remember.id, { loreIds: [aboutSeven] }), () => false);
  expect(getLoreItem(aboutSeven)!.until).toBeUndefined();
  expect(pendingNotes(1).map((n) => n.id)).toContain(remember.id);
});

test("undo does not bring forgotten things back", async () => {
  const { aboutSeven } = seedLore();
  const { episodeIds } = writeSleep(
    1,
    writeWithEpisodes([
      {
        tags: ["вписка"],
        text: "вписка у Ани",
        quotes: [{ messageId: 50, text: "огонь" }],
      },
    ]),
    meta({ toMessageId: 0 }),
  );
  const note = addNote({
    chatId: 1,
    kind: "forget",
    text: "вписка",
    authorId: 7,
  });
  await night(
    forgetting(note.id, { loreIds: [aboutSeven], episodeIds }),
    () => true,
  );
  expect(undoLastSleep(1)).toBe("undone");
  expect(getLoreItem(aboutSeven)!.until).toBeDefined();
  expect(isForgotten(episodeIds[0]!)).toBe(true);
  const found = searchArchive(1, searchTerms("вписка"), { limit: 5 }).map(
    (message) => message.id,
  );
  expect(found).not.toContain(50);
  expect(forgetList(1)).toHaveLength(1);
});

test("old digest versions go away with a forget", async () => {
  const { aboutSeven } = seedLore();
  for (const text of ["первая выжимка", "вторая выжимка", "третья выжимка"]) {
    writeSleep(1, { ...emptyWrite(), digest: text }, meta({ toMessageId: 0 }));
  }
  const note = addNote({
    chatId: 1,
    kind: "forget",
    text: "вписка",
    authorId: 7,
  });
  await night(forgetting(note.id, { loreIds: [aboutSeven] }), () => false);
  const digests = getMemoryDb()
    .query("SELECT text FROM digests WHERE chat_id = '1'")
    .all() as { text: string }[];
  expect(digests).toEqual([{ text: "выжимка" }]);
  expect(getDigest(1)).toBe("выжимка");
});

test("a non-admin forget row is scoped to its author in the next prompt", async () => {
  const { aboutSeven, aboutEight } = seedLore();
  const note = addNote({
    chatId: 1,
    kind: "forget",
    text: "вписка",
    authorId: 7,
  });
  await night(
    forgetting(note.id, { loreIds: [aboutSeven, aboutEight] }),
    () => false,
  );
  rememberMessage(1, msg({ id: 70, fromId: 8, from: "Боря" }));
  const scoped = mockSleep(emptySleepResult());
  await sleepChat("1", {
    model: scoped,
    embed: fakeEmbed,
    isAdmin: () => false,
    force: true,
  });
  expect(promptText(scoped)).toMatch(/^- вписка \(только о .+, id 7\)$/m);

  rememberMessage(1, msg({ id: 71, fromId: 8, from: "Боря" }));
  const unscoped = mockSleep(emptySleepResult());
  await sleepChat("1", {
    model: unscoped,
    embed: fakeEmbed,
    isAdmin: (id) => id === 7,
    force: true,
  });
  expect(promptText(unscoped)).toMatch(/^- вписка$/m);
});
