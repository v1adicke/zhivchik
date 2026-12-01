import { readFile } from "node:fs/promises";
import type { Sticker } from "@grammyjs/types";
import { writeJsonFile } from "../json-file";
import { countMatchingTokens, tokenize } from "../text-search";
import { getConfig } from "../config";
import type { SeedSticker } from "../config/types";

export type StickerKind = "static" | "animated" | "video";
export type StickerStatus = "pending" | "ready" | "failed";

export type StickerEntry = {
  /** Читаемый слаг — по нему модель выбирает стикер. */
  id: string;
  /** Чем отправляем. Привязан к токену бота. */
  fileId: string;
  /**
   * Статичная превьюшка. Для анимированных и видео-стикеров именно её
   * скармливаем vision-модели — .tgs и .webm она не читает.
   */
  thumbnailFileId?: string;
  /** По чему дедуплицируем. Стабилен между ботами. */
  fileUniqueId?: string;
  emoji?: string;
  setName?: string;
  kind: StickerKind;
  /** Описание от LLM. null, пока не описан. */
  description: string | null;
  status: StickerStatus;
  seenCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  source: "seed" | "learned";
};

type StickerFile = {
  stickers: Record<string, StickerEntry>;
};

const stickersPath = process.env.STICKERS_FILE ?? "data/stickers.json";

/** Сколько стикеров держим в библиотеке. Файл лежит в volume и иначе рос бы вечно. */
const MAX_STORED_STICKERS = 500;
/** Задержка перед записью на диск, чтобы не переписывать файл на каждый стикер. */
const FLUSH_DELAY_MS = 500;

let writeQueue: Promise<unknown> = Promise.resolve();

function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(task, task);
  writeQueue = next.catch(() => undefined);
  return next;
}

let cache: StickerFile | null = null;
let loading: Promise<StickerFile> | null = null;
let dirty = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function nowIso(): string {
  return new Date().toISOString();
}

/** Подмешивает сид-стикеры, если записи с таким id ещё нет. */
export function applySeed(
  stickers: Record<string, StickerEntry>,
  seeds: SeedSticker[],
): boolean {
  let added = false;

  for (const seed of seeds) {
    if (stickers[seed.id]) {
      continue;
    }

    const timestamp = nowIso();
    stickers[seed.id] = {
      ...seed,
      seenCount: 0,
      firstSeenAt: timestamp,
      lastSeenAt: timestamp,
    };
    added = true;
  }

  return added;
}

async function readStickerFile(): Promise<StickerFile> {
  let stickers: Record<string, StickerEntry> = {};

  try {
    const raw = await readFile(stickersPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<StickerFile>;
    if (parsed.stickers && typeof parsed.stickers === "object") {
      stickers = parsed.stickers;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  if (applySeed(stickers, getConfig().stickers)) {
    dirty = true;
  }

  return { stickers };
}

async function loadLibrary(): Promise<StickerFile> {
  if (cache) {
    return cache;
  }
  if (!loading) {
    loading = readStickerFile()
      .then((library) => {
        cache = library;
        if (dirty) {
          scheduleFlush();
        }
        return library;
      })
      .finally(() => {
        loading = null;
      });
  }
  return loading;
}

async function writeStickerFile(library: StickerFile): Promise<void> {
  await writeJsonFile(stickersPath, library);
}

function scheduleFlush(): void {
  dirty = true;
  if (flushTimer) {
    return;
  }
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushStickers();
  }, FLUSH_DELAY_MS);
}

/** Немедленно сбрасывает библиотеку на диск (используется при остановке бота). */
export async function flushStickers(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!dirty || !cache) {
    return;
  }

  const library = cache;
  dirty = false;
  await enqueueWrite(async () => {
    try {
      await writeStickerFile(library);
    } catch (error) {
      dirty = true;
      console.error("[stickers] не удалось записать библиотеку:", error);
    }
  });
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function uniqueStickerId(base: string, taken: Set<string>): string {
  const root = slugify(base) || "sticker";
  if (!taken.has(root)) {
    return root;
  }

  for (let index = 2; ; index++) {
    const candidate = `${root}-${index}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
}

export function stickerKind(sticker: Sticker): StickerKind {
  if (sticker.is_video) {
    return "video";
  }
  if (sticker.is_animated) {
    return "animated";
  }
  return "static";
}

function findExisting(
  stickers: Record<string, StickerEntry>,
  sticker: Sticker,
): StickerEntry | undefined {
  for (const entry of Object.values(stickers)) {
    if (
      entry.fileUniqueId != null &&
      entry.fileUniqueId === sticker.file_unique_id
    ) {
      return entry;
    }
  }

  return Object.values(stickers).find(
    (entry) => entry.fileId === sticker.file_id,
  );
}

/** Вытесняет самые редкие стикеры. Сид не трогаем — он курирован руками. */
function evictOverflow(stickers: Record<string, StickerEntry>): void {
  const entries = Object.values(stickers);
  if (entries.length <= MAX_STORED_STICKERS) {
    return;
  }

  const evictable = entries
    .filter((entry) => entry.source !== "seed")
    .sort(
      (a, b) =>
        a.seenCount - b.seenCount || a.lastSeenAt.localeCompare(b.lastSeenAt),
    );

  let overflow = entries.length - MAX_STORED_STICKERS;
  for (const entry of evictable) {
    if (overflow <= 0) {
      break;
    }
    delete stickers[entry.id];
    overflow--;
  }
}

/**
 * Пишет стикер в библиотеку. Уже известный — освежает fileId и, если
 * countSeen, засчитывает показ. Возвращает isNew, чтобы вызывающий решил,
 * нужно ли запускать генерацию описания.
 */
export async function rememberSticker(
  sticker: Sticker,
  { countSeen }: { countSeen: boolean },
): Promise<{ entry: StickerEntry; isNew: boolean }> {
  const library = await loadLibrary();
  const timestamp = nowIso();
  const existing = findExisting(library.stickers, sticker);

  if (existing) {
    if (countSeen) {
      existing.seenCount++;
      existing.lastSeenAt = timestamp;
    }
    existing.fileId = sticker.file_id;
    existing.thumbnailFileId ??= sticker.thumbnail?.file_id;
    existing.fileUniqueId ??= sticker.file_unique_id;
    existing.emoji ??= sticker.emoji;
    existing.setName ??= sticker.set_name;
    scheduleFlush();
    return { entry: existing, isNew: false };
  }

  const taken = new Set(Object.keys(library.stickers));
  const entry: StickerEntry = {
    id: uniqueStickerId(sticker.set_name ?? "sticker", taken),
    fileId: sticker.file_id,
    thumbnailFileId: sticker.thumbnail?.file_id,
    fileUniqueId: sticker.file_unique_id,
    emoji: sticker.emoji,
    setName: sticker.set_name,
    kind: stickerKind(sticker),
    description: null,
    status: "pending",
    // Реплай на стикер показом не считается — на обоих путях одинаково.
    seenCount: countSeen ? 1 : 0,
    firstSeenAt: timestamp,
    lastSeenAt: timestamp,
    source: "learned",
  };

  library.stickers[entry.id] = entry;
  evictOverflow(library.stickers);
  scheduleFlush();

  return { entry, isNew: true };
}

export async function getStickerById(
  id: string,
): Promise<StickerEntry | undefined> {
  const library = await loadLibrary();
  return library.stickers[id];
}

export async function setStickerDescription({
  id,
  description,
  status,
}: {
  id: string;
  description: string | null;
  status: StickerStatus;
}): Promise<void> {
  const library = await loadLibrary();
  const entry = library.stickers[id];
  if (!entry) {
    return;
  }

  entry.description = description;
  entry.status = status;
  scheduleFlush();
}

function stickerHaystack(entry: StickerEntry): string {
  return [entry.description, entry.emoji, entry.setName, entry.id]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

/** Стикер годится к показу, только когда у него есть готовое описание. */
function isUsable(entry: StickerEntry): boolean {
  return entry.status === "ready" && Boolean(entry.description);
}

/**
 * Все стикеры, годные к показу, самые ходовые первыми. Порядок важен:
 * когда отбирать не по чему, в промпт идёт начало этого списка.
 */
export async function getUsableStickers(): Promise<StickerEntry[]> {
  const library = await loadLibrary();
  return Object.values(library.stickers)
    .filter(isUsable)
    .sort((a, b) => b.seenCount - a.seenCount);
}

/**
 * Сколько стикеров вообще годится к показу. По этому числу видно, влезла
 * ли библиотека в список кандидатов целиком.
 */
export async function countUsableStickers(): Promise<number> {
  return (await getUsableStickers()).length;
}

/**
 * Стикеры, которые показываем модели на выбор.
 *
 * Пока библиотека влезает в промпт — отдаём её целиком: решает, уместен ли
 * стикер и какой именно, только модель. Отбор по словам включается лишь
 * когда стикеров стало больше лимита, и это ограничитель размера промпта,
 * а не подсказка «вот этот подходит».
 */
export async function pickStickerCandidates({
  query,
  limit,
}: {
  query: string;
  limit: number;
}): Promise<StickerEntry[]> {
  const library = await loadLibrary();
  const usable = Object.values(library.stickers).filter(isUsable);

  const byPopularity = (a: StickerEntry, b: StickerEntry) =>
    b.seenCount - a.seenCount;

  if (usable.length <= limit) {
    return usable.sort(byPopularity);
  }

  const tokens = tokenize(query);
  const scored = tokens.length
    ? usable
        .map((entry) => ({
          entry,
          score: countMatchingTokens(stickerHaystack(entry), tokens),
        }))
        .filter((item) => item.score > 0)
        .sort(
          (a, b) => b.score - a.score || b.entry.seenCount - a.entry.seenCount,
        )
        .map((item) => item.entry)
    : [];

  const picked = scored.slice(0, limit);
  if (picked.length >= limit) {
    return picked;
  }

  const chosen = new Set(picked.map((entry) => entry.id));
  const popular = usable
    .filter((entry) => !chosen.has(entry.id))
    .sort(byPopularity);

  return [...picked, ...popular.slice(0, limit - picked.length)];
}

/**
 * Поиск по библиотеке — этим тулом пользуется сама модель, когда решила,
 * что стикер уместен, и хочет посмотреть, есть ли подходящий.
 */
export async function searchStickers({
  query,
  limit,
}: {
  query: string;
  limit: number;
}): Promise<StickerEntry[]> {
  const library = await loadLibrary();
  const usable = Object.values(library.stickers).filter(isUsable);

  const tokens = tokenize(query);
  if (tokens.length === 0) {
    return usable.sort((a, b) => b.seenCount - a.seenCount).slice(0, limit);
  }

  return usable
    .map((entry) => ({
      entry,
      score: countMatchingTokens(stickerHaystack(entry), tokens),
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || b.entry.seenCount - a.entry.seenCount)
    .slice(0, limit)
    .map((item) => item.entry);
}

/** Находит стикер в библиотеке по данным из Telegram. Нужно для /check. */
export async function findStickerByFile({
  fileUniqueId,
  fileId,
}: {
  fileUniqueId?: string;
  fileId?: string;
}): Promise<StickerEntry | undefined> {
  const library = await loadLibrary();
  const entries = Object.values(library.stickers);

  return (
    (fileUniqueId != null
      ? entries.find((entry) => entry.fileUniqueId === fileUniqueId)
      : undefined) ??
    (fileId != null
      ? entries.find((entry) => entry.fileId === fileId)
      : undefined)
  );
}

/**
 * Стикеры без готового описания — и не описанные, и упавшие.
 * Упавшие включены намеренно: сбой vision-модели или отсутствующий ключ
 * иначе выкинули бы стикер из библиотеки навсегда.
 */
export async function getStickersAwaitingDescription(): Promise<
  StickerEntry[]
> {
  const library = await loadLibrary();
  return Object.values(library.stickers).filter(
    (entry) => entry.status !== "ready",
  );
}
