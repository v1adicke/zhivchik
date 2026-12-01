import type { SavedMessage } from "../../session";

export type ParsedExport = {
  chatId: string;
  title: string;
  type: string;
  messages: SavedMessage[];
  participants: { id: number; name: string }[];
  /** id сообщения -> id пользователя, от которого оно переслано. */
  forwardedFromUser: Record<number, number>;
};

type ExportEntity = { type?: string; text?: string };
type ExportText = string | (string | ExportEntity)[] | null | undefined;

type ExportMessage = {
  id: number;
  type?: string;
  date_unixtime?: string | number;
  edited_unixtime?: string | number;
  from?: string | null;
  from_id?: string;
  reply_to_message_id?: number;
  reply_to_peer_id?: string;
  forwarded_from?: string | null;
  forwarded_from_id?: string;
  text?: ExportText;
  photo?: string;
  media_type?: string;
  file?: string;
  mime_type?: string;
  duration_seconds?: number;
  sticker_emoji?: string;
  poll?: { question?: string };
  reactions?: { count?: number }[];
  location_information?: unknown;
  contact_information?: unknown;
};

const SUPERGROUPS = new Set([
  "private_supergroup",
  "public_supergroup",
  "private_channel",
  "public_channel",
]);

function chatIdOf(type: string, id: number): string {
  if (SUPERGROUPS.has(type)) {
    return `-100${id}`;
  }
  return type === "private_group" ? `-${id}` : String(id);
}

function chatKind(type: string): string {
  if (SUPERGROUPS.has(type)) {
    return "supergroup";
  }
  return type === "private_group" ? "group" : "private";
}

function textOf(value: ExportText): string {
  if (typeof value === "string") {
    return value;
  }
  if (!Array.isArray(value)) {
    return "";
  }
  return value
    .map((part) => (typeof part === "string" ? part : (part.text ?? "")))
    .join("");
}

function describeMedia(
  message: ExportMessage,
): { kind: string; media: string } | undefined {
  if (message.photo) {
    return { kind: "photo", media: "[фото]" };
  }
  const seconds = message.duration_seconds;
  switch (message.media_type) {
    case "sticker":
      return {
        kind: "sticker",
        media: message.sticker_emoji
          ? `[стикер ${message.sticker_emoji}]`
          : "[стикер]",
      };
    case "voice_message":
      return {
        kind: "voice",
        media: seconds ? `[голосовое ${seconds}с]` : "[голосовое]",
      };
    case "video_message":
      return { kind: "video_note", media: "[кружок]" };
    case "video_file":
      return { kind: "video", media: "[видео]" };
    case "animation":
      return { kind: "animation", media: "[гифка]" };
    case "audio_file":
      return { kind: "audio", media: "[аудио]" };
  }
  if (message.file) {
    return { kind: "document", media: "[файл]" };
  }
  if (message.poll) {
    return { kind: "poll", media: `[опрос: ${message.poll.question ?? ""}]` };
  }
  if (message.location_information) {
    return { kind: "location", media: "[геолокация]" };
  }
  if (message.contact_information) {
    return { kind: "contact", media: "[контакт]" };
  }
  return undefined;
}

const FORWARDED = "переслано";

function forwardLabel(raw: ExportMessage): string | undefined {
  if (!raw.forwarded_from && !raw.forwarded_from_id) {
    return undefined;
  }
  // имя пересланного от пользователя это имя из контактов, название канала публичное
  return raw.forwarded_from_id?.startsWith("channel") && raw.forwarded_from
    ? raw.forwarded_from
    : FORWARDED;
}

function reactionsOf(raw: ExportMessage): number | undefined {
  const total = (raw.reactions ?? []).reduce(
    (sum, reaction) => sum + (reaction.count ?? 0),
    0,
  );
  return total > 0 ? total : undefined;
}

function authorOf(fromId: string | undefined): number | undefined {
  const match = fromId?.match(/^user(\d+)$/);
  return match ? Number(match[1]) : undefined;
}

export function parseTelegramExport(
  json: unknown,
  opts: { botId?: number } = {},
): ParsedExport {
  const data = json as {
    name?: string;
    type: string;
    id: number;
    messages: ExportMessage[];
  };
  const messages: SavedMessage[] = [];
  const participants = new Map<number, string>();
  const forwardedFromUser: Record<number, number> = {};

  for (const raw of data.messages) {
    if (raw.type === "service") {
      continue;
    }
    const fromId = authorOf(raw.from_id);
    const described = describeMedia(raw);
    const isFromMe = fromId !== undefined && fromId === opts.botId;
    const forwardedId = authorOf(raw.forwarded_from_id);
    if (forwardedId !== undefined) {
      forwardedFromUser[raw.id] = forwardedId;
    }
    if (fromId !== undefined) {
      participants.set(fromId, raw.from ?? `участник ${fromId}`);
    }
    messages.push({
      id: raw.id,
      replyToMessageId: raw.reply_to_peer_id
        ? undefined
        : raw.reply_to_message_id,
      fromId,
      from: fromId === undefined ? "канал" : (raw.from ?? `участник ${fromId}`),
      isBot: isFromMe,
      isFromMe,
      kind: described?.kind ?? "text",
      text: textOf(raw.text),
      media: described?.media,
      forward: forwardLabel(raw),
      date: Number(raw.date_unixtime),
      editedDate: raw.edited_unixtime ? Number(raw.edited_unixtime) : undefined,
      reactions: reactionsOf(raw),
    });
  }

  return {
    chatId: chatIdOf(data.type, data.id),
    title: data.name ?? "",
    type: chatKind(data.type),
    messages,
    participants: [...participants].map(([id, name]) => ({ id, name })),
    forwardedFromUser,
  };
}
