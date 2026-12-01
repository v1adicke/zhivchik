import { getOpenRouterKey } from "../ai/model-registry";
import { getConfig } from "../config";
import { DEFAULT_IMAGE_MODEL } from "../config/defaults";
import type { ImageQuality, ProviderConfig } from "../config/types";

export type ToolImage = { image: Uint8Array; mediaType?: string };

const OPENROUTER_TIMEOUT_MS = 60_000;
// OpenAI предупреждает, что одна картинка может считаться до двух минут
const PROVIDER_TIMEOUT_MS = 120_000;

type ImageResult = { data?: Array<{ b64_json?: string; url?: string }> };

function toDataUrl({ image, mediaType }: ToolImage): string {
  return `data:${mediaType ?? "image/png"};base64,${Buffer.from(image).toString("base64")}`;
}

async function readImage(
  response: Response,
  source: string,
): Promise<Uint8Array> {
  const result = (await response.json()) as ImageResult;
  const generated = result.data?.[0];
  if (generated?.b64_json) {
    return Buffer.from(generated.b64_json, "base64");
  }
  if (generated?.url) {
    const file = await fetch(generated.url);
    if (!file.ok) {
      throw new Error(`Generated image download failed: ${file.status}`);
    }
    return new Uint8Array(await file.arrayBuffer());
  }
  throw new Error(`${source} returned no image.`);
}

// MAI доступна только через /images, в chat/completions её нет
async function generateOpenRouterImage(
  model: string,
  prompt: string,
  sources: ToolImage[],
): Promise<Uint8Array> {
  const apiKey = getOpenRouterKey();
  if (!apiKey) {
    throw new Error("OpenRouter key is required for image generation.");
  }

  const response = await fetch("https://openrouter.ai/api/v1/images", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      prompt,
      response_format: "b64_json",
      ...(sources.length > 0
        ? {
            input_references: sources.map((source) => ({
              type: "image_url",
              image_url: { url: toDataUrl(source) },
            })),
          }
        : {}),
    }),
    signal: AbortSignal.timeout(OPENROUTER_TIMEOUT_MS),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    throw new Error(
      `OpenRouter image generation failed: ${response.status} ${response.statusText}${
        errorText ? `: ${errorText}` : ""
      }`,
    );
  }
  return readImage(response, "OpenRouter");
}

// из тела ошибки берем только код вроде insufficient_quota: в сообщении провайдер может вернуть ключ
async function errorCode(response: Response): Promise<string> {
  const body = (await response.json().catch(() => undefined)) as
    | { error?: { code?: unknown; type?: unknown } }
    | undefined;
  const code = body?.error?.code ?? body?.error?.type;
  return typeof code === "string" && /^[a-z0-9_.-]{1,64}$/.test(code)
    ? ` (${code})`
    : "";
}

async function generateProviderImage(
  name: string,
  provider: Extract<ProviderConfig, { type: "openai-compatible" }>,
  image: { model: string; quality?: ImageQuality },
  prompt: string,
  sources: ToolImage[],
): Promise<Uint8Array> {
  const action = sources.length > 0 ? "edits" : "generations";
  const baseUrl = provider.baseUrl.replace(/\/+$/, "");
  const response = await fetch(`${baseUrl}/images/${action}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env[provider.apiKeyEnv] ?? ""}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: image.model,
      prompt,
      ...(image.quality ? { quality: image.quality } : {}),
      ...(sources.length > 0
        ? {
            images: sources.map((source) => ({ image_url: toDataUrl(source) })),
          }
        : {}),
    }),
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(
      `${name} image generation failed: ${response.status} ${response.statusText}${await errorCode(response)}`,
    );
  }
  return readImage(response, name);
}

export async function generateImage({
  prompt,
  sources = [],
}: {
  prompt: string;
  sources?: ToolImage[];
}): Promise<Uint8Array> {
  const config = getConfig();
  const image = config.serviceModels.image;
  // openrouter встроен и в providers не объявляется
  const provider = image.provider
    ? config.providers[image.provider]
    : undefined;
  if (!image.provider || provider?.type !== "openai-compatible") {
    return generateOpenRouterImage(image.model, prompt, sources);
  }

  try {
    return await generateProviderImage(
      image.provider,
      provider,
      image,
      prompt,
      sources,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (!getOpenRouterKey()) {
      throw new Error(`${image.provider} image generation failed: ${reason}`, {
        cause: error,
      });
    }
    console.error(
      `[image] ${image.provider} не нарисовал, рисую через OpenRouter:`,
      reason,
    );
    return generateOpenRouterImage(DEFAULT_IMAGE_MODEL, prompt, sources);
  }
}
