import type { MiddlewareFn, NextFunction } from "grammy";
import { isAutoReplyChat } from "./access";
import { askChatStream } from "./ai/chat";
import { getConfig, getSettings, stickersAvailable } from "./config";
import { isConfigured, type BotSettings } from "./settings";
import type { BotConfig } from "./config/types";
import { shouldButtIn } from "./ai/classify";
import { buildChatContext } from "./context";
import { getChatHistory } from "./memory";
import { sendQueuedSticker, shouldRespondToMessage } from "./messages";
import { toSavedMessage } from "./session";
import { selectStickerCandidates } from "./stickers/select";
import type { TelegramOutbox } from "./tools";
import {
  STICKER_CANDIDATE_LIMIT,
  UNPROMPTED_TRANSCRIPT_CHAR_BUDGET,
  UNPROMPTED_TRANSCRIPT_LIMIT,
  type MyContext,
} from "./types";

/** Бесплатные отсечки: всё, что можно отбросить не потратив токенов. */
async function passesCheapGates(ctx: MyContext): Promise<boolean> {
  const chat = ctx.chat;
  const message = ctx.message;
  if (!chat || !message || !ctx.from) {
    return false;
  }

  if (chat.type !== "group" && chat.type !== "supergroup") {
    return false;
  }

  // Своё же сообщение и вообще любого бота игнорируем: перекличка ботов
  // стикерами — последнее, что нужно чату.
  if (ctx.from.is_bot) {
    return false;
  }

  const text = message.text ?? message.caption ?? "";
  if (text.startsWith("/")) {
    return false;
  }

  // Позвали по имени или реплаем — ответит обычный путь, а не этот.
  if (shouldRespondToMessage(ctx)) {
    return false;
  }

  return isAutoReplyChat(chat.id);
}

async function tryButtIn(ctx: MyContext): Promise<void> {
  const chat = ctx.chat;
  const message = ctx.message;
  if (!chat || !message) {
    return;
  }

  const chatTitle = "title" in chat ? chat.title : undefined;
  const history = await getChatHistory(chat.id);
  const target =
    history.find((item) => item.id === message.message_id) ??
    toSavedMessage(message, { botId: ctx.me.id });

  const verdict = await shouldButtIn({
    transcript: history.slice(-UNPROMPTED_TRANSCRIPT_LIMIT),
    target,
    chatTitle,
  });

  // Частоту задаёт калибровка в промпте классификатора; medium там значит
  // «момент есть, но слабый», и на него не реагируем.
  if (!verdict.shouldReact || verdict.confidence !== "high") {
    return;
  }

  const userMessageText = message.text ?? message.caption ?? "";
  // Независимы друг от друга, а отбор стикеров может сходить в модель.
  const [context, selection] = await Promise.all([
    buildChatContext({
      chatId: chat.id,
      targetMessageId: message.message_id,
      query: userMessageText,
      // Столько же, сколько видел классификатор: он на этом объёме уже
      // решил, что момент стоит стикера. Поиск по архиву тут выключен —
      // старые сообщения по теме на «смешно сейчас» не влияют.
      recentLimit: UNPROMPTED_TRANSCRIPT_LIMIT,
      charBudget: UNPROMPTED_TRANSCRIPT_CHAR_BUDGET,
      recallLimit: 0,
    }),
    selectStickerCandidates({
      query: userMessageText,
      limit: STICKER_CANDIDATE_LIMIT,
    }),
  ]);
  context.target ??= target;
  if (selection.candidates.length === 0) {
    return;
  }

  // Поиск нужен, только когда модель видит не всю библиотеку и отбор шёл
  // по словам. После смыслового отбора искать уже нечего, а вызов стоил
  // бы ещё одного запроса.
  const allowStickerSearch = !selection.complete && !selection.semantic;

  const outbox: TelegramOutbox = {};
  // Текст в этом режиме не нужен: тулов для него нет, а если модель
  // всё-таки что-то сгенерит — просто выбрасываем.
  for await (const _chunk of askChatStream({
    userName: message.from?.first_name || "Пользователь",
    userMessage: userMessageText,
    context,
    telegramToolContext: {
      api: ctx.api,
      chatId: chat.id,
      messageId: message.message_id,
      messageThreadId: message.message_thread_id,
      outbox,
      stickerCandidates: selection.candidates,
      allowStickerSearch,
    },
    chatTitle,
    chatType: chat.type,
    unprompted: true,
  })) {
    void _chunk;
  }

  if (!outbox.sticker) {
    return;
  }

  console.log(
    `[unprompted] влез в ${chat.id}: ${outbox.sticker.stickerId} (${verdict.reason})`,
  );

  await sendQueuedSticker(ctx, outbox, { replyToUser: true });
}

/**
 * Позволяет боту влезть в чужой разговор одним стикером.
 *
 * Стоит ВЫШЕ accessControl: реагировать нужно на реплики всех участников
 * чата, а не только тех, кто в вайтлисте пользователей. Ограничитель тут
 * другой — вайтлист чатов (/autoreply).
 *
 * Работу делает фоном и сразу зовёт next(): это горячий путь, ждать здесь
 * два сетевых вызова нельзя.
 */
export function unpromptedPossible(config: BotConfig): boolean {
  return config.features.unpromptedStickers && stickersAvailable(config);
}

export function isUnpromptedEnabled(
  config: BotConfig,
  settings: BotSettings,
): boolean {
  return unpromptedPossible(config) && isConfigured(config, settings);
}

export function unpromptedStickers(): MiddlewareFn<MyContext> {
  return async (ctx: MyContext, next: NextFunction) => {
    if (
      isUnpromptedEnabled(getConfig(), getSettings()) &&
      (await passesCheapGates(ctx))
    ) {
      void tryButtIn(ctx).catch((error: unknown) => {
        console.error("[unprompted] не удалось:", error);
      });
    }

    await next();
  };
}
