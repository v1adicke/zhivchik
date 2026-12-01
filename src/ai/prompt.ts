import type { ModelMessage } from "ai";
import type { ChatContext } from "../context";
import type { StickerEntry } from "../stickers/library";
import { buildTextProtocolPrompt } from "../tools";
import {
  ACTIVE_CHARACTER,
  buildSystemPrompt,
  formatParticipants,
  formatTranscript,
  formatTranscriptLine,
  type Character,
} from "./prompts";

export type PromptImage = {
  image: Uint8Array;
  mediaType?: string;
};

export { formatTranscript, formatTranscriptLine };

export function buildMessages({
  userName,
  userMessage,
  context,
  images,
  useSmartPrompt,
  chatTitle,
  chatType,
  character = ACTIVE_CHARACTER,
  unprompted,
  tools,
  stickerCandidates,
}: {
  userName: string;
  userMessage: string;
  context?: ChatContext;
  images?: PromptImage[];
  useSmartPrompt?: boolean;
  chatTitle?: string;
  chatType?: string;
  character?: Character;
  unprompted?: boolean;
  tools?: boolean;
  /** Кандидаты для текстового протокола: у моделей без тулов списка больше негде взять. */
  stickerCandidates?: StickerEntry[];
}): ModelMessage[] {
  const msgs: ModelMessage[] = [];
  // Тулов у модели нет, но действия ей всё равно доступны — маркерами.
  const textProtocolEnabled = Boolean(useSmartPrompt && !tools);

  msgs.push({
    role: "system",
    content: buildSystemPrompt({
      mode: useSmartPrompt ? "smart" : "simple",
      userName,
      chatTitle,
      chatType,
      character,
      unprompted,
      tools,
      textProtocol: textProtocolEnabled,
    }),
  });

  if (textProtocolEnabled) {
    msgs.push({
      role: "system",
      content: buildTextProtocolPrompt(stickerCandidates ?? []),
    });
  }

  if (!useSmartPrompt) {
    // Слабые модели не тянут структурированный контекст — просто
    // подкладываем предыдущие реплики как обычные сообщения.
    for (const message of context?.transcript ?? []) {
      const trimmed = (message.text ?? "").trim();
      if (trimmed) {
        msgs.push({ role: "user", content: trimmed });
      }
    }

    msgs.push(buildUserMessage(userMessage, images));
    return msgs;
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
        character.selfLabel,
      )}`,
    });
  }

  if (context?.transcript.length) {
    msgs.push({
      role: "system",
      content: `[ТРАНСКРИПТ ЧАТА — фон ситуации, НЕ отвечай на эти сообщения, только используй для понимания контекста]\n${formatTranscript(
        context.transcript,
        character.selfLabel,
      )}`,
    });

    if (context.target) {
      msgs.push({
        role: "system",
        content: `[TARGET MESSAGE — на это сообщение нужно решить, как реагировать]\n${formatTranscriptLine(
          context.target,
          character.selfLabel,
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
