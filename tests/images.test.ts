import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { initConfig, setConfig } from "../src/config";
import type { BotConfig } from "../src/config/types";
import { generateImage } from "../src/tools/images";
import { restoreEnvAfterAll, testConfig, writeConfigDir } from "./helpers";

restoreEnvAfterAll(["TEST_IMAGES_KEY", "OPENROUTER_API_KEY"]);

const KEY = "sk-test-secret";
const PNG = new TextEncoder().encode("PNG");
const picture = () =>
  Response.json({ data: [{ b64_json: Buffer.from(PNG).toString("base64") }] });

type Call = { url: string; auth: string | null; body: Record<string, unknown> };
let calls: Call[] = [];
let replies: Array<() => Response | Promise<Response>> = [];
const realFetch = globalThis.fetch;

beforeEach(async () => {
  // настройки из /setup других тестов тоже дают ключ OpenRouter
  const dir = await writeConfigDir({});
  await initConfig(dir, join(dir, "settings.json"));
  calls = [];
  replies = [];
  process.env.TEST_IMAGES_KEY = KEY;
  process.env.OPENROUTER_API_KEY = "or-test";
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    calls.push({
      url: String(input),
      auth: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body ?? "{}")),
    });
    const reply = replies.shift();
    if (!reply) {
      throw new Error("unexpected fetch");
    }
    return reply();
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function useImageConfig(
  image: BotConfig["serviceModels"]["image"],
  baseUrl = "https://api.openai.com/v1",
): void {
  const base = testConfig();
  setConfig({
    ...base,
    providers: {
      openai_images: {
        type: "openai-compatible",
        baseUrl,
        apiKeyEnv: "TEST_IMAGES_KEY",
      },
    },
    serviceModels: { ...base.serviceModels, image },
  });
}

const own = {
  provider: "openai_images",
  model: "gpt-image-2.6-flare",
  quality: "medium",
} as const;

test("own provider draws through the images api", async () => {
  useImageConfig(own);
  replies.push(picture);
  const image = await generateImage({ prompt: "кот" });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("https://api.openai.com/v1/images/generations");
  expect(calls[0]!.auth).toBe(`Bearer ${KEY}`);
  expect(calls[0]!.body).toEqual({
    model: "gpt-image-2.6-flare",
    prompt: "кот",
    quality: "medium",
  });
  expect(Buffer.from(image).toString()).toBe("PNG");
});

test("attached images go to the edits api", async () => {
  useImageConfig(own);
  replies.push(picture);
  await generateImage({
    prompt: "в шляпе",
    sources: [{ image: PNG, mediaType: "image/jpeg" }],
  });
  expect(calls[0]!.url).toBe("https://api.openai.com/v1/images/edits");
  const images = calls[0]!.body.images as Array<{ image_url: string }>;
  expect(images[0]!.image_url.startsWith("data:image/jpeg;base64,")).toBe(true);
});

test("a failing provider falls back to openrouter", async () => {
  useImageConfig(own);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  replies.push(
    () =>
      new Response(
        JSON.stringify({
          error: { code: "insufficient_quota", message: `no money ${KEY}` },
        }),
        { status: 429 },
      ),
    picture,
  );
  const image = await generateImage({ prompt: "кот" });
  expect(Buffer.from(image).toString()).toBe("PNG");
  expect(calls[1]!.url).toBe("https://openrouter.ai/api/v1/images");
  expect(calls[1]!.body.model).toBe("microsoft/mai-image-2.7-flash");
  expect(errors).toHaveBeenCalledTimes(1);
  const logged = errors.mock.calls[0]!.map(String).join(" ");
  expect(logged).toContain("openai_images");
  expect(logged).not.toContain(KEY);
  errors.mockRestore();
});

test("a network error also falls back", async () => {
  useImageConfig(own);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  replies.push(() => {
    throw new TypeError("fetch failed");
  }, picture);
  const image = await generateImage({ prompt: "кот" });
  expect(Buffer.from(image).toString()).toBe("PNG");
  expect(calls[1]!.url).toBe("https://openrouter.ai/api/v1/images");
  errors.mockRestore();
});

test("without an openrouter key the provider error reaches the caller", async () => {
  useImageConfig(own);
  delete process.env.OPENROUTER_API_KEY;
  replies.push(() => new Response(`echo ${KEY}`, { status: 500 }));
  const result = generateImage({ prompt: "кот" });
  await expect(result).rejects.toThrow(/openai_images/);
  await expect(result).rejects.not.toThrow(new RegExp(KEY));
  expect(calls).toHaveLength(1);
});

test("openrouter stays the default", async () => {
  useImageConfig({ model: "x/y" });
  replies.push(picture);
  await generateImage({ prompt: "кот" });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/images");
  expect(calls[0]!.body.model).toBe("x/y");
  expect(calls[0]!.body.response_format).toBe("b64_json");
});

test("a trailing slash in base_url still reaches the images api", async () => {
  useImageConfig(own, "https://api.openai.com/v1/");
  replies.push(picture);
  await generateImage({ prompt: "кот" });
  expect(calls[0]!.url).toBe("https://api.openai.com/v1/images/generations");
});

test("the fallback log says why the provider failed", async () => {
  useImageConfig(own);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    replies.push(
      () =>
        new Response(
          JSON.stringify({
            error: { code: "insufficient_quota", message: `no money ${KEY}` },
          }),
          { status: 429 },
        ),
      picture,
      () =>
        new Response(JSON.stringify({ error: { code: `bad ${KEY}` } }), {
          status: 429,
        }),
      picture,
    );
    await generateImage({ prompt: "кот" });
    await generateImage({ prompt: "кот" });
    const first = errors.mock.calls[0]!.map(String).join(" ");
    const second = errors.mock.calls[1]!.map(String).join(" ");
    expect(first).toContain("insufficient_quota");
    expect(first).not.toContain(KEY);
    expect(second).not.toContain(KEY);
  } finally {
    errors.mockRestore();
  }
});
