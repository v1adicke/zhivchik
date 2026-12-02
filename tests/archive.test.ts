import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearNotes,
  closeMemoryDb,
  getArchivedMessage,
  getMemoryDb,
  getParticipants,
  getRecentMessages,
  getResetMessageId,
  getReplyChain,
  hideMessages,
  migrateJsonMemory,
  openMemoryDb,
  pendingNotes,
  rememberMessage,
  resetChatContext,
  searchArchive,
} from "../src/memory";
import { searchTerms } from "../src/text-search";
import { msg } from "./memory-helpers";

let tmp: string;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "zhivchik-memory-"));
  openMemoryDb(":memory:");
});

afterEach(() => closeMemoryDb());

test("upsert keeps the enriched media and the reply link", () => {
  rememberMessage(
    1,
    msg({ id: 10, replyToMessageId: 5, media: "[фото: кот на диване]" }),
  );
  rememberMessage(1, msg({ id: 10, media: "[фото]" }));
  const saved = getArchivedMessage(1, 10)!;
  expect(saved.media).toBe("[фото: кот на диване]");
  expect(saved.replyToMessageId).toBe(5);
});

test("recent messages respect the reset point", () => {
  for (let id = 1; id <= 5; id++) {
    rememberMessage(1, msg({ id }));
  }
  resetChatContext(1);
  rememberMessage(1, msg({ id: 6 }));
  expect(getRecentMessages(1, 10).map((m) => m.id)).toEqual([6]);
  expect(getRecentMessages(1, 10, { includeBeforeReset: true })).toHaveLength(
    6,
  );
});

test("reply chain and participants come from sql", () => {
  rememberMessage(1, msg({ id: 1, fromId: 7, from: "Аня" }));
  rememberMessage(
    1,
    msg({ id: 2, fromId: 8, from: "Боря", replyToMessageId: 1 }),
  );
  rememberMessage(
    1,
    msg({ id: 3, fromId: 7, from: "Аня", replyToMessageId: 2 }),
  );
  expect(getReplyChain(1, 3, 30).map((m) => m.id)).toEqual([1, 2, 3]);
  expect(getParticipants(1, 25)[0]).toMatchObject({ name: "Аня", messages: 2 });
});

test("search finds word forms and skips hidden messages", () => {
  rememberMessage(1, msg({ id: 1, text: "заказали пельмени" }));
  rememberMessage(1, msg({ id: 2, text: "опять пельменей наелись" }));
  hideMessages(1, [2]);
  expect(
    searchArchive(1, searchTerms("пельмень"), { limit: 5 }).map((m) => m.id),
  ).toEqual([1]);
  expect(getRecentMessages(1, 10).map((m) => m.id)).toEqual([1, 2]);
});

test("search matches whole stems, not their prefixes", () => {
  rememberMessage(1, msg({ id: 1, text: "который час" }));
  rememberMessage(1, msg({ id: 2, text: "кот спит" }));
  expect(
    searchArchive(1, searchTerms("кот"), { limit: 5 }).map((m) => m.id),
  ).toEqual([2]);
});

test("participants come from the recent window of the chat", () => {
  getMemoryDb().transaction(() => {
    rememberMessage(1, msg({ id: 1, fromId: 5, from: "Гена" }));
    for (let id = 2; id <= 5_001; id++) {
      rememberMessage(1, msg({ id, fromId: 7, from: "Аня" }));
    }
  })();
  expect(getParticipants(1, 25).map((p) => p.name)).toEqual(["Аня"]);
  rememberMessage(1, msg({ id: 5_002, fromId: 5, from: "Гена" }));
  expect(getParticipants(1, 25)).toEqual([
    { name: "Аня", username: undefined, messages: 4_999 },
    { name: "Гена", username: undefined, messages: 1 },
  ]);
});

test("json memory moves into the database and stays in place", async () => {
  const jsonPath = join(tmp, "chat-memory.json");
  const original = JSON.stringify({
    chats: {
      "1": {
        title: "Чат",
        type: "group",
        facts: [
          { id: "a", text: "любят пиццу", createdAt: "x", updatedAt: "x" },
        ],
        messages: [msg({ id: 1 })],
        contextResetMessageId: 1,
      },
    },
  });
  await writeFile(jsonPath, original);
  expect(migrateJsonMemory(jsonPath)).toEqual({
    chats: 1,
    messages: 1,
    notes: 1,
  });
  expect(pendingNotes(1)[0]).toMatchObject({
    kind: "remember",
    text: "любят пиццу",
  });
  expect(getRecentMessages(1, 10)).toEqual([]);
  expect(await Bun.file(jsonPath).text()).toBe(original);
  expect(await Bun.file(`${jsonPath}.bak`).exists()).toBe(false);
  expect(migrateJsonMemory(jsonPath)).toBeUndefined();
});

test("broken json memory is logged and left alone", async () => {
  const jsonPath = join(tmp, "chat-memory.json");
  await writeFile(jsonPath, "{ chats: оборвалось");
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(migrateJsonMemory(jsonPath)).toBeUndefined();
    expect(errors.mock.calls.flat().join(" ")).toContain(jsonPath);
  } finally {
    errors.mockRestore();
  }
  expect(await Bun.file(jsonPath).text()).toBe("{ chats: оборвалось");
  expect(await Bun.file(`${jsonPath}.bak`).exists()).toBe(false);
});

test("invalid messages and facts are skipped and counted", async () => {
  const jsonPath = join(tmp, "chat-memory.json");
  await writeFile(
    jsonPath,
    JSON.stringify({
      chats: {
        "1": {
          facts: [{ text: 5 }, null, { text: "любят пиццу" }],
          messages: [
            msg({ id: 1 }),
            { id: "x" },
            { id: 2, text: "без даты" },
            null,
          ],
        },
        "2": { messages: "не массив", facts: { text: "не массив" } },
      },
    }),
  );
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(migrateJsonMemory(jsonPath)).toEqual({
      chats: 2,
      messages: 1,
      notes: 1,
    });
    expect(warnings.mock.calls.flat().join(" ")).toContain(
      "пропущено битых сообщений 4, фактов 3",
    );
  } finally {
    warnings.mockRestore();
  }
  expect(getArchivedMessage(1, 1)).toBeDefined();
  expect(pendingNotes(1).map((note) => note.text)).toEqual(["любят пиццу"]);
  expect(await Bun.file(jsonPath).exists()).toBe(true);
  expect(await Bun.file(`${jsonPath}.bak`).exists()).toBe(false);
});

async function writeMemoryJson(
  jsonPath: string,
  chat: { facts: string[]; messages: number[] },
  mtimeSeconds: number,
): Promise<void> {
  await writeFile(
    jsonPath,
    JSON.stringify({
      chats: {
        "1": {
          facts: chat.facts.map((text) => ({ text })),
          messages: chat.messages.map((id) => msg({ id })),
        },
      },
    }),
  );
  await utimes(jsonPath, mtimeSeconds, mtimeSeconds);
}

test("an unchanged json file is skipped on the next start", async () => {
  const jsonPath = join(tmp, "chat-memory.json");
  await writeMemoryJson(
    jsonPath,
    { facts: ["любят пиццу"], messages: [1] },
    1000,
  );
  expect(migrateJsonMemory(jsonPath)?.notes).toBe(1);
  expect(migrateJsonMemory(jsonPath)).toBeUndefined();
  expect(pendingNotes(1)).toHaveLength(1);
});

test("facts do not come back after the notes are cleared", async () => {
  const jsonPath = join(tmp, "chat-memory.json");
  await writeMemoryJson(
    jsonPath,
    { facts: ["любят пиццу"], messages: [1] },
    1000,
  );
  migrateJsonMemory(jsonPath);
  clearNotes(1);
  expect(migrateJsonMemory(jsonPath)).toBeUndefined();
  // файл тронули, но содержимое то же
  await utimes(jsonPath, 2000, 2000);
  expect(migrateJsonMemory(jsonPath)).toEqual({
    chats: 1,
    messages: 0,
    notes: 0,
  });
  expect(pendingNotes(1)).toEqual([]);
});

test("only what the old version added is imported again", async () => {
  const jsonPath = join(tmp, "chat-memory.json");
  await writeMemoryJson(
    jsonPath,
    { facts: ["любят пиццу"], messages: [1] },
    1000,
  );
  migrateJsonMemory(jsonPath);
  await writeMemoryJson(
    jsonPath,
    { facts: ["любят пиццу", "ждут лета"], messages: [1, 2] },
    2000,
  );
  expect(migrateJsonMemory(jsonPath)).toEqual({
    chats: 1,
    messages: 1,
    notes: 1,
  });
  expect(pendingNotes(1).map((note) => note.text)).toEqual([
    "любят пиццу",
    "ждут лета",
  ]);
  expect(getArchivedMessage(1, 2)).toBeDefined();
});

test("a leftover .bak file is ignored", async () => {
  const jsonPath = join(tmp, "chat-memory.json");
  await writeFile(
    `${jsonPath}.bak`,
    JSON.stringify({ chats: { "1": { facts: [{ text: "старое" }] } } }),
  );
  expect(migrateJsonMemory(jsonPath)).toBeUndefined();
  expect(pendingNotes(1)).toEqual([]);
});

test("a second connection writes while the first holds a transaction", async () => {
  const path = join(tmp, "memory.db");
  openMemoryDb(path);
  expect(getMemoryDb().query("PRAGMA journal_mode").get()).toEqual({
    journal_mode: "wal",
  });
  // столько бот ждет последнюю транзакцию импорта на медленном сервере
  expect(getMemoryDb().query("PRAGMA busy_timeout").get()).toEqual({
    timeout: 30_000,
  });

  const holder = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { Database } = require("bun:sqlite");
       const db = new Database(process.argv[1]);
       db.exec("BEGIN IMMEDIATE");
       console.log("held");
       await Bun.sleep(300);
       db.exec("COMMIT");`,
      path,
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  const reader = holder.stdout.getReader();
  await reader.read();

  const started = performance.now();
  expect(() => rememberMessage(1, msg({ id: 1 }))).not.toThrow();
  expect(performance.now() - started).toBeGreaterThan(100);

  expect(await holder.exited).toBe(0);
  expect(getArchivedMessage(1, 1)).toBeDefined();
});

test("writing into a big archive stays fast", () => {
  const insert = getMemoryDb().transaction(() => {
    for (let id = 1; id <= 100_000; id++) {
      rememberMessage(1, msg({ id, text: `сообщение ${id}` }));
    }
  });
  insert();
  const started = performance.now();
  for (let id = 100_001; id <= 100_100; id++) {
    rememberMessage(1, msg({ id }));
  }
  expect(performance.now() - started).toBeLessThan(200);
  expect(getRecentMessages(1, 60)).toHaveLength(60);
});

test("a re-import never overwrites rows the archive already has", async () => {
  const jsonPath = join(tmp, "chat-memory.json");
  rememberMessage(1, msg({ id: 1, text: "исправленный текст" }));
  await writeMemoryJson(jsonPath, { facts: [], messages: [1, 2] }, 1000);
  expect(migrateJsonMemory(jsonPath)?.messages).toBe(1);
  expect(getArchivedMessage(1, 1)?.text).toBe("исправленный текст");
});

test("facts differing only in spaces are one fact", async () => {
  const jsonPath = join(tmp, "chat-memory.json");
  await writeMemoryJson(
    jsonPath,
    { facts: ["любят пиццу"], messages: [] },
    1000,
  );
  migrateJsonMemory(jsonPath);
  await writeMemoryJson(
    jsonPath,
    { facts: ["любят пиццу "], messages: [] },
    2000,
  );
  expect(migrateJsonMemory(jsonPath)?.notes).toBe(0);
  expect(pendingNotes(1)).toHaveLength(1);
});

test("a reset made after the old file was written is not lowered", async () => {
  const jsonPath = join(tmp, "chat-memory.json");
  await writeFile(
    jsonPath,
    JSON.stringify({ chats: { "1": { contextResetMessageId: 2 } } }),
  );
  migrateJsonMemory(jsonPath);
  getMemoryDb().run(
    "UPDATE chats SET reset_message_id = 50 WHERE chat_id = '1'",
  );
  await writeFile(
    jsonPath,
    JSON.stringify({ chats: { "1": { contextResetMessageId: 3 } } }),
  );
  await utimes(jsonPath, 5000, 5000);
  migrateJsonMemory(jsonPath);
  expect(getResetMessageId(1)).toBe(50);
  await writeFile(
    jsonPath,
    JSON.stringify({ chats: { "1": { contextResetMessageId: 80 } } }),
  );
  await utimes(jsonPath, 6000, 6000);
  migrateJsonMemory(jsonPath);
  expect(getResetMessageId(1)).toBe(80);
});
