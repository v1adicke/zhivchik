import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { cacheVersion, vectorCache } from "./vector-cache";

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
  `
  CREATE TABLE people_lines (
    id INTEGER PRIMARY KEY,
    chat_id TEXT NOT NULL,
    person_id INTEGER NOT NULL,
    text TEXT NOT NULL,
    norm TEXT NOT NULL,
    source TEXT NOT NULL,
    kind TEXT NOT NULL,
    since TEXT NOT NULL,
    until TEXT,
    sensitive INTEGER NOT NULL,
    message_ids TEXT NOT NULL,
    created_by INTEGER NOT NULL,
    closed_by INTEGER,
    close_reason TEXT
  );
  CREATE INDEX people_lines_person ON people_lines (chat_id, person_id);

  CREATE TABLE aliases (
    id INTEGER PRIMARY KEY,
    chat_id TEXT NOT NULL,
    person_id INTEGER NOT NULL,
    alias TEXT NOT NULL,
    norm TEXT NOT NULL,
    kind TEXT NOT NULL,
    origin TEXT NOT NULL,
    created_by INTEGER,
    UNIQUE (chat_id, person_id, norm)
  );

  CREATE VIRTUAL TABLE aliases_fts USING fts5(
    norm,
    content = 'aliases',
    content_rowid = 'id',
    tokenize = 'trigram'
  );

  CREATE TRIGGER aliases_ai AFTER INSERT ON aliases BEGIN
    INSERT INTO aliases_fts(rowid, norm) VALUES (new.id, new.norm);
  END;

  CREATE TRIGGER aliases_ad AFTER DELETE ON aliases BEGIN
    INSERT INTO aliases_fts(aliases_fts, rowid, norm)
      VALUES ('delete', old.id, old.norm);
  END;

  CREATE TABLE episodes (
    id INTEGER PRIMARY KEY,
    chat_id TEXT NOT NULL,
    date TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    tags TEXT NOT NULL,
    participants TEXT NOT NULL,
    quotes TEXT NOT NULL,
    first_message_id INTEGER NOT NULL,
    last_message_id INTEGER NOT NULL,
    importance INTEGER NOT NULL,
    sensitive INTEGER NOT NULL,
    created_by INTEGER NOT NULL
  );
  CREATE INDEX episodes_chat ON episodes (chat_id, date);

  CREATE VIRTUAL TABLE episodes_fts USING fts5(tags, people, quotes, text);

  CREATE TABLE lore (
    id INTEGER PRIMARY KEY,
    chat_id TEXT NOT NULL,
    text TEXT NOT NULL,
    source TEXT NOT NULL,
    subject TEXT NOT NULL,
    kind TEXT NOT NULL,
    triggers TEXT NOT NULL,
    since TEXT NOT NULL,
    until TEXT,
    sensitive INTEGER NOT NULL,
    episode_id INTEGER,
    message_ids TEXT NOT NULL,
    created_by INTEGER NOT NULL,
    closed_by INTEGER,
    close_reason TEXT
  );
  CREATE INDEX lore_chat ON lore (chat_id);

  CREATE VIRTUAL TABLE lore_fts USING fts5(triggers, text);

  CREATE TABLE digests (
    id INTEGER PRIMARY KEY,
    chat_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_by INTEGER NOT NULL
  );
  CREATE INDEX digests_chat ON digests (chat_id);

  CREATE TABLE mentions (
    chat_id TEXT NOT NULL,
    ref TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX mentions_ref ON mentions (chat_id, ref);

  CREATE TABLE forgets (
    id INTEGER PRIMARY KEY,
    chat_id TEXT NOT NULL,
    text TEXT NOT NULL,
    author_id INTEGER,
    created_at TEXT NOT NULL,
    sleep_id INTEGER
  );
  CREATE INDEX forgets_chat ON forgets (chat_id);

  CREATE TABLE sleeps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL,
    from_message_id INTEGER NOT NULL,
    to_message_id INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL
  );
  CREATE INDEX sleeps_chat ON sleeps (chat_id);
  `,
  `
  CREATE TABLE vectors (
    chat_id TEXT NOT NULL,
    ref TEXT NOT NULL,
    model TEXT NOT NULL,
    dims INTEGER NOT NULL,
    vec BLOB NOT NULL,
    PRIMARY KEY (chat_id, ref)
  );
  `,
  `
  ALTER TABLE chats ADD COLUMN import_lock_at TEXT;
  CREATE INDEX messages_author ON messages (chat_id, from_id);
  `,
  `
  ALTER TABLE episodes ADD COLUMN forgotten INTEGER NOT NULL DEFAULT 0;
  `,
  // messages_vocab читает messages_fts: если FTS пересоздается, словарь пересоздать в той же миграции
  `
  CREATE VIRTUAL TABLE messages_vocab USING fts5vocab(messages_fts, 'row');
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
  db.exec("PRAGMA busy_timeout = 30000");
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
  vectorCache.clear();
  cacheVersion.value = undefined;
}
