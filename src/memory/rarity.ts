import type { Database } from "bun:sqlite";
import { getMemoryDb } from "./db";

/** Счетчики переживают прирост архива на эту долю. */
const STALE_GROWTH = 0.01;

type Stats = {
  db: Database;
  version: number;
  lastSeq: number;
  total: number;
  docs: Map<string, number>;
};

let cached: Stats | undefined;

export type ArchiveStats = {
  /** Сообщений в архиве, во всех чатах. */
  total: number;
  /** В скольких сообщениях архива есть стемм. */
  docs: (stem: string) => number;
};

/** Чужое соединение меняет data_version, свои записи видны по росту seq. */
function current(): Stats {
  const db = getMemoryDb();
  const { data_version: version } = db.query("PRAGMA data_version").get() as {
    data_version: number;
  };
  const { seq: lastSeq } = db
    .query("SELECT COALESCE(MAX(seq), 0) AS seq FROM messages")
    .get() as { seq: number };
  if (
    !cached ||
    cached.db !== db ||
    cached.version !== version ||
    lastSeq - cached.lastSeq > cached.total * STALE_GROWTH
  ) {
    const { n } = db.query("SELECT COUNT(*) AS n FROM messages").get() as {
      n: number;
    };
    cached = { db, version, lastSeq, total: n, docs: new Map() };
  }
  return cached;
}

export function archiveStats(): ArchiveStats {
  const stats = current();
  const query = stats.db.query("SELECT doc FROM messages_vocab WHERE term = ?");
  return {
    total: stats.total,
    docs: (stem) => {
      let docs = stats.docs.get(stem);
      if (docs === undefined) {
        docs = (query.get(stem) as { doc: number } | null)?.doc ?? 0;
        stats.docs.set(stem, docs);
      }
      return docs;
    },
  };
}
