import { formatTranscriptLine } from "./ai/prompts";
import {
  countMessages,
  digestBlock,
  getParticipants,
  getRecentMessages,
  getReplyChain,
  recallMemory,
  type ChatParticipant,
  type MemoryBlock,
} from "./memory";
import type { SavedMessage } from "./session";
import {
  PARTICIPANTS_LIMIT,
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
  /** Кто вообще есть в этом чате. */
  participants: ChatParticipant[];
  /** Сколько всего сообщений в архиве чата. */
  totalMessages: number;
  memory?: MemoryBlock;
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

const RECALL_RECENT = 3;

function messageText(message: SavedMessage): string {
  return [message.text, message.media].filter(Boolean).join(" ");
}

/** Родитель target задает тему, последние реплики только помогают ранжировать. */
function recallContext(
  transcript: SavedMessage[],
  targetMessageId: number,
): { parent?: string; recent: string[] } {
  const target = transcript.find((message) => message.id === targetMessageId);
  const parent = transcript.find(
    (message) => message.id === target?.replyToMessageId,
  );
  const recent = transcript
    .filter((message) => message.id !== targetMessageId && message !== parent)
    .slice(-RECALL_RECENT);
  return {
    parent: parent ? messageText(parent) || undefined : undefined,
    recent: recent.map(messageText).filter(Boolean),
  };
}

export async function buildChatContext({
  chatId,
  targetMessageId,
  query,
  chatType,
  speakerId,
  addresseeId,
  botId,
  botUsername,
  botName,
  mode,
  recentLimit = RECENT_TRANSCRIPT_LIMIT,
  charBudget = TRANSCRIPT_CHAR_BUDGET,
}: {
  chatId: number | string;
  targetMessageId: number;
  query: string;
  chatType?: string;
  speakerId?: number;
  addresseeId?: number;
  botId?: number;
  botUsername?: string;
  botName?: string;
  /** Незваному стикеру хватает выжимки: старые истории на «смешно сейчас» не влияют. */
  mode: "reply" | "unprompted";
  /**
   * Пределы контекста. По умолчанию — полный, для развёрнутого ответа.
   * Незваный стикер просит куда меньше: там решается «смешно или нет»
   * прямо сейчас, а не отвечается на вопрос по всей истории чата.
   */
  recentLimit?: number;
  charBudget?: number;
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

  let memory: MemoryBlock | undefined;
  try {
    memory =
      mode === "unprompted"
        ? digestBlock(chatId)
        : await recallMemory({
            chatId,
            chatType,
            speakerId,
            addresseeId,
            botId,
            botUsername,
            botName,
            text: query,
            ...recallContext(transcript, targetMessageId),
            transcriptIds: new Set(transcript.map((message) => message.id)),
            now: new Date(),
          });
  } catch (error) {
    // без памяти ответ хуже, но без ответа совсем плохо
    console.error(
      `[memory] чат ${chatId}: память не достать, отвечаю без нее:`,
      error instanceof Error ? error.message : error,
    );
  }

  return {
    transcript,
    target: byId.get(targetMessageId),
    participants: getParticipants(chatId, PARTICIPANTS_LIMIT),
    totalMessages: countMessages(chatId),
    memory,
  };
}
