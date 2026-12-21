import { beforeEach, expect, test } from "bun:test";
import type { Api } from "grammy";
import { join } from "node:path";
import { askChatStream } from "../src/ai/chat";
import { initConfig, setConfig } from "../src/config";
import type { PluginReply } from "../src/plugins";
import { restoreEnvAfterAll, testConfig, writeConfigDir } from "./helpers";

restoreEnvAfterAll(["OPENROUTER_API_KEY"]);

type Body = {
  messages: Array<{ role: string; content: unknown }>;
  tools?: Array<{ function: { name: string } }>;
};

let bodies: Body[] = [];

beforeEach(async () => {
  const dir = await writeConfigDir({});
  await initConfig(dir, join(dir, "settings.json"));
  setConfig(testConfig());
  process.env.OPENROUTER_API_KEY = "or-test";
  bodies = [];
});

function replyWith(...replies: string[][]) {
  globalThis.fetch = (async (_: unknown, init: RequestInit = {}) => {
    bodies.push(JSON.parse(String(init.body)) as Body);
    const chunks = replies[bodies.length - 1]!;
    return new Response([...chunks, "data: [DONE]\n\n"].join(""), {
      headers: { "Content-Type": "text/event-stream" },
    });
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

function text(content: string): string[] {
  return [chunk({ content }, "stop")];
}

function toolCall(name: string, input: object): string[] {
  const call = { name, arguments: JSON.stringify(input) };
  return [
    chunk({
      tool_calls: [{ index: 0, id: "call", type: "function", function: call }],
    }),
    chunk({}, "tool_calls"),
  ];
}

function plugin(parts: Partial<PluginReply> = {}): PluginReply {
  return { notes: [], tools: {}, ...parts };
}

async function ask(
  reply?: PluginReply,
  options: { unprompted?: boolean } = {},
): Promise<string> {
  let result = "";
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
    plugin: reply,
    ...options,
  })) {
    result += part;
  }
  return result;
}

function contentText(message: Body["messages"][number] | undefined): string {
  const content = message?.content;
  return Array.isArray(content)
    ? content.map((part: { text?: string }) => part.text ?? "").join("")
    : String(content);
}

function toolNames(body: Body | undefined): string[] {
  return (body?.tools ?? []).map((tool) => tool.function.name);
}

test("empty plugin parts leave the request as it was", async () => {
  replyWith(text("ок"), text("ок"));
  await ask();
  await ask(plugin());
  expect(bodies[1]).toEqual(bodies[0]!);
});

test("a plugin tool reaches the model and gets the arguments", async () => {
  const calls: unknown[] = [];
  const wave = {
    description: "помахать",
    input: { type: "object", properties: { times: { type: "number" } } },
    run: (input: unknown) => {
      calls.push(input);
    },
  };
  replyWith(toolCall("wave", { times: 2 }), text("ну привет"));
  expect(await ask(plugin({ tools: { wave } }))).toBe("ну привет");
  expect(toolNames(bodies[0])).toContain("wave");
  expect(calls).toEqual([{ times: 2 }]);
  expect(bodies).toHaveLength(2);
});

test("a final plugin tool ends the reply without text", async () => {
  const leave = {
    description: "уйти",
    input: { type: "object" },
    final: true,
    run: () => ({ ok: true }),
  };
  replyWith(toolCall("leave", {}), text("не должно уйти"));
  expect(await ask(plugin({ tools: { leave } }))).toBe("");
  expect(bodies).toHaveLength(1);
});

test("plugin notes come right before the user message", async () => {
  replyWith(text("ок"));
  await ask(plugin({ notes: ["первая", "вторая"] }));
  const messages = bodies[0]!.messages;
  expect(messages.at(-1)?.role).toBe("user");
  expect(messages.at(-2)?.role).toBe("system");
  expect(contentText(messages.at(-2))).toBe("первая\n\nвторая");
});

test("a rejected reply is asked once more with the hint", async () => {
  const review = (reply: string) =>
    reply === "пошел нахуй" ? "не повторяйся" : undefined;
  replyWith(text("пошел нахуй"), text("ну и ладно"));
  expect(await ask(plugin({ review }))).toBe("ну и ладно");
  expect(bodies).toHaveLength(2);
  expect(contentText(bodies[1]!.messages.at(-2))).toBe("не повторяйся");
});

test("a reply rejected twice is not sent", async () => {
  replyWith(text("пошел нахуй"), text("пошел нахуй, клоун"));
  expect(await ask(plugin({ review: () => "не повторяйся" }))).toBe("");
  expect(bodies).toHaveLength(2);
});

test("no second try after a tool was called", async () => {
  const wave = { description: "d", input: { type: "object" }, run: () => {} };
  replyWith(toolCall("wave", {}), text("пошел нахуй"), text("лишний"));
  const reply = plugin({ tools: { wave }, review: () => "не повторяйся" });
  expect(await ask(reply)).toBe("");
  expect(bodies).toHaveLength(2);
});

test("unprompted replies get nothing from plugins", async () => {
  const wave = { description: "d", input: { type: "object" }, run: () => {} };
  replyWith(toolCall("sendNoMessage", {}));
  await ask(plugin({ tools: { wave }, notes: ["заметка"] }), {
    unprompted: true,
  });
  expect(toolNames(bodies[0])).not.toContain("wave");
  expect(JSON.stringify(bodies[0]!.messages)).not.toContain("заметка");
});

test("a long reply keeps its pieces for the private chat", async () => {
  replyWith([
    chunk({ content: "первая часть " }),
    chunk({ content: "вторая" }, "stop"),
  ]);
  const parts: string[] = [];
  for await (const part of askChatStream({
    userName: "Аня",
    userMessage: "привет",
    telegramToolContext: {
      api: {} as Api,
      chatId: 1,
      messageId: 1,
      outbox: {},
    },
    plugin: plugin({ review: () => undefined }),
  })) {
    parts.push(part);
  }
  expect(parts).toEqual(["первая часть ", "вторая"]);
});

test("an empty review hint lets the reply through", async () => {
  replyWith(text("ок"));
  expect(await ask(plugin({ review: () => "" }))).toBe("ок");
  expect(bodies).toHaveLength(1);
});

test("a final plugin tool holds even if another tool next to it failed", async () => {
  const leave = {
    description: "уйти",
    input: { type: "object" },
    final: true,
    run: () => ({ ok: true }),
  };
  const calls = [
    {
      index: 0,
      id: "a",
      type: "function",
      function: { name: "leave", arguments: "{}" },
    },
    {
      index: 1,
      id: "b",
      type: "function",
      function: {
        name: "sendSticker",
        arguments: '{"stickerId":"нет такого"}',
      },
    },
  ];
  replyWith(
    [chunk({ tool_calls: calls }), chunk({}, "tool_calls")],
    text("не должно уйти"),
  );
  expect(await ask(plugin({ tools: { leave } }))).toBe("");
  expect(bodies).toHaveLength(1);
});

test("no second try after a web search", async () => {
  const cited = chunk(
    {
      content: "пошел нахуй",
      annotations: [
        {
          type: "url_citation",
          url_citation: {
            url: "https://example.com",
            title: "x",
            start_index: 0,
            end_index: 1,
          },
        },
      ],
    },
    "stop",
  );
  replyWith([cited], text("лишний"));
  expect(await ask(plugin({ review: () => "не повторяйся" }))).toBe("");
  expect(bodies).toHaveLength(1);
});
