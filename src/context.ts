import { formatTranscriptLine } from "./ai/prompts";
import {
  countMessages,
  getParticipants,
  getRecentMessages,
  getReplyChain,
  getResetMessageId,
  pendingNotes,
  searchArchive,
  type ChatParticipant,
} from "./memory";
import type { SavedMessage } from "./session";
import { searchTerms } from "./text-search";
import {
  PARTICIPANTS_LIMIT,
  RECALL_LIMIT,
  RECENT_TRANSCRIPT_LIMIT,
  REPLY_CHAIN_DEPTH,
  TRANSCRIPT_CHAR_BUDGET,
} from "./types";

export type { ChatParticipant };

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
  const chain = getReplyChain(chatId, targetMessageId, REPLY_CHAIN_DEPTH);
  const recent = getRecentMessages(chatId, recentLimit);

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
  const terms = searchTerms(query);
  const recalled =
    recallLimit > 0 && terms.length > 0
      ? searchArchive(chatId, terms, {
          afterId: getResetMessageId(chatId),
          exclude: inTranscript,
          limit: recallLimit,
        })
      : [];

  return {
    transcript,
    target: byId.get(targetMessageId),
    recalled,
    participants: getParticipants(chatId, PARTICIPANTS_LIMIT),
    facts: pendingNotes(chatId)
      .filter((note) => note.kind === "remember")
      .map((note) => note.text),
    totalMessages: countMessages(chatId),
  };
}
