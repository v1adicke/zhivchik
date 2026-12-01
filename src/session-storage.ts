import { readFile, rename } from "node:fs/promises";
import type { StorageAdapter } from "grammy";
import { writeJsonFile } from "./json-file";
import type { SessionData } from "./session";

type Sessions = Record<string, SessionData>;

const sessionsPath = () => process.env.SESSIONS_FILE ?? "data/sessions.json";

let loading: Promise<Sessions> | null = null;

async function readSessions(): Promise<Sessions> {
  let raw: string;
  try {
    raw = await readFile(sessionsPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("sessions.json is not an object");
    }
    return parsed as Sessions;
  } catch (error) {
    // битый файл откладываем, а не затираем первой же записью
    const backupPath = `${sessionsPath()}.${Date.now()}.broken`;
    console.error(
      `[session] sessions.json не разобрался, отложил в ${backupPath}:`,
      error,
    );
    await rename(sessionsPath(), backupPath).catch((renameError: unknown) => {
      console.error("[session] отложить не вышло:", renameError);
    });
    return {};
  }
}

function loadSessions(): Promise<Sessions> {
  // ошибку чтения не кэшируем, иначе пустой кэш потом перезапишет файл
  loading ??= readSessions().catch((error: unknown) => {
    loading = null;
    throw error;
  });
  return loading;
}

function setSession(
  sessions: Sessions,
  key: string,
  value: SessionData | undefined,
): void {
  if (value === undefined) {
    delete sessions[key];
  } else {
    sessions[key] = value;
  }
}

async function saveSession(
  key: string,
  value: SessionData | undefined,
): Promise<void> {
  const sessions = await loadSessions();
  const previous = sessions[key];
  // grammY пишет сессию после каждого апдейта, а меняется она редко
  if (JSON.stringify(previous) === JSON.stringify(value)) {
    return;
  }

  setSession(sessions, key, value);
  try {
    await writeJsonFile(sessionsPath(), sessions);
  } catch (error) {
    setSession(sessions, key, previous);
    throw error;
  }
}

export const fileSessionStorage: StorageAdapter<SessionData> = {
  // копия, иначе grammY правит кэш на месте и write не видит изменений
  read: async (key) => structuredClone((await loadSessions())[key]),
  write: (key, value) => saveSession(key, value),
  delete: (key) => saveSession(key, undefined),
};
