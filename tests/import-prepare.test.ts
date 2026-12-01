import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SLEEP_CHUNK_CHARS } from "../src/memory/sleep";
import { SLEEP_RULES } from "../src/memory/prompts";
import { dayFileSchema } from "../src/memory/import/files";
import { resolveExportNames } from "../src/memory/import/names";
import { prepareImport } from "../src/memory/import/prepare";
import { parseTelegramExport } from "../src/memory/import/telegram-export";

const fixturePath = join(import.meta.dir, "fixtures/telegram-export.json");
const fixture = await Bun.file(fixturePath).json();

let out: string;
beforeEach(async () => {
  out = await mkdtemp(join(tmpdir(), "import-"));
});
afterEach(async () => {
  await rm(out, { recursive: true, force: true });
});

function fakeBotApi(
  users: Record<
    number,
    { first_name: string; last_name?: string; username?: string }
  >,
): typeof fetch {
  return (async (input: string | URL | Request) => {
    const userId = Number(new URL(String(input)).searchParams.get("user_id"));
    const user = users[userId];
    const body = user
      ? {
          ok: true,
          result: { status: "member", user: { id: userId, ...user } },
        }
      : { ok: false, description: "Bad Request: user not found" };
    return new Response(JSON.stringify(body));
  }) as unknown as typeof fetch;
}

async function readAllText(dir: string): Promise<string> {
  const files = await readdir(dir, { recursive: true, withFileTypes: true });
  const texts = await Promise.all(
    files
      .filter((entry) => entry.isFile())
      .map((entry) => Bun.file(join(entry.parentPath, entry.name)).text()),
  );
  return texts.join("\n");
}

test("export ids, texts, media and authors", () => {
  const parsed = parseTelegramExport(fixture, { botId: 555 });
  const byId = (id: number) => parsed.messages.find((m) => m.id === id)!;
  expect(parsed.chatId).toBe("-1001234567890");
  expect(parsed.type).toBe("supergroup");
  expect(parsed.title).toBe("Тестовая группа");
  expect(byId(3).text).toBe("смотри ссылку тут");
  expect(byId(3).replyToMessageId).toBe(2);
  expect(byId(3).editedDate).toBe(1777626400);
  expect(byId(4).media).toBe("[фото]");
  expect(byId(5).media).toBe("[стикер 😂]");
  expect(byId(6).media).toBe("[голосовое 7с]");
  expect(byId(8).text).toBe("");
  expect(byId(8).replyToMessageId).toBeUndefined();
  expect(byId(9).media).toBe("[файл]");
  expect(byId(9).fromId).toBeUndefined();
  expect(byId(10).media).toBe("[опрос: Куда идем?]");
  expect(parsed.messages.some((m) => m.id === 1)).toBe(false);
  expect(parsed.messages.find((m) => m.fromId === 555)!.isFromMe).toBe(true);
  expect(parsed.participants.map((p) => p.id).sort((a, b) => a - b)).toEqual([
    7, 8, 555,
  ]);
});

test("private chats and basic groups map to bot api ids", () => {
  const personal = parseTelegramExport({
    ...fixture,
    type: "personal_chat",
    id: 42,
  });
  expect(personal.chatId).toBe("42");
  expect(personal.type).toBe("private");
  const group = parseTelegramExport({
    ...fixture,
    type: "private_group",
    id: 42,
  });
  expect(group.chatId).toBe("-42");
  expect(group.type).toBe("group");
});

test("prepare writes days, instructions and schemas", async () => {
  const result = await prepareImport(fixturePath, out, {
    names: {},
    botId: 555,
    tzOffsetHours: 3,
  });
  expect(result).toEqual({ days: 2, files: 2, messages: 9 });
  const day = await Bun.file(join(out, "days/2026-05-01.txt")).text();
  expect(day).toContain("#3 [");
  expect(day).toContain("участник 8 (id 8) ↩#2");
  const instructions = await Bun.file(join(out, "INSTRUCTIONS.md")).text();
  expect(instructions).toContain(SLEEP_RULES);
  expect(instructions).not.toMatch(/[—–ё]/);
  JSON.parse(await Bun.file(join(out, "schemas/day.json")).text());
  const participants = await Bun.file(join(out, "participants.json")).json();
  expect(participants).toHaveLength(3);
});

test("contact names from the export never leave the parser", async () => {
  const names = await resolveExportNames("-1001234567890", [7, 8], {
    token: "1:secret",
    fetch: fakeBotApi({ 7: { first_name: "Тима", username: "tima_k" } }),
  });
  expect(names[7]).toEqual({ name: "Тима", username: "tima_k" });
  expect(names[8]!.name).toBe("участник 8");
  await prepareImport(fixturePath, out, { names, botId: 555 });
  const all = await readAllText(out);
  expect(all).not.toContain("Контакт Семь");
  expect(all).not.toContain("Контакт Восемь");
  expect(all).not.toContain("secret");
  expect(all).toContain("Тима");
  expect(all).toContain("участник 8");
});

test("names combine first and last name", async () => {
  const names = await resolveExportNames("-1", [1], {
    token: "1:x",
    fetch: fakeBotApi({ 1: { first_name: "Анна", last_name: "Лис" } }),
  });
  expect(names[1]!.name).toBe("Анна Лис");
});

test("a huge day is split into parts", async () => {
  const filler = "а".repeat(1000);
  const count = Math.ceil((SLEEP_CHUNK_CHARS * 1.5) / 1030);
  const messages = Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    type: "message",
    date_unixtime: String(1777626000 + i),
    from: "Контакт Семь",
    from_id: "user7",
    text: filler,
  }));
  const big = join(out, "big.json");
  await Bun.write(big, JSON.stringify({ ...fixture, messages }));
  const target = join(out, "folder");
  const result = await prepareImport(big, target, {
    names: {},
    tzOffsetHours: 0,
  });
  expect(result.days).toBe(1);
  expect(result.files).toBe(2);
  const files = (await readdir(join(target, "days"))).sort();
  expect(files).toEqual(["2026-05-01.part1.txt", "2026-05-01.part2.txt"]);
});

test("day files schema accepts episodes without dates", () => {
  const parsed = dayFileSchema.parse({
    episodes: [
      {
        text: "обсудили ужин",
        tags: ["ужин"],
        participants: [7],
        quotes: [{ messageId: 2, text: "привет всем" }],
        firstMessageId: 2,
        lastMessageId: 3,
        importance: 2,
        sensitive: false,
      },
    ],
    claims: [
      {
        text: "Тима любит чай",
        source: 7,
        subject: 7,
        kind: "fact",
        sensitive: false,
        messageIds: [2],
      },
    ],
  });
  expect(parsed.claims).toHaveLength(1);
});
