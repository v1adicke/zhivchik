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
process.env.OPENROUTER_API_KEY = "sk-or-test";
globalThis.fetch = (async () => {
  throw new Error("no network in tests");
}) as unknown as typeof fetch;

const { Bot } = await import("grammy");
const { setupBot } = await import("../src/bot");
const { initConfig } = await import("../src/config");
const { startPlugins } = await import("../src/plugins");
const { getMemoryDb } = await import("../src/memory");

const texts: string[] = [];
const replies: Array<{ chatId: number; text: string; transcript: unknown[] }> =
  [];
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

const now = () => Math.floor(Date.now() / 1000);

async function say(text: string, date = now()): Promise<string[]> {
  texts.length = 0;
  const command = text.startsWith("/") ? text.split(" ")[0]!.length : 0;
  await bot.handleUpdate({
    update_id: updateId++,
    message: {
      message_id: updateId,
      date,
      chat,
      from: user,
      text,
      ...(command
        ? { entities: [{ type: "bot_command", offset: 0, length: command }] }
        : {}),
    },
  } as Update);
  return [...texts];
}

beforeAll(async () => {
  await initConfig(dir, join(dir, "settings.json"));
  bot.api.config.use(async (_prev, method, payload) => {
    if ("text" in payload) {
      texts.push(String(payload.text));
    }
    return {
      ok: true,
      result:
        method === "sendMessage"
          ? { message_id: 100, date: 0, chat, text: "" }
          : true,
    } as never;
  });
  const running = await startPlugins(
    [
      {
        name: "bang",
        setup(api) {
          api.bot.hears(/^[!/]/, (ctx) => ctx.reply("плагин"));
          api.onReply((info) => {
            replies.push(info);
            return undefined;
          });
        },
      },
    ],
    { bot, configDir: dir },
  );
  setupBot(bot, running);
});

test("a plugin answers before the regular reply", async () => {
  expect(await say("!дев")).toEqual(["плагин"]);
});

test("messages the plugin skips get the regular reply", async () => {
  const sent = await say("привет");
  expect(sent).not.toContain("плагин");
  expect(sent.some((text) => text.startsWith("Ошибка"))).toBe(true);
});

test("built-in commands still win over plugins", async () => {
  const sent = await say("/settings");
  expect(sent).not.toContain("плагин");
  expect(sent.some((text) => text.includes("модель"))).toBe(true);
});

test("the reply hook sees the message the bot answers", async () => {
  replies.length = 0;
  await say("как дела");
  expect(replies).toHaveLength(1);
  expect(replies[0]).toMatchObject({ chatId: 5, text: "как дела" });
  expect(Array.isArray(replies[0]!.transcript)).toBe(true);
});

test("a message the plugin answered does not reach the reply hook", async () => {
  replies.length = 0;
  await say("!дев");
  expect(replies).toHaveLength(0);
});

test("messages piled up while the bot was down get no reply", async () => {
  replies.length = 0;
  expect(await say("вчерашнее", now() - 3600)).toEqual([]);
  expect(
    getMemoryDb()
      .query("SELECT text FROM messages WHERE text = ?1")
      .all("вчерашнее"),
  ).toHaveLength(1);
  expect(await say("!дев", now() - 3600)).toEqual([]);
  expect(replies).toHaveLength(0);
});

test("a message from a short restart still gets a reply", async () => {
  replies.length = 0;
  await say("только что", now() - 60);
  expect(replies).toHaveLength(1);
});
