import type { Database } from "bun:sqlite";
import { getMemoryDb } from "./db";

type Stats = {
  db: Database;
  version: number;
  lastSeq: number;
  at: number;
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

/** Когда счетчики устарели: прирост архива долей или числом сообщений, либо возраст. */
export type Staleness = { share: number; messages: number; minutes: number };

/** Чужое соединение меняет data_version, свои записи видны по росту seq. */
function current(stale: Staleness): Stats {
  const db = getMemoryDb();
  const { data_version: version } = db.query("PRAGMA data_version").get() as {
    data_version: number;
  };
  const { seq: lastSeq } = db
    .query("SELECT COALESCE(MAX(seq), 0) AS seq FROM messages")
    .get() as { seq: number };
  const now = Date.now();
  if (
    !cached ||
    cached.db !== db ||
    cached.version !== version ||
    lastSeq - cached.lastSeq >
      Math.min(cached.total * stale.share, stale.messages) ||
    now - cached.at > stale.minutes * 60_000
  ) {
    const { n } = db.query("SELECT COUNT(*) AS n FROM messages").get() as {
      n: number;
    };
    cached = { db, version, lastSeq, at: now, total: n, docs: new Map() };
  }
  return cached;
}

export function archiveStats(stale: Staleness): ArchiveStats {
  const stats = current(stale);
  const query = stats.db.query("SELECT doc FROM messages_vocab WHERE term = ?");
  const lookup = (term: string) =>
    (query.get(term) as { doc: number } | null)?.doc ?? 0;
  return {
    total: stats.total,
    docs: (stem) => {
      let docs = stats.docs.get(stem);
      if (docs === undefined) {
        // FTS режет слово по «_», так что у целого слова счетчика нет
        const parts = stem.split("_").filter(Boolean);
        docs = parts.length ? Math.min(...parts.map(lookup)) : 0;
        stats.docs.set(stem, docs);
      }
      return docs;
    },
  };
}
