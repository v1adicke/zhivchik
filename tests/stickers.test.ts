import { afterAll, beforeEach, expect, test } from "bun:test";
import type { Api } from "grammy";
import { join } from "node:path";
import { shouldButtIn } from "../src/ai/classify";
import { setConfig } from "../src/config";
import type { SeedSticker } from "../src/config/types";
import { openStickers } from "../src/stickers/library";
import { stickersForReply } from "../src/stickers/select";
import { createTelegramTools } from "../src/tools";
import { restoreEnvAfterAll, testConfig, writeConfigDir } from "./helpers";

restoreEnvAfterAll(["OPENROUTER_API_KEY"]);

const realFetch = globalThis.fetch;
let prompts: string[] = [];
let answer: object;

beforeEach(() => {
  process.env.OPENROUTER_API_KEY = "or-test";
  prompts = [];
  answer = { stickerIds: ["cat-07"] };
  globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
    prompts.push(String(init?.body));
    return Response.json({
      id: "gen",
      object: "chat.completion",
      created: 1,
      model: "picker",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: JSON.stringify(answer) },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  openStickers();
});

async function library(size: number) {
  const stickers = Array.from({ length: size }, (_, i): SeedSticker => {
    const id = `cat-${String(size - 1 - i).padStart(2, "0")}`;
    return {
      id,
      fileId: id,
      kind: "static",
      description: `кот номер ${id}`,
      status: "ready",
      source: "seed",
    };
  });
  setConfig(testConfig({ stickers }));
  openStickers(join(await writeConfigDir({}), "stickers.json"));
}

async function toolsFor(query: string) {
  return createTelegramTools({
    api: {} as Api,
    chatId: 1,
    messageId: 1,
    outbox: {},
    ...(await stickersForReply({ query, limit: 60, tools: true })),
  });
}

test("a big library costs nothing until the model wants a sticker", async () => {
  await library(70);
  const first = await toolsFor("привет");
  const second = await toolsFor("ну ты и кот");
  expect(prompts).toHaveLength(0);
  expect(first.sendSticker!.description).not.toContain("cat-07");
  expect(second.sendSticker!.description).toBe(first.sendSticker!.description!);

  const found = await first.searchStickers!.execute!(
    { query: "растерянный кот" },
    { toolCallId: "1", messages: [] },
  );
  expect(found).toMatchObject({ stickers: [{ id: "cat-07" }] });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("растерянный кот");
});

test("a small library is listed whole and always in the same order", async () => {
  await library(3);
  const tools = await toolsFor("привет");
  expect(tools.searchStickers).toBeUndefined();
  expect(tools.sendSticker!.description).toMatch(/cat-00.*cat-01.*cat-02/s);
});

test("an empty library gives no sticker tools", async () => {
  await library(0);
  const tools = await toolsFor("привет");
  expect(tools.sendSticker).toBeUndefined();
  expect(tools.searchStickers).toBeUndefined();
});

test("a model without tools still gets a shortlist", async () => {
  await library(70);
  const { stickerCandidates } = await stickersForReply({
    query: "растерянный кот",
    limit: 60,
    tools: false,
  });
  expect(stickerCandidates.map((entry) => entry.id)).toEqual(["cat-07"]);
});

// Claude не соблюдает ограничения длины из схемы
test("an answer longer than asked is still an answer", async () => {
  await library(70);
  answer = {
    stickerIds: Array.from({ length: 30 }, (_, i) => `cat-${i + 10}`),
  };
  const { stickerCandidates } = await stickersForReply({
    query: "кот",
    limit: 60,
    tools: false,
  });
  expect(stickerCandidates).toHaveLength(20);

  answer = { shouldReact: true, confidence: "high", reason: "ха".repeat(100) };
  const target = {
    id: 1,
    from: "Аня",
    isBot: false,
    isFromMe: false,
    kind: "text",
    text: "я упала со стула",
    date: 1,
  };
  const verdict = await shouldButtIn({ transcript: [target], target });
  expect(verdict.shouldReact).toBe(true);
});

test("an attached photo does not change the tools", () => {
  setConfig(testConfig());
  const describe = (images?: { image: Uint8Array }[]) =>
    createTelegramTools({ api: {} as Api, chatId: 1, messageId: 1, images })
      .generateImage!.description;
  expect(describe([{ image: new Uint8Array() }])).toBe(describe()!);
});
