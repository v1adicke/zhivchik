import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Api } from "grammy";
import { join } from "node:path";
import { initConfig, setConfig } from "../src/config";
import { createTelegramTools } from "../src/tools/telegram";
import { toSpeechInput, withoutVoiceTags } from "../src/tools/voice-tags";
import {
  hang,
  restoreEnvAfterAll,
  testConfig,
  writeConfigDir,
} from "./helpers";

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

type VoiceInput = { text: string; instructions?: string };

async function run(input: VoiceInput) {
  const api = { sendChatAction: async () => true } as unknown as Api;
  const tools = createTelegramTools({
    api,
    chatId: 1,
    messageId: 1,
    fromId: 1,
    outbox: {},
  });
  return tools.generateVoiceMessage!.execute!(input, {
    toolCallId: "1",
    messages: [],
  });
}

async function say(input: VoiceInput) {
  await expect(run(input)).rejects.toThrow("OpenRouter TTS failed");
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

test("old tags are never sent as they are", async () => {
  const body = await say({ text: "Внимание. [short pause] Конечная [laughs]" });
  expect(body.input).toBe("Внимание. ... Конечная <laugh>");
});

test("only known sounds stay in the spoken text", () => {
  expect(toSpeechInput("[excited] Ура <Laughs hysterically> да")).toBe(
    "Ура <laugh> да",
  );
  expect(toSpeechInput("<whispering> тихо <long pause> <applause>")).toBe(
    "<whispers> тихо ...",
  );
  expect(toSpeechInput("[стикер] 2 < 3 и 5 > 4")).toBe(
    "[стикер] 2 < 3 и 5 > 4",
  );
});

test("the archive keeps only the words", () => {
  expect(withoutVoiceTags("Ура! <laugh> Получилось [short pause]")).toBe(
    "Ура! Получилось",
  );
});

test("a hung voice request is dropped", async () => {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() =>
    realTimeout(20),
  );
  globalThis.fetch = (async (_: unknown, init?: RequestInit) =>
    hang(init?.signal)) as unknown as typeof fetch;
  try {
    await expect(run({ text: "привет" })).rejects.toThrow("timed out");
    expect(timeout).toHaveBeenCalledWith(120_000);
  } finally {
    timeout.mockRestore();
  }
});
