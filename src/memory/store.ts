import type { Database } from "bun:sqlite";
import { indexTerms, searchTerms } from "../text-search";
import { getMemoryDb } from "./db";
import { clearNotes, pendingNotes } from "./notes";
import { addAlias, aliasesChanged, personName } from "./people";
import { invalidateVectorCache } from "./vector-cache";
import type {
  CardLine,
  CloseReason,
  Episode,
  LoreItem,
  MemoryWrite,
  SleepMeta,
  SleepRecord,
  Source,
  Subject,
} from "./types";

type CardRow = {
  id: number;
  chat_id: string;
  person_id: number;
  text: string;
  source: string;
  kind: CardLine["kind"];
  since: string;
  until: string | null;
  sensitive: number;
  message_ids: string;
};

type EpisodeRow = {
  id: number;
  chat_id: string;
  date: string;
  kind: Episode["kind"];
  text: string;
  tags: string;
  participants: string;
  quotes: string;
  first_message_id: number;
  last_message_id: number;
  importance: Episode["importance"];
  sensitive: number;
};

type LoreRow = {
  id: number;
  chat_id: string;
  text: string;
  source: string;
  subject: string;
  kind: LoreItem["kind"];
  triggers: string;
  since: string;
  until: string | null;
  sensitive: number;
  episode_id: number | null;
  message_ids: string;
};

type SleepRow = {
  id: number;
  chat_id: string;
  kind: SleepMeta["kind"];
  started_at: string;
  finished_at: string;
  from_message_id: number;
  to_message_id: number;
  input_tokens: number;
  output_tokens: number;
};

const chatKey = (chatId: number | string): string => String(chatId);

const parseSource = (value: string): Source =>
  value === "observation" ? value : Number(value);
const parseSubject = (value: string): Subject =>
  value === "chat" ? value : Number(value);

function cardFromRow(row: CardRow): CardLine {
  return {
    id: row.id,
    chatId: row.chat_id,
    personId: row.person_id,
    text: row.text,
    source: parseSource(row.source),
    kind: row.kind,
    since: row.since,
    until: row.until ?? undefined,
    sensitive: row.sensitive === 1,
    messageIds: JSON.parse(row.message_ids),
  };
}

function episodeFromRow(row: EpisodeRow): Episode {
  return {
    id: row.id,
    chatId: row.chat_id,
    date: row.date,
    kind: row.kind,
    text: row.text,
    tags: JSON.parse(row.tags),
    participants: JSON.parse(row.participants),
    quotes: JSON.parse(row.quotes),
    firstMessageId: row.first_message_id,
    lastMessageId: row.last_message_id,
    importance: row.importance,
    sensitive: row.sensitive === 1,
  };
}

function loreFromRow(row: LoreRow): LoreItem {
  return {
    id: row.id,
    chatId: row.chat_id,
    text: row.text,
    source: parseSource(row.source),
    subject: parseSubject(row.subject),
    kind: row.kind,
    triggers: JSON.parse(row.triggers),
    since: row.since,
    until: row.until ?? undefined,
    sensitive: row.sensitive === 1,
    episodeId: row.episode_id ?? undefined,
    messageIds: JSON.parse(row.message_ids),
  };
}

function sleepFromRow(row: SleepRow): SleepRecord {
  return {
    id: row.id,
    chatId: row.chat_id,
    kind: row.kind,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    fromMessageId: row.from_message_id,
    toMessageId: row.to_message_id,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
  };
}

/** Только стеммы из searchTerms, поэтому в запрос не попадает ничего лишнего. */
function matchQuery(terms: string[]): string {
  return terms
    .map((term) => term.replace(/[^\p{L}\p{N}_]/gu, ""))
    .filter(Boolean)
    .map((term) => `"${term}"`)
    .join(" OR ");
}

function assertOwned(
  db: Database,
  table: "people_lines" | "lore",
  chatId: string,
  ids: number[],
): void {
  for (const id of ids) {
    const row = db
      .query(`SELECT 1 FROM ${table} WHERE id = ? AND chat_id = ?`)
      .get(id, chatId);
    if (!row) {
      throw new Error(`${table} ${id} does not exist in chat ${chatId}`);
    }
  }
}

function closeItems(
  db: Database,
  table: "people_lines" | "lore",
  chatId: string,
  closes: { id: number; reason: CloseReason }[],
  sleepId: number,
  date: string,
): void {
  for (const { id, reason } of closes) {
    db.run(
      `UPDATE ${table} SET until = ?, closed_by = ?, close_reason = ?
       WHERE id = ? AND chat_id = ? AND closed_by IS NULL`,
      [date, sleepId, reason, id, chatId],
    );
  }
}

/** Закрывает записи как забытые и возвращает сообщения, на которые они ссылались. */
function forgetItems(
  db: Database,
  table: "people_lines" | "lore",
  chatId: string,
  ids: number[],
  sleepId: number,
  date: string,
): number[] {
  return ids.flatMap((id) => {
    const row = db
      .query(`SELECT message_ids FROM ${table} WHERE id = ? AND chat_id = ?`)
      .get(id, chatId) as { message_ids: string } | null;
    db.run(
      `UPDATE ${table} SET until = COALESCE(until, ?),
         closed_by = COALESCE(closed_by, ?), close_reason = 'forgotten'
       WHERE id = ? AND chat_id = ?`,
      [date, sleepId, id, chatId],
    );
    return row ? (JSON.parse(row.message_ids) as number[]) : [];
  });
}

function forgetEpisodes(db: Database, chatId: string, ids: number[]): number[] {
  return ids.flatMap((id) => {
    const row = db
      .query("SELECT quotes FROM episodes WHERE id = ? AND chat_id = ?")
      .get(id, chatId) as { quotes: string } | null;
    db.run("UPDATE episodes SET forgotten = 1 WHERE id = ? AND chat_id = ?", [
      id,
      chatId,
    ]);
    return row
      ? (JSON.parse(row.quotes) as Episode["quotes"]).map((q) => q.messageId)
      : [];
  });
}

/** Одна транзакция: если что-то не так, от сна не остаётся ничего. */
export function writeSleep(
  chatId: number | string,
  write: MemoryWrite,
  meta: SleepMeta,
): { sleepId: number; episodeIds: number[]; loreIds: number[] } {
  const db = getMemoryDb();
  const key = chatKey(chatId);

  return db.transaction(() => {
    assertOwned(
      db,
      "people_lines",
      key,
      write.cardLines.close.map((c) => c.id),
    );
    assertOwned(
      db,
      "lore",
      key,
      write.lore.close.map((c) => c.id),
    );

    assertOwned(
      db,
      "people_lines",
      key,
      write.forgotten.flatMap((f) => f.cardLineIds),
    );
    assertOwned(
      db,
      "lore",
      key,
      write.forgotten.flatMap((f) => f.loreIds),
    );

    const now = new Date().toISOString();
    const { id: sleepId } = db
      .query(
        `INSERT INTO sleeps (chat_id, kind, started_at, finished_at,
           from_message_id, to_message_id, input_tokens, output_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(
        key,
        meta.kind,
        now,
        now,
        meta.fromMessageId,
        meta.toMessageId,
        meta.inputTokens,
        meta.outputTokens,
      ) as { id: number };

    const episodeIds = write.episodes.map((episode) => {
      const { id } = db
        .query(
          `INSERT INTO episodes (chat_id, date, kind, text, tags, participants,
             quotes, first_message_id, last_message_id, importance, sensitive,
             created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .get(
          key,
          episode.date,
          episode.kind,
          episode.text,
          JSON.stringify(episode.tags),
          JSON.stringify(episode.participants),
          JSON.stringify(episode.quotes),
          episode.firstMessageId,
          episode.lastMessageId,
          episode.importance,
          episode.sensitive ? 1 : 0,
          sleepId,
        ) as { id: number };
      db.run(
        `INSERT INTO episodes_fts (rowid, tags, people, quotes, text)
         VALUES (?, ?, ?, ?, ?)`,
        [
          id,
          indexTerms(episode.tags.join(" ")),
          indexTerms(
            episode.participants.map((p) => personName(key, p)).join(" "),
          ),
          indexTerms(episode.quotes.map((q) => q.text).join(" ")),
          indexTerms(episode.text),
        ],
      );
      return id;
    });

    const loreIds = write.lore.add.map((item) => {
      let episodeId: number | null = null;
      if (item.episodeIndex !== undefined) {
        episodeId = episodeIds[item.episodeIndex] ?? null;
        if (episodeId === null) {
          throw new Error(`No episode at index ${item.episodeIndex}`);
        }
      }
      const { id } = db
        .query(
          `INSERT INTO lore (chat_id, text, source, subject, kind, triggers,
             since, until, closed_by, close_reason, sensitive, episode_id,
             message_ids, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .get(
          key,
          item.text,
          String(item.source),
          String(item.subject),
          item.kind,
          JSON.stringify(item.triggers),
          item.since,
          item.until ?? null,
          item.until ? sleepId : null,
          item.until ? "outdated" : null,
          item.sensitive ? 1 : 0,
          episodeId,
          JSON.stringify(item.messageIds),
          sleepId,
        ) as { id: number };
      db.run("INSERT INTO lore_fts (rowid, triggers, text) VALUES (?, ?, ?)", [
        id,
        indexTerms(item.triggers.join(" ")),
        indexTerms(item.text),
      ]);
      return id;
    });

    for (const line of write.cardLines.add) {
      db.run(
        `INSERT INTO people_lines (chat_id, person_id, text, norm, source, kind,
           since, until, closed_by, close_reason, sensitive, message_ids,
           created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          key,
          line.personId,
          line.text,
          indexTerms(line.text),
          String(line.source),
          line.kind,
          line.since,
          line.until ?? null,
          line.until ? sleepId : null,
          line.until ? "outdated" : null,
          line.sensitive ? 1 : 0,
          JSON.stringify(line.messageIds),
          sleepId,
        ],
      );
    }

    closeItems(
      db,
      "people_lines",
      key,
      write.cardLines.close,
      sleepId,
      meta.date,
    );
    closeItems(db, "lore", key, write.lore.close, sleepId, meta.date);

    for (const { personId, alias } of write.aliases) {
      addAlias(key, personId, alias, {
        kind: "nick",
        origin: "sleep",
        createdBy: sleepId,
      });
    }

    if (write.digest !== undefined) {
      db.run(
        "INSERT INTO digests (chat_id, text, created_by) VALUES (?, ?, ?)",
        [key, write.digest, sleepId],
      );
    }

    for (const noteId of write.notesDone) {
      db.run("UPDATE notes SET processed_by = ? WHERE id = ? AND chat_id = ?", [
        sleepId,
        noteId,
        key,
      ]);
    }

    for (const entry of write.forgotten) {
      const hidden = [
        ...forgetItems(
          db,
          "people_lines",
          key,
          entry.cardLineIds,
          sleepId,
          meta.date,
        ),
        ...forgetItems(db, "lore", key, entry.loreIds, sleepId, meta.date),
        ...forgetEpisodes(db, key, entry.episodeIds),
      ];
      for (const id of hidden) {
        db.run("UPDATE messages SET hidden = 1 WHERE chat_id = ? AND id = ?", [
          key,
          id,
        ]);
      }
      db.run(
        `INSERT INTO forgets (chat_id, text, author_id, created_at, sleep_id)
         VALUES (?, ?, ?, ?, ?)`,
        [key, entry.summary, entry.authorId ?? null, now, sleepId],
      );
      db.run("UPDATE notes SET processed_by = ? WHERE id = ? AND chat_id = ?", [
        sleepId,
        entry.noteId,
        key,
      ]);
    }
    if (write.forgotten.length) {
      db.run("DELETE FROM digests WHERE chat_id = ? AND created_by <> ?", [
        key,
        sleepId,
      ]);
    }

    return { sleepId, episodeIds, loreIds };
  })();
}

export function lastSleep(chatId: number | string): SleepRecord | undefined {
  const row = getMemoryDb()
    .query("SELECT * FROM sleeps WHERE chat_id = ? ORDER BY id DESC LIMIT 1")
    .get(chatKey(chatId)) as SleepRow | null;
  return row ? sleepFromRow(row) : undefined;
}

export function lastSleptMessageId(
  chatId: number | string,
): number | undefined {
  return lastSleep(chatId)?.toMessageId;
}

/** Токены, потраченные снами с момента `since`, входные и выходные вместе. */
export function tokensSince(chatId: number | string, since: Date): number {
  const row = getMemoryDb()
    .query(
      `SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS n FROM sleeps
       WHERE chat_id = ? AND finished_at >= ?`,
    )
    .get(chatKey(chatId), since.toISOString()) as { n: number };
  return row.n;
}

export type UndoResult = "undone" | "nothing" | "import" | "cleared";

/**
 * Откатывает последний сон: удаляет созданное им и открывает закрытое,
 * кроме забытого. Забытое остается забытым, даже если сон отменен. Импорт
 * и /clearmemory не откатываются: без их указателя следующая ночь заново
 * читала бы весь архив.
 */
export function undoLastSleep(chatId: number | string): UndoResult {
  const db = getMemoryDb();
  const key = chatKey(chatId);
  const sleep = lastSleep(key);
  if (!sleep) {
    return "nothing";
  }
  if (sleep.kind === "import") {
    return "import";
  }
  if (sleep.kind === "clear") {
    return "cleared";
  }

  db.transaction(() => {
    const id = sleep.id;
    db.run(
      `DELETE FROM vectors WHERE chat_id = ?2 AND (
         (ref LIKE 'episode:%' AND CAST(substr(ref, 9) AS INTEGER) IN
           (SELECT id FROM episodes WHERE created_by = ?1 AND chat_id = ?2))
         OR (ref LIKE 'lore:%' AND CAST(substr(ref, 6) AS INTEGER) IN
           (SELECT id FROM lore WHERE created_by = ?1 AND chat_id = ?2)))`,
      [id, key],
    );
    db.run(
      `DELETE FROM episodes_fts WHERE rowid IN
         (SELECT id FROM episodes WHERE created_by = ?1 AND chat_id = ?2)`,
      [id, key],
    );
    db.run(
      `DELETE FROM lore_fts WHERE rowid IN
         (SELECT id FROM lore WHERE created_by = ?1 AND chat_id = ?2)`,
      [id, key],
    );
    for (const table of ["episodes", "lore", "people_lines", "digests"]) {
      db.run(`DELETE FROM ${table} WHERE created_by = ? AND chat_id = ?`, [
        id,
        key,
      ]);
    }
    db.run("DELETE FROM aliases WHERE created_by = ? AND chat_id = ?", [
      id,
      key,
    ]);
    aliasesChanged();
    for (const table of ["people_lines", "lore"]) {
      db.run(
        `UPDATE ${table} SET until = NULL, closed_by = NULL, close_reason = NULL
         WHERE closed_by = ? AND chat_id = ? AND close_reason = 'outdated'`,
        [id, key],
      );
    }
    db.run(
      `UPDATE notes SET processed_by = NULL
       WHERE processed_by = ? AND chat_id = ? AND kind = 'remember'`,
      [id, key],
    );
    db.run("DELETE FROM sleeps WHERE id = ?", [id]);
  })();
  invalidateVectorCache(key);
  return "undone";
}

/**
 * Стирает все производное от архива. Остаются сам архив, заметки, список
 * забытого и сны: по снам видно, докуда архив уже прочитан и сколько
 * потрачено токенов.
 */
export function clearDerived(chatId: number | string): void {
  const db = getMemoryDb();
  const key = chatKey(chatId);
  db.transaction(() => {
    db.run(
      "DELETE FROM episodes_fts WHERE rowid IN (SELECT id FROM episodes WHERE chat_id = ?)",
      [key],
    );
    db.run(
      "DELETE FROM lore_fts WHERE rowid IN (SELECT id FROM lore WHERE chat_id = ?)",
      [key],
    );
    for (const table of [
      "people_lines",
      "episodes",
      "lore",
      "digests",
      "mentions",
      "vectors",
    ]) {
      db.run(`DELETE FROM ${table} WHERE chat_id = ?`, [key]);
    }
    db.run("DELETE FROM aliases WHERE chat_id = ? AND origin = 'sleep'", [key]);
    aliasesChanged();
  })();
  invalidateVectorCache(key);
}

/**
 * /clearmemory: стирает производную память и заметки. Сон-отметка держит
 * указатель на месте, чтобы следующая ночь не читала заново весь архив.
 */
export function clearMemory(chatId: number | string): void {
  const key = chatKey(chatId);
  getMemoryDb().transaction(() => {
    const pointer = lastSleptMessageId(key);
    clearDerived(key);
    clearNotes(key);
    if (pointer !== undefined) {
      writeSleep(
        key,
        {
          episodes: [],
          cardLines: { add: [], close: [] },
          lore: { add: [], close: [] },
          aliases: [],
          notesDone: [],
          forgotten: [],
        },
        {
          kind: "clear",
          fromMessageId: pointer,
          toMessageId: pointer,
          inputTokens: 0,
          outputTokens: 0,
          date: new Date().toISOString().slice(0, 10),
        },
      );
    }
  })();
}

export function activeCard(
  chatId: number | string,
  personId: number,
): CardLine[] {
  const rows = getMemoryDb()
    .query(
      `SELECT * FROM people_lines
       WHERE chat_id = ? AND person_id = ? AND closed_by IS NULL ORDER BY id`,
    )
    .all(chatKey(chatId), personId) as CardRow[];
  return rows.map(cardFromRow);
}

export function getDigest(chatId: number | string): string | undefined {
  const row = getMemoryDb()
    .query(
      "SELECT text FROM digests WHERE chat_id = ? ORDER BY id DESC LIMIT 1",
    )
    .get(chatKey(chatId)) as { text: string } | null;
  return row?.text;
}

export function getEpisode(id: number): Episode | undefined {
  const row = getMemoryDb()
    .query("SELECT * FROM episodes WHERE id = ? AND forgotten = 0")
    .get(id) as EpisodeRow | null;
  return row ? episodeFromRow(row) : undefined;
}

export function getLoreItem(id: number): LoreItem | undefined {
  const row = getMemoryDb()
    .query("SELECT * FROM lore WHERE id = ?")
    .get(id) as LoreRow | null;
  return row ? loreFromRow(row) : undefined;
}

export function countDerived(chatId: number | string): {
  people: number;
  episodes: number;
  lore: number;
} {
  const key = chatKey(chatId);
  const count = (sql: string) =>
    (getMemoryDb().query(sql).get(key) as { n: number }).n;
  return {
    people: count(
      "SELECT COUNT(DISTINCT person_id) AS n FROM people_lines WHERE chat_id = ? AND closed_by IS NULL",
    ),
    episodes: count(
      "SELECT COUNT(*) AS n FROM episodes WHERE chat_id = ? AND forgotten = 0",
    ),
    lore: count(
      "SELECT COUNT(*) AS n FROM lore WHERE chat_id = ? AND closed_by IS NULL",
    ),
  };
}

/** Действующий лор чата. */
export function openLore(chatId: number | string): LoreItem[] {
  const rows = getMemoryDb()
    .query(
      "SELECT * FROM lore WHERE chat_id = ? AND closed_by IS NULL ORDER BY id",
    )
    .all(chatKey(chatId)) as LoreRow[];
  return rows.map(loreFromRow);
}

/** Сколько записей может совпасть с сообщением; забытые эпизоды тоже, зато счет идет по индексу. */
export function countEntries(chatId: number | string): number {
  const row = getMemoryDb()
    .query(
      `SELECT (SELECT COUNT(*) FROM episodes WHERE chat_id = ?1)
         + (SELECT COUNT(*) FROM lore WHERE chat_id = ?1 AND closed_by IS NULL)
         AS n`,
    )
    .get(chatKey(chatId)) as { n: number };
  return row.n;
}

export function forgetList(
  chatId: number | string,
): { text: string; authorId?: number; createdAt: string }[] {
  const rows = getMemoryDb()
    .query(
      "SELECT text, author_id, created_at FROM forgets WHERE chat_id = ? ORDER BY id",
    )
    .all(chatKey(chatId)) as {
    text: string;
    author_id: number | null;
    created_at: string;
  }[];
  return rows.map((row) => ({
    text: row.text,
    authorId: row.author_id ?? undefined,
    createdAt: row.created_at,
  }));
}

/** Эпизоды месяца `YYYY-MM` по порядку, вместе с итогом месяца, если он есть. */
export function monthEpisodes(
  chatId: number | string,
  month: string,
): Episode[] {
  const rows = getMemoryDb()
    .query(
      `SELECT * FROM episodes WHERE chat_id = ? AND date >= ? AND date <= ?
         AND forgotten = 0
       ORDER BY date, id`,
    )
    .all(chatKey(chatId), `${month}-01`, `${month}-31`) as EpisodeRow[];
  return rows.map(episodeFromRow);
}

/** Лор, который появился или закрылся не раньше дня `sinceDay`, кроме забытого. */
export function recentLore(
  chatId: number | string,
  sinceDay: string,
): LoreItem[] {
  const rows = getMemoryDb()
    .query(
      `SELECT * FROM lore WHERE chat_id = ?1 AND (since >= ?2 OR until >= ?2)
         AND close_reason IS NOT 'forgotten'
       ORDER BY id`,
    )
    .all(chatKey(chatId), sinceDay) as LoreRow[];
  return rows.map(loreFromRow);
}

/** Те из ids, что есть в этом чате: чужие и выдуманные отсеиваются. */
export function ownedIds(
  chatId: number | string,
  table: "people_lines" | "lore",
  ids: number[],
): Set<number> {
  const query = getMemoryDb().query(
    `SELECT 1 FROM ${table} WHERE id = ? AND chat_id = ?`,
  );
  return new Set(ids.filter((id) => query.get(id, chatKey(chatId))));
}

/**
 * Чем выше rank, тем лучше: это инвертированный bm25 с весами колонок.
 * CROSS JOIN, как и в архиве, чтобы FTS не спрашивали на каждый эпизод чата.
 */
export function searchEpisodes(
  chatId: number | string,
  terms: string[],
  opts?: { fromDay?: string; toDay?: string; limit?: number },
): { episode: Episode; rank: number }[] {
  const query = matchQuery(terms);
  if (!query) {
    return [];
  }

  const rows = getMemoryDb()
    .query(
      `SELECT e.*, -bm25(episodes_fts, 4.0, 3.0, 2.0, 1.0) AS rank
       FROM episodes_fts
       CROSS JOIN episodes e ON e.id = episodes_fts.rowid
       WHERE episodes_fts MATCH ?1 AND e.chat_id = ?2 AND e.forgotten = 0
         AND e.date >= ?3 AND e.date <= ?4
       ORDER BY rank DESC, e.id DESC
       LIMIT ?5`,
    )
    .all(
      query,
      chatKey(chatId),
      opts?.fromDay ?? "",
      opts?.toDay ?? "9999-12-31",
      opts?.limit ?? 10,
    ) as (EpisodeRow & { rank: number })[];
  return rows.map((row) => ({ episode: episodeFromRow(row), rank: row.rank }));
}

/** Только действующие записи; слово в триггере весит больше, чем в тексте. */
export function searchLore(
  chatId: number | string,
  terms: string[],
  opts?: { limit?: number },
): { item: LoreItem; rank: number }[] {
  const query = matchQuery(terms);
  if (!query) {
    return [];
  }

  const rows = getMemoryDb()
    .query(
      `SELECT l.*, -bm25(lore_fts, 3.0, 1.0) AS rank
       FROM lore_fts
       CROSS JOIN lore l ON l.id = lore_fts.rowid
       WHERE lore_fts MATCH ?1 AND l.chat_id = ?2 AND l.closed_by IS NULL
       ORDER BY rank DESC, l.id DESC
       LIMIT ?3`,
    )
    .all(query, chatKey(chatId), opts?.limit ?? 10) as (LoreRow & {
    rank: number;
  })[];
  return rows.map((row) => ({ item: loreFromRow(row), rank: row.rank }));
}

/** Действующие строки карточек, в которых встречается хоть один из стеммов. */
export function searchCardLines(
  chatId: number | string,
  terms: string[],
): CardLine[] {
  if (terms.length === 0) {
    return [];
  }

  const rows = getMemoryDb()
    .query(
      "SELECT * FROM people_lines WHERE chat_id = ? AND closed_by IS NULL ORDER BY id",
    )
    .all(chatKey(chatId)) as (CardRow & { norm: string })[];
  return rows
    .filter((row) => {
      const stems = new Set(row.norm.split(" "));
      return terms.some((term) => stems.has(term));
    })
    .map(cardFromRow);
}

/** Строки по id в этом чате, действующие и закрытые, чтобы проверить права на них. */
export function cardLinesByIds(
  chatId: number | string,
  ids: number[],
): CardLine[] {
  const query = getMemoryDb().query(
    "SELECT * FROM people_lines WHERE id = ? AND chat_id = ?",
  );
  return ids.flatMap((id) => {
    const row = query.get(id, chatKey(chatId)) as CardRow | null;
    return row ? [cardFromRow(row)] : [];
  });
}

export function loreByIds(chatId: number | string, ids: number[]): LoreItem[] {
  const query = getMemoryDb().query(
    "SELECT * FROM lore WHERE id = ? AND chat_id = ?",
  );
  return ids.flatMap((id) => {
    const row = query.get(id, chatKey(chatId)) as LoreRow | null;
    return row ? [loreFromRow(row)] : [];
  });
}

export function episodesByIds(
  chatId: number | string,
  ids: number[],
): Episode[] {
  const query = getMemoryDb().query(
    "SELECT * FROM episodes WHERE id = ? AND chat_id = ? AND forgotten = 0",
  );
  return ids.flatMap((id) => {
    const row = query.get(id, chatKey(chatId)) as EpisodeRow | null;
    return row ? [episodeFromRow(row)] : [];
  });
}

const FORGET_FOUND = 50;

/**
 * Записи, которые просьбы «забудь» без сна уже скрывают: refs `episode:`,
 * `lore:` и `card:`. Права те же, что у сна: админ скрывает все, остальные
 * свои строки карточки и лор о себе, эпизоды только админ.
 */
export function pendingForgetHides(
  chatId: number | string,
  isAdmin: (id: number) => boolean,
): Set<string> {
  const key = chatKey(chatId);
  const refs = new Set<string>();
  for (const note of pendingNotes(key)) {
    if (note.kind !== "forget") {
      continue;
    }
    const terms = searchTerms(note.text);
    const admin = note.authorId !== undefined && isAdmin(note.authorId);
    const mine = (id: Subject) => admin || id === note.authorId;
    for (const line of searchCardLines(key, terms)) {
      if (mine(line.personId)) {
        refs.add(`card:${line.id}`);
      }
    }
    for (const { item } of searchLore(key, terms, { limit: FORGET_FOUND })) {
      if (mine(item.subject)) {
        refs.add(`lore:${item.id}`);
      }
    }
    if (admin) {
      for (const { episode } of searchEpisodes(key, terms, {
        limit: FORGET_FOUND,
      })) {
        refs.add(`episode:${episode.id}`);
      }
    }
  }
  return refs;
}
