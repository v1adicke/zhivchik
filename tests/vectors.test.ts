import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { getConfig, setConfig } from "../src/config";
import {
  clearDerived,
  closeMemoryDb,
  embedItems,
  embedMissing,
  embedQuery,
  fitVector,
  getMemoryDb,
  hasVectors,
  openMemoryDb,
  searchVectors,
  undoLastSleep,
  writeSleep,
} from "../src/memory";
import { testConfig } from "./helpers";
import { fakeEmbed, meta, writeWithEpisodes } from "./memory-helpers";

const originalConfig = (() => {
  try {
    return getConfig();
  } catch {
    return undefined;
  }
})();

beforeEach(() => {
  openMemoryDb(":memory:");
  setConfig(testConfig());
});

afterEach(() => {
  closeMemoryDb();
  if (originalConfig) {
    setConfig(originalConfig);
  }
});

function seedEpisodes() {
  writeSleep(
    1,
    writeWithEpisodes([{ tags: ["кино"] }, { tags: ["пельмени"] }]),
    meta({ toMessageId: 5 }),
  );
}

test("long vectors are cut to 1024 and normalized", () => {
  const v = fitVector(Array.from({ length: 4096 }, () => 1));
  expect(v.length).toBe(1024);
  expect(Math.hypot(...v)).toBeCloseTo(1, 5);
});

test("stored vectors find the nearest item", async () => {
  seedEpisodes();
  expect(await embedItems(1, ["episode:1", "episode:2"], fakeEmbed)).toBe(2);
  const query = (await fakeEmbed(["пельмени"]))[0]!;
  expect(searchVectors(1, query, 1)[0]!.ref).toBe("episode:2");
});

test("search sees vectors written after a cached search", async () => {
  seedEpisodes();
  const query = (await fakeEmbed(["пельмени"]))[0]!;
  await embedItems(1, ["episode:1"], fakeEmbed);
  expect(searchVectors(1, query, 5).map((hit) => hit.ref)).toEqual([
    "episode:1",
  ]);
  await embedItems(1, ["episode:2"], fakeEmbed);
  expect(searchVectors(1, query, 1)[0]!.ref).toBe("episode:2");
});

test("a hanging api does not hold the query longer than the timeout", async () => {
  const started = performance.now();
  const result = await embedQuery("что угодно", {
    embed: () => new Promise(() => {}),
    timeoutMs: 50,
  });
  expect(result).toBeUndefined();
  expect(performance.now() - started).toBeLessThan(150);
});

test("an ordinary openrouter delay is not too slow for recall", async () => {
  const result = await embedQuery("что угодно", {
    embed: async (texts, signal) => {
      await Bun.sleep(700);
      signal?.throwIfAborted();
      return fakeEmbed(texts);
    },
  });
  expect(result).toBeDefined();
});

test("a failing query embed returns undefined", async () => {
  const result = await embedQuery("что угодно", {
    embed: async () => {
      throw new Error("401");
    },
  });
  expect(result).toBeUndefined();
});

test("vectors of another model are rebuilt", async () => {
  seedEpisodes();
  await embedItems(1, ["episode:1", "episode:2"], fakeEmbed);
  const db = getMemoryDb();
  db.run("UPDATE vectors SET model = 'old'");
  expect(await embedMissing(1, fakeEmbed)).toBe(2);
  const models = db.query("SELECT DISTINCT model FROM vectors").all();
  expect(models).toEqual([{ model: "openrouter/qwen/qwen3-embedding-8b" }]);
  expect(await embedMissing(1, fakeEmbed)).toBe(0);
});

test("an api error writes nothing and does not throw", async () => {
  seedEpisodes();
  expect(
    await embedItems(1, ["episode:1"], async () => {
      throw new Error("401");
    }),
  ).toBe(0);
  expect(getMemoryDb().query("SELECT * FROM vectors").all()).toEqual([]);
});

test("a reopened database does not see the vectors of the old one", async () => {
  seedEpisodes();
  await embedItems(1, ["episode:1", "episode:2"], fakeEmbed);
  expect(hasVectors(1)).toBe(true);
  openMemoryDb(":memory:");
  expect(hasVectors(1)).toBe(false);
});

test("clearDerived drops the vectors of the chat", async () => {
  seedEpisodes();
  await embedItems(1, ["episode:1", "episode:2"], fakeEmbed);
  const query = (await fakeEmbed(["пельмени"]))[0]!;
  expect(searchVectors(1, query, 5)).toHaveLength(2);
  clearDerived(1);
  expect(searchVectors(1, query, 5)).toEqual([]);
});

test("undoLastSleep drops the vectors of what it removed", async () => {
  writeSleep(1, writeWithEpisodes([{ tags: ["кино"] }]), meta());
  writeSleep(
    1,
    writeWithEpisodes([{ tags: ["пельмени"] }]),
    meta({ fromMessageId: 2, toMessageId: 5 }),
  );
  await embedItems(1, ["episode:1", "episode:2"], fakeEmbed);
  const query = (await fakeEmbed(["пельмени кино"]))[0]!;
  expect(searchVectors(1, query, 5)).toHaveLength(2);
  undoLastSleep(1);
  expect(searchVectors(1, query, 5).map((hit) => hit.ref)).toEqual([
    "episode:1",
  ]);
});

test("search sees vectors committed by another connection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vectors-"));
  const path = join(dir, "memory.db");
  try {
    openMemoryDb(path);
    const query = (await fakeEmbed(["пельмени"]))[0]!;
    expect(hasVectors(1)).toBe(false);

    const { provider, model } = getConfig().serviceModels.embedding;
    const other = new Database(path);
    other.run("PRAGMA busy_timeout = 5000");
    other.run(
      "INSERT INTO vectors (chat_id, ref, model, dims, vec) VALUES ('1', 'episode:9', ?, 1024, ?)",
      [`${provider}/${model}`, new Uint8Array(query.buffer)],
    );
    other.close();

    expect(searchVectors(1, query, 5).map((hit) => hit.ref)).toEqual([
      "episode:9",
    ]);
  } finally {
    closeMemoryDb();
    await rm(dir, { recursive: true, force: true });
  }
});
