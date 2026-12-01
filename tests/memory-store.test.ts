import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  activeCard,
  addNote,
  clearDerived,
  clearMemory,
  closeMemoryDb,
  countDerived,
  countMessages,
  forgetList,
  getDigest,
  getEpisode,
  getLoreItem,
  getMemoryDb,
  lastSleep,
  lastSleptMessageId,
  openMemoryDb,
  pendingNotes,
  personName,
  rememberMessage,
  resolvePeople,
  searchCardLines,
  searchEpisodes,
  searchLore,
  seedTelegramAliases,
  tokensSince,
  undoLastSleep,
  writeSleep,
} from "../src/memory";
import { searchTerms } from "../src/text-search";
import {
  emptyWrite,
  meta,
  msg,
  sampleWrite,
  writeWithEpisodes,
} from "./memory-helpers";

beforeEach(() => {
  openMemoryDb(":memory:");
});

afterEach(() => closeMemoryDb());

const loreItem = (partial: Record<string, unknown> = {}) => ({
  text: "в чате шутят про кота",
  source: "observation" as const,
  subject: "chat" as const,
  kind: "joke" as const,
  triggers: ["кот"],
  since: "2026-11-01",
  sensitive: false,
  messageIds: [4],
  ...partial,
});

test("a sleep writes everything in one transaction", () => {
  const { sleepId, episodeIds } = writeSleep(
    1,
    sampleWrite(),
    meta({ toMessageId: 50 }),
  );
  expect(episodeIds).toHaveLength(1);
  expect(activeCard(1, 7).map((l) => l.text)).toEqual([
    "учится на третьем курсе",
  ]);
  expect(getDigest(1)).toBe("выжимка");
  expect(lastSleptMessageId(1)).toBe(50);
  expect(lastSleep(1)!.id).toBe(sleepId);
});

test("a broken write leaves nothing behind", () => {
  const write = sampleWrite();
  write.cardLines.close.push({ id: 999_999, reason: "outdated" });
  expect(() => writeSleep(1, write, meta({ toMessageId: 50 }))).toThrow();
  expect(countDerived(1)).toEqual({ people: 0, episodes: 0, lore: 0 });
  expect(lastSleptMessageId(1)).toBeUndefined();
});

test("closing a line of another chat throws", () => {
  writeSleep(2, sampleWrite(), meta({ toMessageId: 5 }));
  const [line] = activeCard(2, 7);
  const write = {
    ...emptyWrite(),
    cardLines: {
      add: [],
      close: [{ id: line!.id, reason: "outdated" as const }],
    },
  };
  expect(() => writeSleep(1, write, meta({ toMessageId: 6 }))).toThrow();
  expect(activeCard(2, 7)).toHaveLength(1);
});

test("closing keeps the line with a date", () => {
  writeSleep(1, sampleWrite(), meta({ toMessageId: 50, date: "2026-11-01" }));
  const [line] = activeCard(1, 7);
  writeSleep(
    1,
    {
      ...emptyWrite(),
      cardLines: { add: [], close: [{ id: line!.id, reason: "outdated" }] },
    },
    meta({ toMessageId: 60, date: "2026-11-02" }),
  );
  expect(activeCard(1, 7)).toEqual([]);
  const row = getMemoryDb()
    .query("SELECT until, close_reason FROM people_lines WHERE id = ?")
    .get(line!.id);
  expect(row).toEqual({ until: "2026-11-02", close_reason: "outdated" });
});

test("a tag hit outranks a story hit", () => {
  writeSleep(
    1,
    writeWithEpisodes([
      { tags: ["пельмени"], text: "просто вечер" },
      { tags: ["кино"], text: "говорили про пельмени" },
    ]),
    meta({ toMessageId: 10 }),
  );
  const found = searchEpisodes(1, searchTerms("пельмени"));
  expect(found[0]!.episode.tags).toEqual(["пельмени"]);
  expect(found).toHaveLength(2);
});

test("episode search honours the date range", () => {
  writeSleep(
    1,
    writeWithEpisodes([
      { date: "2026-10-01", text: "лепили пельмени" },
      { date: "2026-11-20", text: "ели пельмени" },
    ]),
    meta({ toMessageId: 10 }),
  );
  const found = searchEpisodes(1, searchTerms("пельмени"), {
    fromDay: "2026-11-01",
  });
  expect(found.map((f) => f.episode.date)).toEqual(["2026-11-20"]);
});

test("lore search finds only active items and ranks triggers higher", () => {
  const { loreIds } = writeSleep(
    1,
    {
      ...emptyWrite(),
      lore: {
        add: [
          loreItem({ text: "кот живет у соседей", triggers: ["сосед"] }),
          loreItem({ text: "сосед завел кота", triggers: ["кот"] }),
          loreItem({ text: "сосед ушел", triggers: ["другое"] }),
        ],
        close: [],
      },
    },
    meta({ toMessageId: 10 }),
  );
  const found = searchLore(1, searchTerms("сосед"));
  expect(found[0]!.item.id).toBe(loreIds[0]!);

  writeSleep(
    1,
    {
      ...emptyWrite(),
      lore: { add: [], close: [{ id: loreIds[0]!, reason: "forgotten" }] },
    },
    meta({ toMessageId: 20 }),
  );
  expect(
    searchLore(1, searchTerms("сосед")).map((f) => f.item.id),
  ).not.toContain(loreIds[0]!);
});

test("lore links to an episode of the same write", () => {
  const write = {
    ...writeWithEpisodes([{ text: "вечер" }]),
    lore: { add: [loreItem({ episodeIndex: 0 })], close: [] },
  };
  const { episodeIds, loreIds } = writeSleep(1, write, meta());
  expect(getLoreItem(loreIds[0]!)!.episodeId).toBe(episodeIds[0]!);
  expect(getEpisode(episodeIds[0]!)!.text).toBe("вечер");
});

test("card lines are found by stem", () => {
  writeSleep(1, sampleWrite(), meta({ toMessageId: 50 }));
  expect(searchCardLines(1, searchTerms("курсы")).map((l) => l.text)).toEqual([
    "учится на третьем курсе",
  ]);
  expect(searchCardLines(1, searchTerms("пельмени"))).toEqual([]);
});

test("aliases resolve nicknames, usernames and typos", () => {
  seedTelegramAliases(
    1,
    msg({ id: 1, fromId: 7, from: "Федя", username: "fedya_k" }),
  );
  writeSleep(
    1,
    { ...emptyWrite(), aliases: [{ personId: 7, alias: "фикус" }] },
    meta({ toMessageId: 1 }),
  );
  expect(resolvePeople(1, "а где фикус")).toEqual([7]);
  expect(resolvePeople(1, "@fedya_k глянь")).toEqual([7]);
  expect(resolvePeople(1, "федяша придет?")).toEqual([7]);
});

test("fuzzy matching does not pull in unrelated messages", () => {
  seedTelegramAliases(1, msg({ id: 1, fromId: 7, from: "Федя" }));
  expect(resolvePeople(1, "сегодня вечером будет дождь, привет всем")).toEqual(
    [],
  );
  expect(resolvePeople(1, "ок")).toEqual([]);
});

test("fuzzy matching ignores rhymes and exact hits", () => {
  const names = ["Женя", "Рома", "Саша", "Маша", "Аня", "Ваня"];
  names.forEach((from, i) =>
    seedTelegramAliases(1, msg({ id: i + 1, fromId: 100 + i, from })),
  );
  const who = (text: string) =>
    resolvePeople(1, text).map((id) => names[id - 100]);

  expect(who("дай меня")).toEqual([]);
  expect(who("я дома")).toEqual([]);
  expect(who("наша очередь")).toEqual([]);
  expect(who("Саша придет?")).toEqual(["Саша"]);
  expect(who("Ваня пришел")).toEqual(["Ваня"]);
  expect(who("сашаня видел")).toEqual(["Саша"]);
});

test("undo never reopens notes of another chat or of a cleared sleep", () => {
  const other = addNote({ chatId: 2, kind: "remember", text: "чужая" });
  writeSleep(2, { ...emptyWrite(), notesDone: [other.id] }, meta());
  const old = addNote({ chatId: 1, kind: "remember", text: "старая" });
  writeSleep(1, { ...emptyWrite(), notesDone: [old.id] }, meta());
  clearDerived(1);

  writeSleep(1, emptyWrite(), meta());
  undoLastSleep(1);
  expect(pendingNotes(2)).toEqual([]);
  expect(pendingNotes(1)).toEqual([]);
});

test("aliases of one chat do not resolve in another", () => {
  seedTelegramAliases(1, msg({ id: 1, fromId: 7, from: "Федя" }));
  expect(resolvePeople(2, "федя")).toEqual([]);
});

test("remembering a message seeds the author's name, but not the bot's", () => {
  rememberMessage(
    1,
    msg({ id: 1, fromId: 7, from: "Федя Иванов", username: "fedya_k" }),
  );
  rememberMessage(
    1,
    msg({ id: 2, fromId: 99, from: "Бот", isBot: true, isFromMe: true }),
  );
  expect(personName(1, 7)).toBe("Федя Иванов");
  expect(resolvePeople(1, "позови Иванова")).toEqual([7]);
  expect(resolvePeople(1, "бот")).toEqual([]);
});

test("undo brings the memory back to the previous night", () => {
  writeSleep(1, sampleWrite(), meta({ toMessageId: 50 }));
  const [line] = activeCard(1, 7);
  const note = addNote({ chatId: 1, kind: "remember", text: "запомни" });
  writeSleep(
    1,
    {
      ...writeWithEpisodes([{ tags: ["кино"], text: "кино" }]),
      digest: "новая",
      cardLines: { add: [], close: [{ id: line!.id, reason: "outdated" }] },
      notesDone: [note.id],
    },
    meta({ toMessageId: 80 }),
  );
  expect(pendingNotes(1)).toEqual([]);

  expect(undoLastSleep(1)).toBe("undone");
  expect(getDigest(1)).toBe("выжимка");
  expect(activeCard(1, 7)).toHaveLength(1);
  expect(lastSleptMessageId(1)).toBe(50);
  expect(countDerived(1).episodes).toBe(1);
  expect(searchEpisodes(1, searchTerms("кино"))).toEqual([]);
  expect(pendingNotes(1)).toHaveLength(1);
});

test("undo does not reopen what was forgotten", () => {
  writeSleep(1, sampleWrite(), meta({ toMessageId: 50 }));
  const [line] = activeCard(1, 7);
  writeSleep(
    1,
    {
      ...emptyWrite(),
      cardLines: { add: [], close: [{ id: line!.id, reason: "forgotten" }] },
    },
    meta({ toMessageId: 60 }),
  );
  undoLastSleep(1);
  expect(activeCard(1, 7)).toEqual([]);
});

test("undo with no sleeps does nothing", () => {
  expect(undoLastSleep(1)).toBe("nothing");
});

test("tokens are summed over recent sleeps", () => {
  writeSleep(1, emptyWrite(), meta({ inputTokens: 100, outputTokens: 20 }));
  writeSleep(1, emptyWrite(), meta({ inputTokens: 10, outputTokens: 5 }));
  expect(tokensSince(1, new Date(Date.now() - 60_000))).toBe(135);
  expect(tokensSince(1, new Date(Date.now() + 60_000))).toBe(0);
  expect(tokensSince(2, new Date(0))).toBe(0);
});

test("clearing memory keeps the archive, the forget list and the sleeps", () => {
  rememberMessage(1, msg({ id: 1, fromId: 7, from: "Федя" }));
  writeSleep(1, sampleWrite(), meta({ toMessageId: 50 }));
  getMemoryDb().run(
    "INSERT INTO forgets (chat_id, text, author_id, created_at) VALUES ('1', 'не помнить', 7, '2026-11-01')",
  );

  clearDerived(1);
  expect(countMessages(1)).toBe(1);
  expect(forgetList(1).map((f) => f.text)).toEqual(["не помнить"]);
  expect(countDerived(1)).toEqual({ people: 0, episodes: 0, lore: 0 });
  expect(getDigest(1)).toBeUndefined();
  expect(searchEpisodes(1, searchTerms("пельмени"))).toEqual([]);
  expect(resolvePeople(1, "федя")).toEqual([7]);
  expect(lastSleptMessageId(1)).toBe(50);
});

test("an import and a cleared memory are not undone", () => {
  writeSleep(1, sampleWrite(), meta({ kind: "import", toMessageId: 50 }));
  expect(undoLastSleep(1)).toBe("import");
  expect(countDerived(1).episodes).toBe(1);

  writeSleep(1, emptyWrite(), meta({ toMessageId: 60 }));
  clearMemory(1);
  expect(undoLastSleep(1)).toBe("cleared");
  expect(lastSleep(1)).toMatchObject({ kind: "clear", toMessageId: 60 });
});

test("memory of one chat never shows in another", () => {
  writeSleep(1, sampleWrite(), meta({ toMessageId: 50 }));
  expect(searchEpisodes(2, searchTerms("пельмени"))).toEqual([]);
  expect(getDigest(2)).toBeUndefined();
});
