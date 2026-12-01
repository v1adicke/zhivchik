import { readFileSync, renameSync } from "node:fs";
import type { SavedMessage } from "../session";
import { getMemoryDb } from "./db";
import { rememberChatMeta, rememberMessage } from "./archive";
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

/**
 * Переносит старый JSON-файл памяти в базу и переименовывает его в .bak.
 * Если файла нет, ничего не делает. Битый файл остается как есть, битые
 * сообщения и факты пропускаются: из-за них бот не должен падать при старте.
 */
export function migrateJsonMemory(
  jsonPath = process.env.CHAT_MEMORY_FILE ?? "data/chat-memory.json",
): { chats: number; messages: number; notes: number } | undefined {
  let parsed: unknown;
  try {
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
          if (db.transaction(() => rememberMessage(chatId, saved))()) {
            counts.messages++;
          }
        } catch {
          skipped.messages++;
        }
      }

      if (typeof chat.contextResetMessageId === "number") {
        db.run("UPDATE chats SET reset_message_id = ? WHERE chat_id = ?", [
          chat.contextResetMessageId,
          chatId,
        ]);
      }

      const facts = chat.facts ?? [];
      if (!Array.isArray(facts)) {
        skipped.facts++;
      }
      for (const fact of Array.isArray(facts) ? facts : []) {
        const text = (fact as OldFact)?.text;
        if (typeof text !== "string") {
          skipped.facts++;
        } else if (text.trim()) {
          addNote({ chatId, kind: "remember", text });
          counts.notes++;
        }
      }
    }
  })();

  if (skipped.messages || skipped.facts) {
    console.warn(
      `[memory] ${jsonPath}: пропущено битых сообщений ${skipped.messages}, фактов ${skipped.facts}`,
    );
  }
  renameSync(jsonPath, `${jsonPath}.bak`);
  return counts;
}
