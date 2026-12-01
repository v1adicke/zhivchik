import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { getConfig } from "../../config";
import type { SavedMessage } from "../../session";
import { getMemoryDb } from "../db";
import { rememberChatMeta, rememberMessage } from "../archive";
import { localDay } from "../dates";
import { lockChat, unlockChat } from "../schedule";
import { monthSummarySchema } from "../schema";
import { clearDerived, writeSleep } from "../store";
import type { MemoryWrite } from "../types";
import { embedItems, type EmbedFn } from "../vectors";
import {
  aliasesStateSchema,
  dayFileSchema,
  digestFileSchema,
  loreStateSchema,
  peopleStateSchema,
} from "./files";
import type { ExportName } from "./names";
import { signMessages, readTelegramExport } from "./prepare";

const BATCH = 5000;
const MONTH_IMPORTANCE = 3;

export class ImportError extends Error {}

export type ApplyOptions = {
  botId: number;
  embed?: EmbedFn;
  tzOffsetHours?: number;
  log?: (line: string) => void;
};

export type ApplyResult = {
  messages: number;
  episodes: number;
  people: number;
  lore: number;
};

const participantsSchema = z.array(
  z.object({
    id: z.number(),
    name: z.string(),
    username: z.string().optional(),
  }),
);

type Context = {
  messageIds: Set<number>;
  people: Set<number>;
};

class FileCheck {
  constructor(
    private readonly file: string,
    private readonly context: Context,
  ) {}

  fail = (path: (string | number)[], message: string): never => {
    const where = path.length ? `${path.join(".")}: ` : "";
    throw new ImportError(`${this.file}: ${where}${message}`);
  };

  message(path: (string | number)[], id: number): void {
    if (!this.context.messageIds.has(id)) {
      this.fail(path, `сообщения ${id} нет в экспорте`);
    }
  }

  person(path: (string | number)[], id: number): void {
    if (!this.context.people.has(id)) {
      this.fail(path, `человека ${id} нет среди участников и в архиве чата`);
    }
  }

  who(path: (string | number)[], value: number | string): void {
    if (typeof value === "number") {
      this.person(path, value);
    }
  }

  date(path: (string | number)[], value: string | undefined): void {
    if (value === undefined) {
      return;
    }
    const parsed = new Date(`${value}T00:00:00Z`);
    const valid =
      /^\d{4}-\d{2}-\d{2}$/.test(value) &&
      !Number.isNaN(parsed.getTime()) &&
      parsed.toISOString().startsWith(value);
    if (!valid) {
      this.fail(path, `«${value}» не дата вида YYYY-MM-DD`);
    }
  }

  messages(path: (string | number)[], ids: number[]): void {
    ids.forEach((id, index) => this.message([...path, index], id));
  }
}

async function readJson<S extends z.ZodType>(
  dir: string,
  relative: string,
  schema: S,
): Promise<z.infer<S>> {
  const file = Bun.file(join(dir, relative));
  const label = relative.replaceAll("\\", "/");
  let json: unknown;
  try {
    json = await file.json();
  } catch {
    throw new ImportError(`${label}: файла нет или в нем не JSON`);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const where = issue.path.length ? `${issue.path.join(".")}: ` : "";
    throw new ImportError(`${label}: ${where}${issue.message}`);
  }
  return parsed.data;
}

async function readOptional<S extends z.ZodType>(
  dir: string,
  relative: string,
  schema: S,
  empty: z.infer<S>,
): Promise<z.infer<S>> {
  return (await Bun.file(join(dir, relative)).exists())
    ? readJson(dir, relative, schema)
    : empty;
}

async function listNames(dir: string, ext: string): Promise<string[]> {
  try {
    return (await readdir(dir))
      .filter((name) => name.endsWith(ext))
      .map((name) => name.slice(0, -ext.length))
      .sort();
  } catch {
    return [];
  }
}

function putMessages(chatId: string, messages: SavedMessage[]): void {
  const db = getMemoryDb();
  for (let i = 0; i < messages.length; i += BATCH) {
    db.transaction(() => {
      for (const message of messages.slice(i, i + BATCH)) {
        rememberMessage(chatId, message);
      }
    })();
  }
}

function hiddenMessages(chatId: string): Set<number> {
  const rows = getMemoryDb()
    .query("SELECT id FROM messages WHERE chat_id = ? AND hidden = 1")
    .all(chatId) as { id: number }[];
  return new Set(rows.map((row) => row.id));
}

/** Цитаты из скрытых сообщений всплыли бы в ответах вместо архива. */
function dropHiddenQuotes(chatId: string, write: MemoryWrite): MemoryWrite {
  const hidden = hiddenMessages(chatId);
  return {
    ...write,
    episodes: write.episodes.map((episode) => ({
      ...episode,
      quotes: episode.quotes.filter((quote) => !hidden.has(quote.messageId)),
    })),
  };
}

function archiveAuthors(chatId: string): number[] {
  const rows = getMemoryDb()
    .query(
      "SELECT DISTINCT from_id AS id FROM messages WHERE chat_id = ? AND from_id IS NOT NULL",
    )
    .all(chatId) as { id: number }[];
  return rows.map((row) => row.id);
}

async function loadResults(
  dir: string,
  context: Context,
  dates: Map<number, number>,
  ranges: (month: string) => { first: number; last: number } | undefined,
  tzOffsetHours: number,
): Promise<MemoryWrite> {
  const dayOf = (id: number) =>
    localDay(new Date(dates.get(id)! * 1000), tzOffsetHours);
  const episodes: MemoryWrite["episodes"] = [];

  for (const name of await listNames(join(dir, "days"), ".txt")) {
    const file = `out/days/${name}.json`;
    const check = new FileCheck(file, context);
    const result = await readJson(dir, file, dayFileSchema).catch((error) => {
      if (error instanceof ImportError && /файла нет/.test(error.message)) {
        throw new ImportError(`${file}: нет результата для days/${name}.txt`);
      }
      throw error;
    });
    result.episodes.forEach((episode, index) => {
      const at = ["episodes", index];
      check.message([...at, "firstMessageId"], episode.firstMessageId);
      check.message([...at, "lastMessageId"], episode.lastMessageId);
      episode.quotes.forEach((quote, q) =>
        check.message([...at, "quotes", q, "messageId"], quote.messageId),
      );
      episode.participants.forEach((id, p) =>
        check.person([...at, "participants", p], id),
      );
      const first = Math.min(episode.firstMessageId, episode.lastMessageId);
      episodes.push({
        ...episode,
        firstMessageId: first,
        lastMessageId: Math.max(episode.firstMessageId, episode.lastMessageId),
        date: dayOf(first),
        kind: "day",
      });
    });
  }

  const seen = new Set<string>();
  for (const name of await listNames(join(dir, "out/months"), ".json")) {
    const file = `out/months/${name}.json`;
    const check = new FileCheck(file, context);
    const summary = await readJson(dir, file, monthSummarySchema);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(summary.month)) {
      check.fail(["month"], `«${summary.month}» не месяц вида YYYY-MM`);
    }
    if (seen.has(summary.month)) {
      check.fail(["month"], `итог месяца ${summary.month} уже есть`);
    }
    seen.add(summary.month);
    const range = ranges(summary.month);
    if (!range) {
      throw new ImportError(
        `${file}: month: в экспорте нет сообщений за ${summary.month}`,
      );
    }
    episodes.push({
      date: `${summary.month}-01`,
      kind: "month",
      text: summary.text,
      tags: summary.tags,
      participants: [],
      quotes: [],
      firstMessageId: range.first,
      lastMessageId: range.last,
      importance: MONTH_IMPORTANCE,
      sensitive: summary.sensitive,
    });
  }

  const peopleFile = "out/state/people.json";
  const peopleCheck = new FileCheck(peopleFile, context);
  const people = await readOptional(dir, peopleFile, peopleStateSchema, []);
  const cardLines: MemoryWrite["cardLines"]["add"] = [];
  people.forEach((person, p) => {
    peopleCheck.person([p, "personId"], person.personId);
    person.lines.forEach((line, l) => {
      const at = [p, "lines", l];
      peopleCheck.who([...at, "source"], line.source);
      peopleCheck.messages([...at, "messageIds"], line.messageIds);
      peopleCheck.date([...at, "since"], line.since);
      peopleCheck.date([...at, "until"], line.until);
      cardLines.push({ ...line, personId: person.personId });
    });
  });

  const loreFile = "out/state/lore.json";
  const loreCheck = new FileCheck(loreFile, context);
  const lore = await readOptional(dir, loreFile, loreStateSchema, []);
  lore.forEach((item, index) => {
    loreCheck.who([index, "source"], item.source);
    loreCheck.who([index, "subject"], item.subject);
    loreCheck.messages([index, "messageIds"], item.messageIds);
    loreCheck.date([index, "since"], item.since);
    loreCheck.date([index, "until"], item.until);
  });

  const aliasFile = "out/state/aliases.json";
  const aliasCheck = new FileCheck(aliasFile, context);
  const aliases = await readOptional(dir, aliasFile, aliasesStateSchema, []);
  aliases.forEach((entry, index) =>
    aliasCheck.person([index, "personId"], entry.personId),
  );

  const { digest } = await readJson(dir, "out/digest.json", digestFileSchema);

  return {
    episodes,
    cardLines: { add: cardLines, close: [] },
    lore: { add: lore, close: [] },
    aliases: aliases.map(({ personId, alias }) => ({
      personId,
      alias: alias.trim(),
    })),
    digest: digest.trim() || undefined,
    notesDone: [],
    forgotten: [],
  };
}

/**
 * Кладет экспорт в архив, проверяет результаты из папки и заново собирает
 * производную память чата. Пока идет работа, чат заблокирован для сна.
 */
export async function applyImport(
  exportPath: string,
  dir: string,
  opts: ApplyOptions,
): Promise<ApplyResult> {
  const log = opts.log ?? (() => {});
  const tzOffsetHours = opts.tzOffsetHours ?? getConfig().timezoneOffsetHours;

  log("Читаю экспорт");
  const parsed = await readTelegramExport(exportPath, { botId: opts.botId });
  if (parsed.messages.length === 0) {
    throw new ImportError("В экспорте нет сообщений");
  }
  const participants = await readJson(
    dir,
    "participants.json",
    participantsSchema,
  );
  const names: Record<number, ExportName> = {};
  for (const { id, name, username } of participants) {
    names[id] = { name, username };
  }

  const chatId = parsed.chatId;
  log(`Кладу ${parsed.messages.length} сообщений в архив`);
  rememberChatMeta({ chatId, type: parsed.type });
  putMessages(chatId, signMessages(parsed, names));

  const dates = new Map<number, number>();
  for (const message of parsed.messages) {
    dates.set(message.id, message.date);
  }
  let monthRanges: Map<string, { first: number; last: number }> | undefined;
  const ranges = (month: string) => {
    if (!monthRanges) {
      monthRanges = new Map();
      for (const [id, date] of dates) {
        const key = localDay(new Date(date * 1000), tzOffsetHours).slice(0, 7);
        const range = monthRanges.get(key);
        monthRanges.set(key, {
          first: Math.min(range?.first ?? id, id),
          last: Math.max(range?.last ?? id, id),
        });
      }
    }
    return monthRanges.get(month);
  };
  const context: Context = {
    messageIds: new Set(dates.keys()),
    people: new Set([
      ...participants.map((p) => p.id),
      ...archiveAuthors(chatId),
    ]),
  };

  log("Проверяю результаты");
  const write = dropHiddenQuotes(
    chatId,
    await loadResults(dir, context, dates, ranges, tzOffsetHours),
  );

  const ids = [...dates.keys()];
  const fromMessageId = ids.reduce((a, b) => Math.min(a, b));
  const toMessageId = ids.reduce((a, b) => Math.max(a, b));

  lockChat(chatId);
  try {
    log("Заменяю память чата");
    const db = getMemoryDb();
    const written = db.transaction(() => {
      clearDerived(chatId);
      // забывания тоже повторит ночь: импорт мог принести забытое обратно
      db.run("UPDATE notes SET processed_by = NULL WHERE chat_id = ?", [
        chatId,
      ]);
      return writeSleep(chatId, write, {
        kind: "import",
        fromMessageId,
        toMessageId,
        inputTokens: 0,
        outputTokens: 0,
        date: localDay(new Date(), tzOffsetHours),
      });
    })();

    log("Считаю эмбеддинги");
    await embedItems(
      chatId,
      [
        ...written.episodeIds.map((id) => `episode:${id}`),
        ...written.loreIds.map((id) => `lore:${id}`),
      ],
      opts.embed,
    );
  } finally {
    unlockChat(chatId);
  }

  return {
    messages: parsed.messages.length,
    episodes: write.episodes.length,
    people: new Set(write.cardLines.add.map((line) => line.personId)).size,
    lore: write.lore.add.length,
  };
}
