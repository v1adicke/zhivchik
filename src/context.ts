import { formatTranscriptLine } from "./ai/prompts";
import { getChatMemory } from "./memory";
import { buildReplyChain, type SavedMessage } from "./session";
import { countMatchingTokens, tokenize } from "./text-search";
import {
  PARTICIPANTS_LIMIT,
  RECALL_LIMIT,
  RECENT_TRANSCRIPT_LIMIT,
  REPLY_CHAIN_DEPTH,
  TRANSCRIPT_CHAR_BUDGET,
} from "./types";

export type ChatParticipant = {
  name: string;
  username?: string;
  messages: number;
};

export type ChatContext = {
  /** Сообщения, которые уйдут в транскрипт (свежие + цепочка реплаев). */
  transcript: SavedMessage[];
  /** Сообщение, на которое нужно ответить. */
  target?: SavedMessage;
  /** Старые сообщения из архива, релевантные текущему вопросу. */
  recalled: SavedMessage[];
  /** Кто вообще есть в этом чате. */
  participants: ChatParticipant[];
  /** Долгосрочные факты. */
  facts: string[];
  /** Сколько всего сообщений в архиве чата. */
  totalMessages: number;
};

function messageHaystack(message: SavedMessage): string {
  return [message.text, message.media, message.from]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

/**
 * Простой поиск по архиву: сколько уникальных слов запроса встретилось
 * в сообщении. Нужен, чтобы вытащить старый контекст, который уже
 * не попадает в окно свежих сообщений.
 */
function recallFromHistory({
  history,
  query,
  exclude,
  limit,
}: {
  history: SavedMessage[];
  query: string;
  exclude: Set<number>;
  limit: number;
}): SavedMessage[] {
  const tokens = tokenize(query);
  if (tokens.length === 0) {
    return [];
  }

  const minScore = tokens.length >= 4 ? 2 : 1;
  const scored: Array<{ message: SavedMessage; score: number }> = [];

  for (const message of history) {
    if (exclude.has(message.id)) {
      continue;
    }

    const haystack = messageHaystack(message);
    if (!haystack) {
      continue;
    }

    const score = countMatchingTokens(haystack, tokens);
    if (score >= minScore) {
      scored.push({ message, score });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score || b.message.id - a.message.id)
    .slice(0, limit)
    .map((item) => item.message)
    .sort((a, b) => a.id - b.id);
}

function collectParticipants(history: SavedMessage[]): ChatParticipant[] {
  const byAuthor = new Map<string, ChatParticipant>();

  for (const message of history) {
    if (message.isFromMe) {
      continue;
    }

    const key = message.fromId != null ? String(message.fromId) : message.from;
    const existing = byAuthor.get(key);
    if (existing) {
      existing.messages++;
      existing.name = message.from;
      existing.username = message.username ?? existing.username;
      continue;
    }

    byAuthor.set(key, {
      name: message.from,
      username: message.username,
      messages: 1,
    });
  }

  return [...byAuthor.values()]
    .sort((a, b) => b.messages - a.messages)
    .slice(0, PARTICIPANTS_LIMIT);
}

/**
 * Ужимает транскрипт под лимит символов. Цепочка реплаев и target
 * не выбрасываются никогда — режем только самые старые «фоновые» сообщения.
 */
function applyCharBudget(
  transcript: SavedMessage[],
  keep: Set<number>,
  budget: number,
): SavedMessage[] {
  let result = transcript;
  let size = result.reduce(
    (total, message) => total + formatTranscriptLine(message).length + 1,
    0,
  );

  while (size > budget) {
    const dropIdx = result.findIndex((message) => !keep.has(message.id));
    if (dropIdx === -1) {
      break;
    }

    size -= formatTranscriptLine(result[dropIdx]!).length + 1;
    result = [...result.slice(0, dropIdx), ...result.slice(dropIdx + 1)];
  }

  return result;
}

export async function buildChatContext({
  chatId,
  targetMessageId,
  query,
  recentLimit = RECENT_TRANSCRIPT_LIMIT,
  charBudget = TRANSCRIPT_CHAR_BUDGET,
  recallLimit = RECALL_LIMIT,
}: {
  chatId: number | string;
  targetMessageId: number;
  query: string;
  /**
   * Пределы контекста. По умолчанию — полный, для развёрнутого ответа.
   * Незваный стикер просит куда меньше: там решается «смешно или нет»
   * прямо сейчас, а не отвечается на вопрос по всей истории чата.
   */
  recentLimit?: number;
  charBudget?: number;
  /** 0 — не искать по архиву вовсе. */
  recallLimit?: number;
}): Promise<ChatContext> {
  const chat = await getChatMemory(chatId);
  const resetId = chat.contextResetMessageId;
  const history =
    resetId == null
      ? chat.messages
      : chat.messages.filter((message) => message.id > resetId);

  const chain = buildReplyChain(history, targetMessageId, {
    maxDepth: REPLY_CHAIN_DEPTH,
  });
  const recent = history.slice(-recentLimit);

  const byId = new Map<number, SavedMessage>();
  for (const message of [...chain, ...recent]) {
    byId.set(message.id, message);
  }

  const keep = new Set(chain.map((message) => message.id));
  keep.add(targetMessageId);

  const transcript = applyCharBudget(
    [...byId.values()].sort((a, b) => a.id - b.id),
    keep,
    charBudget,
  );

  const inTranscript = new Set(transcript.map((message) => message.id));
  const recalled =
    recallLimit > 0
      ? recallFromHistory({
          history,
          query,
          exclude: inTranscript,
          limit: recallLimit,
        })
      : [];

  return {
    transcript,
    target: byId.get(targetMessageId),
    recalled,
    participants: collectParticipants(history),
    facts: chat.facts.map((fact) => fact.text),
    totalMessages: chat.messages.length,
  };
}
