import { isEnrichedMediaLabel, type SavedMessage } from "../session";
import { indexTerms } from "../text-search";
import { getMemoryDb } from "./db";
import { seedTelegramAliases } from "./people";

export type ChatParticipant = {
  name: string;
  username?: string;
  messages: number;
};

type MessageRow = {
  id: number;
  reply_to_message_id: number | null;
  thread_id: number | null;
  from_id: number | null;
  from_name: string;
  username: string | null;
  is_bot: number;
  is_from_me: number;
  kind: string;
  text: string | null;
  media: string | null;
  forward: string | null;
  date: number;
  edited_date: number | null;
};

const COLUMNS = [
  "id",
  "reply_to_message_id",
  "thread_id",
  "from_id",
  "from_name",
  "username",
  "is_bot",
  "is_from_me",
  "kind",
  "text",
  "media",
  "forward",
  "date",
  "edited_date",
];
const MESSAGE_COLUMNS = COLUMNS.join(", ");
const PARTICIPANTS_WINDOW = 5000;

const chatKey = (chatId: number | string): string => String(chatId);

function fromRow(row: MessageRow): SavedMessage {
  return {
    id: row.id,
    replyToMessageId: row.reply_to_message_id ?? undefined,
    threadId: row.thread_id ?? undefined,
    fromId: row.from_id ?? undefined,
    from: row.from_name,
    username: row.username ?? undefined,
    isBot: row.is_bot === 1,
    isFromMe: row.is_from_me === 1,
    kind: row.kind,
    text: row.text ?? undefined,
    media: row.media ?? undefined,
    forward: row.forward ?? undefined,
    date: row.date,
    editedDate: row.edited_date ?? undefined,
  };
}

/**
 * Голый ярлык «[фото]» не должен затирать обогащённый «[фото: ...]»:
 * то же фото приходит второй раз внутри reply_to_message, а описание
 * к нему уже дописано фоновой задачей.
 */
function mergeMedia(
  existing: string | undefined,
  incoming: string | undefined,
): string | undefined {
  if (!incoming) {
    return existing;
  }
  if (existing && isEnrichedMediaLabel(existing, incoming)) {
    return existing;
  }
  return incoming;
}

/**
 * Дополняет уже сохранённое сообщение новыми данными.
 * Пустые поля не затирают заполненные: сообщение, пришедшее внутри
 * reply_to_message, беднее оригинала (у него нет своего reply_to_message),
 * и не должно ломать цепочку реплаев.
 */
function mergeMessage(
  existing: SavedMessage,
  incoming: SavedMessage,
): SavedMessage {
  return {
    ...existing,
    ...incoming,
    replyToMessageId: incoming.replyToMessageId ?? existing.replyToMessageId,
    threadId: incoming.threadId ?? existing.threadId,
    fromId: incoming.fromId ?? existing.fromId,
    username: incoming.username ?? existing.username,
    text: incoming.text ?? existing.text,
    media: mergeMedia(existing.media, incoming.media),
    forward: incoming.forward ?? existing.forward,
    editedDate: incoming.editedDate ?? existing.editedDate,
  };
}

function normOf(message: SavedMessage): string {
  return indexTerms(
    [message.text, message.media, message.from].filter(Boolean).join(" "),
  );
}

function params(chatId: string, message: SavedMessage) {
  return [
    chatId,
    message.id,
    message.replyToMessageId ?? null,
    message.threadId ?? null,
    message.fromId ?? null,
    message.from,
    message.username ?? null,
    message.isBot ? 1 : 0,
    message.isFromMe ? 1 : 0,
    message.kind,
    message.text ?? null,
    message.media ?? null,
    message.forward ?? null,
    message.date,
    message.editedDate ?? null,
    normOf(message),
  ];
}

function ensureChat(chatId: string): void {
  getMemoryDb().run("INSERT OR IGNORE INTO chats (chat_id) VALUES (?)", [
    chatId,
  ]);
}

function resetPoint(chatId: string): number | undefined {
  const row = getMemoryDb()
    .query("SELECT reset_message_id AS id FROM chats WHERE chat_id = ?")
    .get(chatId) as { id: number | null } | null;
  return row?.id ?? undefined;
}

/** Точка сброса контекста: сообщения с id не больше неё не идут в транскрипт. */
export function getResetMessageId(chatId: number | string): number | undefined {
  return resetPoint(chatKey(chatId));
}

/** Запоминает название и тип чата, чтобы бот понимал, где он находится. */
export function rememberChatMeta({
  chatId,
  title,
  type,
}: {
  chatId: number | string;
  title?: string;
  type?: string;
}): void {
  getMemoryDb().run(
    `INSERT INTO chats (chat_id, title, type) VALUES (?1, ?2, ?3)
     ON CONFLICT (chat_id) DO UPDATE SET
       title = COALESCE(?2, title),
       type = COALESCE(?3, type)`,
    [chatKey(chatId), title ?? null, type ?? null],
  );
}

/**
 * Пишет сообщение в архив чата. Если сообщение с таким id уже есть,
 * обновляет его (правки, дозаписанный текст), не создавая дубль.
 * Возвращает true, если сообщение новое для архива.
 */
export function rememberMessage(
  chatId: number | string,
  message: SavedMessage,
): boolean {
  const db = getMemoryDb();
  const key = chatKey(chatId);
  const existing = getArchivedMessage(key, message.id);

  if (existing) {
    const merged = mergeMessage(existing, message);
    db.run(
      `UPDATE messages SET reply_to_message_id = ?3, thread_id = ?4,
         from_id = ?5, from_name = ?6, username = ?7, is_bot = ?8,
         is_from_me = ?9, kind = ?10, text = ?11, media = ?12, forward = ?13,
         date = ?14, edited_date = ?15, norm = ?16
       WHERE chat_id = ?1 AND id = ?2`,
      params(key, merged) as never,
    );
    seedTelegramAliases(key, merged);
    return false;
  }

  ensureChat(key);
  db.run(
    `INSERT INTO messages (chat_id, id, reply_to_message_id, thread_id,
       from_id, from_name, username, is_bot, is_from_me, kind, text, media,
       forward, date, edited_date, norm)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)`,
    params(key, message) as never,
  );
  seedTelegramAliases(key, message);
  return true;
}

/** Сообщение из архива по id, если оно там есть. */
export function getArchivedMessage(
  chatId: number | string,
  id: number,
): SavedMessage | undefined {
  const row = getMemoryDb()
    .query(
      `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE chat_id = ? AND id = ?`,
    )
    .get(chatKey(chatId), id) as MessageRow | null;
  return row ? fromRow(row) : undefined;
}

/**
 * Дописывает описание вложения к уже сохранённому сообщению. Описание
 * приходит из фоновой задачи, когда сообщение давно в архиве, поэтому
 * трогаем ровно одно поле.
 */
export function updateMessageMedia({
  chatId,
  messageId,
  media,
}: {
  chatId: number | string;
  messageId: number;
  media: string;
}): boolean {
  const message = getArchivedMessage(chatId, messageId);
  if (!message || message.media === media) {
    return false;
  }

  getMemoryDb().run(
    "UPDATE messages SET media = ?3, norm = ?4 WHERE chat_id = ?1 AND id = ?2",
    [chatKey(chatId), messageId, media, normOf({ ...message, media })],
  );
  return true;
}

/** Сбрасывает контекст, не удаляя архив: ставит точку отсечения. */
export function resetChatContext(chatId: number | string): number {
  const db = getMemoryDb();
  const key = chatKey(chatId);
  ensureChat(key);
  db.run(
    `UPDATE chats SET reset_message_id = COALESCE(
       (SELECT MAX(id) FROM messages WHERE chat_id = ?1), reset_message_id)
     WHERE chat_id = ?1`,
    [key],
  );

  const row = db
    .query(
      "SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?1 AND id <= COALESCE(?2, -1)",
    )
    .get(key, resetPoint(key) ?? null) as { n: number };
  return row.n;
}

/** Свежие сообщения по возрастанию id. По умолчанию без того, что было до /clear. */
export function getRecentMessages(
  chatId: number | string,
  limit: number,
  opts?: { includeBeforeReset?: boolean },
): SavedMessage[] {
  const key = chatKey(chatId);
  const after = opts?.includeBeforeReset ? undefined : resetPoint(key);
  const rows = getMemoryDb()
    .query(
      `SELECT ${MESSAGE_COLUMNS} FROM messages
       WHERE chat_id = ? AND id > ?
       ORDER BY id DESC LIMIT ?`,
    )
    .all(key, after ?? -1, limit) as MessageRow[];
  return rows.reverse().map(fromRow);
}

/** Цепочка реплаев от target вверх, по возрастанию id. Не заходит за /clear. */
export function getReplyChain(
  chatId: number | string,
  targetId: number,
  maxDepth: number,
): SavedMessage[] {
  const key = chatKey(chatId);
  const after = resetPoint(key) ?? -1;
  const chain: SavedMessage[] = [];
  const visited = new Set<number>();

  let currentId: number | undefined = targetId;
  while (chain.length < maxDepth && currentId != null) {
    if (visited.has(currentId) || currentId <= after) {
      break;
    }
    visited.add(currentId);

    const message = getArchivedMessage(key, currentId);
    if (!message) {
      break;
    }
    chain.push(message);
    currentId = message.replyToMessageId;
  }

  return chain.reverse();
}

/** Участники считаются по последним сообщениям, иначе большой архив тормозит каждый ответ. */
export function getParticipants(
  chatId: number | string,
  limit: number,
): ChatParticipant[] {
  const key = chatKey(chatId);
  // Голые колонки при MAX(id) берутся из последнего сообщения автора.
  const rows = getMemoryDb()
    .query(
      `SELECT from_name AS name, username, COUNT(*) AS messages, MAX(id)
       FROM (
         SELECT * FROM messages WHERE chat_id = ? AND id > ?
         ORDER BY id DESC LIMIT ?
       )
       WHERE is_from_me = 0
       GROUP BY COALESCE(CAST(from_id AS TEXT), from_name)
       ORDER BY messages DESC, MAX(id) DESC
       LIMIT ?`,
    )
    .all(key, resetPoint(key) ?? -1, PARTICIPANTS_WINDOW, limit) as Array<{
    name: string;
    username: string | null;
    messages: number;
  }>;

  return rows.map((row) => ({
    name: row.name,
    username: row.username ?? undefined,
    messages: row.messages,
  }));
}

export function countMessages(chatId: number | string): number {
  const row = getMemoryDb()
    .query("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?")
    .get(chatKey(chatId)) as { n: number };
  return row.n;
}

/** Поиск по архиву по стеммам целиком (BM25). Скрытые сообщения не отдает. */
export function searchArchive(
  chatId: number | string,
  terms: string[],
  opts: {
    afterId?: number;
    fromId?: number;
    toId?: number;
    exclude?: Set<number>;
    limit: number;
  },
): SavedMessage[] {
  const words = terms.map((term) => term.replace(/[^\p{L}\p{N}]/gu, ""));
  const query = words
    .filter(Boolean)
    .map((word) => `"${word}"`)
    .join(" OR ");
  if (!query) {
    return [];
  }

  const exclude = opts.exclude ?? new Set<number>();
  // CROSS JOIN держит FTS во внешнем цикле. Иначе SQLite идет по индексу
  // messages и спрашивает FTS на каждую строку, на большом архиве это секунды.
  const rows = getMemoryDb()
    .query(
      `SELECT ${COLUMNS.map((column) => `m.${column}`).join(", ")}
       FROM messages_fts
       CROSS JOIN messages m ON m.seq = messages_fts.rowid
       WHERE messages_fts MATCH ?1 AND m.chat_id = ?2 AND m.hidden = 0
         AND m.id > ?3 AND m.id >= ?4 AND m.id <= ?5
       ORDER BY bm25(messages_fts), m.id DESC
       LIMIT ?6`,
    )
    .all(
      query,
      chatKey(chatId),
      opts.afterId ?? -1,
      opts.fromId ?? -1,
      opts.toId ?? Number.MAX_SAFE_INTEGER,
      opts.limit + exclude.size,
    ) as MessageRow[];

  return rows
    .map(fromRow)
    .filter((message) => !exclude.has(message.id))
    .slice(0, opts.limit)
    .sort((a, b) => a.id - b.id);
}

/** Сообщения после afterId по возрастанию, без скрытых. */
export function getMessagesAfter(
  chatId: number | string,
  afterId: number,
  limit: number,
): SavedMessage[] {
  const rows = getMemoryDb()
    .query(
      `SELECT ${MESSAGE_COLUMNS} FROM messages
       WHERE chat_id = ? AND id > ? AND hidden = 0
       ORDER BY id LIMIT ?`,
    )
    .all(chatKey(chatId), afterId, limit) as MessageRow[];
  return rows.map(fromRow);
}

/** Сколько нескрытых сообщений после afterId, но считает не дальше cap. */
export function countMessagesAfter(
  chatId: number | string,
  afterId: number,
  cap: number,
): number {
  const row = getMemoryDb()
    .query(
      `SELECT COUNT(*) AS n FROM (
         SELECT 1 FROM messages WHERE chat_id = ? AND id > ? AND hidden = 0
         LIMIT ?
       )`,
    )
    .get(chatKey(chatId), afterId, cap) as { n: number };
  return row.n;
}

/** Последние сообщения автора по возрастанию, без скрытых. */
export function getAuthorMessages(
  chatId: number | string,
  fromId: number,
  limit: number,
): SavedMessage[] {
  const rows = getMemoryDb()
    .query(
      `SELECT ${MESSAGE_COLUMNS} FROM messages
       WHERE chat_id = ? AND from_id = ? AND hidden = 0
       ORDER BY id DESC LIMIT ?`,
    )
    .all(chatKey(chatId), fromId, limit) as MessageRow[];
  return rows.reverse().map(fromRow);
}

/** Те из ids, кто хоть раз писал в этот чат. */
export function knownAuthors(
  chatId: number | string,
  ids: number[],
): Set<number> {
  const query = getMemoryDb().query(
    "SELECT 1 FROM messages WHERE chat_id = ? AND from_id = ? LIMIT 1",
  );
  return new Set(
    [...new Set(ids)].filter((id) => query.get(chatKey(chatId), id)),
  );
}

/** Скрытое сообщение остаётся в архиве, но не находится поиском. */
export function hideMessages(chatId: number | string, ids: number[]): void {
  const db = getMemoryDb();
  const key = chatKey(chatId);
  db.transaction(() => {
    for (const id of ids) {
      db.run("UPDATE messages SET hidden = 1 WHERE chat_id = ? AND id = ?", [
        key,
        id,
      ]);
    }
  })();
}

export function botHasReplied(chatId: number | string): boolean {
  const row = getMemoryDb()
    .query(
      "SELECT EXISTS (SELECT 1 FROM messages WHERE chat_id = ? AND is_from_me = 1) AS found",
    )
    .get(chatKey(chatId)) as { found: number };
  return row.found === 1;
}

/** Случайные окна из нескольких подряд идущих нескрытых сообщений, без чтения всего чата. */
export function randomWindows(
  chatId: number | string,
  size: number,
  count: number,
  random: () => number = Math.random,
): SavedMessage[][] {
  const key = chatKey(chatId);
  const db = getMemoryDb();
  const total = (
    db
      .query(
        "SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND hidden = 0",
      )
      .get(key) as { n: number }
  ).n;
  const slots = Math.max(1, total - size + 1);
  const query = db.query(
    `SELECT ${MESSAGE_COLUMNS} FROM messages
     WHERE chat_id = ? AND hidden = 0
     ORDER BY id LIMIT ? OFFSET ?`,
  );

  return Array.from({ length: count }, () =>
    (query.all(key, size, Math.floor(random() * slots)) as MessageRow[]).map(
      fromRow,
    ),
  );
}
