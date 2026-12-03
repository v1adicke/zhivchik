import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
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
  renderMemoryBlock,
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
  BOT_ID,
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

const EVERYDAY = `привет всем кто сегодня просто надо спать думаю думаешь ахаха
  пошли гулять работа дома вечером купить хлеб магазин погода холодно устал
  кофе чай встреча опоздал автобус машина друг мама брат кино музыка песня
  игра книга учеба экзамен пара препод ужин обед пицца суп утро ночь день
  неделя выходные суббота праздник подарок телефон интернет фото видео смешно
  весело нормально ладно давай согласен идет пойду иду знаю хочу могу будет
  сказал говорит видел слышал забыл спокойной поспать что ты где`.split(/\s+/);
const THINGS = `шаверма байкал гитара приставка аквариум бильярд квест караоке
  палатка самокат шахматы покер боулинг сауна рыбалка шашлык пельмени
  хоккей пейнтбол батут`.split(/\s+/);

/** Тысячи эпизодов и пунктов лора из повседневных слов, как в живом чате. */
function seedEverydayMemory(): {
  rafting: number;
  pumpkin: number;
  gena: number;
} {
  let seed = 1;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const pick = <T>(items: T[], count: number): T[] =>
    Array.from(
      { length: count },
      () => items[Math.floor(random() * items.length)]!,
    );
  [
    [7, "Аня"],
    [8, "Боря"],
    [9, "Вера"],
    [11, "Гена"],
  ].forEach(([fromId, from], index) =>
    rememberMessage(
      1,
      msg({ id: index + 1, fromId: fromId as number, from: from as string }),
    ),
  );

  const write = writeWithEpisodes(
    Array.from({ length: 4000 }, (_, i) => ({
      date: `2026-${String((i % 10) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`,
      text: pick(EVERYDAY, 12).join(" "),
      tags: pick(THINGS, 2),
      participants: pick([7, 8, 9], 2),
      quotes: [{ messageId: 1, text: pick(EVERYDAY, 6).join(" ") }],
      firstMessageId: i * 10 + 1,
      lastMessageId: i * 10 + 10,
    })),
  );
  write.episodes.push(
    {
      ...write.episodes[0]!,
      text: "сплавлялись на байдарках по реке",
      tags: ["сплав", "байдарка"],
      participants: [8],
    },
    {
      ...write.episodes[0]!,
      text: "чинил старый велосипед в гараже",
      tags: ["велосипед"],
      participants: [11],
    },
  );
  write.lore.add = Array.from({ length: 1000 }, () =>
    loreItem({
      text: pick(EVERYDAY, 10).join(" "),
      triggers: pick(THINGS, 1),
    }),
  );
  write.lore.add.push(
    loreItem({ text: "Боря вечно выращивает тыквы", triggers: ["тыква"] }),
  );
  write.aliases = [{ personId: 11, alias: "фикус" }];
  const { episodeIds, loreIds } = writeSleep(1, write, meta());
  return {
    rafting: episodeIds.at(-2)!,
    gena: episodeIds.at(-1)!,
    pumpkin: loreIds.at(-1)!,
  };
}

test("a big everyday memory stays out of neutral messages", async () => {
  const seeded = seedEverydayMemory();
  const recent = [
    "пошли гулять вечером",
    "я на работе до вечера, потом домой",
    "кто купит хлеб в магазине",
  ];
  for (const text of [
    "привет всем",
    "ахаха",
    "а ты что думаешь?",
    "кто сегодня идет?",
    "надо просто поспать",
    "ладно, давай",
    "всем спокойной ночи, пойду спать",
  ]) {
    expect({ text, refs: await refs({ text, recent }) }).toEqual({
      text,
      refs: [],
    });
  }

  // в большой памяти одного слова мало, даже если это тег
  expect(await refs({ text: "когда снова на сплав?", recent })).toEqual([]);
  expect(
    await refs({ text: "когда снова на сплав на байдарках?", recent }),
  ).toEqual([`episode:${seeded.rafting}`]);
  expect(await refs({ text: "кто там выращивает тыквы?", recent })).toEqual([
    `lore:${seeded.pumpkin}`,
  ]);
  expect(await refs({ text: "фикус, ты где?", recent })).toEqual([]);
  expect(
    await refs({ text: "фикус, как там велосипед в гараже?", recent }),
  ).toEqual([`episode:${seeded.gena}`]);
}, 30_000);

test("only the target and its reply parent open the gate", async () => {
  const seeded = seedEverydayMemory();
  const text = "а ты что думаешь?";
  const plan = "погнали в субботу на сплав на байдарках";
  expect(await refs({ text, recent: [plan] })).toEqual([]);
  expect(await refs({ text, parent: plan, recent: [] })).toEqual([
    `episode:${seeded.rafting}`,
  ]);
}, 30_000);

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
  // в архиве всего три сообщения, и все про пельмени: одного слова мало
  const block = await recall({ text: "длинный рассказ про пельмени" });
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
  // слова из списка есть в каждом десятом сообщении, это слова этого чата
  getMemoryDb().transaction(() => {
    for (let id = 1; id <= 50_000; id++) {
      const text =
        id % 10_000 === 0
          ? `шаверма с сыром ${id}`
          : `сообщение ${id} про ${words[id % words.length]}`;
      rememberMessage(1, msg({ id, text }));
    }
  })();
  writeSleep(
    1,
    writeWithEpisodes(
      Array.from({ length: 5_000 }, (_, i) => ({
        date: `2026-${String((i % 11) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`,
        text: `эпизод ${i} про ${words[i % words.length]}`,
        tags: [
          words[i % words.length]!,
          ...(i % 100 === 0 ? ["шаверма", "сыр"] : []),
        ],
        firstMessageId: i * 10 + 1,
        lastMessageId: i * 10 + 10,
      })),
    ),
    // Сон давно не приходил, и сегодняшний поиск идет почти по всему архиву.
    meta({ toMessageId: 5_000 }),
  );

  const started = performance.now();
  const block = await recallMemory(input({ text: "шаверма с сыром в мае" }), {
    channels: { fts: true, vector: false },
  });
  expect(performance.now() - started).toBeLessThan(200);
  expect(block.items.length).toBeGreaterThan(0);
}, 30_000);

test("a failing mention log never breaks the reply", () => {
  getMemoryDb().run("DROP TABLE mentions");
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(() =>
      recordMentions(
        1,
        blockWith({ ref: "lore:1", triggers: ["пельмень"] }),
        "опять пельмени",
        now,
      ),
    ).not.toThrow();
    expect(errors).toHaveBeenCalled();
  } finally {
    errors.mockRestore();
  }
});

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

describe("the bot's own name", () => {
  const BOT = "Бублик";
  const NICK = "Шнурок";

  beforeEach(() => {
    setConfig(testConfig({ timezoneOffsetHours: 3, name: BOT }));
    rememberMessage(1, msg({ id: 1, fromId: 7, from: "Аня" }));
    rememberMessage(1, msg({ id: 2, fromId: 8, from: "Боря" }));
  });

  const recallBot = (text: string, partial: Partial<RecallInput> = {}) =>
    recall({ text, botId: BOT_ID, speakerId: 7, ...partial });

  test("names of the bot open nothing and bring no bot card", async () => {
    writeSleep(
      1,
      {
        ...writeWithEpisodes([
          {
            text: `${BOT} и ${NICK} лепили пельмени`,
            participants: [BOT_ID, 7],
          },
        ]),
        cardLines: {
          add: [cardLine(BOT_ID, "любит порядок")],
          close: [],
        },
        aliases: [{ personId: BOT_ID, alias: NICK }],
      },
      meta(),
    );
    for (const text of [
      `${BOT}, а как же пельмени`,
      `что скажешь, ${NICK}?`,
      `ну а Шнурку что?`,
      `у Шнурка что слышно?`,
      `${BOT}у пельмени понравились`,
    ]) {
      const block = await recallBot(text, { addresseeId: BOT_ID });
      expect(block.items).toEqual([]);
      expect(block.cards).toEqual([]);
    }
  });

  test("a tag made of the bot's name alone does not pass", async () => {
    writeSleep(
      1,
      writeWithEpisodes([{ tags: [BOT], text: `${BOT} нашел кота` }]),
      meta(),
    );
    expect((await recallBot(`${BOT}, нарисуй кота`)).items).toEqual([]);
  });

  test("a trigger with the bot's name passes on its other words", async () => {
    const { loreIds } = writeSleep(
      1,
      {
        ...emptyWrite(),
        lore: {
          add: [
            loreItem({
              text: "шутка про полет",
              triggers: [`${BOT} в космосе`],
            }),
          ],
          close: [],
        },
      },
      meta(),
    );
    const ref = `lore:${loreIds[0]}`;
    expect(
      await refs({ text: `${BOT}, расскажи про космос`, botId: BOT_ID }),
    ).toEqual([ref]);
    expect(await refs({ text: `${BOT}, как дела`, botId: BOT_ID })).toEqual([]);
  });

  test("the bot's name does not count toward shared words", async () => {
    writeSleep(
      1,
      writeWithEpisodes([{ text: `${BOT} любит шаверму` }]),
      meta(),
    );
    expect(await refs({ text: `${BOT} шаверма`, botId: BOT_ID })).toEqual([]);
    expect(await refs({ text: `${BOT} шаверма` })).toEqual([]);
  });

  test("the name is cut from the vector query", async () => {
    const id = writeSleep(
      1,
      {
        ...writeWithEpisodes([{ text: "лепили пельмени" }]),
        aliases: [{ personId: BOT_ID, alias: NICK }],
      },
      meta(),
    ).episodeIds[0]!;
    await embedItems(1, [`episode:${id}`], fakeEmbed);
    const queries: string[] = [];
    await recall(
      { text: `${BOT}у пельмени, ${NICK}`, botId: BOT_ID },
      {
        embed: async (texts) => {
          queries.push(...texts);
          return fakeEmbed(texts);
        },
      },
    );
    expect(queries.join(" ")).not.toContain("Бублик");
    expect(queries.join(" ")).toContain("пельмени");
  });

  test("only the subject makes lore a person's", async () => {
    const { loreIds } = writeSleep(
      1,
      {
        ...emptyWrite(),
        lore: {
          add: [
            loreItem({
              text: "Аня и Боря про гитару",
              triggers: [],
              source: 7,
              subject: 8,
            }),
          ],
          close: [],
        },
      },
      meta(),
    );
    expect(await refs({ text: "Боря" })).toEqual([]);
    expect(await refs({ text: "Аня, что с гитарой?" })).toEqual([]);
    expect(await refs({ text: "Боря, что с гитарой?" })).toEqual([
      `lore:${loreIds[0]}`,
    ]);
  });

  test("a real person with a topic still opens their episode", async () => {
    const id = writeSleep(
      1,
      writeWithEpisodes([
        { text: `${BOT} и Аня ходили в кино`, participants: [BOT_ID, 7] },
      ]),
      meta(),
    ).episodeIds[0]!;
    expect(await refs({ text: "Аня", botId: BOT_ID })).toEqual([]);
    expect(await refs({ text: "Аня, как кино?", botId: BOT_ID })).toEqual([
      `episode:${id}`,
    ]);
  });

  test("a member who shares the bot's name is not named by it", async () => {
    rememberMessage(1, msg({ id: 3, fromId: 12, from: "Аня Бубликова" }));
    writeSleep(
      1,
      {
        ...writeWithEpisodes([
          { text: "Аня ходила в кино", participants: [12] },
        ]),
        cardLines: { add: [cardLine(12, "любит кино")], close: [] },
      },
      meta(),
    );
    for (const text of [`что скажешь, ${BOT}?`, `${BOT}у нарисуй кота`]) {
      const block = await recallBot(text);
      expect(block.items).toEqual([]);
      expect(block.cards).toEqual([]);
    }
  });

  test("inflected forms with a fleeting vowel are cut too", async () => {
    writeSleep(
      1,
      {
        ...writeWithEpisodes([{ text: "подарили Шнурку новую шапку" }]),
        aliases: [{ personId: BOT_ID, alias: NICK }],
      },
      meta(),
    );
    expect(
      await refs({ text: "Шнурку нравится шапка?", botId: BOT_ID }),
    ).toEqual([]);
    // прозвище из конфига вырезается в любом месте
    setConfig(testConfig({ timezoneOffsetHours: 3, aliases: [NICK] }));
    expect((await recallBot("у Шнурка шапка?")).items).toEqual([]);

    setConfig(testConfig({ timezoneOffsetHours: 3, name: "Санек" }));
    writeSleep(
      1,
      writeWithEpisodes([{ text: "Санька просили спеть песню" }]),
      meta(),
    );
    expect(await refs({ text: "Санька, спой песню", botId: BOT_ID })).toEqual(
      [],
    );
  });

  describe("stored aliases", () => {
    const tagged = (tag: string, text: string, alias: string) =>
      writeSleep(
        1,
        {
          ...writeWithEpisodes([{ tags: [tag], text }]),
          aliases: [{ personId: BOT_ID, alias }],
        },
        meta(),
      ).episodeIds[0]!;

    test("a one-word alias is cut only when it addresses the bot", async () => {
      const id = tagged("котик", "рисовали котика", "Котик");
      expect(await refs({ text: "нарисуй котика", botId: BOT_ID })).toEqual([
        `episode:${id}`,
      ]);
      expect(
        await refs({ text: "Котик, нарисуй что-нибудь", botId: BOT_ID }),
      ).toEqual([]);
      expect(
        await refs({ text: "нарисуй что-нибудь, котик?", botId: BOT_ID }),
      ).toEqual([]);
    });

    test("an alias shorter than four letters is ignored", async () => {
      const id = tagged("кот", "рисовали кота", "Кот");
      expect(
        await refs({ text: "Кот, нарисуй что-нибудь", botId: BOT_ID }),
      ).toEqual([`episode:${id}`]);
    });

    test("a phrase alias is cut only when all its words are there", async () => {
      const id = tagged("пельмени", "лепили пельмени", "Мистер Пельмень");
      expect(await refs({ text: "пельмени", botId: BOT_ID })).toEqual([
        `episode:${id}`,
      ]);
      expect(
        await refs({ text: "мистер пельмень, как дела", botId: BOT_ID }),
      ).toEqual([]);
    });
  });

  test("the telegram name is cut when the config name differs", async () => {
    writeSleep(
      1,
      writeWithEpisodes([{ tags: ["Шурик"], text: "Шурик нашел кота" }]),
      meta(),
    );
    const text = "Шурик, нарисуй кота";
    expect(await refs({ text, botId: BOT_ID })).toHaveLength(1);
    expect(await refs({ text, botId: BOT_ID, botName: "Шурик" })).toEqual([]);
  });

  test("names are cut from parent, recent, username and nickname", async () => {
    const id = writeSleep(
      1,
      {
        ...writeWithEpisodes([{ text: "лепили пельмени" }]),
        aliases: [{ personId: BOT_ID, alias: NICK }],
      },
      meta(),
    ).episodeIds[0]!;
    await embedItems(1, [`episode:${id}`], fakeEmbed);
    const queries: string[] = [];
    const embed: EmbedFn = async (texts) => {
      queries.push(...texts);
      return fakeEmbed(texts);
    };
    await recall(
      {
        text: "@bublik_bot пельмени",
        parent: `${BOT}, как пельмени`,
        recent: [`${NICK}, ну что`, "Бубликом пельмени"],
        botId: BOT_ID,
        botUsername: "bublik_bot",
      },
      { embed },
    );
    const query = queries.join(" ");
    for (const word of ["Бублик", NICK, "bublik_bot"]) {
      expect(query).not.toContain(word);
    }
    expect(query).toContain("пельмени");
    queries.length = 0;
    await recall({ text: `${BOT}?`, botId: BOT_ID }, { embed });
    expect(queries).toEqual([]);
  });

  test("the today search ignores the bot's name", async () => {
    rememberMessage(1, msg({ id: 50, fromId: 7, text: `${BOT} пришел` }));
    expect((await recallBot(`${BOT}, ну?`)).today).toEqual([]);
  });

  test("a trigger with the bot's name starts the cooldown", async () => {
    const { loreIds } = writeSleep(
      1,
      {
        ...emptyWrite(),
        lore: {
          add: [
            loreItem({
              text: "шутка про полет",
              triggers: [`${BOT} в космосе`],
            }),
          ],
          close: [],
        },
      },
      meta(),
    );
    const block = await recallBot("расскажи про космос");
    expect(block.injected).toEqual([`lore:${loreIds[0]}`]);
    expect(detectMentions(block, "космос это моя тема")).toEqual(
      block.injected,
    );
  });
});

describe("the block budget", () => {
  const FULL_NOTE = "длинная просьба про что-то важное ".repeat(10).trim();

  function addNotes(count: number, text = (i: number) => `${FULL_NOTE} ${i}`) {
    for (let i = 1; i <= count; i++) {
      getMemoryDb().run(
        `INSERT INTO notes (chat_id, kind, text, author_id, created_at)
         VALUES ('1', ?, ?, 7, 'x')`,
        [i % 2 ? "remember" : "forget", text(i)],
      );
    }
  }

  function seedPelmeniItems(count: number, digest = "выжимка") {
    const story = "лепили пельмени всей компанией, тесто вышло на славу. ";
    return writeSleep(
      1,
      {
        ...writeWithEpisodes(
          Array.from({ length: count }, (_, i) => ({
            tags: ["пельмени"],
            text: `${story.repeat(8)}${i}`,
            participants: [7],
            firstMessageId: (i + 1) * 10 + 1,
            lastMessageId: (i + 1) * 10 + 10,
            quotes: [1, 2, 3].map((n) => ({
              messageId: (i + 1) * 10 + n,
              text: `реплика про тесто и начинку, номер ${n} ${"ну ".repeat(30)}`,
            })),
          })),
        ),
        digest,
      },
      meta({ toMessageId: 100 }),
    );
  }

  test("a big digest, many notes and full cards do not starve items", async () => {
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
    seedPelmeniItems(3, "выжимка ".repeat(500).trim());
    writeSleep(
      1,
      {
        ...emptyWrite(),
        cardLines: {
          add: [7, 8, 9, 10].flatMap((id) =>
            Array.from({ length: 12 }, (_, i) =>
              cardLine(
                id,
                `строка карточки номер ${i} ${"и еще немного ".repeat(8)}`,
              ),
            ),
          ),
          close: [],
        },
        aliases: [{ personId: 9, alias: "фикус" }],
      },
      meta({ fromMessageId: 101, toMessageId: 101 }),
    );
    addNotes(20);

    const block = await recall({
      text: "фикус, Гена, давай про пельмени",
      speakerId: 7,
      addresseeId: 8,
    });
    expect(block.digest?.length).toBeGreaterThan(3_900);
    expect(block.cards).toHaveLength(4);
    expect(block.items).toHaveLength(3);
    expect(block.injected).toHaveLength(3);
  });

  test("notes keep the newest within their own cap", async () => {
    addNotes(20);
    const block = await recall({ text: "как дела" });
    const kept = [...block.remember, ...block.forget];
    const rendered = renderMemoryBlock(block, "") ?? "";
    const requests = rendered.slice(rendered.indexOf("Свежие просьбы:"));
    expect(requests.length).toBeLessThanOrEqual(3_100);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(20);
    expect(kept.some((text) => text.endsWith(" 20"))).toBe(true);
    expect(kept.some((text) => text.endsWith(" 1"))).toBe(false);
    const numbers = kept.map((text) => Number(text.split(" ").at(-1)));
    expect(Math.min(...numbers)).toBe(21 - kept.length);
    expect(
      getMemoryDb().query("SELECT count(*) AS n FROM notes").get(),
    ).toEqual({ n: 20 });
  });

  test("short notes all stay", async () => {
    addNotes(5, (i) => `заметка ${i}`);
    const block = await recall({ text: "как дела" });
    expect(block.remember).toHaveLength(3);
    expect(block.forget).toHaveLength(2);
  });

  test("when the recall part is too big today goes before items", async () => {
    const long = "очень длинный рассказ ".repeat(200);
    writeSleep(
      1,
      writeWithEpisodes(
        [1, 2, 3].map((i) => ({
          tags: ["пельмени"],
          text: `${long}${i}`,
          firstMessageId: i * 10 + 1,
          lastMessageId: i * 10 + 10,
        })),
      ),
      meta({ toMessageId: 100 }),
    );
    for (let id = 101; id <= 103; id++) {
      rememberMessage(1, msg({ id, text: `пельмени ${long}` }));
    }
    const block = await recall({ text: "длинный рассказ про пельмени" });
    expect(block.today).toEqual([]);
    expect(block.items.length).toBeGreaterThan(0);
    expect(block.items.length).toBeLessThan(3);
  });
});
