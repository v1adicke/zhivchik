import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getConfig, setConfig } from "../src/config";
import {
  addNote,
  closeMemoryDb,
  countDerived,
  countMessages,
  getArchivedMessage,
  getMemoryDb,
  hideMessages,
  lastSleep,
  openMemoryDb,
  pendingNotes,
  rememberMessage,
  personAliases,
  shouldSleep,
  writeSleep,
} from "../src/memory";
import { forgetList } from "../src/memory/store";
import { applyImport, ImportError } from "../src/memory/import/apply";
import { prepareImport } from "../src/memory/import/prepare";
import { testConfig } from "./helpers";
import {
  emptyWrite,
  fakeEmbed,
  meta,
  msg,
  sampleWrite,
} from "./memory-helpers";

const fixturePath = join(import.meta.dir, "fixtures/telegram-export.json");
const chatId = "-1001234567890";
const lastExportId = 13;
const names = {
  7: { name: "Аня Тестова", username: "anya" },
  8: { name: "Боря" },
  555: { name: "Бот" },
};

const originalConfig = (() => {
  try {
    return getConfig();
  } catch {
    return undefined;
  }
})();

let dir: string;
let out: string;

beforeEach(async () => {
  openMemoryDb(":memory:");
  setConfig(testConfig({ timezoneOffsetHours: 3 }));
  dir = await mkdtemp(join(tmpdir(), "apply-"));
  out = join(dir, "out");
  await prepareImport(fixturePath, dir, {
    names,
    botId: 555,
    tzOffsetHours: 3,
  });
});

afterEach(async () => {
  closeMemoryDb();
  if (originalConfig) {
    setConfig(originalConfig);
  }
  await rm(dir, { recursive: true, force: true });
});

const episode = (first: number, last: number, quoteId = first) => ({
  text: "болтали",
  tags: ["болтовня"],
  participants: [7, 8],
  quotes: [{ messageId: quoteId, text: "привет всем" }],
  firstMessageId: first,
  lastMessageId: last,
  importance: 3,
  sensitive: false,
});

const claim = {
  text: "любит пельмени",
  source: 7,
  subject: 7,
  kind: "fact",
  sensitive: false,
  messageIds: [2],
};

type Out = Record<string, unknown>;

function validOut(): Out {
  return {
    "days/2026-05-01.json": { episodes: [episode(3, 6)], claims: [claim] },
    "days/2026-05-02.json": { episodes: [episode(7, 13)], claims: [] },
    "months/2026-05.json": {
      month: "2026-05",
      text: "месяц знакомства",
      tags: ["май"],
      sensitive: true,
    },
    "state/people.json": [
      {
        personId: 7,
        name: "Аня Тестова",
        lines: [
          {
            text: "учится на третьем курсе",
            source: 7,
            kind: "fact",
            sensitive: false,
            messageIds: [2],
            since: "2026-05-01",
          },
          {
            text: "жила в Казани",
            source: 7,
            kind: "fact",
            sensitive: false,
            messageIds: [3],
            since: "2026-05-01",
            until: "2026-05-02",
          },
        ],
      },
    ],
    "state/lore.json": [
      {
        text: "в чате ругаются на ссылки",
        source: "observation",
        subject: "chat",
        kind: "joke",
        triggers: ["ссылка"],
        sensitive: false,
        messageIds: [3],
        since: "2026-05-01",
        until: "2026-05-02",
      },
      {
        text: "Боря любит стикеры",
        source: 8,
        subject: 8,
        kind: "opinion",
        triggers: ["стикер"],
        sensitive: false,
        messageIds: [5],
        since: "2026-05-01",
      },
    ],
    "state/aliases.json": [{ personId: 7, alias: "Анюта" }],
    "digest.json": { digest: "выжимка по истории" },
  };
}

async function writeOut(files: Out): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    const path = join(out, name);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, JSON.stringify(content));
  }
}

const apply = (embed = fakeEmbed) =>
  applyImport(fixturePath, dir, { botId: 555, embed });

test("a bad file stops the import and names itself", async () => {
  await writeOut({
    ...validOut(),
    "days/2026-05-01.json": { episodes: [episode(3, 6, 9999)], claims: [] },
  });
  await expect(apply()).rejects.toThrow(
    /out\/days\/2026-05-01\.json: episodes\.0\.quotes\.0\.messageId: сообщения 9999 нет в экспорте/,
  );
  expect(countDerived(chatId)).toEqual({ people: 0, episodes: 0, lore: 0 });
  expect(lastSleep(chatId)).toBeUndefined();
});

test("errors are ImportError", async () => {
  await writeOut(validOut());
  await writeOut({ "state/aliases.json": [{ personId: 4242, alias: "x" }] });
  const error = await apply().catch((e) => e);
  expect(error).toBeInstanceOf(ImportError);
  expect(error.message).toMatch(/out\/state\/aliases\.json.*4242/);
});

test("a day without a result is an error", async () => {
  const files = validOut();
  delete files["days/2026-05-02.json"];
  await writeOut(files);
  await expect(apply()).rejects.toThrow(/2026-05-02/);
  expect(countDerived(chatId).episodes).toBe(0);
});

test("a schema mismatch and a bad date are named", async () => {
  await writeOut({ ...validOut(), "days/2026-05-01.json": { episodes: 1 } });
  await expect(apply()).rejects.toThrow(
    /out\/days\/2026-05-01\.json: episodes/,
  );

  const people = validOut()["state/people.json"] as {
    lines: { since: string }[];
  }[];
  people[0]!.lines[0]!.since = "вчера";
  await writeOut({
    ...validOut(),
    "state/people.json": people,
  });
  await expect(apply()).rejects.toThrow(
    /out\/state\/people\.json: 0\.lines\.0\.since/,
  );
});

test("a good import replaces derived memory and keeps forgets and remember notes", async () => {
  writeSleep(chatId, sampleWrite(), meta({ toMessageId: 3 }));
  getMemoryDb().run(
    "INSERT INTO forgets (chat_id, text, created_at, sleep_id) VALUES (?, ?, ?, 1)",
    [chatId, "про вписку", new Date().toISOString()],
  );
  const note = addNote({ chatId, kind: "remember", text: "любят пиццу" });
  writeSleep(
    chatId,
    { ...emptyWrite(), notesDone: [note.id] },
    meta({ toMessageId: 3 }),
  );
  expect(pendingNotes(chatId)).toHaveLength(0);

  await writeOut(validOut());
  const result = await apply();

  expect(result).toMatchObject({ episodes: 3, people: 1, lore: 2 });
  expect(countDerived(chatId)).toEqual({ people: 1, episodes: 3, lore: 1 });
  expect(forgetList(chatId)).toHaveLength(1);
  expect(pendingNotes(chatId).map((n) => n.text)).toContain("любят пиццу");
  expect(lastSleep(chatId)).toMatchObject({
    kind: "import",
    fromMessageId: 2,
    toMessageId: lastExportId,
  });
  const vectors = getMemoryDb()
    .query("SELECT ref FROM vectors WHERE chat_id = ?")
    .all(chatId);
  expect(vectors).toHaveLength(5);
});

test("forgets run again after an import and hidden quotes stay out", async () => {
  rememberMessage(
    chatId,
    msg({ id: 4, fromId: 7, from: "Аня", text: "секрет" }),
  );
  hideMessages(chatId, [4]);
  const forget = addNote({
    chatId,
    kind: "forget",
    text: "про секрет",
    authorId: 7,
  });
  writeSleep(
    chatId,
    { ...emptyWrite(), notesDone: [forget.id] },
    meta({ toMessageId: 3 }),
  );
  expect(pendingNotes(chatId)).toEqual([]);

  const files = validOut();
  files["days/2026-05-01.json"] = {
    episodes: [
      {
        ...episode(3, 6),
        quotes: [
          { messageId: 4, text: "секрет" },
          { messageId: 5, text: "ну ок" },
        ],
      },
    ],
    claims: [],
  };
  await writeOut(files);
  await apply();

  expect(pendingNotes(chatId).map((note) => note.id)).toContain(forget.id);
  const rows = getMemoryDb()
    .query("SELECT quotes FROM episodes WHERE chat_id = ? AND kind = 'day'")
    .all(chatId) as { quotes: string }[];
  const quoted = rows.flatMap((row) =>
    (JSON.parse(row.quotes) as { messageId: number }[]).map((q) => q.messageId),
  );
  expect(quoted).toContain(5);
  expect(quoted).not.toContain(4);
});

test("episodes get dates from their first message, months get the first of the month", async () => {
  await writeOut(validOut());
  await apply();
  const rows = getMemoryDb()
    .query(
      "SELECT date, kind, sensitive FROM episodes WHERE chat_id = ? ORDER BY id",
    )
    .all(chatId);
  expect(rows).toEqual([
    { date: "2026-05-01", kind: "day", sensitive: 0 },
    { date: "2026-05-02", kind: "day", sensitive: 0 },
    { date: "2026-05-01", kind: "month", sensitive: 1 },
  ]);
});

test("lines and lore with until are written closed as outdated", async () => {
  await writeOut(validOut());
  await apply();
  const sleepId = lastSleep(chatId)!.id;
  const lines = getMemoryDb()
    .query(
      "SELECT until, closed_by AS by, close_reason AS reason FROM people_lines ORDER BY id",
    )
    .all();
  expect(lines).toEqual([
    { until: null, by: null, reason: null },
    { until: "2026-05-02", by: sleepId, reason: "outdated" },
  ]);
  const lore = getMemoryDb()
    .query(
      "SELECT episode_id AS ep, close_reason AS reason FROM lore ORDER BY id",
    )
    .all();
  expect(lore).toEqual([
    { ep: null, reason: "outdated" },
    { ep: null, reason: null },
  ]);
});

test("messages carry names from the folder, not from the export", async () => {
  await writeOut(validOut());
  await apply();
  expect(getArchivedMessage(chatId, 2)).toMatchObject({
    from: "Аня Тестова",
    username: "anya",
  });
  expect(getArchivedMessage(chatId, 8)).toMatchObject({
    from: "Боря",
    forward: "Аня Тестова",
  });
  const text = JSON.stringify(
    getMemoryDb().query("SELECT * FROM messages").all(),
  );
  expect(text).not.toContain("Контакт");
  expect(personAliases(chatId, 7)).toEqual(
    expect.arrayContaining(["Аня Тестова", "anya", "Анюта"]),
  );
});

test("the archive merge does not duplicate messages", async () => {
  rememberLive();
  await writeOut(validOut());
  await apply();
  const count = countMessages(chatId);
  await apply();
  expect(countMessages(chatId)).toBe(count);
  expect(count).toBe(12 + 1);
});

function rememberLive(): void {
  getMemoryDb().run("INSERT INTO chats (chat_id) VALUES (?)", [chatId]);
  const live = msg({
    id: 500,
    from: "Аня Тестова",
    fromId: 7,
    date: 1778000000,
  });
  getMemoryDb().run(
    `INSERT INTO messages (chat_id, id, from_id, from_name, is_bot, is_from_me, kind, text, date, norm)
     VALUES (?, ?, 7, ?, 0, 0, 'text', ?, ?, '')`,
    [chatId, live.id, live.from, live.text, live.date],
  );
}

function seedFreshChat(): void {
  rememberMessage(
    chatId,
    msg({
      id: 1000,
      fromId: 555,
      from: "Бот",
      isBot: true,
      isFromMe: true,
      date: 1,
    }),
  );
  for (let id = 1001; id <= 1040; id++) {
    rememberMessage(chatId, msg({ id, fromId: 7, from: "Аня Тестова" }));
  }
}

const lockedAt = () =>
  (
    getMemoryDb()
      .query("SELECT import_lock_at AS at FROM chats WHERE chat_id = ?")
      .get(chatId) as { at: string | null }
  ).at;

test("a running import keeps the night away", async () => {
  seedFreshChat();
  await writeOut(validOut());
  const during: { sleeps?: boolean; lock?: string | null } = {};
  await apply(async (texts) => {
    during.sleeps = shouldSleep(chatId, new Date());
    during.lock = lockedAt();
    return fakeEmbed(texts);
  });
  expect(during.sleeps).toBe(false);
  expect(during.lock).not.toBeNull();
  expect(shouldSleep(chatId, new Date())).toBe(true);
  expect(lockedAt()).toBeNull();
});

test("a failed apply never leaves the chat locked", async () => {
  await writeOut(validOut());
  getMemoryDb().run("DROP TABLE digests");
  await expect(apply()).rejects.toThrow();
  expect(lockedAt()).toBeNull();
});

test("an impossible date is an ImportError, not a RangeError", async () => {
  const people = validOut()["state/people.json"] as {
    lines: { since: string }[];
  }[];
  people[0]!.lines[0]!.since = "2026-13-01";
  await writeOut({ ...validOut(), "state/people.json": people });
  const error = await apply().catch((e) => e);
  expect(error).toBeInstanceOf(ImportError);
  expect(error.message).toMatch(/out\/state\/people\.json: 0\.lines\.0\.since/);
});

test("unresolved participants get no aliases, resolved ones do", async () => {
  await writeOut(validOut());
  await writeFile(
    join(dir, "participants.json"),
    JSON.stringify([
      { id: 7, name: "Аня Тестова", username: "anya" },
      { id: 8, name: "участник 8" },
      { id: 555, name: "Бот" },
    ]),
  );
  await apply();
  expect(personAliases(chatId, 8)).toEqual([]);
  expect(getArchivedMessage(chatId, 3)).toMatchObject({ from: "участник 8" });
  expect(personAliases(chatId, 7)).toContain("Аня Тестова");
});

test("--db works on a copy and leaves the live base alone", async () => {
  const live = join(dir, "live.db");
  const copy = join(dir, "copy.db");
  const configDir = join(dir, "config");
  await mkdir(configDir);
  openMemoryDb(live);
  rememberLive();
  closeMemoryDb();
  await writeOut(validOut());

  const run = Bun.spawn(
    [
      "bun",
      "run",
      join(import.meta.dir, "../src/memory/cli-import.ts"),
      "apply",
      fixturePath,
      dir,
      "--db",
      copy,
    ],
    {
      env: {
        ...process.env,
        CONFIG_DIR: configDir,
        SETTINGS_FILE: join(dir, "settings.json"),
        MEMORY_DB_FILE: live,
        TELEGRAM_API_KEY: "555:secret-token",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
  ]);
  expect(await run.exited).toBe(0);
  expect(stdout + stderr).not.toContain("secret-token");

  openMemoryDb(live);
  expect(countDerived(chatId)).toEqual({ people: 0, episodes: 0, lore: 0 });
  expect(countMessages(chatId)).toBe(1);
  openMemoryDb(copy);
  expect(countDerived(chatId).episodes).toBe(3);
  expect(countMessages(chatId)).toBe(13);
});
