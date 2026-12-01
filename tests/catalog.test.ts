import { afterAll, beforeEach, expect, test } from "bun:test";
import { clearCatalogCache, lookupModel } from "../src/openrouter-catalog";

const realFetch = globalThis.fetch;
let fetchCalls = 0;
let lastUrl = "";

const catalog = {
  data: [
    {
      id: "x/m",
      name: "M",
      architecture: { input_modalities: ["text", "image"] },
      supported_parameters: ["tools", "reasoning"],
    },
    {
      id: "x/plain",
      name: "Plain",
      architecture: { input_modalities: ["text"] },
      supported_parameters: ["temperature"],
    },
  ],
};

beforeEach(() => {
  clearCatalogCache();
  fetchCalls = 0;
  globalThis.fetch = (async (input: string | URL) => {
    fetchCalls++;
    lastUrl = String(input);
    return Response.json(catalog);
  }) as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

test("catalog flags come from modalities and parameters", async () => {
  expect(await lookupModel("x/m")).toEqual({
    id: "x/m",
    name: "M",
    vision: true,
    tools: true,
    reasoning: true,
  });
  expect(await lookupModel("x/plain")).toEqual({
    id: "x/plain",
    name: "Plain",
    vision: false,
    tools: false,
    reasoning: false,
  });
  expect(await lookupModel("nope/none")).toBeUndefined();
  expect(fetchCalls).toBe(1);
});

test("unreachable catalog throws", async () => {
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
  await expect(lookupModel("x/m")).rejects.toThrow();
});

test("catalog http error throws", async () => {
  globalThis.fetch = (async () =>
    new Response("down", { status: 503 })) as unknown as typeof fetch;
  await expect(lookupModel("x/m")).rejects.toThrow(/503/);
});

test("catalog includes image and audio models", async () => {
  await lookupModel("x/m");
  expect(lastUrl).toBe(
    "https://openrouter.ai/api/v1/models?output_modalities=all",
  );
});
