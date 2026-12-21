import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Api } from "grammy";
import { join } from "node:path";
import { askChatStream } from "../src/ai/chat";
import { initConfig, setConfig } from "../src/config";
import {
  hang,
  restoreEnvAfterAll,
  testConfig,
  writeConfigDir,
} from "./helpers";

restoreEnvAfterAll(["OPENROUTER_API_KEY"]);

type Reply = (init: RequestInit) => Response | Promise<Response>;

const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout.bind(AbortSignal);
let timeouts: ReturnType<typeof spyOn<typeof AbortSignal, "timeout">>;
let bodies: Array<Record<string, unknown>> = [];

beforeEach(async () => {
  const dir = await writeConfigDir({});
  await initConfig(dir, join(dir, "settings.json"));
  setConfig(testConfig());
  process.env.OPENROUTER_API_KEY = "or-test";
  bodies = [];
  timeouts = spyOn(AbortSignal, "timeout");
});

afterEach(() => {
  globalThis.fetch = realFetch;
  timeouts.mockRestore();
});

function replyWith(...replies: Reply[]) {
  globalThis.fetch = (async (_: unknown, init: RequestInit = {}) => {
    bodies.push(JSON.parse(String(init.body)));
    return replies[bodies.length - 1]!(init);
  }) as typeof fetch;
}

function chunk(delta: object, finish: string | null = null): string {
  const data = {
    id: "gen",
    model: "test",
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
  return `data: ${JSON.stringify(data)}\n\n`;
}

function sse(...chunks: string[]): Response {
  return new Response([...chunks, "data: [DONE]\n\n"].join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

async function ask(): Promise<string> {
  let text = "";
  for await (const part of askChatStream({
    userName: "Аня",
    userMessage: "привет",
    telegramToolContext: {
      api: { sendChatAction: async () => true } as unknown as Api,
      chatId: 1,
      messageId: 1,
      fromId: 1,
      outbox: {},
    },
  })) {
    text += part;
  }
  return text;
}

test("the length of a chat reply is limited", async () => {
  replyWith(() => sse(chunk({ content: "ок" }, "stop")));
  expect(await ask()).toBe("ок");
  expect(bodies[0]!.max_tokens).toBe(8000);
});

test("a reply cut by the limit is still sent", async () => {
  replyWith(() => sse(chunk({ content: "начало" }, "length")));
  expect(await ask()).toBe("начало");
});

test("a limit spent on thinking is an error, not silence", async () => {
  replyWith(() => sse(chunk({ reasoning: "хм" }), chunk({}, "length")));
  await expect(ask()).rejects.toThrow("модель не уложилась в лимит ответа");
});

test("a model that never answers is dropped", async () => {
  timeouts.mockImplementation(() => realTimeout(20));
  replyWith((init) => hang(init.signal));
  await expect(ask()).rejects.toThrow("модель не ответила за 120 секунд");
  expect(timeouts).toHaveBeenCalledWith(120_000);
  expect(bodies).toHaveLength(1);
});

function endless(...chunks: string[]): Reply {
  return (init) => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(chunks.join("")));
        hang(init.signal).catch((error) => controller.error(error));
      },
    });
    return new Response(body, {
      headers: { "Content-Type": "text/event-stream" },
    });
  };
}

function toolCall(name: string, input: object): string {
  const call = { name, arguments: JSON.stringify(input) };
  return chunk({
    tool_calls: [{ index: 0, id: "call", type: "function", function: call }],
  });
}

test("a stream that never ends is dropped", async () => {
  timeouts.mockImplementation(() => realTimeout(20));
  replyWith(endless(chunk({ reasoning: "хм" })));
  await expect(ask()).rejects.toThrow("модель не ответила за 120 секунд");
});

test("no error after the answer is already given by a tool", async () => {
  timeouts.mockImplementation(() => realTimeout(50));
  replyWith(endless(toolCall("sendNoMessage", { reason: "нечего сказать" })));
  expect(await ask()).toBe("");
  expect(bodies).toHaveLength(1);
});

test("a tool name written as text is not sent", async () => {
  replyWith(
    () => sse(chunk({ content: "sendNoMessage" }, "stop")),
    () => sse(chunk({ content: "`sendNoMessage()`" }, "stop")),
  );
  expect(await ask()).toBe("");
  expect(await ask()).toBe("");
});

test("a reply that only mentions a tool is still sent", async () => {
  replyWith(() => sse(chunk({ content: "не буду sendNoMessage" }, "stop")));
  expect(await ask()).toBe("не буду sendNoMessage");
});

test("a slow tool does not use up the time of the model", async () => {
  timeouts.mockImplementationOnce(() => realTimeout(50));
  replyWith(
    () =>
      sse(
        toolCall("generateVoiceMessage", { text: "привет" }),
        chunk({}, "tool_calls"),
      ),
    async () => {
      await Bun.sleep(120);
      return new Response("stop", { status: 500 });
    },
    () => sse(chunk({ content: "не вышло" }, "stop")),
  );
  expect(await ask()).toBe("не вышло");
});
