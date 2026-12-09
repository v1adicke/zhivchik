import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Api } from "grammy";
import { join } from "node:path";
import { initConfig, setConfig } from "../src/config";
import { createTelegramTools } from "../src/tools/telegram";
import { restoreEnvAfterAll, testConfig, writeConfigDir } from "./helpers";

restoreEnvAfterAll(["OPENROUTER_API_KEY"]);

const realFetch = globalThis.fetch;
let bodies: Array<Record<string, unknown>> = [];

beforeEach(async () => {
  const dir = await writeConfigDir({});
  await initConfig(dir, join(dir, "settings.json"));
  setConfig(testConfig());
  process.env.OPENROUTER_API_KEY = "or-test";
  bodies = [];
  // ответ с ошибкой, чтобы не звать ffmpeg: здесь важен только запрос
  globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response("stop", { status: 500 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

async function say(input: { text: string; instructions?: string }) {
  const api = { sendChatAction: async () => true } as unknown as Api;
  const tools = createTelegramTools({
    api,
    chatId: 1,
    messageId: 1,
    fromId: 1,
    outbox: {},
  });
  const run = tools.generateVoiceMessage!.execute!(input, {
    toolCallId: "1",
    messages: [],
  });
  await expect(Promise.resolve(run)).rejects.toThrow("OpenRouter TTS failed");
  return bodies[0]!;
}

test("voice directions are not part of the spoken text", async () => {
  const body = await say({
    text: "Ура! <laugh> Получилось",
    instructions: "joyful, shouting",
  });
  expect(body.input).toBe("Ура! <laugh> Получилось");
  expect(body.instructions).toBe("joyful, shouting");
});

test("without directions only the text is sent", async () => {
  const body = await say({ text: "привет" });
  expect(body.input).toBe("привет");
  expect(body).not.toHaveProperty("instructions");
});
