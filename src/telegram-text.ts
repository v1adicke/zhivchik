import type { MyContext } from "./types";

/**
 * Потолок Telegram на текст сообщения. Считается в единицах UTF-16 —
 * ровно то, что возвращает length у строки в JS.
 */
export const TELEGRAM_MESSAGE_LIMIT = 4096;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Где резать, в порядке предпочтения: абзац, строка, пробел. */
const BREAKPOINTS = ["\n\n", "\n", " "];

/**
 * Запас под закрывающие теги, которые дописываются в конец куска.
 * Разметка тут простая (<b>, <code>, <i>), больше десятка символов
 * закрытий не набирается, но берём с большим запасом.
 */
const CLOSING_TAGS_RESERVE = 80;

/** Диапазоны, внутри которых резать нельзя: теги и HTML-сущности. */
function forbiddenSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const pattern = /<[^>]*>|&[a-zA-Z#][a-zA-Z0-9]*;/g;

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    spans.push([match.index, match.index + match[0].length]);
  }

  return spans;
}

function makeIsSafeCut(
  text: string,
  html: boolean,
): (index: number) => boolean {
  const spans = html ? forbiddenSpans(text) : [];

  return (index: number) => {
    // Суррогатная пара — один символ для человека, две единицы для JS.
    // Разрез между ними превратил бы эмодзи в мусор.
    const before = text.charCodeAt(index - 1);
    if (before >= 0xd800 && before <= 0xdbff) {
      return false;
    }
    return !spans.some(([start, end]) => index > start && index < end);
  };
}

function tagName(rawTag: string): string {
  return rawTag
    .replace(/^<\/?/, "")
    .replace(/[\s>].*$/s, "")
    .toLowerCase();
}

/** Теги, оставшиеся незакрытыми к концу куска. */
function openTags(text: string): string[] {
  const stack: string[] = [];
  const pattern = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)[^>]*>/g;

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match[1] === "/") {
      const name = match[2]!.toLowerCase();
      const index = stack.map(tagName).lastIndexOf(name);
      if (index !== -1) {
        stack.splice(index, 1);
      }
      continue;
    }
    stack.push(match[0]);
  }

  return stack;
}

/** Ищет место разреза не дальше room символов. */
function findCut(
  text: string,
  room: number,
  isSafeCut: (index: number) => boolean,
): number {
  for (const separator of BREAKPOINTS) {
    let index = text.lastIndexOf(separator, room - 1);
    while (index > 0) {
      const cut = index + separator.length;
      if (cut <= room && isSafeCut(cut)) {
        return cut;
      }
      index = text.lastIndexOf(separator, index - 1);
    }
  }

  // Ни абзаца, ни пробела — режем жёстко, отступая до безопасной позиции.
  let cut = Math.min(room, text.length);
  while (cut > 1 && !isSafeCut(cut)) {
    cut--;
  }
  return cut;
}

/**
 * Режет длинный текст на сообщения по правилам Telegram.
 *
 * Рвёт по абзацам, затем по строкам и пробелам, и только если выбора нет —
 * посреди слова. В режиме HTML не разрезает теги и сущности, а открытые
 * теги закрывает в конце куска и переоткрывает в начале следующего:
 * иначе Telegram отвергнет обе половины как битую разметку.
 */
export function splitTelegramText(
  text: string,
  opts: { limit?: number; html?: boolean } = {},
): string[] {
  const limit = opts.limit ?? TELEGRAM_MESSAGE_LIMIT;
  const html = opts.html ?? false;

  if (text.length <= limit) {
    return [text];
  }

  const parts: string[] = [];
  let rest = text;
  let prefix = "";

  while (rest.length > 0) {
    if (prefix.length + rest.length <= limit) {
      parts.push(prefix + rest);
      break;
    }

    const reserve = html ? CLOSING_TAGS_RESERVE : 0;
    const room = Math.max(1, limit - prefix.length - reserve);
    const isSafeCut = makeIsSafeCut(rest, html);
    const cut = findCut(rest, room, isSafeCut);

    // Разделитель остаётся в конце куска, иначе сообщение завершалось бы
    // пустой строкой. На содержимое это не влияет: режем только по
    // пробельным границам, а при жёстком резе обрезать нечего.
    const head = (prefix + rest.slice(0, cut)).replace(/\s+$/, "");
    const unclosed = html ? openTags(head) : [];
    const closing = [...unclosed]
      .reverse()
      .map((tag) => `</${tagName(tag)}>`)
      .join("");

    parts.push(head + closing);
    prefix = unclosed.join("");
    rest = rest.slice(cut);
  }

  return parts.filter((part) => part.trim().length > 0);
}

type SentMessage = Awaited<ReturnType<MyContext["reply"]>>;

/**
 * Отправляет текст, разбивая его на несколько сообщений, если он не
 * влезает в лимит. Реплаем помечается только первое: остальные читаются
 * как продолжение, и цепочка ответов на одно сообщение не дублируется.
 */
export async function replyInChunks(
  ctx: MyContext,
  text: string,
  opts: { parseMode?: "HTML"; replyToMessageId?: number } = {},
): Promise<SentMessage[]> {
  const parts = splitTelegramText(text, { html: opts.parseMode === "HTML" });
  const sent: SentMessage[] = [];

  for (const [index, part] of parts.entries()) {
    sent.push(
      await ctx.reply(part, {
        ...(opts.parseMode ? { parse_mode: opts.parseMode } : {}),
        ...(index === 0 && opts.replyToMessageId != null
          ? { reply_parameters: { message_id: opts.replyToMessageId } }
          : {}),
      }),
    );
  }

  return sent;
}
