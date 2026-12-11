import { expect, test } from "bun:test";
import type { Api } from "grammy";
import { buildClassifierPrompt } from "../src/ai/classify";
import { setConfig } from "../src/config";
import type { SeedSticker } from "../src/config/types";
import { applySeed, type StickerEntry } from "../src/stickers/library";
import { buildStickerPickerPrompt } from "../src/stickers/select";
import { createTelegramTools } from "../src/tools";
import { isUnpromptedEnabled } from "../src/unprompted";
import { testConfig } from "./helpers";

test("service prompts carry the persona", () => {
  const config = testConfig({
    name: "Саша",
    description: "весёлый участник чата",
  });
  expect(buildClassifierPrompt(config)).toContain(
    "Саша — весёлый участник чата",
  );
  expect(buildStickerPickerPrompt(config)).toContain(
    "Саша — весёлый участник чата",
  );
});

test("seed adds missing stickers and keeps existing ones", () => {
  const seed: SeedSticker[] = [
    {
      id: "cat",
      fileId: "F",
      kind: "static",
      description: "кот",
      status: "ready",
      source: "seed",
    },
  ];
  const stickers: Record<string, StickerEntry> = {};
  expect(applySeed(stickers, seed)).toBe(true);
  expect(stickers.cat).toMatchObject({ description: "кот", seenCount: 0 });
  stickers.cat!.description = "переописан";
  expect(applySeed(stickers, seed)).toBe(false);
  expect(stickers.cat!.description).toBe("переописан");
});

test("feature switches remove tools", () => {
  const context = { api: {} as Api, chatId: 1, messageId: 1 };
  setConfig(testConfig());
  expect(Object.keys(createTelegramTools(context))).toContain("generateImage");

  setConfig(
    testConfig({
      features: {
        images: false,
        voice: false,
        unpromptedStickers: true,
        mediaIngest: false,
        webSearch: false,
      },
    }),
  );
  const tools = Object.keys(createTelegramTools(context));
  expect(tools).not.toContain("generateImage");
  expect(tools).not.toContain("generateVoiceMessage");
  expect(tools).toContain("reactToMessage");
});

test("unprompted stickers need stickers and a configured bot", () => {
  const ready = { openrouterApiKey: "k" };
  const base = testConfig({ name: "Саша", persona: "ЛОР" });
  expect(isUnpromptedEnabled(base, ready)).toBe(false);
  const withIngest = testConfig({
    name: "Саша",
    persona: "ЛОР",
    features: { ...base.features, mediaIngest: true },
  });
  expect(isUnpromptedEnabled(withIngest, ready)).toBe(true);
  expect(isUnpromptedEnabled({ ...withIngest, persona: "" }, ready)).toBe(
    false,
  );
  expect(
    isUnpromptedEnabled(
      {
        ...withIngest,
        features: { ...withIngest.features, unpromptedStickers: false },
      },
      ready,
    ),
  ).toBe(false);
});
