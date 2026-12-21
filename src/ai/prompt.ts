import type { ModelMessage } from "ai";
import type { BotConfig } from "../config/types";
import type { ChatContext } from "../context";
import { renderMemoryBlock } from "../memory/prompts";
import type { StickerEntry } from "../stickers/library";
import { buildTextProtocolPrompt } from "../tools";
import {
  buildSystemPrompt,
  formatParticipants,
  formatTranscript,
  formatTranscriptLine,
  selfLabel,
} from "./prompts";

export type PromptImage = {
  image: Uint8Array;
  mediaType?: string;
};

export { formatTranscript, formatTranscriptLine };

export function buildMessages({
  config,
  userName,
  userMessage,
  context,
  images,
  chatTitle,
  chatType,
  unprompted,
  tools,
  webSearch,
  stickerCandidates,
  notes = [],
}: {
  config: BotConfig;
  userName: string;
  userMessage: string;
  context?: ChatContext;
  images?: PromptImage[];
  chatTitle?: string;
  chatType?: string;
  unprompted?: boolean;
  tools: boolean;
  webSearch?: boolean;
  /** Кандидаты для текстового протокола: у моделей без тулов списка больше негде взять. */
  stickerCandidates?: StickerEntry[];
  /** Заметки плагинов. Идут в самом конце, чтобы не ломать кэш промпта. */
  notes?: string[];
}): ModelMessage[] {
  const msgs: ModelMessage[] = [];
  // Тулов у модели нет, но действия ей всё равно доступны — маркерами.
  const textProtocol = !tools;

  msgs.push({
    role: "system",
    content: buildSystemPrompt({
      config,
      userName,
      chatTitle,
      chatType,
      unprompted,
      tools,
      textProtocol,
      webSearch,
    }),
  });

  if (textProtocol) {
    msgs.push({
      role: "system",
      content: buildTextProtocolPrompt(stickerCandidates ?? []),
    });
  }

  const memory =
    context?.memory && renderMemoryBlock(context.memory, selfLabel(config));
  if (memory) {
    msgs.push({ role: "system", content: memory });
  }

  if (context && context.participants.length > 1) {
    msgs.push({
      role: "system",
      content: `[УЧАСТНИКИ ЧАТА — всего сообщений в архиве: ${
        context.totalMessages
      }]\n${formatParticipants(context.participants)}`,
    });
  }

  if (context?.transcript.length) {
    msgs.push({
      role: "system",
      content: `[ТРАНСКРИПТ ЧАТА — фон ситуации, НЕ отвечай на эти сообщения, только используй для понимания контекста]\n${formatTranscript(
        context.transcript,
        selfLabel(config),
      )}`,
    });

    if (context.target) {
      msgs.push({
        role: "system",
        content: `[TARGET MESSAGE — на это сообщение нужно решить, как реагировать]\n${formatTranscriptLine(
          context.target,
          selfLabel(config),
        )}`,
      });
    }
  }

  if (notes.length > 0) {
    msgs.push({ role: "system", content: notes.join("\n\n") });
  }

  msgs.push(buildUserMessage(userMessage, images));
  return msgs;
}

function buildUserMessage(
  userMessage: string,
  images: PromptImage[] | undefined,
): ModelMessage {
  if (!images?.length) {
    return { role: "user", content: userMessage };
  }

  return {
    role: "user",
    content: [
      { type: "text", text: userMessage },
      ...images.map((image) => ({
        type: "image" as const,
        image: image.image,
        mediaType: image.mediaType,
      })),
    ],
  };
}
