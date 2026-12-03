import type { SavedMessage } from "../session";
import { indexTerms, normalizeText } from "../text-search";
import { getMemoryDb } from "./db";
import { unknownName } from "./import/names";

const TRIGRAM_MIN_LETTERS = 4;
const TRIGRAM_MIN_SIMILARITY = 0.5;
const TRIGRAM_MIN_ALIAS_LETTERS = 4;

type AliasKind = "name" | "part" | "username" | "nick";
type AliasRow = { person_id: number; norm: string };

/** Растет при каждой правке имен в этом процессе: по нему живет кэш форм имен. */
export const aliasesVersion = { value: 0 };

export function aliasesChanged(): void {
  aliasesVersion.value++;
}

export function addAlias(
  chatId: string,
  personId: number,
  alias: string,
  opts: { kind: AliasKind; origin: "telegram" | "sleep"; createdBy?: number },
): void {
  const norm = normalizeText(alias.replace(/^@/, "").trim());
  if (!norm) {
    return;
  }
  const { changes } = getMemoryDb().run(
    `INSERT OR IGNORE INTO aliases
       (chat_id, person_id, alias, norm, kind, origin, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      chatId,
      personId,
      alias.trim(),
      norm,
      opts.kind,
      opts.origin,
      opts.createdBy ?? null,
    ],
  );
  if (changes) {
    aliasesChanged();
  }
}

/** Имя и @username автора становятся прозвищами, чтобы по ним находить человека. */
export function seedTelegramAliases(
  chatId: number | string,
  message: SavedMessage,
): void {
  if (message.isFromMe || message.fromId === undefined) {
    return;
  }

  const key = String(chatId);
  const opts = { origin: "telegram" as const };
  const name = message.from.trim();
  if (name === unknownName(message.fromId)) {
    return;
  }
  addAlias(key, message.fromId, name, { ...opts, kind: "name" });

  const parts = name.split(/\s+/);
  if (parts.length > 1) {
    for (const part of parts) {
      if (part.length >= 3) {
        addAlias(key, message.fromId, part, { ...opts, kind: "part" });
      }
    }
  }
  if (message.username) {
    addAlias(key, message.fromId, message.username, {
      ...opts,
      kind: "username",
    });
  }
}

function trigrams(word: string): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i + 3 <= word.length; i++) {
    set.add(word.slice(i, i + 3));
  }
  return set;
}

function similarity(a: string, b: string): number {
  const left = trigrams(a);
  const right = trigrams(b);
  let shared = 0;
  for (const gram of left) {
    if (right.has(gram)) {
      shared++;
    }
  }
  return (2 * shared) / (left.size + right.size || 1);
}

/**
 * Люди, чьи прозвища, ники или @username встречаются в тексте. Сначала
 * точное совпадение по стеммам, затем триграммный индекс для опечаток и
 * обрывков слов.
 */
export function resolvePeople(chatId: number | string, text: string): number[] {
  const db = getMemoryDb();
  const key = String(chatId);
  const found = new Set<number>();
  const exactStems = new Set<string>();

  const stems = new Set(indexTerms(text).split(" "));
  const rows = db
    .query("SELECT person_id, norm FROM aliases WHERE chat_id = ?")
    .all(key) as AliasRow[];
  for (const row of rows) {
    const aliasStems = indexTerms(row.norm).split(" ").filter(Boolean);
    if (aliasStems.length && aliasStems.every((stem) => stems.has(stem))) {
      found.add(row.person_id);
      aliasStems.forEach((stem) => exactStems.add(stem));
    }
  }

  const fragments = new Set(
    (normalizeText(text).match(/\p{L}+/gu) ?? []).filter(
      (word) =>
        word.length >= TRIGRAM_MIN_LETTERS && !exactStems.has(indexTerms(word)),
    ),
  );
  for (const fragment of fragments) {
    const query = [...trigrams(fragment)]
      .map((gram) => `"${gram}"`)
      .join(" OR ");
    const candidates = db
      .query(
        `SELECT a.person_id, a.norm FROM aliases_fts
         JOIN aliases a ON a.id = aliases_fts.rowid
         WHERE aliases_fts MATCH ?1 AND a.chat_id = ?2`,
      )
      .all(query, key) as AliasRow[];
    for (const row of candidates) {
      // Общее начало отсекает рифмы вроде «меня»/«женя»: опечатка в конце
      // или обрывок слова его сохраняют.
      if (
        row.norm.length >= TRIGRAM_MIN_ALIAS_LETTERS &&
        row.norm.slice(0, 3) === fragment.slice(0, 3) &&
        similarity(fragment, row.norm) >= TRIGRAM_MIN_SIMILARITY
      ) {
        found.add(row.person_id);
      }
    }
  }

  return [...found];
}

export function personName(chatId: number | string, personId: number): string {
  const row = getMemoryDb()
    .query(
      `SELECT alias FROM aliases
       WHERE chat_id = ? AND person_id = ? AND kind = 'name'
       ORDER BY id DESC LIMIT 1`,
    )
    .get(String(chatId), personId) as { alias: string } | null;
  return row?.alias ?? String(personId);
}

/** Все имена и прозвища чата; telegram значит, что имя пришло из профиля. */
export function chatAliases(
  chatId: number | string,
): { personId: number; alias: string; telegram: boolean }[] {
  const rows = getMemoryDb()
    .query(
      "SELECT person_id, alias, kind, origin FROM aliases WHERE chat_id = ?",
    )
    .all(String(chatId)) as {
    person_id: number;
    alias: string;
    kind: string;
    origin: string;
  }[];
  return rows.map((row) => ({
    personId: row.person_id,
    alias: row.alias,
    telegram: row.origin === "telegram" && row.kind !== "username",
  }));
}

/** Все известные имена и прозвища человека, чтобы искать его по любому из них. */
export function personAliases(
  chatId: number | string,
  personId: number,
): string[] {
  const rows = getMemoryDb()
    .query("SELECT alias FROM aliases WHERE chat_id = ? AND person_id = ?")
    .all(String(chatId), personId) as { alias: string }[];
  return rows.map((row) => row.alias);
}
