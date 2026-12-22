import { beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import type { Update } from "grammy/types";
import type { MyContext } from "../src/types";
import { restoreEnvAfterAll, writeConfigDir } from "./helpers";

restoreEnvAfterAll([
  "ACCESS_FILE",
  "ADMIN_IDS",
  "MEMORY_DB_FILE",
  "SESSIONS_FILE",
]);

const dir = await writeConfigDir({
  "bot.yaml": "name: Саша\n",
  "persona.md": "ЛОР",
});
process.env.MEMORY_DB_FILE = join(dir, "memory.db");
process.env.SESSIONS_FILE = join(dir, "sessions.json");
process.env.ACCESS_FILE = join(dir, "access.json");
process.env.ADMIN_IDS = "5";

const { Bot } = await import("grammy");
const { setupBot } = await import("../src/bot");
const { initConfig } = await import("../src/config");
const { addAlias } = await import("../src/memory/people");
const {
  addNote,
  clearDerived,
  countDerived,
  getDigest,
  getMemoryDb,
  lastSleep,
  lastSleptMessageId,
  setSleepDeps,
  tokensSince,
  writeSleep,
} = await import("../src/memory");
const { emptySleepResult, emptyWrite, meta, mockSleep, sampleWrite, seedChat } =
  await import("./memory-helpers");

const CHAT = 5;
const replies: string[] = [];
let failingReply: RegExp | undefined;
const bot = new Bot<MyContext>("123:abc", {
  botInfo: {
    id: 999,
    is_bot: true,
    first_name: "Саша",
    username: "sasha_bot",
    can_join_groups: true,
    can_read_all_group_messages: true,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  },
});

const admin = { id: 5, is_bot: false, first_name: "Админ" };
const stranger = { id: 6, is_bot: false, first_name: "Чужой" };
const chat = { id: CHAT, type: "private" as const, first_name: "Админ" };
let updateId = 1;

const sayAs = (
  from: typeof admin,
  text: string,
  where: { id: number; type: string } = chat,
) =>
  bot.handleUpdate({
    update_id: updateId++,
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      chat: where,
      from,
      text,
      entities: [
        {
          type: "bot_command",
          offset: 0,
          length: text.split(" ")[0]!.length,
        },
      ],
    },
  } as Update);
const say = (text: string) => sayAs(admin, text);
const lastReply = () => replies.at(-1) ?? "";

async function waitForReplies(count: number): Promise<void> {
  for (let i = 0; i < 400 && replies.length < count; i++) {
    await Bun.sleep(5);
  }
  expect(replies).toHaveLength(count);
}

function seedMemory(): void {
  seedChat(CHAT, 5);
  writeSleep(CHAT, sampleWrite(), meta({ fromMessageId: 1, toMessageId: 5 }));
  addAlias(String(CHAT), 7, "Аня", { kind: "name", origin: "telegram" });
  addAlias(String(CHAT), 7, "фикус", { kind: "nick", origin: "sleep" });
}

beforeAll(async () => {
  await initConfig(dir, join(dir, "settings.json"));
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === "sendMessage") {
      const { text } = payload as { text: string };
      if (failingReply?.test(text)) {
        throw new Error("telegram is down");
      }
      replies.push(text);
    }
    return {
      ok: true,
      result:
        method === "sendMessage"
          ? { message_id: 100, date: 0, chat, text: "" }
          : true,
    } as never;
  });
  setupBot(bot);
  await say("/allow 6");
});

beforeEach(() => {
  clearDerived(CHAT);
  for (const table of ["messages", "sleeps", "forgets", "notes"]) {
    getMemoryDb().run(`DELETE FROM ${table}`);
  }
  setSleepDeps({});
  replies.length = 0;
});

test("memory shows the digest and the counts", async () => {
  seedMemory();
  await say("/memory");
  expect(lastReply()).toContain("выжимка");
  expect(lastReply()).toMatch(
    /людей 1, эпизодов 1, лора 0, сообщений в архиве \d+/,
  );
  expect(lastReply()).toContain("последний сон: ");
  expect(lastReply()).toContain("100/50 токенов");
  expect(lastReply()).toContain("за месяц: 150 токенов");
});

test("memory of an empty chat says so", async () => {
  await say("/memory");
  expect(lastReply()).toContain("пока пусто");
  expect(lastReply()).toContain("последний сон: еще не было");
});

test("clearmemory is for admins only", async () => {
  seedMemory();
  await sayAs(stranger, "/clearmemory");
  expect(lastReply()).toBe("только для админов");
  expect(countDerived(CHAT).episodes).toBeGreaterThan(0);
});

test("clearmemory wipes the derived memory", async () => {
  seedMemory();
  await say("/clearmemory");
  expect(lastReply()).toBe("память чата стерта, архив на месте");
  expect(countDerived(CHAT).episodes).toBe(0);
});

test("clearmemory clears notes and mentions, but keeps forgets and the pointer", async () => {
  seedMemory();
  const db = getMemoryDb();
  addNote({ chatId: CHAT, kind: "remember", text: "помни про пельмени" });
  const done = addNote({ chatId: CHAT, kind: "remember", text: "про тесто" });
  writeSleep(
    CHAT,
    { ...emptyWrite(), notesDone: [done.id] },
    meta({ fromMessageId: 6, toMessageId: 6 }),
  );
  db.run("INSERT INTO mentions (chat_id, ref, at) VALUES (?, ?, ?)", [
    String(CHAT),
    "episode:1",
    1,
  ]);
  db.run("INSERT INTO forgets (chat_id, text, created_at) VALUES (?, ?, ?)", [
    String(CHAT),
    "забудь",
    "2026-11-01",
  ]);
  await say("/clearmemory");
  const count = (table: string) =>
    (
      db
        .query(`SELECT COUNT(*) AS n FROM ${table} WHERE chat_id = ?`)
        .get(String(CHAT)) as { n: number }
    ).n;
  expect(count("notes")).toBe(0);
  expect(count("mentions")).toBe(0);
  expect(count("forgets")).toBe(1);
  expect(lastSleptMessageId(CHAT)).toBe(6);
  expect(tokensSince(CHAT, new Date(0))).toBe(300);

  await say("/undosleep");
  expect(lastReply()).toBe("после /clearmemory откатывать нечего");
  expect(lastSleptMessageId(CHAT)).toBe(6);
});

test("undosleep does not undo an import", async () => {
  seedChat(CHAT, 5);
  writeSleep(
    CHAT,
    sampleWrite(),
    meta({ kind: "import", fromMessageId: 1, toMessageId: 5 }),
  );
  await say("/undosleep");
  expect(lastReply()).toBe(
    "импорт истории не откатывается, иначе ночью пришлось бы перечитать весь архив",
  );
  expect(lastSleep(CHAT)).toMatchObject({ kind: "import", toMessageId: 5 });
  expect(countDerived(CHAT).episodes).toBe(1);
});

test("an admin can see a card by nickname", async () => {
  seedMemory();
  await say("/memory фикус");
  expect(lastReply()).toContain("учится на третьем курсе");
});

test("a card in a group hides sensitive lines", async () => {
  const group = { id: -100, type: "supergroup", title: "Группа" };
  for (const id of [CHAT, group.id]) {
    seedChat(id, 5);
    writeSleep(
      id,
      {
        ...emptyWrite(),
        cardLines: {
          add: [false, true].map((sensitive) => ({
            personId: 7,
            text: sensitive ? "лечит зуб" : "водит трамвай",
            source: 7,
            kind: "fact" as const,
            since: "2026-11-01",
            sensitive,
            messageIds: [],
          })),
          close: [],
        },
      },
      meta(),
    );
    addAlias(String(id), 7, "фикус", { kind: "nick", origin: "sleep" });
  }
  await sayAs(admin, "/memory фикус", group);
  expect(lastReply()).toContain("водит трамвай");
  expect(lastReply()).not.toContain("лечит зуб");
  await say("/memory фикус");
  expect(lastReply()).toContain("лечит зуб");
});

test("a stranger cannot see cards", async () => {
  seedMemory();
  await sayAs(stranger, "/memory фикус");
  expect(lastReply()).toBe("карточки смотрят только админы");
});

test("an unknown person has no card", async () => {
  seedMemory();
  await say("/memory незнакомец");
  expect(lastReply()).toBe("такого человека не знаю");
});

test("sleep and undosleep", async () => {
  seedChat(CHAT, 5);
  setSleepDeps({ model: mockSleep(emptySleepResult()) });
  await say("/sleep");
  await waitForReplies(2);
  expect(replies[0]).toBe("засыпаю");
  expect(lastReply()).toMatch(/^поспал: \d+ сообщений, 1000\/200 токенов$/);
  expect(getDigest(CHAT)).toBe("выжимка");
  await say("/undosleep");
  expect(lastReply()).toBe("последний сон откатил");
  expect(lastSleep(CHAT)).toBeUndefined();
  await say("/undosleep");
  expect(lastReply()).toBe("откатывать нечего");
});

test("sleep answers at once and reports when it wakes up", async () => {
  seedChat(CHAT, 5);
  let wake = () => {};
  const woken = new Promise<void>((resolve) => {
    wake = resolve;
  });
  setSleepDeps({ model: mockSleep(emptySleepResult(), woken) });
  const handled = await Promise.race([
    say("/sleep").then(() => true),
    Bun.sleep(300).then(() => false),
  ]);
  expect(handled).toBe(true);
  expect(replies).toEqual(["засыпаю"]);
  wake();
  await waitForReplies(2);
  expect(lastReply()).toMatch(/^поспал: /);
});

test("sleep and undosleep are for admins only", async () => {
  seedChat(CHAT, 5);
  setSleepDeps({ model: mockSleep(emptySleepResult()) });
  await sayAs(stranger, "/sleep");
  expect(lastReply()).toBe("только для админов");
  expect(lastSleep(CHAT)).toBeUndefined();
  seedMemory();
  await sayAs(stranger, "/undosleep");
  expect(lastReply()).toBe("только для админов");
  expect(lastSleep(CHAT)).toBeDefined();
});

test("a reply that fails after the sleep is only logged", async () => {
  seedChat(CHAT, 5);
  setSleepDeps({ model: mockSleep(emptySleepResult()) });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  failingReply = /^поспал/;
  try {
    await say("/sleep");
    for (let i = 0; i < 400 && errors.mock.calls.length === 0; i++) {
      await Bun.sleep(5);
    }
    expect(errors.mock.calls.flat().join(" ")).toContain("telegram is down");
    expect(replies).toEqual(["засыпаю"]);
  } finally {
    failingReply = undefined;
    errors.mockRestore();
  }
});

test("a failed sleep points at the log", async () => {
  seedChat(CHAT, 5);
  setSleepDeps({ model: mockSleep("не json") });
  await say("/sleep");
  await waitForReplies(2);
  expect(lastReply()).toBe("сон не удался, подробности в логе");
});
