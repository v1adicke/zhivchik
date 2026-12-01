import type { Message, User } from "@grammyjs/types";
import { getChatModelId } from "./ai/model-registry";

export type SavedMessage = {
  id: number;
  replyToMessageId?: number;
  threadId?: number;
  fromId?: number;
  from: string;
  username?: string;
  isBot: boolean;
  isFromMe: boolean;
  /** text | photo | sticker | voice | ... — что это было за сообщение. */
  kind: string;
  text: string | undefined;
  /** Человекочитаемое описание медиа: «[стикер 😊 «Набор»]». */
  media?: string;
  /** Откуда переслано, если это репост. */
  forward?: string;
  date: number;
  editedDate?: number;
  /** Сколько реакций собрало сообщение. Есть только у истории из экспорта. */
  reactions?: number;
};

export type SessionData = {
  // пусто, пока чат не выбрал модель сам: тогда берется текущая по умолчанию
  modelId?: string;
};

export function initial(): SessionData {
  return {};
}

export function getSessionModelId(session: SessionData): string {
  return getChatModelId(session.modelId);
}

function userName(user: User | undefined): string {
  if (!user) {
    return "unknown";
  }
  return user.first_name || user.username || String(user.id);
}

function seconds(duration: number | undefined): string {
  return duration != null ? ` ${duration}с` : "";
}

type MessageDescription = { kind: string; media?: string };

/**
 * Определяет тип сообщения и делает короткое описание медиа,
 * чтобы в транскрипте не было пустых строк вида «<без текста>».
 */
export function describeMessage(message: Message): MessageDescription {
  if (message.photo) {
    return { kind: "photo", media: "[фото]" };
  }
  if (message.sticker) {
    const parts = [
      message.sticker.emoji,
      message.sticker.set_name ? `«${message.sticker.set_name}»` : undefined,
    ].filter(Boolean);
    return {
      kind: "sticker",
      media: `[стикер${parts.length ? ` ${parts.join(" ")}` : ""}]`,
    };
  }
  if (message.voice) {
    return {
      kind: "voice",
      media: `[голосовое${seconds(message.voice.duration)}]`,
    };
  }
  if (message.video_note) {
    return {
      kind: "video_note",
      media: `[кружок${seconds(message.video_note.duration)}]`,
    };
  }
  if (message.animation) {
    return { kind: "animation", media: "[гифка]" };
  }
  if (message.video) {
    return {
      kind: "video",
      media: `[видео${seconds(message.video.duration)}]`,
    };
  }
  if (message.audio) {
    const title = message.audio.title ?? message.audio.file_name;
    return { kind: "audio", media: `[аудио${title ? ` ${title}` : ""}]` };
  }
  if (message.document) {
    const name = message.document.file_name;
    return { kind: "document", media: `[файл${name ? ` ${name}` : ""}]` };
  }
  if (message.poll) {
    return { kind: "poll", media: `[опрос: «${message.poll.question}»]` };
  }
  if (message.dice) {
    return {
      kind: "dice",
      media: `[${message.dice.emoji} выпало ${message.dice.value}]`,
    };
  }
  if (message.location) {
    return { kind: "location", media: "[геолокация]" };
  }
  if (message.venue) {
    return { kind: "venue", media: `[место: ${message.venue.title}]` };
  }
  if (message.contact) {
    return {
      kind: "contact",
      media: `[контакт ${message.contact.first_name}]`,
    };
  }
  if (message.story) {
    return { kind: "story", media: "[история]" };
  }
  if (message.new_chat_members?.length) {
    const names = message.new_chat_members.map(userName).join(", ");
    return { kind: "new_chat_members", media: `[в чат зашёл: ${names}]` };
  }
  if (message.left_chat_member) {
    return {
      kind: "left_chat_member",
      media: `[из чата вышел: ${userName(message.left_chat_member)}]`,
    };
  }
  if (message.new_chat_title) {
    return {
      kind: "new_chat_title",
      media: `[чат переименован: ${message.new_chat_title}]`,
    };
  }
  if (message.pinned_message) {
    return { kind: "pinned_message", media: "[закреплено сообщение]" };
  }

  return { kind: "text" };
}

function mediaLabelPrefix(bareLabel: string): string {
  return bareLabel.endsWith("]") ? bareLabel.slice(0, -1) : bareLabel;
}

/**
 * «[фото]» → «[фото: описание]». Обогащённый ярлык хранится в архиве
 * вместо голого, когда vision-модель описала вложение.
 */
export function enrichMediaLabel(
  bareLabel: string,
  description: string,
): string {
  return `${mediaLabelPrefix(bareLabel)}: ${description}]`;
}

/**
 * Обогащён ли ярлык описанием поверх этого голого ярлыка. Нужно, чтобы
 * повторная запись того же сообщения (реплай на него, правка подписи)
 * не затирала описание и не запускала его генерацию заново.
 */
export function isEnrichedMediaLabel(
  label: string,
  bareLabel: string,
): boolean {
  return label.startsWith(`${mediaLabelPrefix(bareLabel)}:`);
}

/** Откуда переслано сообщение, если это репост. */
function describeForward(message: Message): string | undefined {
  const origin = message.forward_origin;
  if (origin) {
    switch (origin.type) {
      case "user":
        return `переслано от ${userName(origin.sender_user)}`;
      case "hidden_user":
        return `переслано от ${origin.sender_user_name}`;
      case "chat":
        return `переслано из ${origin.sender_chat.title ?? "чата"}`;
      case "channel":
        return `переслано из канала ${origin.chat.title ?? ""}`.trim();
    }
  }

  if (message.sender_chat) {
    return `от имени ${message.sender_chat.title ?? "чата"}`;
  }

  return undefined;
}

export function toSavedMessage(
  message: Message,
  opts?: { from?: string; isFromMe?: boolean; botId?: number },
): SavedMessage {
  const fromName = opts?.from ?? userName(message.from);
  const fromId = message.from?.id;
  const isBot = Boolean(message.from?.is_bot);
  const isFromMe =
    opts?.isFromMe ?? (opts?.botId != null && fromId === opts.botId);
  const { kind, media } = describeMessage(message);

  return {
    id: message.message_id,
    replyToMessageId: message.reply_to_message?.message_id,
    threadId: message.message_thread_id,
    fromId,
    from: String(fromName),
    username: message.from?.username,
    isBot,
    isFromMe,
    kind,
    text: message.text ?? message.caption,
    media,
    forward: describeForward(message),
    date: message.date ?? Math.floor(Date.now() / 1000),
    editedDate: message.edit_date,
  };
}

export function buildReplyChain(
  history: SavedMessage[],
  startMessageId: number,
  opts?: { maxDepth?: number },
): SavedMessage[] {
  const byId = new Map<number, SavedMessage>();
  for (const msg of history) {
    byId.set(msg.id, msg);
  }

  const maxDepth = opts?.maxDepth ?? 30;
  const chain: SavedMessage[] = [];

  let currentId: number | undefined = startMessageId;
  const visited = new Set<number>();
  for (let i = 0; i < maxDepth && currentId != null; i++) {
    if (visited.has(currentId)) {
      break;
    }
    visited.add(currentId);

    const msg = byId.get(currentId);
    if (!msg) {
      break;
    }
    chain.push(msg);
    currentId = msg.replyToMessageId;
  }

  return chain.reverse();
}
