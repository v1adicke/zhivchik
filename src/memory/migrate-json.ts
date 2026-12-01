import { readFileSync, renameSync } from "node:fs";
import type { SavedMessage } from "../session";
import { getMemoryDb } from "./db";
import { rememberChatMeta, rememberMessage } from "./archive";
import { addNote } from "./notes";

type OldFact = { text?: string };
type OldChat = {
  title?: string;
  type?: string;
  facts?: OldFact[];
  messages?: SavedMessage[];
  contextResetMessageId?: number;
};

/** Старый формат: chats[chatId] был просто массивом фактов. */
function normalizeChat(value: unknown): OldChat {
  if (Array.isArray(value)) {
    return { facts: value as OldFact[] };
  }
  return value != null && typeof value === "object" ? (value as OldChat) : {};
}

/**
 * Переносит старый JSON-файл памяти в базу и переименовывает его в .bak.
 * Если файла нет, ничего не делает.
 */
export function migrateJsonMemory(
  jsonPath = process.env.CHAT_MEMORY_FILE ?? "data/chat-memory.json",
): { chats: number; messages: number; notes: number } | undefined {
  let raw: string;
  try {
    raw = readFileSync(jsonPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }

  const parsed = JSON.parse(raw) as { chats?: Record<string, unknown> };
  const counts = { chats: 0, messages: 0, notes: 0 };
  const db = getMemoryDb();

  db.transaction(() => {
    for (const [chatId, value] of Object.entries(parsed.chats ?? {})) {
      const chat = normalizeChat(value);
      counts.chats++;
      rememberChatMeta({ chatId, title: chat.title, type: chat.type });

      for (const message of chat.messages ?? []) {
        if (rememberMessage(chatId, message)) {
          counts.messages++;
        }
      }

      if (chat.contextResetMessageId != null) {
        db.run("UPDATE chats SET reset_message_id = ? WHERE chat_id = ?", [
          chat.contextResetMessageId,
          chatId,
        ]);
      }

      for (const fact of chat.facts ?? []) {
        if (fact.text?.trim()) {
          addNote({ chatId, kind: "remember", text: fact.text });
          counts.notes++;
        }
      }
    }
  })();

  renameSync(jsonPath, `${jsonPath}.bak`);
  return counts;
}
