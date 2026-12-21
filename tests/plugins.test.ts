import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import type { Message, Update, UserFromGetMe } from "grammy/types";
import type { MyContext } from "../src/types";
import { restoreEnvAfterAll, testConfig, writeConfigDir } from "./helpers";

restoreEnvAfterAll(["SESSIONS_FILE"]);
const sessionsDir = await writeConfigDir({
  "sessions.json": JSON.stringify({ "chat:5": { modelId: "fast" } }),
});
process.env.SESSIONS_FILE = join(sessionsDir, "sessions.json");

const { Bot, Context } = await import("grammy");
const { ConfigError } = await import("../src/config/load");
const { setConfig } = await import("../src/config");
const { closeMemoryDb, getArchivedMessage, openMemoryDb } =
  await import("../src/memory");
const { loadPlugins, startPlugins } = await import("../src/plugins");
const { buildVoicePrompt, voiceModelId, voiceText } =
  await import("../src/plugins/voice");

type Plugin = import("../src/plugins").Plugin;
type Middleware = import("grammy").Composer<MyContext>;

const me = {
  id: 100,
  is_bot: true,
  first_name: "Бот",
  username: "test_bot",
} as UserFromGetMe;

function testBot() {
  const bot = new Bot<MyContext>("1:x", { botInfo: me });
  const sent: string[] = [];
  bot.api.config.use((_prev, method, payload) => {
    if (method === "sendMessage" && "text" in payload) {
      sent.push(String(payload.text));
    }
    return Promise.resolve({
      ok: true,
      result: { message_id: 1, date: 0, chat: { id: 5, type: "private" } },
    } as never);
  });
  return { bot, sent };
}

async function withPlugins(files: Record<string, string>): Promise<string> {
  const dir = await writeConfigDir({});
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, "plugins", name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  return dir;
}

function plugin(name: string, file = ""): string {
  return `export default { name: "${name}", setup() {} };${file}`;
}

async function send(
  middleware: Middleware,
  bot: ReturnType<typeof testBot>["bot"],
  text: string,
): Promise<boolean> {
  const command = text.startsWith("/") ? text.split(" ")[0]!.length : 0;
  const update = {
    update_id: 1,
    message: {
      message_id: 1,
      date: 0,
      chat: { id: 5, type: "private", first_name: "Аня" },
      from: { id: 7, is_bot: false, first_name: "Аня" },
      text,
      ...(command
        ? { entities: [{ type: "bot_command", offset: 0, length: command }] }
        : {}),
    },
  } as Update;
  const ctx = new Context(update, bot.api, me) as MyContext;
  let passed = false;
  await middleware.middleware()(ctx, () => {
    passed = true;
    return Promise.resolve();
  });
  return passed;
}

test("no plugins folder means no plugins", async () => {
  expect(await loadPlugins(await writeConfigDir({}))).toEqual([]);
});

test("loads files and folders in name order and skips other files", async () => {
  const dir = await withPlugins({
    "b.ts": plugin("b"),
    "a/index.ts": plugin("a"),
    "README.md": "не плагин",
  });
  const plugins = await loadPlugins(dir);
  expect(plugins.map((p) => p.name)).toEqual(["a", "b"]);
});

test("type declarations are not plugins", async () => {
  const dir = await withPlugins({
    "a.ts": plugin("a"),
    "types.d.ts": "export type Thing = string;",
  });
  expect((await loadPlugins(dir)).map((p) => p.name)).toEqual(["a"]);
});

test("a broken export names the file", async () => {
  const dir = await withPlugins({ "bad.ts": `export default { name: "x" };` });
  const error = await loadPlugins(dir).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ConfigError);
  expect(String(error)).toContain("plugins/bad.ts");
});

test("a plugin that throws on import names the file", async () => {
  const dir = await withPlugins({ "boom.ts": `throw new Error("boom");` });
  const error = await loadPlugins(dir).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ConfigError);
  expect(String(error)).toContain("plugins/boom.ts");
  expect(String(error)).toContain("boom");
});

test("two plugins with one name are rejected", async () => {
  const dir = await withPlugins({ "a.ts": plugin("x"), "b.ts": plugin("x") });
  const error = await loadPlugins(dir).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ConfigError);
  expect(String(error)).toContain("plugins/b.ts");
});

test("a plugin answers before the bot and passes the rest on", async () => {
  const { bot, sent } = testBot();
  const ping: Plugin = {
    name: "ping",
    setup(api) {
      api.bot.command("ping", (ctx) => ctx.reply("pong"));
    },
  };
  const { middleware } = await startPlugins([ping], { bot, configDir: "." });
  expect(await send(middleware, bot, "/ping")).toBe(false);
  expect(sent).toEqual(["pong"]);
  expect(await send(middleware, bot, "привет")).toBe(true);
});

test("a failed setup is skipped and cleaned up", async () => {
  const { bot, sent } = testBot();
  let cleaned = false;
  const broken: Plugin = {
    name: "broken",
    setup(api) {
      api.onStop(() => {
        cleaned = true;
      });
      api.bot.on("message", (ctx) => ctx.reply("не должен"));
      throw new Error("нет ключа");
    },
  };
  const echo: Plugin = {
    name: "echo",
    setup(api) {
      api.bot.command("echo", (ctx) => ctx.reply("эхо"));
    },
  };
  const { middleware } = await startPlugins([broken, echo], {
    bot,
    configDir: ".",
  });
  expect(cleaned).toBe(true);
  expect(await send(middleware, bot, "/echo")).toBe(false);
  expect(sent).toEqual(["эхо"]);
});

test("a setup that never finishes is skipped", async () => {
  const { bot } = testBot();
  const stuck: Plugin = {
    name: "stuck",
    setup(api) {
      api.bot.on("message", (ctx) => ctx.reply("не должен"));
      return new Promise(() => {});
    },
  };
  const { middleware } = await startPlugins([stuck], {
    bot,
    configDir: ".",
    setupTimeoutMs: 50,
  });
  expect(await send(middleware, bot, "привет")).toBe(true);
});

test("a setup that finishes after the timeout is still cleaned up", async () => {
  const { bot } = testBot();
  let cleaned = false;
  const late: Plugin = {
    name: "late",
    async setup(api) {
      await Bun.sleep(80);
      api.onStop(() => {
        cleaned = true;
      });
    },
  };
  await startPlugins([late], { bot, configDir: ".", setupTimeoutMs: 20 });
  await Bun.sleep(120);
  expect(cleaned).toBe(true);
});

test("a slow setup is cleaned up after it really finishes", async () => {
  const { bot } = testBot();
  let opened = false;
  let closedOpen = false;
  const slow: Plugin = {
    name: "slow",
    async setup(api) {
      api.onStop(() => {
        closedOpen = opened;
      });
      await Bun.sleep(80);
      opened = true;
    },
  };
  await startPlugins([slow], { bot, configDir: ".", setupTimeoutMs: 20 });
  await Bun.sleep(120);
  expect(closedOpen).toBe(true);
});

test("a switched off plugin sees its signal aborted", async () => {
  const { bot } = testBot();
  let aborted: boolean[] = [];
  const slow: Plugin = {
    name: "slow",
    async setup(api) {
      aborted.push(api.signal.aborted);
      await Bun.sleep(60);
      aborted.push(api.signal.aborted);
    },
  };
  const fine: Plugin = {
    name: "fine",
    setup(api) {
      api.onStop(() => aborted.push(api.signal.aborted));
    },
  };
  const { stop } = await startPlugins([slow, fine], {
    bot,
    configDir: ".",
    setupTimeoutMs: 20,
  });
  await Bun.sleep(100);
  expect(aborted).toEqual([false, true]);
  aborted = [];
  await stop();
  expect(aborted).toEqual([true]);
});

test("stop cleans up a setup that never finished", async () => {
  const { bot } = testBot();
  let cleaned = false;
  const stuck: Plugin = {
    name: "stuck",
    setup(api) {
      api.onStop(() => {
        cleaned = true;
      });
      return new Promise(() => {});
    },
  };
  const { stop } = await startPlugins([stuck], {
    bot,
    configDir: ".",
    setupTimeoutMs: 20,
  });
  expect(cleaned).toBe(false);
  await stop();
  expect(cleaned).toBe(true);
});

test("stop waits for a cleanup that is already running", async () => {
  const { bot } = testBot();
  let done = false;
  const slow: Plugin = {
    name: "slow",
    async setup(api) {
      api.onStop(async () => {
        await Bun.sleep(60);
        done = true;
      });
      await Bun.sleep(40);
    },
  };
  const { stop } = await startPlugins([slow], {
    bot,
    configDir: ".",
    setupTimeoutMs: 20,
  });
  await Bun.sleep(50);
  await stop();
  expect(done).toBe(true);
});

test("a stuck stop hook does not hold the others", async () => {
  const { bot } = testBot();
  const order: string[] = [];
  const hooks: Plugin = {
    name: "hooks",
    setup(api) {
      api.onStop(() => order.push("first"));
      api.onStop(() => new Promise(() => {}));
    },
  };
  const { stop } = await startPlugins([hooks], {
    bot,
    configDir: ".",
    stopTimeoutMs: 20,
  });
  await stop();
  expect(order).toEqual(["first"]);
});

test("a failed setup with a stuck hook does not hold the start", async () => {
  const { bot } = testBot();
  const broken: Plugin = {
    name: "broken",
    setup(api) {
      api.onStop(() => new Promise(() => {}));
      throw new Error("нет ключа");
    },
  };
  const started = await startPlugins([broken], {
    bot,
    configDir: ".",
    stopTimeoutMs: 20,
  });
  expect(started.middleware).toBeDefined();
});

test("stop runs every hook even if one throws", async () => {
  const { bot } = testBot();
  const order: string[] = [];
  const hooks: Plugin = {
    name: "hooks",
    setup(api) {
      api.onStop(() => order.push("first"));
      api.onStop(() => {
        order.push("second");
        throw new Error("упал");
      });
    },
  };
  const { stop } = await startPlugins([hooks], { bot, configDir: "." });
  await stop();
  expect(order).toEqual(["second", "first"]);
});

test("plugins see the config folder and the admins", async () => {
  const { bot } = testBot();
  setConfig(testConfig({ admins: [7] }));
  let seen: unknown[] = [];
  const probe: Plugin = {
    name: "probe",
    setup(api) {
      seen = [api.configDir, api.isAdmin(7), api.isAdmin(8)];
    },
  };
  await startPlugins([probe], { bot, configDir: "/conf" });
  expect(seen).toEqual(["/conf", true, false]);
});

test("extra named exports are fine", async () => {
  const dir = await withPlugins({
    "a.ts": plugin("a", `\nexport const extra = 1;`),
  });
  expect((await loadPlugins(dir)).map((p) => p.name)).toEqual(["a"]);
});

test("remember stores the message as the bot's own", async () => {
  const { bot } = testBot();
  openMemoryDb(":memory:");
  try {
    let remember: ((chatId: number, message: Message) => void) | undefined;
    const keeper: Plugin = {
      name: "keeper",
      setup(api) {
        remember = api.remember;
      },
    };
    await startPlugins([keeper], { bot, configDir: "." });
    remember?.(5, {
      message_id: 42,
      date: 1,
      chat: { id: 5, type: "private", first_name: "Аня" },
      from: me,
      text: "запомни меня",
    } as Message);
    const saved = getArchivedMessage(5, 42);
    expect(saved?.text).toBe("запомни меня");
    expect(saved?.isFromMe).toBe(true);
  } finally {
    closeMemoryDb();
  }
});

describeVoice();

function model(id: string) {
  return {
    id,
    label: id,
    provider: "openrouter",
    model: `test/${id}`,
    vision: false,
    tools: true,
  };
}

function describeVoice() {
  const config = testConfig({
    name: "Жора",
    persona: "ворчливый дед с гаража",
    defaultModel: "main",
    models: [model("main"), model("fast")],
  });

  beforeEach(() => setConfig(config));
  afterEach(() => setConfig(testConfig()));

  test("voice keeps the persona and asks to keep links", () => {
    const prompt = buildVoicePrompt(config);
    expect(prompt).toContain("Жора");
    expect(prompt).toContain("ворчливый дед с гаража");
    expect(prompt).toContain("ссылки");
  });

  test("voice uses the model the chat picked", async () => {
    // сессии читаем через подставную функцию: кэш файла сессий общий для всех тестовых файлов
    const sessions: Record<string, { modelId?: string }> = {
      "chat:5": { modelId: "fast" },
    };
    const read = (key: string) => Promise.resolve(sessions[key]);
    expect(await voiceModelId(5, read)).toBe("fast");
    expect(await voiceModelId(6, read)).toBe("main");
    expect(await voiceModelId()).toBe("main");
  });

  test("voice returns the model text and sends the persona", async () => {
    let system = "";
    const model = new MockLanguageModelV3({
      doGenerate: (options) => {
        const first = options.prompt[0];
        system = first?.role === "system" ? first.content : "";
        return Promise.resolve({
          content: [{ type: "text", text: "  ну короче, готово  " }],
          finishReason: { unified: "stop", raw: "end_turn" },
          usage: {
            inputTokens: {
              total: 10,
              noCache: 10,
              cacheRead: 0,
              cacheWrite: 0,
            },
            outputTokens: { total: 5, text: 5, reasoning: 0 },
          },
          warnings: [],
        });
      },
    });
    expect(await voiceText("Готово, PR открыт", { model })).toBe(
      "ну короче, готово",
    );
    expect(system).toContain("ворчливый дед с гаража");
  });
}

const replyInfo = {
  chatId: 5,
  chatType: "supergroup",
  messageId: 1,
  fromName: "Аня",
  text: "привет",
  transcript: [],
};

function replyTool(final = false) {
  return { description: "d", input: { type: "object" }, final, run: () => {} };
}

test("without reply hooks plugins add nothing to the reply", async () => {
  const { bot } = testBot();
  const { reply } = await startPlugins([{ name: "a", setup() {} }], {
    bot,
    configDir: ".",
  });
  expect(await reply(replyInfo)).toBeUndefined();
});

test("parts from several plugins come together", async () => {
  const { bot } = testBot();
  const seen: string[] = [];
  const first: Plugin = {
    name: "first",
    setup(api) {
      api.onReply((info) => {
        seen.push(info.text);
        return {
          note: "заметка 1",
          tools: { goAway: replyTool(true) },
          review: (text) => (text === "плохо" ? "переделай" : undefined),
        };
      });
    },
  };
  const second: Plugin = {
    name: "second",
    setup(api) {
      api.onReply(async () => ({
        note: "заметка 2",
        tools: { wave: replyTool() },
      }));
    },
  };
  const { reply } = await startPlugins([first, second], {
    bot,
    configDir: ".",
  });
  const parts = await reply(replyInfo);
  expect(seen).toEqual(["привет"]);
  expect(parts?.notes).toEqual(["заметка 1", "заметка 2"]);
  expect(Object.keys(parts?.tools ?? {})).toEqual(["goAway", "wave"]);
  expect(parts?.review?.("плохо")).toBe("переделай");
  expect(parts?.review?.("норм")).toBeUndefined();
});

test("a blank hint from one plugin does not hide another's", async () => {
  const { bot } = testBot();
  const blank: Plugin = {
    name: "blank",
    setup(api) {
      api.onReply(() => ({ review: () => "  " }));
    },
  };
  const strict: Plugin = {
    name: "strict",
    setup(api) {
      api.onReply(() => ({ review: () => "переделай" }));
    },
  };
  const { reply } = await startPlugins([blank, strict], {
    bot,
    configDir: ".",
  });
  const parts = await reply(replyInfo);
  expect(parts?.review?.("текст")).toBe("переделай");
});

test("a plugin whose setup failed takes no part in the reply", async () => {
  const { bot } = testBot();
  const broken: Plugin = {
    name: "broken",
    setup(api) {
      api.onReply(() => ({ note: "не должна" }));
      throw new Error("нет ключа");
    },
  };
  const { reply } = await startPlugins([broken], { bot, configDir: "." });
  expect(await reply(replyInfo)).toBeUndefined();
});

test("a failing hook or review does not break the reply", async () => {
  const { bot } = testBot();
  const shaky: Plugin = {
    name: "shaky",
    setup(api) {
      api.onReply(() => {
        throw new Error("упал");
      });
      api.onReply(() => ({
        note: "живая",
        review: () => {
          throw new Error("упал");
        },
      }));
    },
  };
  const { reply } = await startPlugins([shaky], { bot, configDir: "." });
  const parts = await reply(replyInfo);
  expect(parts?.notes).toEqual(["живая"]);
  expect(parts?.review?.("текст")).toBeUndefined();
});

test("a plugin cannot take the name of a built-in or another tool", async () => {
  const { bot } = testBot();
  const greedy: Plugin = {
    name: "greedy",
    setup(api) {
      api.onReply(() => ({
        tools: {
          sendNoMessage: replyTool(),
          web_search: replyTool(),
          "плохое имя": replyTool(),
          mine: replyTool(),
        },
      }));
      api.onReply(() => ({ tools: { mine: replyTool(true) } }));
    },
  };
  const { reply } = await startPlugins([greedy], { bot, configDir: "." });
  const parts = await reply(replyInfo);
  expect(Object.keys(parts?.tools ?? {})).toEqual(["mine"]);
  expect(parts?.tools.mine?.final).toBe(false);
});
