import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeMemoryDb,
  getArchivedMessage,
  getMemoryDb,
  getParticipants,
  getRecentMessages,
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

test("json memory moves into the database once", async () => {
  const jsonPath = join(tmp, "chat-memory.json");
  await writeFile(
    jsonPath,
    JSON.stringify({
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
    }),
  );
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
  expect(await Bun.file(`${jsonPath}.bak`).exists()).toBe(true);
  expect(migrateJsonMemory(jsonPath)).toBeUndefined();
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
