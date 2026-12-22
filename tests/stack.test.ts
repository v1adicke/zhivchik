import { beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import type { Update } from "grammy/types";
import type { MyContext } from "../src/types";
import { restoreEnvAfterAll, writeConfigDir } from "./helpers";

restoreEnvAfterAll([
  "ADMIN_IDS",
  "MEMORY_DB_FILE",
  "SESSIONS_FILE",
  "OPENROUTER_API_KEY",
]);

const dir = await writeConfigDir({
  "bot.yaml": "name: Саша\n",
  "persona.md": "ЛОР",
});
process.env.MEMORY_DB_FILE = join(dir, "memory.db");
process.env.SESSIONS_FILE = join(dir, "sessions.json");
process.env.ADMIN_IDS = "5";
delete process.env.OPENROUTER_API_KEY;
globalThis.fetch = (async () => {
  throw new Error("no network in tests");
}) as unknown as typeof fetch;

const { Bot } = await import("grammy");
const { setupBot } = await import("../src/bot");
const { getSettings, initConfig } = await import("../src/config");
const { getRecentMessages } = await import("../src/memory");

const calls: string[] = [];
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

const user = { id: 5, is_bot: false, first_name: "Админ" };
const chat = { id: 5, type: "private" as const, first_name: "Админ" };
let updateId = 1;

const send = (update: object) =>
  bot.handleUpdate({ update_id: updateId++, ...update } as Update);
const press = (data: string) =>
  send({
    callback_query: {
      id: String(updateId),
      from: user,
      chat_instance: "c",
      data,
      message: { message_id: 1, date: 1, chat },
    },
  });
const say = (text: string) =>
  send({
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      chat,
      from: user,
      text,
      ...(text.startsWith("/")
        ? {
            entities: [
              {
                type: "bot_command",
                offset: 0,
                length: text.split(" ")[0]!.length,
              },
            ],
          }
        : {}),
    },
  });

beforeAll(async () => {
  await initConfig(dir, join(dir, "settings.json"));
  bot.api.config.use(async (_prev, method) => {
    calls.push(method);
    return {
      ok: true,
      result:
        method === "sendMessage"
          ? { message_id: 100, date: 0, chat, text: "" }
          : true,
    } as never;
  });
  setupBot(bot);
});

test("a command cancels pending setup input", async () => {
  await press("setup:startMessage");
  await say("/setup");
  await say("привет");
  expect(getSettings().startMessage).toBeUndefined();
});

test("the key sent in /setup never reaches chat memory", async () => {
  await press("setup:openrouterApiKey");
  await say("sk-or-v1-SECRET");
  expect(getSettings().openrouterApiKey).toBe("sk-or-v1-SECRET");
  expect(calls).toContain("deleteMessage");
  const texts = getRecentMessages(5, 100, { includeBeforeReset: true }).map(
    (m) => m.text ?? "",
  );
  expect(texts.some((text) => text.includes("SECRET"))).toBe(false);
});
