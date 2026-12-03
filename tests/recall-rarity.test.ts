import { afterEach, beforeEach, expect, test } from "bun:test";
import { getConfig, setConfig } from "../src/config";
import {
  RECALL_TUNING,
  closeMemoryDb,
  embedItems,
  getMemoryDb,
  openMemoryDb,
  recallMemory,
  rememberMessage,
  writeSleep,
  type EmbedFn,
  type RecallInput,
} from "../src/memory";
import { testConfig } from "./helpers";
import { meta, msg, writeWithEpisodes } from "./memory-helpers";

const now = new Date("2026-12-01T09:00:00Z");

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

const recall = (text: string, partial: Partial<RecallInput> = {}) =>
  recallMemory(
    {
      chatId: 1,
      chatType: "supergroup",
      text,
      recent: [],
      transcriptIds: new Set(),
      now,
      ...partial,
    },
    { channels: { fts: true, vector: false } },
  );

const refs = async (text: string) =>
  (await recall(text)).items.map((item) => item.ref);

/** Архив из count сообщений Веры начиная с from. */
function seedArchive(count: number, text: (id: number) => string, from = 1) {
  getMemoryDb().transaction(() => {
    for (let id = from; id < from + count; id++) {
      rememberMessage(1, msg({ id, fromId: 9, from: "Вера", text: text(id) }));
    }
  })();
}

/** Тысяча сообщений, в каждом десятом мем: для этого чата это частое слово. */
function seedMemeChat(): void {
  seedArchive(1000, (id) =>
    id % 10 === 0 ? `смотри какой мем ${id}` : `обычная болтовня номер ${id}`,
  );
}

const episodes = (...items: Parameters<typeof writeWithEpisodes>[0]) =>
  writeSleep(1, writeWithEpisodes(items), meta()).episodeIds;

test("a common word does not open its tag, a rare one does", async () => {
  seedMemeChat();
  const [meme, shawarma] = episodes(
    { tags: ["мем"], text: "смеялись над картинкой" },
    { tags: ["шаверма"], text: "ели у вокзала" },
  );
  expect(meme).toBeDefined();
  expect(await refs("скинь мем")).toEqual([]);
  const block = await recall("где взять шаверму");
  expect(block.items.map((item) => item.ref)).toEqual([`episode:${shawarma}`]);
  expect(block.items[0]!.reason).toBe("слово «шаверма»");
});

test("a phrase counts only whole and only by its meaningful words", async () => {
  seedArchive(1000, (id) =>
    id % 10 === 0 ? `ну как дела у вас ${id}` : `обычная болтовня номер ${id}`,
  );
  const [, tea] = episodes(
    { tags: ["привет как дела"], text: "здоровались" },
    { tags: ["зеленый чай"], text: "сидели на балконе" },
  );
  expect(await refs("привет, как дела?")).toEqual([]);
  expect(await refs("налей чаю")).toEqual([]);
  expect(await refs("зеленый чай кончился")).toEqual([`episode:${tea}`]);
});

test("a named person needs a topic word to open their episode", async () => {
  rememberMessage(1, msg({ id: 1, fromId: 7, from: "Аня" }));
  const [bike] = episodes({ text: "Аня чинила велосипед", participants: [7] });
  expect(await refs("Аня, привет")).toEqual([]);
  expect(await refs("как там велосипед?")).toEqual([]);
  const block = await recall("Аня, как там велосипед?");
  expect(block.items.map((item) => item.ref)).toEqual([`episode:${bike}`]);
  expect(block.items[0]!.reason).toBe("упомянут Аня");
});

test("a name in another case is not a topic word", async () => {
  rememberMessage(1, msg({ id: 1, fromId: 7, from: "Сергей" }));
  episodes({ text: "позвали Сергея на дачу" });
  // Сергей не участник эпизода, а одного «позвали» мало
  expect(await refs("Сергея позвали?")).toEqual([]);
});

test("an explicit recall lowers the bar", async () => {
  const [kitchen] = episodes({ text: "сидели допоздна на кухне" });
  expect(await refs("кухня")).toEqual([]);
  const block = await recall("помнишь кухню?");
  expect(block.items.map((item) => item.ref)).toEqual([`episode:${kitchen}`]);
  expect(block.items[0]!.reason).toBe("просьба вспомнить");
});

test("the best match beats fresher and more important weak ones", async () => {
  const [badger, jam, coffee] = episodes(
    {
      date: "2025-06-02",
      importance: 2,
      tags: ["барсук"],
      text: "видели барсука у старой мельницы",
    },
    {
      date: "2026-11-30",
      importance: 5,
      text: "у мельницы застряли в пробке",
      firstMessageId: 11,
      lastMessageId: 20,
    },
    {
      date: "2026-11-29",
      importance: 5,
      text: "у мельницы купили кофе",
      firstMessageId: 21,
      lastMessageId: 30,
    },
  );
  const block = await recall("помнишь, как видели барсука у старой мельницы");
  expect(block.items.map((item) => item.ref)).toEqual([
    `episode:${badger}`,
    `episode:${jam}`,
    `episode:${coffee}`,
  ]);
  expect(block.items.map((item) => item.reason)).toEqual([
    "слово «барсук»",
    "просьба вспомнить",
    "просьба вспомнить",
  ]);
});

test("a tiny archive makes no word rare or common by itself", async () => {
  seedArchive(3, (id) => `опять лепим пельмени ${id}`);
  const [dumplings, rafting] = episodes(
    { tags: ["пельмени"], text: "лепили всей толпой" },
    {
      tags: ["сплав"],
      text: "сплавлялись на байдарках",
      firstMessageId: 11,
      lastMessageId: 20,
    },
  );
  // слово есть во всех трех сообщениях, но это еще не слово чата
  expect(await refs("пельмени")).toEqual([`episode:${dumplings}`]);
  // одно слово рассказа не редкость, а тег и два слова проходят
  expect(await refs("байдарки")).toEqual([]);
  expect(await refs("сплав")).toEqual([`episode:${rafting}`]);
  expect(await refs("сплавлялись на байдарках")).toEqual([
    `episode:${rafting}`,
  ]);

  const pseudo = RECALL_TUNING.pseudoMessages;
  RECALL_TUNING.pseudoMessages = 0;
  try {
    expect(await refs("пельмени")).toEqual([]);
  } finally {
    RECALL_TUNING.pseudoMessages = pseudo;
  }
});

test("a word becomes common once the archive grows", async () => {
  seedArchive(10, (id) => `обычная болтовня номер ${id}`);
  const [meme] = episodes({ tags: ["мем"], text: "смеялись над картинкой" });
  expect(await refs("скинь мем")).toEqual([`episode:${meme}`]);
  seedArchive(200, (id) => `опять мем ${id}`, 11);
  expect(await refs("скинь мем")).toEqual([]);
});

test("today's search skips common words", async () => {
  seedMemeChat();
  writeSleep(1, writeWithEpisodes([]), meta({ toMessageId: 1000 }));
  rememberMessage(1, msg({ id: 1001, text: "вот еще мем" }));
  rememberMessage(1, msg({ id: 1002, text: "шаверма за углом закрылась" }));
  const block = await recall("мем про шаверму");
  expect(block.today.map((message) => message.id)).toEqual([1002]);
});

test("meaning reorders items that matched words equally", async () => {
  const [grandma, dacha] = episodes(
    { tags: ["пельмени"], text: "лепили у бабушки", importance: 4 },
    {
      tags: ["пельмени"],
      text: "лепили на даче",
      firstMessageId: 11,
      lastMessageId: 20,
    },
  );
  // по смыслу запрос ближе ко второму эпизоду
  const embed: EmbedFn = async (texts) =>
    texts.map((text) => {
      const vector = new Float32Array(1024);
      vector[text.includes("бабушки") ? 1 : 0] = 1;
      return vector;
    });
  await embedItems(1, [`episode:${grandma}`, `episode:${dacha}`], embed);
  const ask = (vector: boolean) =>
    recallMemory(
      {
        chatId: 1,
        text: "пельмени",
        recent: [],
        transcriptIds: new Set(),
        now,
      },
      { embed, channels: { fts: true, vector } },
    );
  const order = async (vector: boolean) =>
    (await ask(vector)).items.map((item) => item.ref);
  expect(await order(false)).toEqual([
    `episode:${grandma}`,
    `episode:${dacha}`,
  ]);
  expect(await order(true)).toEqual([`episode:${dacha}`, `episode:${grandma}`]);
});
