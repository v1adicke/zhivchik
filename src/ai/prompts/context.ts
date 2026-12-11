import type { ChatParticipant } from "../../context";
import type { SavedMessage } from "../../session";
import { getConfig } from "../../config";

/**
 * Универсальные правила ориентации в групповом чате — НЕ привязано к персонажу.
 * Объясняет модели формат транскрипта и блок [TARGET MESSAGE].
 *
 * Плейсхолдеры:
 *   {{characterSelfLabel}} — как помечается автор собственных сообщений в транскрипте
 *   {{noReplyInstruction}} — как промолчать: тулом или пустым ответом
 *   {{timezone}} — часовой пояс чата, например «UTC+3»
 */
export const CONTEXT_RULES_TEMPLATE = `[ОРИЕНТАЦИЯ В ЧАТЕ — ЧИТАЙ ВНИМАТЕЛЬНО]
Ты находишься в групповом чате со множеством участников. Тебе будет показан ТРАНСКРИПТ последних сообщений в формате:
  [#<id> | <время> | <автор>] <текст>
  [#<id> | <время> | <автор> → reply #<parent_id>] <текст>
Время указано в часовом поясе чата ({{timezone}}). Строки вида "— 4 августа (пн) —" отделяют дни: по ним видно, сколько прошло между сообщениями. Не делай вид, что вчерашний разговор был только что.
Медиа обозначаются в квадратных скобках: [фото], [стикер 😊], [голосовое 7с], [кружок], [файл ...]. Пометка "изменено" значит, что человек отредактировал сообщение, "переслано от ..." — что это репост чужого текста, а не его собственные слова.
Твои собственные сообщения помечены автором "{{characterSelfLabel}}". Не путай свои реплики с чужими и не приписывай себе чужие слова.
Поле "→ reply #N" значит, что человек отвечает именно на сообщение с этим id, а не на последнее в чате. Учитывай это: если кто-то отвечает другому участнику, а не тебе — возможно, тебе вообще не нужно влезать.
Перед ответом отдельно показывается блок [TARGET MESSAGE] — это то конкретное сообщение, на которое ты сейчас должен отреагировать. Отвечай именно на него, а не на какое-то другое из транскрипта. Остальной транскрипт — только фон, чтобы понимать ситуацию.
Блок [УЧАСТНИКИ ЧАТА] — кто вообще здесь есть. Помогает не путать людей и не обращаться к тому, кого нет в разговоре.
Если TARGET — это не вопрос/обращение к тебе, а реплика в чужом разговоре, и в нём нет явного смысла твоего вмешательства, {{noReplyInstruction}}. Лучше промолчать, чем влезть невпопад.
Не повторяй то, что уже написал ранее в транскрипте. Не отвечай на сообщение, на которое уже ответил.
Когда обращаешься к человеку — обращайся к автору TARGET сообщения, а не к кому-то другому из транскрипта.`;

/**
 * Универсальный «скелет» скрипта принятия решений.
 * Шаги 1–N — специфика персонажа — подставляются из конфига персонажа.
 *
 * Плейсхолдер:
 *   {{characterDecisionSteps}} — multiline-строка с шагами 1, 2, 3, ... (без шага 0)
 *   {{noReplyInstruction}} — как промолчать: тулом или пустым ответом
 */
export const DECISION_SCRIPT_TEMPLATE = `[Скрипт принятия решений для ответов]
Шаг 0. Сообщение реально адресовано мне (зовут по имени, реплай на меня, прямой вопрос)? Если нет и тема меня не касается — {{noReplyInstruction}}.
{{characterDecisionSteps}}`;

/**
 * Режим, в котором бот влезает в разговор без приглашения. Внешний
 * классификатор уже решил, что момент того стоит, — здесь только подбор
 * стикера. Вторую планку частоты тут не ставим: два независимых строгих
 * фильтра перемножаются, и бот замолкает насовсем.
 */
export const UNPROMPTED_RULES = `[ТЕБЯ НЕ ЗВАЛИ — РЕЖИМ НАБЛЮДАТЕЛЯ]
Это сообщение адресовано НЕ тебе. Никто к тебе не обращался, вопроса тебе не задавали. Ты читаешь чат, и момент показался подходящим, чтобы влезть стикером.
У тебя ровно два варианта: кинуть один стикер (sendSticker) или промолчать (sendNoMessage). Текст писать НЕЛЬЗЯ — его всё равно никто не увидит.
Решение влезть уже принято отдельным фильтром, и правило «лучше промолчать, чем влезть невпопад» здесь не действует. Твоя задача — подобрать стикер, который ложится в ситуацию: в тему и смешно. Идеала не нужно: если стикер попадает в настроение момента, кидай. Так делает живой участник чата, а не выжидает безупречный повод.
Стикеры перечислены прямо в описании sendSticker — выбирай из них. Если ни один не подходит, а тул searchStickers доступен, можешь один раз поискать по смыслу; если такого тула нет — значит список и есть вся библиотека, искать негде.
Промолчи только если ни один стикер не подходит по смыслу, если подходящий ложится лишь по касательной или если в последних сообщениях транскрипта ты уже кидал стикер — два подряд читаются как спам.
Не притягивай стикер за уши: «примерно про то же» — это не попадание. Но и не ищи повод промолчать.`;

const MONTHS = [
  "января",
  "февраля",
  "марта",
  "апреля",
  "мая",
  "июня",
  "июля",
  "августа",
  "сентября",
  "октября",
  "ноября",
  "декабря",
];

const WEEKDAYS = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];

export function timezoneLabel(offsetHours: number): string {
  const minutes = Math.round(Math.abs(offsetHours) * 60);
  const rest = minutes % 60;
  return `UTC${offsetHours < 0 ? "-" : "+"}${Math.floor(minutes / 60)}${
    rest ? `:${String(rest).padStart(2, "0")}` : ""
  }`;
}

/** Сдвигает дату в чатовый часовой пояс, дальше читаем её как UTC. */
function toChatTime(unixSeconds: number): Date {
  return new Date(
    (unixSeconds + getConfig().timezoneOffsetHours * 3600) * 1000,
  );
}

function formatTime(unixSeconds: number): string {
  const date = toChatTime(unixSeconds);
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function dayKey(unixSeconds: number): string {
  const date = toChatTime(unixSeconds);
  return `${date.getUTCFullYear()}-${date.getUTCMonth()}-${date.getUTCDate()}`;
}

function dayLabel(date: Date, { year = false } = {}): string {
  const month = MONTHS[date.getUTCMonth()] ?? "";
  const weekday = WEEKDAYS[date.getUTCDay()] ?? "";
  const yearPart = year ? ` ${date.getUTCFullYear()}` : "";
  return `${date.getUTCDate()} ${month}${yearPart} (${weekday})`;
}

function formatDay(unixSeconds: number): string {
  return dayLabel(toChatTime(unixSeconds));
}

function authorLabel(msg: SavedMessage, selfLabel: string): string {
  if (msg.isFromMe) {
    return selfLabel;
  }
  if (msg.isBot) {
    return `${msg.from} [бот]`;
  }
  return msg.from;
}

function messageBody(msg: SavedMessage): string {
  const text = (msg.text ?? "").trim();
  const parts = [msg.media, text].filter(Boolean);
  return parts.length > 0 ? parts.join(" ") : "<без текста>";
}

export function formatTranscriptLine(
  msg: SavedMessage,
  selfLabel = "ты",
): string {
  const marks = [
    msg.replyToMessageId ? `→ reply #${msg.replyToMessageId}` : undefined,
    msg.forward,
    msg.editedDate ? "изменено" : undefined,
  ].filter(Boolean);

  const head = `[#${msg.id} | ${formatTime(msg.date)} | ${authorLabel(
    msg,
    selfLabel,
  )}${marks.length ? ` ${marks.join(" | ")}` : ""}]`;

  return `${head} ${messageBody(msg)}`;
}

export function formatTranscript(
  messages: SavedMessage[],
  selfLabel = "ты",
): string {
  const lines: string[] = [];
  let currentDay: string | undefined;

  for (const msg of messages) {
    const day = dayKey(msg.date);
    if (day !== currentDay) {
      currentDay = day;
      lines.push(`— ${formatDay(msg.date)} —`);
    }
    lines.push(formatTranscriptLine(msg, selfLabel));
  }

  return lines.join("\n");
}

export function formatParticipants(participants: ChatParticipant[]): string {
  return participants
    .map((participant) => {
      const handle = participant.username ? ` (@${participant.username})` : "";
      return `- ${participant.name}${handle} — ${participant.messages} сообщ.`;
    })
    .join("\n");
}

export function buildChatMetaSuffix({
  chatTitle,
  chatType,
  userName,
  timezoneOffsetHours,
}: {
  chatTitle?: string;
  chatType?: string;
  userName: string;
  timezoneOffsetHours: number;
}): string {
  // без года модель не отличит свежие новости из поиска от прошлогодних
  const today = dayLabel(
    new Date(Date.now() + timezoneOffsetHours * 3_600_000),
    {
      year: true,
    },
  );
  const chatMeta =
    chatTitle || chatType
      ? `\nТекущий чат: ${[chatType, chatTitle].filter(Boolean).join(" — ")}.`
      : "";
  return `\nСегодня ${today}.${chatMeta}\nИмя автора входящего сообщения: ${userName}.`;
}
