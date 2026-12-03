import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getConfig, setConfig } from "../src/config";
import {
  RECALL_TUNING,
  closeMemoryDb,
  embedItems,
  getMemoryDb,
  openMemoryDb,
  recallMemory,
  rememberMessage,
  undoLastSleep,
  writeSleep,
  type EmbedFn,
  type RecallInput,
} from "../src/memory";
import { indexTerms } from "../src/text-search";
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

/** Меняет константы на время теста. */
async function withTuning(
  patch: Partial<typeof RECALL_TUNING>,
  run: () => Promise<void>,
): Promise<void> {
  const saved = { ...RECALL_TUNING };
  Object.assign(RECALL_TUNING, patch);
  try {
    await run();
  } finally {
    Object.assign(RECALL_TUNING, saved);
  }
}

/** У всех текстов один смысл: косинус всегда 1. */
const sameVector: EmbedFn = async (texts) =>
  texts.map(() => {
    const vector = new Float32Array(1024);
    vector[0] = 1;
    return vector;
  });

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
  rememberMessage(1, msg({ id: 2, fromId: 8, from: "Санек" }));
  episodes({ text: "позвали Сергея и Санька на дачу" });
  // никто из них не участник эпизода, а одного «позвали» мало
  expect(await refs("Сергея позвали?")).toEqual([]);
  expect(await refs("Санька позвали?")).toEqual([]);
});

test("a word that only looks like a name stays a topic word", async () => {
  rememberMessage(1, msg({ id: 1, fromId: 8, from: "Боря" }));
  const { episodeIds } = writeSleep(
    1,
    {
      ...writeWithEpisodes([{ text: "Боря варил борщ", participants: [8] }]),
      cardLines: {
        add: [
          {
            personId: 8,
            text: "любит готовить",
            source: 8,
            kind: "fact",
            since: "2026-11-01",
            sensitive: false,
            messageIds: [],
          },
        ],
        close: [],
      },
    },
    meta(),
  );
  const soup = `episode:${episodeIds[0]}`;
  // «борщ» похож на «Борю» по буквам, но Борю не называли
  const asked = await recall("помнишь борщ?");
  expect(asked.items.map((item) => [item.ref, item.reason])).toEqual([
    [soup, "просьба вспомнить"],
  ]);
  expect(asked.cards).toEqual([]);
  const named = await recall("Боря, помнишь борщ?");
  expect(named.items.map((item) => [item.ref, item.reason])).toEqual([
    [soup, "упомянут Боря"],
  ]);
  expect(named.cards.map((card) => card.name)).toEqual(["Боря"]);
});

test("a nickname is not named by a common word in another case", async () => {
  rememberMessage(1, msg({ id: 1, fromId: 8, from: "Боря" }));
  rememberMessage(1, msg({ id: 2, fromId: 9, from: "Вера" }));
  writeSleep(
    1,
    {
      ...writeWithEpisodes([]),
      cardLines: {
        add: [8, 9].map((personId) => ({
          personId,
          text: "держит кота",
          source: personId,
          kind: "fact" as const,
          since: "2026-11-01",
          sensitive: false,
          messageIds: [],
        })),
        close: [],
      },
      aliases: [
        { personId: 8, alias: "Май" },
        { personId: 9, alias: "Змей" },
      ],
    },
    meta(),
  );
  const cards = async (text: string) =>
    (await recall(text)).cards.map((card) => card.name);
  expect(await cards("что было в мае у реки")).toEqual([]);
  expect(await cards("опять змея в саду")).toEqual([]);
  expect(await cards("Май, привет")).toEqual(["Боря"]);
  expect(await cards("Змей, привет")).toEqual(["Вера"]);
});

test("names are read again after an undone sleep", async () => {
  rememberMessage(1, msg({ id: 1, fromId: 8, from: "Боря" }));
  const named = async (text: string) =>
    (await recall(text)).cards.map((card) => card.name);
  const card = {
    personId: 8,
    text: "держит кота",
    source: 8,
    kind: "fact" as const,
    since: "2026-11-01",
    sensitive: false,
    messageIds: [],
  };
  writeSleep(
    1,
    { ...writeWithEpisodes([]), cardLines: { add: [card], close: [] } },
    meta(),
  );
  writeSleep(
    1,
    { ...writeWithEpisodes([]), aliases: [{ personId: 8, alias: "Борщ" }] },
    meta(),
  );
  expect(await named("Борщ, привет")).toEqual(["Боря"]);
  // новое прозвище займет тот же id, а число имен не изменится
  undoLastSleep(1);
  writeSleep(
    1,
    { ...writeWithEpisodes([]), aliases: [{ personId: 8, alias: "Кекс" }] },
    meta(),
  );
  expect(await named("Борщ, привет")).toEqual([]);
  expect(await named("Кекс, привет")).toEqual(["Боря"]);
});

test("lore about a nickname goes into the named person's card", async () => {
  rememberMessage(1, msg({ id: 1, fromId: 8, from: "Боря" }));
  const lore = (text: string, sensitive: boolean) => ({
    text,
    source: 7,
    subject: sensitive ? 8 : ("chat" as const),
    kind: "joke" as const,
    triggers: ["Борщ"],
    since: "2026-11-01",
    sensitive,
    messageIds: [],
  });
  writeSleep(
    1,
    {
      ...writeWithEpisodes([]),
      cardLines: {
        add: Array.from({ length: 12 }, (_, i) => ({
          personId: 8,
          text: `строка ${i + 1}`,
          source: 8,
          kind: "fact" as const,
          since: "2026-11-01",
          sensitive: false,
          messageIds: [],
        })),
        close: [],
      },
      lore: {
        add: [
          lore("Борщом его прозвали после похода", false),
          lore("прозвище ему не нравится", true),
        ],
        close: [],
      },
      aliases: [{ personId: 8, alias: "Борщ" }],
    },
    meta(),
  );
  const card = async (speakerId: number) => {
    const block = await recall("Борщ, привет", { speakerId });
    expect(block.items).toEqual([]);
    return block.cards.find((c) => c.name === "Боря")!.lines;
  };
  const other = await card(7);
  expect(other).toHaveLength(12);
  expect(other[0]).toBe("строка 2");
  expect(other.at(-1)).toBe("Борщом его прозвали после похода");
  const own = await card(8);
  expect(own).toHaveLength(12);
  expect(own.slice(-2)).toEqual([
    "Борщом его прозвали после похода",
    "прозвище ему не нравится",
  ]);
  // без имени лор в карточку не идет
  const plain = await recall("привет", { speakerId: 8 });
  expect(plain.cards[0]!.lines.at(-1)).toBe("строка 12");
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

test("counts refresh after 200 new messages", async () => {
  seedArchive(1000, (id) => `обычная болтовня номер ${id}`);
  const [meme] = episodes({ tags: ["мем"], text: "смеялись над картинкой" });
  const opened = [`episode:${meme}`];
  // доля роста тут не срабатывает, остаются число сообщений и время
  await withTuning({ staleShare: 1 }, async () => {
    expect(await refs("скинь мем")).toEqual(opened);
    seedArchive(199, (id) => `опять мем ${id}`, 1001);
    expect(await refs("скинь мем")).toEqual(opened);
    seedArchive(2, (id) => `опять мем ${id}`, 1200);
    expect(await refs("скинь мем")).toEqual([]);
  });
});

test("counts refresh after an hour", async () => {
  seedArchive(1000, (id) => `обычная болтовня номер ${id}`);
  const [meme] = episodes({ tags: ["мем"], text: "смеялись над картинкой" });
  await withTuning({ staleShare: 1, staleMessages: 1e9 }, async () => {
    expect(await refs("скинь мем")).toEqual([`episode:${meme}`]);
    seedArchive(100, (id) => `опять мем ${id}`, 1001);
    expect(await refs("скинь мем")).toEqual([`episode:${meme}`]);
    const later = Date.now() + 61 * 60_000;
    const clock = spyOn(Date, "now").mockReturnValue(later);
    try {
      expect(await refs("скинь мем")).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });
});

test("counts refresh when another process writes the archive", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zhivchik-rarity-"));
  const path = join(dir, "memory.db");
  try {
    openMemoryDb(path);
    seedArchive(1000, (id) => `обычная болтовня номер ${id}`);
    const [meme] = episodes({ tags: ["мем"], text: "смеялись над картинкой" });
    const opened = [`episode:${meme}`];
    const never = { staleShare: 1, staleMessages: 1e9, staleMinutes: 1e9 };
    await withTuning(never, async () => {
      expect(await refs("скинь мем")).toEqual(opened);
      // свои записи без прироста счетчики не трогают
      seedArchive(100, (id) => `опять мем ${id}`, 1001);
      expect(await refs("скинь мем")).toEqual(opened);
      const other = new Database(path);
      try {
        const insert = other.query(
          `INSERT INTO messages (chat_id, id, from_id, from_name, is_bot,
             is_from_me, kind, text, date, norm)
           VALUES ('1', ?1, 9, 'Вера', 0, 0, 'text', ?2, 1, ?3)`,
        );
        for (let id = 1101; id <= 1200; id++) {
          const text = `опять мем ${id}`;
          insert.run(id, text, indexTerms(`${text} Вера`));
        }
      } finally {
        other.close();
      }
      expect(await refs("скинь мем")).toEqual([]);
    });
  } finally {
    closeMemoryDb();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a stem with an underscore is as common as its parts", async () => {
  seedArchive(1000, (id) =>
    id % 10 === 0 ? `пишет kot ivan ${id}` : `обычная болтовня номер ${id}`,
  );
  episodes({ tags: ["kot_ivan"], text: "переслали из канала" });
  expect(await refs("опять kot_ivan")).toEqual([]);
});

test("laughter never counts, even in two letters", async () => {
  const [laugh] = episodes({ tags: ["ах"], text: "ха ха хи ор" });
  await embedItems(1, [`episode:${laugh}`], sameVector);
  const ask = async (text: string) =>
    (
      await recallMemory(
        { chatId: 1, text, recent: [], transcriptIds: new Set(), now },
        { embed: sameVector },
      )
    ).items;
  expect(await ask("ха, хи, ор, ах")).toEqual([]);
  expect(await ask("помнишь, ха?")).toEqual([]);
});

test("short words count toward the query size", async () => {
  rememberMessage(1, msg({ id: 1, text: "где шаверма" }));
  const [ai, shawarma] = episodes(
    { tags: ["ИИ"], text: "обсуждали нейросети" },
    {
      tags: ["шаверма"],
      text: "ели у вокзала",
      firstMessageId: 11,
      lastMessageId: 20,
    },
  );
  expect(new Set(await refs("ИИ и шаверма"))).toEqual(
    new Set([`episode:${ai}`, `episode:${shawarma}`]),
  );
  // в поиск идет одно самое редкое слово, и это «ИИ»
  await withTuning({ maxQueryTerms: 1 }, async () => {
    expect(await refs("ИИ и шаверма")).toEqual([`episode:${ai}`]);
  });
});

test("a two-letter tag counts", async () => {
  const [ai] = episodes({ tags: ["ИИ"], text: "обсуждали нейросети" });
  const block = await recall("что там с ИИ?");
  expect(block.items.map((item) => [item.ref, item.reason])).toEqual([
    [`episode:${ai}`, "слово «ИИ»"],
  ]);
});

test("meaning alone needs an explicit recall with a topic word", async () => {
  rememberMessage(1, msg({ id: 1, fromId: 7, from: "Аня" }));
  const [cinema] = episodes({ text: "Аня ходила в кино", participants: [7] });
  await embedItems(1, [`episode:${cinema}`], sameVector);
  const queries: string[] = [];
  const embed: EmbedFn = async (texts) => {
    queries.push(...texts);
    return sameVector(texts);
  };
  const ask = async (text: string, recent: string[] = []) =>
    (
      await recallMemory(
        { chatId: 1, text, recent, transcriptIds: new Set(), now },
        { embed },
      )
    ).items.map((item) => item.ref);
  const opened = [`episode:${cinema}`];

  expect(await ask("Аня, помнишь?")).toEqual([]);
  expect(await ask("помнишь?", ["Аня вчера опять про кино"])).toEqual([]);
  // от слов просьбы не остается обломков вроде «ть» или «шь»
  expect(await ask("Аня, вспомнишь?")).toEqual([]);
  expect(await ask("не могу вспомнить")).toEqual([]);
  expect(await ask("напомните")).toEqual([]);
  expect(await ask("помнишь каток?")).toEqual(opened);
  // последние реплики в смысл не идут
  expect(queries.join(" ")).not.toContain("вчера");
  // «когда мы» и напоминание на завтра не просьба вспомнить
  expect(await ask("когда мы пойдем на каток?")).toEqual([]);
  expect(await ask("напомни завтра про каток")).toEqual([]);
  expect(await ask("напомни, что было на катке")).toEqual(opened);
});

test("vector candidates are counted after the date filter", async () => {
  const may = { date: "2026-05-10", text: "сидели на балконе" };
  const ids = episodes(
    ...Array.from({ length: 25 }, (_, i) => ({
      date: "2026-08-10",
      text: `сидели летом ${i}`,
      firstMessageId: i * 10 + 101,
      lastMessageId: i * 10 + 110,
    })),
    may,
  );
  // летние ближе к запросу, майский дальше, но тоже похож
  const embed: EmbedFn = async (texts) =>
    texts.map((text) => {
      const vector = new Float32Array(1024);
      vector[0] = 1;
      vector[1] = text.includes("балконе") ? 1 : 0;
      return vector;
    });
  await embedItems(
    1,
    ids.map((id) => `episode:${id}`),
    embed,
  );
  const block = await recallMemory(
    {
      chatId: 1,
      text: "помнишь посиделки в мае?",
      recent: [],
      transcriptIds: new Set(),
      now,
    },
    { embed },
  );
  expect(block.items.map((item) => item.ref)).toEqual([
    `episode:${ids.at(-1)}`,
  ]);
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
