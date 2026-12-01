import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { writeJsonFile } from "./json-file";
import { isEnrichedMediaLabel, type SavedMessage } from "./session";

export type ChatMemoryFact = {
  id: string;
  text: string;
  createdAt: string;
  updatedAt: string;
};

export type ChatMemory = {
  /** Заголовок чата на момент последнего сообщения. */
  title?: string;
  /** private | group | supergroup | channel. */
  type?: string;
  /** Долгосрочные факты, которые бот решил запомнить. */
  facts: ChatMemoryFact[];
  /** Полный архив сообщений чата. Сюда пишется вообще всё, что видит бот. */
  messages: SavedMessage[];
  /**
   * Точка сброса контекста (/clear). Сообщения с id <= этого значения
   * не попадают в транскрипт, но остаются в архиве.
   */
  contextResetMessageId?: number;
};

type MemoryFile = {
  chats: Record<string, ChatMemory>;
};

const memoryPath = () =>
  process.env.CHAT_MEMORY_FILE ?? "data/chat-memory.json";

/** Сколько сообщений на чат держим в архиве. */
const MAX_STORED_MESSAGES = 5000;
/** Сколько фактов на чат держим в архиве. */
const MAX_STORED_FACTS = 200;
/** Задержка перед записью на диск, чтобы не переписывать файл на каждое сообщение. */
const FLUSH_DELAY_MS = 500;

let writeQueue: Promise<unknown> = Promise.resolve();

function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(task, task);
  writeQueue = next.catch(() => undefined);
  return next;
}

let cache: MemoryFile | null = null;
let loading: Promise<MemoryFile> | null = null;
let dirty = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function emptyChatMemory(): ChatMemory {
  return { facts: [], messages: [] };
}

/**
 * Старый формат файла: chats[chatId] был массивом фактов.
 * Новый: объект с фактами, архивом сообщений и метой.
 */
function normalizeChatMemory(value: unknown): ChatMemory {
  if (Array.isArray(value)) {
    return { facts: value as ChatMemoryFact[], messages: [] };
  }

  if (value == null || typeof value !== "object") {
    return emptyChatMemory();
  }

  const chat = value as Partial<ChatMemory>;
  return {
    title: chat.title,
    type: chat.type,
    facts: Array.isArray(chat.facts) ? chat.facts : [],
    messages: Array.isArray(chat.messages) ? chat.messages : [],
    contextResetMessageId: chat.contextResetMessageId,
  };
}

async function readMemoryFile(): Promise<MemoryFile> {
  try {
    const raw = await readFile(memoryPath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<MemoryFile>;
    const chats: Record<string, ChatMemory> = {};
    for (const [key, value] of Object.entries(parsed.chats ?? {})) {
      chats[key] = normalizeChatMemory(value);
    }
    return { chats };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { chats: {} };
    }
    throw error;
  }
}

async function loadMemory(): Promise<MemoryFile> {
  if (cache) {
    return cache;
  }
  if (!loading) {
    loading = readMemoryFile()
      .then((memory) => {
        cache = memory;
        return memory;
      })
      .finally(() => {
        loading = null;
      });
  }
  return loading;
}

async function writeMemoryFile(memory: MemoryFile): Promise<void> {
  await writeJsonFile(memoryPath(), memory);
}

function scheduleFlush(): void {
  dirty = true;
  if (flushTimer) {
    return;
  }
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushMemory();
  }, FLUSH_DELAY_MS);
}

/** Немедленно сбрасывает память на диск (используется при остановке бота). */
export async function flushMemory(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!dirty || !cache) {
    return;
  }

  const memory = cache;
  dirty = false;
  await enqueueWrite(async () => {
    try {
      await writeMemoryFile(memory);
    } catch (error) {
      dirty = true;
      console.error("[memory] не удалось записать память:", error);
    }
  });
}

function chatKey(chatId: number | string): string {
  return String(chatId);
}

async function getOrCreateChat(chatId: number | string): Promise<ChatMemory> {
  const memory = await loadMemory();
  const key = chatKey(chatId);
  const existing = memory.chats[key];
  if (existing) {
    return existing;
  }

  const created = emptyChatMemory();
  memory.chats[key] = created;
  return created;
}

export async function getChatMemory(
  chatId: number | string,
): Promise<ChatMemory> {
  const memory = await loadMemory();
  return memory.chats[chatKey(chatId)] ?? emptyChatMemory();
}

/** Запоминает название и тип чата, чтобы бот понимал, где он находится. */
export async function rememberChatMeta({
  chatId,
  title,
  type,
}: {
  chatId: number | string;
  title?: string;
  type?: string;
}): Promise<void> {
  const chat = await getOrCreateChat(chatId);
  if (chat.title === title && chat.type === type) {
    return;
  }

  chat.title = title ?? chat.title;
  chat.type = type ?? chat.type;
  scheduleFlush();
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

/**
 * Пишет сообщение в архив чата. Если сообщение с таким id уже есть —
 * обновляет его (правки, дозаписанный текст), не создавая дубль.
 * Возвращает true, если сообщение новое для архива.
 */
export async function rememberMessage(
  chatId: number | string,
  message: SavedMessage,
): Promise<boolean> {
  const chat = await getOrCreateChat(chatId);
  const existingIdx = chat.messages.findIndex((m) => m.id === message.id);

  if (existingIdx !== -1) {
    const existing = chat.messages[existingIdx]!;
    chat.messages[existingIdx] = mergeMessage(existing, message);
    scheduleFlush();
    return false;
  }

  const lastMessage = chat.messages[chat.messages.length - 1];
  chat.messages.push(message);

  // Сообщения почти всегда приходят по возрастанию id, но reply_to_message
  // может быть старым — тогда восстанавливаем порядок.
  if (lastMessage && lastMessage.id > message.id) {
    chat.messages.sort((a, b) => a.id - b.id);
  }

  if (chat.messages.length > MAX_STORED_MESSAGES) {
    chat.messages.splice(0, chat.messages.length - MAX_STORED_MESSAGES);
  }

  scheduleFlush();
  return true;
}

/** Сообщение из архива по id, если оно там есть. */
export async function getArchivedMessage(
  chatId: number | string,
  messageId: number,
): Promise<SavedMessage | undefined> {
  const chat = await getChatMemory(chatId);
  return chat.messages.find((message) => message.id === messageId);
}

/**
 * Дописывает описание вложения к уже сохранённому сообщению. Описание
 * приходит из фоновой задачи, когда сообщение давно в архиве, поэтому
 * трогаем ровно одно поле.
 */
export async function updateMessageMedia({
  chatId,
  messageId,
  media,
}: {
  chatId: number | string;
  messageId: number;
  media: string;
}): Promise<boolean> {
  const chat = await getOrCreateChat(chatId);
  const message = chat.messages.find((item) => item.id === messageId);
  if (!message || message.media === media) {
    return false;
  }

  message.media = media;
  scheduleFlush();
  return true;
}

/**
 * Возвращает архив чата. По умолчанию отрезает всё, что было до /clear.
 */
export async function getChatHistory(
  chatId: number | string,
  opts?: { includeBeforeReset?: boolean },
): Promise<SavedMessage[]> {
  const chat = await getChatMemory(chatId);
  const resetId = chat.contextResetMessageId;

  if (opts?.includeBeforeReset || resetId == null) {
    return chat.messages;
  }

  return chat.messages.filter((message) => message.id > resetId);
}

/** Сбрасывает контекст, не удаляя архив: ставит точку отсечения. */
export async function resetChatContext(
  chatId: number | string,
): Promise<number> {
  const chat = await getOrCreateChat(chatId);
  const lastMessage = chat.messages[chat.messages.length - 1];
  chat.contextResetMessageId = lastMessage?.id ?? chat.contextResetMessageId;
  scheduleFlush();
  return chat.messages.filter(
    (message) =>
      chat.contextResetMessageId == null ||
      message.id <= chat.contextResetMessageId,
  ).length;
}

export async function getChatMemoryFacts(
  chatId: number | string,
): Promise<ChatMemoryFact[]> {
  const chat = await getChatMemory(chatId);
  return chat.facts;
}

export async function addChatMemoryFact({
  chatId,
  text,
}: {
  chatId: number | string;
  text: string;
}): Promise<ChatMemoryFact> {
  const normalizedText = text.trim();
  if (!normalizedText) {
    throw new Error("Memory fact text is empty");
  }

  const chat = await getOrCreateChat(chatId);
  const now = new Date().toISOString();
  const existing = chat.facts.find(
    (fact) => fact.text.toLowerCase() === normalizedText.toLowerCase(),
  );

  if (existing) {
    existing.updatedAt = now;
    scheduleFlush();
    return existing;
  }

  const fact: ChatMemoryFact = {
    id: randomUUID(),
    text: normalizedText,
    createdAt: now,
    updatedAt: now,
  };

  chat.facts.push(fact);
  if (chat.facts.length > MAX_STORED_FACTS) {
    chat.facts.splice(0, chat.facts.length - MAX_STORED_FACTS);
  }
  scheduleFlush();
  return fact;
}

/** Забывает факты чата. Архив сообщений при этом остаётся. */
export async function clearChatMemory(chatId: number | string): Promise<void> {
  const chat = await getOrCreateChat(chatId);
  chat.facts = [];
  scheduleFlush();
}

export async function removeChatMemoryFact({
  chatId,
  factId,
}: {
  chatId: number | string;
  factId: string;
}): Promise<boolean> {
  const chat = await getOrCreateChat(chatId);
  const next = chat.facts.filter((fact) => fact.id !== factId);
  if (next.length === chat.facts.length) {
    return false;
  }

  chat.facts = next;
  scheduleFlush();
  return true;
}
