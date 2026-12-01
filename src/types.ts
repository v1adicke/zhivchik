import type { Context, SessionFlavor } from "grammy";
import type { StreamFlavor } from "@grammyjs/stream";
import type { MenuFlavor } from "@grammyjs/menu";
import type { SessionData } from "./session";

export type MyContext = StreamFlavor<
  Context & SessionFlavor<SessionData> & MenuFlavor
>;

export const MODERATION_PHRASE =
  "Я не могу обсуждать эту тему. Давайте поговорим о чём-нибудь ещё.";

/** Сколько последних сообщений чата всегда попадает в транскрипт. */
export const RECENT_TRANSCRIPT_LIMIT = 60;
/** Насколько глубоко разматываем цепочку реплаев. */
export const REPLY_CHAIN_DEPTH = 30;
/** Потолок размера транскрипта в символах. */
export const TRANSCRIPT_CHAR_BUDGET = 14000;
/** Сколько старых сообщений подтягиваем из архива по релевантности. */
export const RECALL_LIMIT = 6;
/** Сколько участников чата перечисляем в промпте. */
export const PARTICIPANTS_LIMIT = 25;
/** Часовой пояс, в котором показываем время сообщений (МСК). */
export const CHAT_TZ_OFFSET_HOURS = 3;
/**
 * Сколько стикеров показываем модели прямо в описании тула. Пока библиотека
 * меньше — она уходит целиком, и выбор полностью за моделью; сверх лимита
 * остаток ищется тулом searchStickers.
 */
export const STICKER_CANDIDATE_LIMIT = 60;
/**
 * Сколько стикеров оставляет дешёвая модель, когда библиотека переросла
 * лимит. Она уже отобрала по смыслу, поэтому длинный список не нужен —
 * а короткий вдобавок экономит токены основного запроса.
 */
export const STICKER_SHORTLIST_LIMIT = 20;
/** Сколько стикеров возвращает один вызов searchStickers. */
export const STICKER_SEARCH_LIMIT = 15;

/** Сколько последних сообщений видит классификатор незваного ответа. */
export const UNPROMPTED_TRANSCRIPT_LIMIT = 15;
/**
 * Потолок транскрипта для незваного стикера. Там решается «смешно прямо
 * сейчас или нет», и вся история чата для этого не нужна — в отличие от
 * ответа на вопрос, где важно помнить, о чём говорили раньше.
 */
export const UNPROMPTED_TRANSCRIPT_CHAR_BUDGET = 3500;
