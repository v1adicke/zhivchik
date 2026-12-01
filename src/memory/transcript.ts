import type { SavedMessage } from "../session";
import { localDay } from "./dates";

export type TranscriptOptions = { tzOffsetHours: number; botId?: number };

const PAUSE_SECONDS = 45 * 60;
// кусок, который начинается посреди дня, получает строку дня сверху
const DAY_LINE_RESERVE = 32;

type Rendered = { message: SavedMessage; day: string; lines: string[] };

export function messageDay(
  message: SavedMessage,
  tzOffsetHours: number,
): string {
  return localDay(new Date(message.date * 1000), tzOffsetHours);
}

function localTime(seconds: number, tzOffsetHours: number): string {
  return new Date((seconds + tzOffsetHours * 3600) * 1000)
    .toISOString()
    .slice(11, 16);
}

function pauseLabel(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) {
    return `${minutes} мин`;
  }
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} ч` : `${Math.round(hours / 24)} дн`;
}

export function formatSleepLine(
  message: SavedMessage,
  opts: TranscriptOptions,
): string {
  const own =
    message.isFromMe ||
    (opts.botId !== undefined && message.fromId === opts.botId);
  const author = own
    ? `${message.from} (бот)`
    : message.fromId === undefined
      ? message.from
      : `${message.from} (id ${message.fromId})`;
  const reply = message.replyToMessageId
    ? ` ↩#${message.replyToMessageId}`
    : "";
  const body = [
    message.forward && `(${message.forward})`,
    message.media,
    message.text?.trim(),
  ]
    .filter(Boolean)
    .join(" ");
  const reactions = message.reactions ? ` [реакций: ${message.reactions}]` : "";
  return `#${message.id} [${localTime(message.date, opts.tzOffsetHours)}] ${author}${reply}: ${body || "<без текста>"}${reactions}`;
}

function render(messages: SavedMessage[], opts: TranscriptOptions): Rendered[] {
  let previous: Rendered | undefined;
  return messages.map((message) => {
    const day = messageDay(message, opts.tzOffsetHours);
    const lines: string[] = [];
    if (previous && message.date - previous.message.date >= PAUSE_SECONDS) {
      lines.push(
        `--- пауза ${pauseLabel(message.date - previous.message.date)} ---`,
      );
    }
    if (day !== previous?.day) {
      lines.push(`=== ${day} ===`);
    }
    lines.push(formatSleepLine(message, opts));
    previous = { message, day, lines };
    return previous;
  });
}

/** Транскрипт в том виде, в каком его читают сон и импорт. */
export function formatSleepTranscript(
  messages: SavedMessage[],
  opts: TranscriptOptions,
): string {
  return render(messages, opts)
    .flatMap((entry) => entry.lines)
    .join("\n");
}

/**
 * Режет сообщения по дням, а слишком большой день по времени, так что
 * транскрипт каждого куска не длиннее maxChars.
 */
export function splitByDays(
  messages: SavedMessage[],
  opts: TranscriptOptions & { maxChars: number },
): SavedMessage[][] {
  const pieces: SavedMessage[][] = [];
  let piece: SavedMessage[] = [];
  let size = 0;
  let day: string | undefined;
  for (const entry of render(messages, opts)) {
    const cost = entry.lines.reduce((sum, line) => sum + line.length + 1, 0);
    if (
      piece.length &&
      (entry.day !== day || size + cost > opts.maxChars - DAY_LINE_RESERVE)
    ) {
      pieces.push(piece);
      piece = [];
      size = 0;
    }
    piece.push(entry.message);
    size += cost;
    day = entry.day;
  }
  if (piece.length) {
    pieces.push(piece);
  }
  return pieces;
}
