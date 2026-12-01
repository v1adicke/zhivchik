import { afterEach, beforeEach, expect, test } from "bun:test";
import { getConfig, setConfig } from "../src/config";
import {
  closeMemoryDb,
  getMemoryDb,
  isLocked,
  lastSleptMessageId,
  lockChat,
  needsCatchUp,
  nextSleepAt,
  openMemoryDb,
  rememberChatMeta,
  rememberMessage,
  runNight,
  shouldSleep,
  startSleepScheduler,
  unlockChat,
  writeSleep,
} from "../src/memory";
import { testConfig } from "./helpers";
import {
  emptySleepResult,
  fakeEmbed,
  meta,
  mockSleep,
  msg,
  sampleWrite,
  seedChat,
} from "./memory-helpers";

const now = new Date();
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);

const originalConfig = (() => {
  try {
    return getConfig();
  } catch {
    return undefined;
  }
})();

beforeEach(() => {
  openMemoryDb(":memory:");
  setConfig(testConfig({ timezoneOffsetHours: 3 }));
});

afterEach(() => {
  closeMemoryDb();
  if (originalConfig) {
    setConfig(originalConfig);
  }
});

function lastNight(): string | undefined {
  const row = getMemoryDb()
    .query("SELECT value FROM meta WHERE key = 'last_night'")
    .get() as { value: string } | null;
  return row?.value;
}

function sleepKinds(chatId: string): string[] {
  const rows = getMemoryDb()
    .query("SELECT kind FROM sleeps WHERE chat_id = ? ORDER BY id")
    .all(chatId) as { kind: string }[];
  return rows.map((row) => row.kind);
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) {
    await Bun.sleep(10);
  }
}

test("a chat sleeps after 30 new messages or a week", () => {
  seedChat(1, 29);
  expect(shouldSleep("1", now)).toBe(false);
  rememberMessage(1, msg({ id: 30 }));
  expect(shouldSleep("1", now)).toBe(true);
  seedChat(2, 3, { lastSleepDaysAgo: 8 });
  expect(shouldSleep("2", now)).toBe(true);
  seedChat(3, 3, { lastSleepDaysAgo: 2 });
  expect(shouldSleep("3", now)).toBe(false);
});

test("a chat that never slept waits a week after its first new message", () => {
  seedChat(1, 3, { now: hoursAgo(8 * 24) });
  expect(shouldSleep("1", now)).toBe(true);
});

test("hidden messages do not count as new", () => {
  seedChat(1, 29);
  rememberMessage(1, msg({ id: 30 }));
  getMemoryDb().run("UPDATE messages SET hidden = 1 WHERE id = 30");
  expect(shouldSleep("1", now)).toBe(false);
});

test("chats where the bot never replied do not sleep", () => {
  seedChat(1, 100, { botReplied: false });
  expect(shouldSleep("1", now)).toBe(false);
});

test("an import lock skips the chat", () => {
  seedChat(1, 100);
  lockChat("1");
  expect(shouldSleep("1", now)).toBe(false);
  expect(isLocked("1", new Date(now.getTime() + 7 * 3_600_000))).toBe(false);
  unlockChat("1");
  expect(shouldSleep("1", now)).toBe(true);
});

test("the next sleep honors sleep_hour and timezone", () => {
  expect(
    nextSleepAt(new Date("2026-12-01T09:00:00Z"), 4, 3).toISOString(),
  ).toBe("2026-12-02T01:00:00.000Z");
  expect(
    nextSleepAt(new Date("2026-12-01T00:30:00Z"), 4, 3).toISOString(),
  ).toBe("2026-12-01T01:00:00.000Z");
  expect(
    nextSleepAt(new Date("2026-12-01T01:00:00Z"), 4, 3).toISOString(),
  ).toBe("2026-12-02T01:00:00.000Z");
});

test("a missed night is caught up", () => {
  expect(needsCatchUp(now, undefined)).toBe(true);
  expect(needsCatchUp(now, hoursAgo(25))).toBe(true);
  expect(needsCatchUp(now, hoursAgo(5))).toBe(false);
});

test("on sunday groups also refresh rare cards", async () => {
  const sunday = new Date("2026-11-29T01:00:00Z");
  seedChat(1, 40, { now: sunday });
  rememberChatMeta({ chatId: 1, type: "supergroup" });
  seedChat(2, 40, { now: sunday });
  rememberChatMeta({ chatId: 2, type: "private" });
  await runNight(sunday, {
    model: mockSleep(emptySleepResult()),
    embed: fakeEmbed,
  });
  expect(sleepKinds("1")).toEqual(["night", "refresh"]);
  expect(sleepKinds("2")).toEqual(["night"]);
  expect(lastNight()).toBe(sunday.toISOString());
});

test("the night embeds what still has no vector of the current model", async () => {
  seedChat(1, 5);
  const [episode] = writeSleep(
    1,
    sampleWrite(),
    meta({ toMessageId: 5 }),
  ).episodeIds;
  seedChat(2, 5);
  const [old] = writeSleep(
    2,
    sampleWrite(),
    meta({ toMessageId: 5 }),
  ).episodeIds;
  getMemoryDb().run(
    "INSERT INTO vectors (chat_id, ref, model, dims, vec) VALUES ('2', ?, 'old/model', 1, x'00000000')",
    [`episode:${old}`],
  );
  const model = mockSleep(emptySleepResult());
  await runNight(now, { model, embed: fakeEmbed });
  expect(model.doGenerateCalls).toHaveLength(0);
  const vectors = getMemoryDb()
    .query("SELECT chat_id, ref, model FROM vectors ORDER BY chat_id")
    .all();
  const { provider, model: name } = getConfig().serviceModels.embedding;
  expect(vectors).toEqual([
    { chat_id: "1", ref: `episode:${episode}`, model: `${provider}/${name}` },
    { chat_id: "2", ref: `episode:${old}`, model: `${provider}/${name}` },
  ]);
});

test("the scheduler catches up a missed night at start", async () => {
  seedChat(1, 40);
  const stop = startSleepScheduler({
    model: mockSleep(emptySleepResult()),
    embed: fakeEmbed,
  });
  await waitFor(() => lastNight() !== undefined);
  stop();
  expect(lastSleptMessageId(1)).toBe(40);
});
