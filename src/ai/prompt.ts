import type { ModelMessage } from "ai";
import type { BotConfig } from "../config/types";
import type { ChatContext } from "../context";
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
  stickerCandidates,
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
  /** Кандидаты для текстового протокола: у моделей без тулов списка больше негде взять. */
  stickerCandidates?: StickerEntry[];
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
    }),
  });

  if (textProtocol) {
    msgs.push({
      role: "system",
      content: buildTextProtocolPrompt(stickerCandidates ?? []),
    });
  }

  if (context?.facts.length) {
    msgs.push({
      role: "system",
      content: `[ДОЛГОСРОЧНАЯ ПАМЯТЬ ЧАТА — учитывай эти факты, но не пересказывай их без повода]\n${context.facts
        .map((fact) => `- ${fact}`)
        .join("\n")}`,
    });
  }

  if (context && context.participants.length > 1) {
    msgs.push({
      role: "system",
      content: `[УЧАСТНИКИ ЧАТА — всего сообщений в архиве: ${
        context.totalMessages
      }]\n${formatParticipants(context.participants)}`,
    });
  }

  if (context?.recalled.length) {
    msgs.push({
      role: "system",
      content: `[ИЗ АРХИВА ЧАТА — старые сообщения по теме, НЕ отвечай на них, это просто напоминание о прошлом]\n${formatTranscript(
        context.recalled,
        selfLabel(config),
      )}`,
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
