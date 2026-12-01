import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** Следующие задачи дописывают миграции в конец, порядок менять нельзя. */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE chats (
    chat_id TEXT PRIMARY KEY,
    title TEXT,
    type TEXT,
    reset_message_id INTEGER
  );

  CREATE TABLE messages (
    seq INTEGER PRIMARY KEY,
    chat_id TEXT NOT NULL,
    id INTEGER NOT NULL,
    reply_to_message_id INTEGER,
    thread_id INTEGER,
    from_id INTEGER,
    from_name TEXT NOT NULL,
    username TEXT,
    is_bot INTEGER NOT NULL,
    is_from_me INTEGER NOT NULL,
    kind TEXT NOT NULL,
    text TEXT,
    media TEXT,
    forward TEXT,
    date INTEGER NOT NULL,
    edited_date INTEGER,
    hidden INTEGER NOT NULL DEFAULT 0,
    norm TEXT NOT NULL DEFAULT '',
    UNIQUE (chat_id, id)
  );

  CREATE VIRTUAL TABLE messages_fts USING fts5(
    norm,
    content = 'messages',
    content_rowid = 'seq'
  );

  CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, norm) VALUES (new.seq, new.norm);
  END;

  CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, norm)
      VALUES ('delete', old.seq, old.norm);
  END;

  CREATE TRIGGER messages_au AFTER UPDATE OF norm ON messages
  WHEN old.norm IS NOT new.norm BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, norm)
      VALUES ('delete', old.seq, old.norm);
    INSERT INTO messages_fts(rowid, norm) VALUES (new.seq, new.norm);
  END;

  CREATE TABLE notes (
    id INTEGER PRIMARY KEY,
    chat_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    author_id INTEGER,
    created_at TEXT NOT NULL,
    processed_by INTEGER
  );
  CREATE INDEX notes_pending ON notes (chat_id) WHERE processed_by IS NULL;

  CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT
  );
  `,
];

let current: Database | undefined;

function migrate(db: Database): void {
  const row = db.query("PRAGMA user_version").get() as { user_version: number };
  for (let version = row.user_version; version < MIGRATIONS.length; version++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[version]!);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    }).immediate();
  }
}

export function openMemoryDb(path?: string): Database {
  closeMemoryDb();

  const file = path ?? process.env.MEMORY_DB_FILE ?? "data/memory.db";
  if (file !== ":memory:") {
    mkdirSync(dirname(file), { recursive: true });
  }

  const db = new Database(file);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db);

  current = db;
  return db;
}

export function getMemoryDb(): Database {
  return current ?? openMemoryDb();
}

export function closeMemoryDb(): void {
  current?.close();
  current = undefined;
}
