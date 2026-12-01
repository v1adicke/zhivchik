import type { PhotoSize, Sticker } from "@grammyjs/types";
import { askChatStream } from "./ai/chat";
import { describeImage } from "./ai/describe-image";
import { supportsSmartFeatures, supportsVision } from "./ai/model-registry";
import { buildChatContext } from "./context";
import { rememberMessage, resetChatContext } from "./memory";
import { getSessionModelId, toSavedMessage } from "./session";
import { getStickerById } from "./stickers/library";
import { selectStickerCandidates } from "./stickers/select";
import { downloadTelegramImage, getLargestPhoto } from "./telegram-files";
import {
  escapeHtml,
  replyInChunks,
  TELEGRAM_MESSAGE_LIMIT,
} from "./telegram-text";
import type { TelegramOutbox } from "./tools";
import {
  MODERATION_PHRASE,
  STICKER_CANDIDATE_LIMIT,
  type MyContext,
} from "./types";

type AiImage = { image: Uint8Array; mediaType?: string };

async function collectImagesForAi({
  ctx,
  photos,
  stickers,
}: {
  ctx: MyContext;
  photos: PhotoSize[];
  stickers: Sticker[];
}): Promise<AiImage[] | undefined> {
  if (photos.length === 0 && stickers.length === 0) {
    return undefined;
  }

  const downloaded = await Promise.all([
    ...photos.map((photo) => downloadTelegramImage(ctx.api, photo.file_id)),
    ...stickers.map((sticker) =>
      downloadTelegramImage(ctx.api, sticker.file_id),
    ),
  ]);
  const filtered = downloaded.filter(
    (image): image is NonNullable<typeof image> => image != null,
  );
  return filtered.length > 0 ? filtered : undefined;
}

/**
 * Прогоняет картинки через vision-модель и возвращает текстовую врезку.
 * Нужно, когда выбранная в чате модель изображения не принимает: отвечает
 * всё равно она, просто видит описание вместо картинки.
 */
async function describeImagesAsText(
  images: AiImage[],
): Promise<string | undefined> {
  const described = await Promise.all(
    images.map((image) =>
      describeImage(image).catch((error: unknown) => {
        console.error("[vision] не удалось описать картинку:", error);
        return null;
      }),
    ),
  );

  const usable = described.filter((text): text is string => Boolean(text));
  if (usable.length === 0) {
    return undefined;
  }

  if (usable.length === 1) {
    return `[Картинка в сообщении: ${usable[0]}]`;
  }

  return usable
    .map((text, index) => `[Картинка ${index + 1}: ${text}]`)
    .join("\n");
}

/**
 * Досылает стикер, который модель поставила в очередь. Отправляется
 * после текста, поэтому реплаем помечаем только когда текста не было —
 * два реплая подряд на одно сообщение выглядят избыточно.
 */
export async function sendQueuedSticker(
  ctx: MyContext,
  outbox: TelegramOutbox,
  { replyToUser }: { replyToUser: boolean },
): Promise<void> {
  if (!outbox.sticker || !ctx.chat || !ctx.msg) {
    return;
  }

  const entry = await getStickerById(outbox.sticker.stickerId);
  if (!entry) {
    console.error(
      `[stickers] модель выбрала неизвестный стикер ${outbox.sticker.stickerId}`,
    );
    return;
  }

  try {
    const sent = await ctx.api.sendSticker(ctx.chat.id, entry.fileId, {
      emoji: entry.emoji,
      message_thread_id: ctx.msg.message_thread_id,
      ...(replyToUser
        ? { reply_parameters: { message_id: ctx.msg.message_id } }
        : {}),
    });
    await rememberMessage(
      ctx.chat.id,
      toSavedMessage(sent, { botId: ctx.me.id, isFromMe: true }),
    );
  } catch (error) {
    console.error("[stickers] не удалось отправить стикер:", error);
  }
}

function getStickerSummary(sticker: Sticker): string {
  return [
    "Собеседник отвечает на стикер.",
    `emoji: ${sticker.emoji ?? "-"}.`,
    `type: ${sticker.type}.`,
    sticker.set_name ? `set: ${sticker.set_name}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function appendMessageText(text: string, extra: string | undefined): string {
  if (!extra) {
    return text;
  }
  return [text, extra].filter(Boolean).join("\n\n");
}

function formatModeration(text: string): string {
  if (!text.includes(MODERATION_PHRASE)) {
    return text;
  }
  if (text.trim() === MODERATION_PHRASE) {
    return `<b>${MODERATION_PHRASE}</b>`;
  }
  // дальше текст уходит с parse_mode HTML, а модель вполне может написать < или &
  return escapeHtml(text)
    .replace(MODERATION_PHRASE, `\n\n<b>${MODERATION_PHRASE}</b>`)
    .replace(/^\n+/, "");
}

function isForwardedOrReposted(msg: MyContext["msg"]): boolean {
  if (!msg) {
    return false;
  }
  const m = msg as unknown as Record<string, unknown>;
  return Boolean(
    m.forward_origin ??
    m.forward_from ??
    m.forward_from_chat ??
    m.forward_sender_name ??
    m.forward_date ??
    m.is_automatic_forward ??
    m.sender_chat,
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function shouldRespondToMessage(ctx: MyContext): boolean {
  const text = (ctx.msg?.text ?? ctx.msg?.caption ?? "").trim();
  const lower = text.toLowerCase();
  const botId = ctx.me.id;
  const botUsername = ctx.me.username?.toLowerCase();

  const isPrivate = ctx.chat?.type === "private";
  if (isPrivate) {
    return true;
  }

  if (ctx.msg?.reply_to_message?.from?.id === botId) {
    return true;
  }

  if (botUsername && lower.includes(`@${botUsername}`)) {
    return true;
  }

  if (isForwardedOrReposted(ctx.msg)) {
    return false;
  }

  const name = escapeRegExp(ctx.me.first_name);
  return new RegExp(
    `(^|\\s|[.,!?:;\\-(])${name}(\\s|$|[.,!?:;\\-)])`,
    "i",
  ).test(text);
}

export async function handleMessage(ctx: MyContext): Promise<void> {
  try {
    if (!shouldRespondToMessage(ctx)) {
      return;
    }
    if (!ctx.msg || !ctx.chat) {
      return;
    }

    // Не ждём: индикатор — украшение, а round-trip до Telegram тут стоит
    // в начале каждого ответа.
    void ctx.replyWithChatAction("typing").catch(() => {});

    const userMessage = ctx.msg;
    const repliedMessage = userMessage.reply_to_message ?? null;
    const originalText = userMessage.text || userMessage.caption || "";

    const cleanedText = originalText
      .replace(
        new RegExp(
          `^\\s*${escapeRegExp(ctx.me.first_name)}(?:[\\s,:-]+)?`,
          "i",
        ),
        "",
      )
      .replace(new RegExp(`@${ctx.me.username ?? ""}\\b`, "ig"), "")
      .trim();

    const modelId = getSessionModelId(ctx.session);
    const smart = supportsSmartFeatures(modelId);
    const vision = supportsVision(modelId);
    const repliedSticker =
      smart && repliedMessage ? repliedMessage.sticker : undefined;
    const stickerSummary = repliedSticker
      ? getStickerSummary(repliedSticker)
      : undefined;
    const userName = userMessage.from?.first_name || "Пользователь";

    const currentPhoto = smart ? getLargestPhoto(userMessage.photo) : null;
    const repliedPhoto =
      smart && repliedMessage ? getLargestPhoto(repliedMessage.photo) : null;
    const photos = [currentPhoto, repliedPhoto].filter(
      (photo): photo is PhotoSize => photo != null,
    );
    const stickers = repliedSticker ? [repliedSticker] : [];
    const collectedImages = await collectImagesForAi({ ctx, photos, stickers });

    // Модель без vision отвечает ошибкой на любое изображение, поэтому
    // картинку ей подкладываем текстом от vision-модели, а отвечает всё
    // равно выбранная в /settings — иначе у ответа сменился бы характер.
    const imageDescription =
      collectedImages && !vision
        ? await describeImagesAsText(collectedImages)
        : undefined;
    const images = vision ? collectedImages : undefined;

    // Описание съедает несколько секунд, за которые «печатает» гаснет.
    if (imageDescription) {
      await ctx.replyWithChatAction("typing").catch(() => {});
    }

    const userMessageText = appendMessageText(
      appendMessageText(cleanedText || originalText || "", stickerSummary),
      imageDescription,
    );

    // Контекст читается с диска, отбор стикеров может сходить в модель —
    // друг от друга они не зависят, поэтому идут параллельно.
    const [context, stickerSelection] = await Promise.all([
      buildChatContext({
        chatId: ctx.chat.id,
        targetMessageId: userMessage.message_id,
        query: userMessageText,
      }),
      smart
        ? selectStickerCandidates({
            query: userMessageText,
            limit: STICKER_CANDIDATE_LIMIT,
          })
        : null,
    ]);
    context.target ??= toSavedMessage(userMessage, { botId: ctx.me.id });

    const outbox: TelegramOutbox = {};
    const stickerCandidates = stickerSelection?.candidates ?? [];

    const telegramToolContext = {
      api: ctx.api,
      chatId: ctx.chat.id,
      messageId: ctx.msg.message_id,
      messageThreadId: ctx.msg.message_thread_id,
      images: collectedImages,
      outbox,
      stickerCandidates,
    };

    const chatTitle = "title" in ctx.chat ? ctx.chat.title : undefined;
    const chatType = ctx.chat.type;
    const isGroup = chatType === "group" || chatType === "supergroup";

    let fullText = "";
    let sent: Awaited<ReturnType<typeof ctx.reply>>[];

    if (isGroup) {
      const typingInterval = setInterval(() => {
        ctx.replyWithChatAction("typing").catch(() => {});
      }, 4000);

      try {
        for await (const chunk of askChatStream({
          userName,
          userMessage: userMessageText,
          context,
          modelId,
          telegramToolContext,
          images,
          chatTitle,
          chatType,
        })) {
          fullText += chunk;
        }
      } finally {
        clearInterval(typingInterval);
      }

      if (fullText.trim().length > 0) {
        const formattedText = formatModeration(fullText);
        // В личке разбиением занимается @grammyjs/stream, а тут ответ
        // уходит целиком, и на длинном Telegram отвечал «text is too long».
        sent = await replyInChunks(ctx, formattedText, {
          replyToMessageId: ctx.msg.message_id,
          ...(formattedText !== fullText ? { parseMode: "HTML" } : {}),
        });
      } else {
        sent = [];
      }
    } else {
      const aiStream = askChatStream({
        userName,
        userMessage: userMessageText,
        context,
        modelId,
        telegramToolContext,
        images,
        chatTitle,
        chatType,
      });
      const firstChunk = await aiStream.next();

      if (firstChunk.done || firstChunk.value.trim().length === 0) {
        sent = [];
      } else {
        async function* collectingStream() {
          fullText += firstChunk.value;
          yield firstChunk.value;

          for await (const chunk of aiStream) {
            fullText += chunk;
            yield chunk;
          }
        }

        const streamResult = await ctx.replyWithStream(collectingStream(), {
          reply_parameters: { message_id: ctx.msg.message_id },
        });
        sent = Array.isArray(streamResult) ? streamResult : [streamResult];

        if (fullText.includes(MODERATION_PHRASE)) {
          for (const msg of sent) {
            if (msg.text?.includes(MODERATION_PHRASE)) {
              await ctx.api
                .editMessageText(
                  msg.chat.id,
                  msg.message_id,
                  formatModeration(msg.text),
                  { parse_mode: "HTML" },
                )
                .catch(() => {});
            }
          }
        }
      }
    }

    const moderated = fullText.includes(MODERATION_PHRASE);

    if (moderated) {
      // Архив не трогаем — просто отрезаем токсичный контекст.
      await resetChatContext(ctx.chat.id);
    }

    for (const msg of sent) {
      await rememberMessage(
        ctx.chat.id,
        toSavedMessage(msg, { botId: ctx.me.id, isFromMe: true }),
      );
    }

    // Стикер идёт последним: порядок задаётся здесь, а не тем, на каком
    // шаге модель дёрнула тул. К отказу модерации стикер не клеим.
    if (!moderated) {
      await sendQueuedSticker(ctx, outbox, { replyToUser: sent.length === 0 });
    }
  } catch (error) {
    console.error("Ошибка в обработчике сообщения:", error);
    const message = error instanceof Error ? error.message : String(error);
    // Текст ошибки бывает длиннее лимита, и тогда падала уже сама
    // отправка ошибки. Разбивать простыню незачем — обрезаем.
    await ctx
      .reply(`Ошибка: ${message}`.slice(0, TELEGRAM_MESSAGE_LIMIT))
      .catch(() => {});
  }
}
