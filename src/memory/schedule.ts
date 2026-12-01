import { getConfig } from "../config";
import { botHasReplied, countMessagesAfter, getMessagesAfter } from "./archive";
import { getMemoryDb } from "./db";
import { refreshRareCards, sleepChat, type SleepDeps } from "./sleep";
import { lastSleep } from "./store";
import { embedMissing } from "./vectors";

const NEW_MESSAGES = 30;
const QUIET_DAYS = 7;
const LOCK_HOURS = 6;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Пока идет импорт истории, ночной сон этот чат не трогает. */
export function lockChat(chatId: number | string): void {
  getMemoryDb().run(
    `INSERT INTO chats (chat_id, import_lock_at) VALUES (?1, ?2)
     ON CONFLICT (chat_id) DO UPDATE SET import_lock_at = ?2`,
    [String(chatId), new Date().toISOString()],
  );
}

export function unlockChat(chatId: number | string): void {
  getMemoryDb().run(
    "UPDATE chats SET import_lock_at = NULL WHERE chat_id = ?",
    [String(chatId)],
  );
}

/** Блокировка старше LOCK_HOURS считается брошенной упавшим импортом. */
export function isLocked(chatId: number | string, now: Date): boolean {
  const row = getMemoryDb()
    .query("SELECT import_lock_at AS at FROM chats WHERE chat_id = ?")
    .get(String(chatId)) as { at: string | null } | null;
  return (
    row?.at != null && now.getTime() - Date.parse(row.at) < LOCK_HOURS * HOUR_MS
  );
}

/**
 * Спят чаты, где бот отвечал, когда набралось NEW_MESSAGES новых сообщений
 * или прошла неделя и есть хоть что-то новое. Если сна еще не было, неделя
 * считается от первого нового сообщения.
 */
export function shouldSleep(chatId: number | string, now: Date): boolean {
  if (!botHasReplied(chatId) || isLocked(chatId, now)) {
    return false;
  }
  const last = lastSleep(chatId);
  const after = last?.toMessageId ?? -1;
  const fresh = countMessagesAfter(chatId, after, NEW_MESSAGES);
  if (fresh >= NEW_MESSAGES) {
    return true;
  }
  if (fresh === 0) {
    return false;
  }
  const since = last
    ? Date.parse(last.finishedAt)
    : getMessagesAfter(chatId, after, 1)[0]!.date * 1000;
  return now.getTime() - since >= QUIET_DAYS * DAY_MS;
}

export function nextSleepAt(
  now: Date,
  sleepHour: number,
  tzOffsetHours: number,
): Date {
  const offset = tzOffsetHours * HOUR_MS;
  const local = new Date(now.getTime() + offset);
  const today =
    Date.UTC(
      local.getUTCFullYear(),
      local.getUTCMonth(),
      local.getUTCDate(),
      sleepHour,
    ) - offset;
  return new Date(today > now.getTime() ? today : today + DAY_MS);
}

export function needsCatchUp(now: Date, lastRun: Date | undefined): boolean {
  return !lastRun || now.getTime() - lastRun.getTime() > DAY_MS;
}

function lastNight(): Date | undefined {
  const row = getMemoryDb()
    .query("SELECT value FROM meta WHERE key = 'last_night'")
    .get() as { value: string } | null;
  return row ? new Date(row.value) : undefined;
}

export async function runNight(now: Date, deps: SleepDeps = {}): Promise<void> {
  const local = new Date(
    now.getTime() + getConfig().timezoneOffsetHours * HOUR_MS,
  );
  const sunday = local.getUTCDay() === 0;
  const chats = getMemoryDb()
    .query("SELECT chat_id AS id, type FROM chats ORDER BY chat_id")
    .all() as { id: string; type: string | null }[];
  const nightDeps = { ...deps, now: () => now };

  for (const chat of chats) {
    if (deps.signal?.aborted) {
      break;
    }
    const outcome = await sleepChat(chat.id, nightDeps);
    const group = chat.type === "group" || chat.type === "supergroup";
    if (outcome.status === "done" && sunday && group) {
      await refreshRareCards(chat.id, nightDeps);
    }
    // после смены модели эмбеддингов или упавших эмбеддингов векторы догоняются тут
    await embedMissing(chat.id, deps.embed);
  }
  // прерванная ночь не считается: после перезапуска ее догонят
  if (deps.signal?.aborted) {
    return;
  }

  getMemoryDb().run(
    `INSERT INTO meta (key, value) VALUES ('last_night', ?1)
     ON CONFLICT (key) DO UPDATE SET value = ?1`,
    [now.toISOString()],
  );
}

/** Сон раз в сутки в memory.sleep_hour; проспанную ночь догоняет при старте. */
export function startSleepScheduler(deps: SleepDeps = {}): () => void {
  const controller = new AbortController();
  const nightDeps = { ...deps, signal: controller.signal };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;

  const run = async () => {
    if (running) {
      return;
    }
    running = true;
    try {
      await runNight(new Date(), nightDeps);
    } catch (error) {
      console.error(
        "[memory] ночной прогон упал:",
        error instanceof Error ? error.message : error,
      );
    } finally {
      running = false;
    }
  };

  const schedule = () => {
    if (controller.signal.aborted) {
      return;
    }
    const now = new Date();
    const { memory, timezoneOffsetHours } = getConfig();
    const at = nextSleepAt(now, memory.sleepHour, timezoneOffsetHours);
    timer = setTimeout(() => {
      void run().then(schedule);
    }, at.getTime() - now.getTime());
  };

  if (needsCatchUp(new Date(), lastNight())) {
    void run();
  }
  schedule();

  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}
