import { afterEach, beforeEach, expect, test } from "bun:test";
import { getConfig, setConfig } from "../src/config";
import {
  EMBED_TIMEOUT_MS,
  closeMemoryDb,
  detectMentions,
  embedItems,
  getEpisode,
  getMemoryDb,
  openMemoryDb,
  recallMemory,
  recordMentions,
  rememberMessage,
  writeSleep,
  type EmbedFn,
  type MemoryBlock,
  type MemoryItem,
  type MemoryWrite,
  type RecallInput,
} from "../src/memory";
import { testConfig } from "./helpers";
import {
  emptyWrite,
  fakeEmbed,
  meta,
  msg,
  sampleWrite,
  writeWithEpisodes,
} from "./memory-helpers";

const now = new Date("2026-12-01T09:00:00Z");
const hoursLater = (hours: number) =>
  new Date(now.getTime() + hours * 3_600_000);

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

function input(partial: Partial<RecallInput> = {}): RecallInput {
  return {
    chatId: 1,
    chatType: "supergroup",
    text: "",
    recent: [],
    transcriptIds: new Set(),
    now,
    ...partial,
  };
}

const recall = (
  partial: Partial<RecallInput>,
  opts: Parameters<typeof recallMemory>[1] = {},
) => recallMemory(input(partial), { embed: fakeEmbed, ...opts });

const refs = async (partial: Partial<RecallInput>) =>
  (await recall(partial)).items.map((item) => item.ref);

const sameVector: EmbedFn = async (texts) =>
  texts.map(() => {
    const vector = new Float32Array(1024);
    vector[0] = 1;
    return vector;
  });

type LoreInput = MemoryWrite["lore"]["add"][number];

function loreItem(partial: Partial<LoreInput> = {}): LoreInput {
  return {
    text: "в чате шутят про кота",
    source: "observation",
    subject: "chat",
    kind: "joke",
    triggers: ["кот"],
    since: "2026-11-01",
    sensitive: false,
    messageIds: [],
    ...partial,
  };
}

function cardLine(personId: number, text: string, sensitive = false) {
  return {
    personId,
    text,
    source: personId,
    kind: "fact" as const,
    since: "2026-11-01",
    sensitive,
    messageIds: [],
  };
}

function blockWith(item: Partial<MemoryItem> & { ref: string }): MemoryBlock {
  return {
    cards: [],
    items: [
      {
        date: "2026-11-01",
        text: "",
        reason: "",
        quotes: [],
        triggers: [],
        ...item,
      },
    ],
    today: [],
    remember: [],
    forget: [],
    injected: [item.ref],
  };
}

function seedPelmeni(): number {
  return writeSleep(1, sampleWrite(), meta()).episodeIds[0]!;
}

test("nothing but the digest when nothing matches", async () => {
  seedPelmeni();
  const block = await recall({ text: "как дела" });
  expect(block.digest).toBe("выжимка");
  expect(block.items).toEqual([]);
  expect(block.cards).toEqual([]);
  expect(block.today).toEqual([]);
});

test("an episode passes on a tag hit and brings its quotes", async () => {
  const pelmeniId = seedPelmeni();
  const block = await recall({ text: "опять пельмени заказываем" });
  expect(block.items[0]!.ref).toBe(`episode:${pelmeniId}`);
  expect(block.items[0]!.quotes).toEqual(["тесто уже готово"]);
  expect(block.injected).toEqual([`episode:${pelmeniId}`]);

  rememberMessage(
    1,
    msg({ id: 4, from: "Федя", text: "пельмени лепим вдвоем" }),
  );
  const withArchive = await recall({ text: "опять пельмени заказываем" });
  expect(withArchive.items[0]!.quotes).toEqual(["Федя: пельмени лепим вдвоем"]);
});

test("a vector only candidate stays out without an explicit recall", async () => {
  const [night] = writeSleep(
    1,
    writeWithEpisodes([{ text: "сидели допоздна", tags: ["посиделки"] }]),
    meta(),
  ).episodeIds;
  await embedItems(1, [`episode:${night}`], sameVector);

  const block = await recall(
    { text: "тот вечер на кухне" },
    { embed: sameVector },
  );
  expect(block.items).toEqual([]);
  const asked = await recall(
    { text: "помнишь тот вечер на кухне" },
    { embed: sameVector },
  );
  expect(asked.items.map((item) => item.ref)).toEqual([`episode:${night}`]);
});

test("vector hits of closed memory stay out", async () => {
  const [lore] = writeSleep(
    1,
    {
      ...emptyWrite(),
      lore: {
        add: [loreItem({ text: "сидели допоздна", triggers: ["посиделки"] })],
        close: [],
      },
    },
    meta(),
  ).loreIds;
  await embedItems(1, [`lore:${lore}`], sameVector);
  const ask = () =>
    recall({ text: "помнишь тот вечер" }, { embed: sameVector });
  expect((await ask()).items).toHaveLength(1);

  writeSleep(
    1,
    {
      ...emptyWrite(),
      lore: { add: [], close: [{ id: lore!, reason: "outdated" }] },
    },
    meta(),
  );
  expect((await ask()).items).toEqual([]);
});

test("at most three items, one per episode", async () => {
  const write = writeWithEpisodes(
    Array.from({ length: 5 }, (_, i) => ({
      tags: ["пельмени"],
      text: `пельмени номер ${i}`,
      firstMessageId: i * 10 + 1,
      lastMessageId: i * 10 + 10,
    })),
  );
  write.lore.add.push({
    ...loreItem({ text: "пельмени по пятницам", triggers: ["пельмени"] }),
    episodeIndex: 4,
  });
  const { episodeIds, loreIds } = writeSleep(1, write, meta());

  const block = await recall({ text: "пельмени" });
  expect(block.items).toHaveLength(3);
  const episodeOf = (ref: string) =>
    ref === `lore:${loreIds[0]}` ? `episode:${episodeIds[4]}` : ref;
  expect(new Set(block.items.map((item) => episodeOf(item.ref))).size).toBe(3);
});

test("equal candidates prefer different people", async () => {
  writeSleep(
    1,
    writeWithEpisodes(
      [8, 9, 7, 7, 7].map((person) => ({
        tags: ["пельмени"],
        text: "лепили пельмени",
        participants: [person],
      })),
    ),
    meta(),
  );
  const block = await recall({ text: "пельмени" });
  const people = block.items.map(
    (item) => getEpisode(Number(item.ref.split(":")[1]))!.participants[0],
  );
  expect(people.sort()).toEqual([7, 8, 9]);
});

test("a mentioned item stays out for a day", async () => {
  seedPelmeni();
  const first = await recall({ text: "пельмени" });
  expect(first.items).toHaveLength(1);
  recordMentions(1, first, "ну как тогда с пельменями", now);
  expect((await recall({ text: "пельмени" })).items).toEqual([]);
  expect(
    (await recall({ text: "пельмени", now: hoursLater(25) })).items,
  ).toHaveLength(1);
});

test("cards for the speaker, the addressee and named people only", async () => {
  [
    [7, "Федя"],
    [8, "Боря"],
    [9, "Вера"],
    [10, "Гена"],
  ].forEach(([fromId, from], index) =>
    rememberMessage(
      1,
      msg({ id: index + 1, fromId: fromId as number, from: from as string }),
    ),
  );
  writeSleep(
    1,
    {
      ...emptyWrite(),
      cardLines: {
        add: [
          cardLine(7, "держит фикус на окне"),
          cardLine(8, "водит трамвай"),
          cardLine(8, "лечит зуб", true),
          cardLine(9, "играет на гитаре"),
          cardLine(9, "ищет работу", true),
          cardLine(10, "живет за городом"),
        ],
        close: [],
      },
      aliases: [{ personId: 7, alias: "фикус" }],
    },
    meta(),
  );

  const block = await recall({
    text: "фикус, глянь",
    speakerId: 8,
    addresseeId: 9,
  });
  expect(block.cards.map((c) => c.name).sort()).toEqual([
    "Боря",
    "Вера",
    "Федя",
  ]);
  const lines = Object.fromEntries(block.cards.map((c) => [c.name, c.lines]));
  expect(lines["Боря"]).toEqual(["водит трамвай", "лечит зуб"]);
  expect(lines["Вера"]).toEqual(["играет на гитаре"]);
});

test("sensitive lore only about the speaker, sensitive episodes only in private", async () => {
  const { loreIds, episodeIds } = writeSleep(
    1,
    {
      ...writeWithEpisodes([
        { tags: ["ссора"], text: "поссорились", sensitive: true },
      ]),
      lore: {
        add: [
          loreItem({
            text: "должен денег",
            source: 7,
            subject: 7,
            kind: "fact",
            triggers: ["долг"],
            sensitive: true,
          }),
        ],
        close: [],
      },
    },
    meta(),
  );
  expect(await refs({ text: "какие долги", speakerId: 7 })).toEqual([
    `lore:${loreIds[0]}`,
  ]);
  expect(await refs({ text: "какие долги", speakerId: 8 })).toEqual([]);
  expect(await refs({ text: "опять ссора", chatType: "supergroup" })).toEqual(
    [],
  );
  expect(await refs({ text: "опять ссора", chatType: "private" })).toEqual([
    `episode:${episodeIds[0]}`,
  ]);
});

test("today means messages the sleep has not read yet", async () => {
  writeSleep(1, emptyWrite(), meta({ toMessageId: 50 }));
  rememberMessage(1, msg({ id: 40, text: "шашлык в субботу" }));
  rememberMessage(1, msg({ id: 60, text: "шашлык отменяется" }));
  rememberMessage(1, msg({ id: 70, text: "так что с шашлыком" }));
  const block = await recall({ text: "шашлык", transcriptIds: new Set([70]) });
  expect(block.today.map((m) => m.id)).toEqual([60]);
});

test("notes that the sleep has not read yet go into the block", async () => {
  rememberMessage(1, msg({ id: 1, fromId: 7, from: "Федя" }));
  getMemoryDb().run(
    `INSERT INTO notes (chat_id, kind, text, author_id, created_at)
     VALUES ('1', 'remember', 'у меня новый номер', 7, 'x'),
            ('1', 'forget', 'про вписку', 7, 'x')`,
  );
  const block = await recall({ text: "как дела" });
  expect(block.remember).toEqual(["Федя: у меня новый номер"]);
  expect(block.forget).toEqual(["про вписку"]);
});

test("a hanging embedding api does not delay recall", async () => {
  const id = seedPelmeni();
  await embedItems(1, [`episode:${id}`], fakeEmbed);
  const started = performance.now();
  const block = await recallMemory(input({ text: "пельмени" }), {
    embed: () => new Promise(() => {}),
  });
  expect(performance.now() - started).toBeLessThan(EMBED_TIMEOUT_MS + 150);
  expect(block.items).toHaveLength(1);
});

test("dates narrow episodes", async () => {
  const { episodeIds } = writeSleep(
    1,
    writeWithEpisodes([
      { date: "2026-05-10", tags: ["шашлык"], text: "жарили шашлык" },
      { date: "2026-08-10", tags: ["шашлык"], text: "снова шашлык" },
    ]),
    meta(),
  );
  await embedItems(
    1,
    episodeIds.map((id) => `episode:${id}`),
    fakeEmbed,
  );
  expect(await refs({ text: "шашлык в мае" })).toEqual([
    `episode:${episodeIds[0]}`,
  ]);
  expect(await refs({ text: "шашлык" })).toHaveLength(2);
});

test("dated messages still find lore that is true now", async () => {
  const [cat] = writeSleep(
    1,
    {
      ...emptyWrite(),
      lore: {
        add: [loreItem({ since: "2026-03-01" })],
        close: [],
      },
    },
    meta(),
  ).loreIds;
  await embedItems(1, [`lore:${cat}`], fakeEmbed);
  expect(await refs({ text: "кот вчера опять орал" })).toEqual([`lore:${cat}`]);
  expect(await refs({ text: "кот в мае орал" })).toEqual([`lore:${cat}`]);
  expect(await refs({ text: "кот в феврале орал" })).toEqual([]);
});

test("today does not narrow recall", async () => {
  const [movie] = writeSleep(
    1,
    writeWithEpisodes([
      { date: "2026-11-20", tags: ["кино"], text: "ходили в кино" },
    ]),
    meta(),
  ).episodeIds;
  expect(await refs({ text: "сегодня опять про кино" })).toEqual([
    `episode:${movie}`,
  ]);
});

test("a long block loses today first, then the weakest items", async () => {
  const long = "очень длинный рассказ ".repeat(200);
  writeSleep(
    1,
    {
      ...writeWithEpisodes(
        [1, 2, 3].map((i) => ({
          tags: ["пельмени"],
          text: `${long}${i}`,
          firstMessageId: i * 10 + 1,
          lastMessageId: i * 10 + 10,
        })),
      ),
      digest: "выжимка",
    },
    meta({ toMessageId: 100 }),
  );
  for (let id = 101; id <= 103; id++) {
    rememberMessage(1, msg({ id, text: `пельмени ${long}` }));
  }
  const block = await recall({ text: "пельмени" });
  expect(block.today).toEqual([]);
  expect(block.items.length).toBeLessThan(3);
  expect(block.items.length).toBeGreaterThan(0);
  expect(block.digest).toBe("выжимка");
});

test("recall stays fast on a big chat", async () => {
  const words = [
    "пельмени",
    "шашлык",
    "кино",
    "дача",
    "работа",
    "кот",
    "футбол",
    "отпуск",
    "ремонт",
    "концерт",
  ];
  getMemoryDb().transaction(() => {
    for (let id = 1; id <= 50_000; id++) {
      rememberMessage(
        1,
        msg({ id, text: `сообщение ${id} про ${words[id % words.length]}` }),
      );
    }
  })();
  writeSleep(
    1,
    writeWithEpisodes(
      Array.from({ length: 5_000 }, (_, i) => ({
        date: `2026-${String((i % 11) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`,
        text: `эпизод ${i} про ${words[i % words.length]}`,
        tags: [words[i % words.length]!],
        firstMessageId: i * 10 + 1,
        lastMessageId: i * 10 + 10,
      })),
    ),
    // Сон давно не приходил, и сегодняшний поиск идет почти по всему архиву.
    meta({ toMessageId: 5_000 }),
  );

  const started = performance.now();
  const block = await recallMemory(input({ text: "пельмени в мае" }), {
    channels: { fts: true, vector: false },
  });
  expect(performance.now() - started).toBeLessThan(200);
  expect(block.items.length).toBeGreaterThan(0);
}, 30_000);

test("mentions are detected by triggers and quotes", () => {
  expect(
    detectMentions(
      blockWith({ ref: "lore:1", triggers: ["пельмень"] }),
      "опять ваши пельмени",
    ),
  ).toEqual(["lore:1"]);
  expect(
    detectMentions(
      blockWith({ ref: "lore:1", triggers: ["пельмень"] }),
      "пошли в кино",
    ),
  ).toEqual([]);
  expect(
    detectMentions(
      blockWith({ ref: "episode:2", quotes: ["Федя: тесто уже готово"] }),
      "а тесто правда готово?",
    ),
  ).toEqual(["episode:2"]);
});
