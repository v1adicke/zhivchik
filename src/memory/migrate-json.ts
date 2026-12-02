import { readFileSync, statSync } from "node:fs";
import type { SavedMessage } from "../session";
import { getMemoryDb } from "./db";
import {
  getArchivedMessage,
  rememberChatMeta,
  rememberMessage,
} from "./archive";
import { addNote } from "./notes";

type OldFact = { text?: unknown } | null;
/** Файл писали руками и старые версии, поэтому полям не верим. */
type OldChat = {
  title?: string;
  type?: string;
  facts?: unknown;
  messages?: unknown;
  contextResetMessageId?: unknown;
};

/** Старый формат: chats[chatId] был просто массивом фактов. */
function normalizeChat(value: unknown): OldChat {
  if (Array.isArray(value)) {
    return { facts: value };
  }
  return value != null && typeof value === "object" ? (value as OldChat) : {};
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const IMPORT_KEY = "json_import";
const FACTS_KEY = "json_facts";

function readMeta(key: string): string | undefined {
  const row = getMemoryDb()
    .query("SELECT value FROM meta WHERE key = ?")
    .get(key) as { value: string } | null;
  return row?.value ?? undefined;
}

function writeMeta(key: string, value: string): void {
  getMemoryDb().run(
    `INSERT INTO meta (key, value) VALUES (?1, ?2)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    [key, value],
  );
}

/**
 * Переносит старый JSON-файл памяти в базу. Сам файл не трогается, чтобы
 * прошлая версия бота могла вернуться на те же данные. Повторно файл
 * читается, только если изменились его mtime или размер: так подхватывается
 * то, что дописала старая версия. Уже импортированные сообщения не
 * дублируются, а факты помнятся по тексту и после очистки заметок не
 * возвращаются. Если файла нет или он не менялся, ничего не делает. Битый
 * файл пропускается, битые сообщения и факты тоже: из-за них бот не должен
 * падать при старте.
 */
export function migrateJsonMemory(
  jsonPath = process.env.CHAT_MEMORY_FILE ?? "data/chat-memory.json",
): { chats: number; messages: number; notes: number } | undefined {
  let parsed: unknown;
  let version: string;
  try {
    // stat до чтения: дописанное во время импорта подхватится в следующий раз
    const stat = statSync(jsonPath);
    version = `${stat.mtimeMs}:${stat.size}`;
    if (readMeta(IMPORT_KEY) === version) {
      return undefined;
    }
    parsed = JSON.parse(readFileSync(jsonPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(
        `[memory] ${jsonPath} не прочитать, оставляю как есть: ${describe(error)}`,
      );
    }
    return undefined;
  }
  const chats = (parsed as { chats?: unknown } | null)?.chats ?? {};
  if (typeof chats !== "object" || chats === null) {
    console.error(`[memory] ${jsonPath}: chats не объект, оставляю как есть`);
    return undefined;
  }

  const counts = { chats: 0, messages: 0, notes: 0 };
  const skipped = { messages: 0, facts: 0 };
  const db = getMemoryDb();
  const known = new Set<string>(JSON.parse(readMeta(FACTS_KEY) ?? "[]"));

  db.transaction(() => {
    for (const [chatId, value] of Object.entries(chats)) {
      const chat = normalizeChat(value);
      counts.chats++;
      rememberChatMeta({ chatId, title: chat.title, type: chat.type });

      const messages = chat.messages ?? [];
      if (!Array.isArray(messages)) {
        skipped.messages++;
      }
      for (const message of Array.isArray(messages) ? messages : []) {
        try {
          const saved = message as SavedMessage;
          // то, что уже в архиве, новее файла: поверх не пишем
          if (getArchivedMessage(chatId, saved.id)) {
            continue;
          }
          if (db.transaction(() => rememberMessage(chatId, saved))()) {
            counts.messages++;
          }
        } catch {
          skipped.messages++;
        }
      }

      if (typeof chat.contextResetMessageId === "number") {
        // не откатывает сброс, который сделала уже эта версия
        db.run(
          `UPDATE chats SET reset_message_id = ?1
           WHERE chat_id = ?2
             AND (reset_message_id IS NULL OR reset_message_id < ?1)`,
          [chat.contextResetMessageId, chatId],
        );
      }

      const facts = chat.facts ?? [];
      if (!Array.isArray(facts)) {
        skipped.facts++;
      }
      for (const fact of Array.isArray(facts) ? facts : []) {
        const text = (fact as OldFact)?.text;
        if (typeof text !== "string") {
          skipped.facts++;
        } else if (text.trim() && !known.has(`${chatId}\n${text.trim()}`)) {
          known.add(`${chatId}\n${text.trim()}`);
          addNote({ chatId, kind: "remember", text });
          counts.notes++;
        }
      }
    }
    writeMeta(FACTS_KEY, JSON.stringify([...known]));
    writeMeta(IMPORT_KEY, version);
  })();

  if (skipped.messages || skipped.facts) {
    console.warn(
      `[memory] ${jsonPath}: пропущено битых сообщений ${skipped.messages}, фактов ${skipped.facts}`,
    );
  }
  return counts;
}
