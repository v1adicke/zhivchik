import type { PhotoSize, Sticker } from "@grammyjs/types";
import { askChatStream } from "./ai/chat";
import { describeImage } from "./ai/describe-image";
import { supportsTools, supportsVision } from "./ai/model-registry";
import { buildChatContext } from "./context";
import { recordMentions, rememberMessage, resetChatContext } from "./memory";
import { getConfig } from "./config";
import type { PluginReply, ReplyInfo } from "./plugins";
import { findRefusal, formatRefusal } from "./refusal";
import { getSessionModelId, toSavedMessage } from "./session";
import { getStickerById } from "./stickers/library";
import { stickersForReply } from "./stickers/select";
import { downloadTelegramImage, getLargestPhoto } from "./telegram-files";
import { replyInChunks, TELEGRAM_MESSAGE_LIMIT } from "./telegram-text";
import type { TelegramOutbox } from "./tools";
import { STICKER_CANDIDATE_LIMIT, type MyContext } from "./types";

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

  const { name, aliases } = getConfig();
  return isAddressedByName(text, [name, ...aliases]);
}

export function isAddressedByName(text: string, names: string[]): boolean {
  return names
    .filter(Boolean)
    .some((name) =>
      new RegExp(
        `(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`,
        "iu",
      ).test(text),
    );
}

export function stripAddress(
  text: string,
  names: string[],
  botUsername?: string,
): string {
  let result = text;
  for (const name of names.filter(Boolean)) {
    result = result.replace(
      new RegExp(
        `^\\s*${escapeRegExp(name)}(?=$|[^\\p{L}\\p{N}])[\\s,:-]*`,
        "iu",
      ),
      "",
    );
  }
  if (botUsername) {
    result = result.replace(
      new RegExp(`@${escapeRegExp(botUsername)}\\b`, "ig"),
      "",
    );
  }
  return result.trim();
}

export async function handleMessage(
  ctx: MyContext,
  pluginReply?: (info: ReplyInfo) => Promise<PluginReply | undefined>,
): Promise<void> {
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

    const config = getConfig();
    const cleanedText = stripAddress(
      originalText,
      [config.name, ...config.aliases],
      ctx.me.username,
    );

    const modelId = getSessionModelId(ctx.session);
    const vision = supportsVision(modelId);
    const repliedSticker = repliedMessage?.sticker;
    const stickerSummary = repliedSticker
      ? getStickerSummary(repliedSticker)
      : undefined;
    const userName = userMessage.from?.first_name || "Пользователь";

    const currentPhoto = getLargestPhoto(userMessage.photo);
    const repliedPhoto = repliedMessage
      ? getLargestPhoto(repliedMessage.photo)
      : null;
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

    const [context, stickerTools] = await Promise.all([
      buildChatContext({
        chatId: ctx.chat.id,
        targetMessageId: userMessage.message_id,
        query: userMessageText,
        chatType: ctx.chat.type,
        speakerId: userMessage.from?.id,
        addresseeId:
          repliedMessage?.from?.id === ctx.me.id
            ? undefined
            : repliedMessage?.from?.id,
        botId: ctx.me.id,
        botUsername: ctx.me.username,
        botName: ctx.me.first_name,
        mode: "reply",
      }),
      stickersForReply({
        query: userMessageText,
        limit: STICKER_CANDIDATE_LIMIT,
        tools: supportsTools(modelId),
      }),
    ]);
    context.target ??= toSavedMessage(userMessage, { botId: ctx.me.id });

    const plugin = await pluginReply?.({
      chatId: ctx.chat.id,
      chatType: ctx.chat.type,
      messageId: userMessage.message_id,
      threadId: userMessage.message_thread_id,
      fromId: userMessage.from?.id,
      fromName: userName,
      text: userMessageText,
      transcript: context.transcript,
    });

    const outbox: TelegramOutbox = {};

    const telegramToolContext = {
      api: ctx.api,
      chatId: ctx.chat.id,
      messageId: ctx.msg.message_id,
      messageThreadId: ctx.msg.message_thread_id,
      fromId: userMessage.from?.id,
      images: collectedImages,
      outbox,
      ...stickerTools,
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
          plugin,
        })) {
          fullText += chunk;
        }
      } finally {
        clearInterval(typingInterval);
      }

      if (fullText.trim().length > 0) {
        const refusal = findRefusal(fullText, config.refusalPhrases);
        const formattedText = refusal
          ? formatRefusal(fullText, refusal)
          : fullText;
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
        plugin,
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

        const refusal = findRefusal(fullText, config.refusalPhrases);
        if (refusal) {
          for (const msg of sent) {
            if (msg.text?.includes(refusal)) {
              await ctx.api
                .editMessageText(
                  msg.chat.id,
                  msg.message_id,
                  formatRefusal(msg.text, refusal),
                  { parse_mode: "HTML" },
                )
                .catch(() => {});
            }
          }
        }
      }
    }

    const moderated =
      findRefusal(fullText, config.refusalPhrases) !== undefined;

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
    if (context.memory && sent.length > 0) {
      recordMentions(ctx.chat.id, context.memory, fullText, new Date());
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
