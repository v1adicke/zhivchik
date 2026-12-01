import { getMemoryDb } from "./db";

export type Note = {
  id: number;
  chatId: string;
  kind: "remember" | "forget";
  text: string;
  authorId?: number;
  createdAt: string;
  processedBy?: number;
};

type NoteRow = {
  id: number;
  chat_id: string;
  kind: "remember" | "forget";
  text: string;
  author_id: number | null;
  created_at: string;
  processed_by: number | null;
};

function fromRow(row: NoteRow): Note {
  return {
    id: row.id,
    chatId: row.chat_id,
    kind: row.kind,
    text: row.text,
    authorId: row.author_id ?? undefined,
    createdAt: row.created_at,
    processedBy: row.processed_by ?? undefined,
  };
}

export function addNote({
  chatId,
  kind,
  text,
  authorId,
}: {
  chatId: number | string;
  kind: Note["kind"];
  text: string;
  authorId?: number;
}): Note {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error("Note text is empty");
  }

  const row = getMemoryDb()
    .query(
      `INSERT INTO notes (chat_id, kind, text, author_id, created_at)
       VALUES (?, ?, ?, ?, ?) RETURNING *`,
    )
    .get(
      String(chatId),
      kind,
      trimmed,
      authorId ?? null,
      new Date().toISOString(),
    ) as NoteRow;
  return fromRow(row);
}

/** Заметки, которые ещё не разобрала фоновая обработка. */
export function pendingNotes(chatId: number | string): Note[] {
  const rows = getMemoryDb()
    .query(
      "SELECT * FROM notes WHERE chat_id = ? AND processed_by IS NULL ORDER BY id",
    )
    .all(String(chatId)) as NoteRow[];
  return rows.map(fromRow);
}

export function clearPendingNotes(chatId: number | string): number {
  return getMemoryDb().run(
    "DELETE FROM notes WHERE chat_id = ? AND processed_by IS NULL",
    [String(chatId)],
  ).changes;
}

export function clearNotes(chatId: number | string): void {
  getMemoryDb().run("DELETE FROM notes WHERE chat_id = ?", [String(chatId)]);
}
