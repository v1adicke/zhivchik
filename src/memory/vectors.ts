import { embedMany } from "ai";
import { getConfig } from "../config";
import { getEmbeddingModel } from "../ai/model-registry";
import { getMemoryDb } from "./db";
import { getEpisode, getLoreItem } from "./store";
import {
  invalidateVectorCache,
  cacheVersion,
  vectorCache,
  type CachedVectors,
} from "./vector-cache";

export const EMBED_DIMS = 1024;
// OpenRouter обычно отвечает за полсекунды, но бывает и за полторы
export const EMBED_TIMEOUT_MS = 1500;

const BATCH_SIZE = 100;

export type EmbedFn = (
  texts: string[],
  signal?: AbortSignal,
) => Promise<Float32Array[]>;

function modelName(): string {
  const { provider, model } = getConfig().serviceModels.embedding;
  return `${provider}/${model}`;
}

function logFailure(error: unknown): void {
  const reason = error instanceof Error ? error.message : "unknown error";
  console.warn("[memory] эмбеддинги не посчитались:", reason);
}

export function fitVector(vector: number[] | Float32Array): Float32Array {
  const fitted = Float32Array.from(vector.slice(0, EMBED_DIMS));
  const length = Math.hypot(...fitted);
  return length > 0 ? fitted.map((value) => value / length) : fitted;
}

export const defaultEmbed: EmbedFn = async (texts, signal) => {
  const model = getEmbeddingModel();
  const result: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const { embeddings } = await embedMany({
      model,
      values: texts.slice(i, i + BATCH_SIZE),
      abortSignal: signal,
    });
    result.push(...embeddings.map(fitVector));
  }
  return result;
};

function itemText(chatId: string, ref: string): string | undefined {
  const [kind, rawId] = ref.split(":");
  const id = Number(rawId);
  if (kind === "episode") {
    const episode = getEpisode(id);
    if (episode?.chatId !== chatId) {
      return undefined;
    }
    return [
      episode.tags.join(" "),
      episode.text,
      ...episode.quotes.map((quote) => quote.text),
    ].join("\n");
  }
  if (kind === "lore") {
    const lore = getLoreItem(id);
    if (lore?.chatId !== chatId) {
      return undefined;
    }
    return [lore.text, lore.triggers.join(" ")].join("\n");
  }
  return undefined;
}

export async function embedItems(
  chatId: number | string,
  refs: string[],
  embed: EmbedFn = defaultEmbed,
): Promise<number> {
  const key = String(chatId);
  const items = refs.flatMap((ref) => {
    const text = itemText(key, ref);
    return text === undefined ? [] : [{ ref, text }];
  });
  if (items.length === 0) {
    return 0;
  }

  const model = modelName();
  let vectors: Float32Array[];
  try {
    vectors = await embed(items.map((item) => item.text));
    if (vectors.length !== items.length) {
      throw new Error("embedding count does not match the input");
    }
  } catch (error) {
    logFailure(error);
    return 0;
  }

  const db = getMemoryDb();
  const insert = db.query(
    "INSERT OR REPLACE INTO vectors (chat_id, ref, model, dims, vec) VALUES (?, ?, ?, ?, ?)",
  );
  db.transaction(() => {
    items.forEach((item, index) => {
      const vector = vectors[index]!;
      insert.run(
        key,
        item.ref,
        model,
        vector.length,
        new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength),
      );
    });
  })();
  invalidateVectorCache(key);
  return items.length;
}

export async function embedQuery(
  text: string,
  opts: { embed?: EmbedFn; timeoutMs?: number } = {},
): Promise<Float32Array | undefined> {
  const embed = opts.embed ?? defaultEmbed;
  const timeoutMs = opts.timeoutMs ?? EMBED_TIMEOUT_MS;
  let timer: Timer | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  const request = (async () => {
    try {
      const [vector] = await embed([text], AbortSignal.timeout(timeoutMs));
      return vector;
    } catch (error) {
      logFailure(error);
      return undefined;
    }
  })();
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function loadVectors(chatId: string): CachedVectors {
  const model = modelName();
  const { data_version: version } = getMemoryDb()
    .query("PRAGMA data_version")
    .get() as { data_version: number };
  if (cacheVersion.value !== version) {
    vectorCache.clear();
    cacheVersion.value = version;
  }
  const cached = vectorCache.get(chatId);
  if (cached?.model === model) {
    return cached;
  }
  const rows = getMemoryDb()
    .query("SELECT ref, vec FROM vectors WHERE chat_id = ? AND model = ?")
    .all(chatId, model) as { ref: string; vec: Uint8Array }[];
  const loaded: CachedVectors = {
    model,
    refs: rows.map((row) => row.ref),
    vectors: rows.map(
      (row) =>
        new Float32Array(
          row.vec.buffer.slice(
            row.vec.byteOffset,
            row.vec.byteOffset + row.vec.byteLength,
          ),
        ),
    ),
  };
  vectorCache.set(chatId, loaded);
  return loaded;
}

export function hasVectors(chatId: number | string): boolean {
  return loadVectors(String(chatId)).refs.length > 0;
}

/** Косинус запроса с каждым вектором чата. */
export function vectorScores(
  chatId: number | string,
  query: Float32Array,
): Map<string, number> {
  const { refs, vectors } = loadVectors(String(chatId));
  const scores = new Map<string, number>();
  const queryLength = Math.hypot(...query);
  if (queryLength === 0) {
    return scores;
  }
  vectors.forEach((vector, index) => {
    if (vector.length !== query.length) {
      return;
    }
    let dot = 0;
    let length = 0;
    for (let i = 0; i < vector.length; i++) {
      dot += vector[i]! * query[i]!;
      length += vector[i]! * vector[i]!;
    }
    if (length > 0) {
      scores.set(refs[index]!, dot / (Math.sqrt(length) * queryLength));
    }
  });
  return scores;
}

export function searchVectors(
  chatId: number | string,
  query: Float32Array,
  limit: number,
): { ref: string; score: number }[] {
  return [...vectorScores(chatId, query)]
    .map(([ref, score]) => ({ ref, score }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export async function embedMissing(
  chatId?: number | string,
  embed: EmbedFn = defaultEmbed,
): Promise<number> {
  const db = getMemoryDb();
  const model = modelName();
  const scope = chatId === undefined ? "" : "AND chat_id = ?";
  const params = chatId === undefined ? [] : [String(chatId)];
  let written = 0;
  for (const [table, prefix] of [
    ["episodes", "episode"],
    ["lore", "lore"],
  ] as const) {
    const rows = db
      .query(
        `SELECT chat_id, id FROM ${table} t WHERE NOT EXISTS (
          SELECT 1 FROM vectors v
          WHERE v.chat_id = t.chat_id AND v.ref = '${prefix}:' || t.id AND v.model = ?
        ) ${scope}`,
      )
      .all(model, ...params) as { chat_id: string; id: number }[];
    const byChat = new Map<string, string[]>();
    for (const row of rows) {
      byChat.set(row.chat_id, [
        ...(byChat.get(row.chat_id) ?? []),
        `${prefix}:${row.id}`,
      ]);
    }
    for (const [chat, refs] of byChat) {
      written += await embedItems(chat, refs, embed);
    }
  }
  return written;
}
