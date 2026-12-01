import type { Api } from "grammy";
import type { Message } from "@grammyjs/types";
import { describeAttachment, type AttachmentKind } from "../ai/describe-image";
import { getArchivedMessage, updateMessageMedia } from "../memory";
import {
  describeMessage,
  enrichMediaLabel,
  isEnrichedMediaLabel,
} from "../session";
import { ensureStickerDescription } from "../stickers/ingest";
import { downloadTelegramImage, getLargestPhoto } from "../telegram-files";

type DescribableAttachment = {
  kind: AttachmentKind;
  /** Что качать: у видео и гифок — статичная превьюшка. */
  fileId: string;
  /** Ключ дедупликации: одну и ту же картинку описываем один раз. */
  fileUniqueId: string;
};

/**
 * Описания вложений, которые считаются прямо сейчас. Один и тот же файл
 * легко приходит дважды подряд — сообщением и внутри reply_to_message.
 */
const describeJobs = new Map<string, Promise<string | null>>();

/**
 * Выбирает вложение, которое Грок способен рассмотреть. Голосовые, аудио
 * и файлы без превью сюда не попадают: звук он не слышит, а описывать
 * имя файла смысла нет.
 */
function pickDescribableAttachment(
  message: Message,
): DescribableAttachment | null {
  const photo = getLargestPhoto(message.photo);
  if (photo) {
    return {
      kind: "photo",
      fileId: photo.file_id,
      fileUniqueId: photo.file_unique_id,
    };
  }

  if (message.animation?.thumbnail) {
    return {
      kind: "animation",
      fileId: message.animation.thumbnail.file_id,
      fileUniqueId: message.animation.file_unique_id,
    };
  }

  if (message.video?.thumbnail) {
    return {
      kind: "video",
      fileId: message.video.thumbnail.file_id,
      fileUniqueId: message.video.file_unique_id,
    };
  }

  if (message.video_note?.thumbnail) {
    return {
      kind: "video_note",
      fileId: message.video_note.thumbnail.file_id,
      fileUniqueId: message.video_note.file_unique_id,
    };
  }

  return null;
}

function describeOnce(
  key: string,
  task: () => Promise<string | null>,
): Promise<string | null> {
  const running = describeJobs.get(key);
  if (running) {
    return running;
  }

  const job = task()
    .catch((error: unknown) => {
      console.error(`[media] не удалось описать ${key}:`, error);
      return null;
    })
    .finally(() => {
      describeJobs.delete(key);
    });

  describeJobs.set(key, job);
  return job;
}

/**
 * Описывает вложение сообщения и дописывает описание в архив чата.
 * Работает фоном: к моменту ответа описание может быть ещё не готово,
 * но в транскрипт оно попадёт при следующем обращении к боту.
 *
 * isNewMessage — сообщение впервые попало в архив. Повторный заход
 * (реплай на старое фото, правка подписи) описание не пересчитывает
 * и стикер как увиденный второй раз не засчитывает.
 */
export async function ingestMessageMedia(
  api: Api,
  chatId: number | string,
  message: Message,
  { isNewMessage }: { isNewMessage: boolean },
): Promise<void> {
  const bareLabel = describeMessage(message).media;
  if (!bareLabel) {
    return;
  }

  // Уже описано: реплай на старое фото или правка подписи не должны
  // гонять Грока второй раз.
  const archived = await getArchivedMessage(chatId, message.message_id);
  if (archived?.media && isEnrichedMediaLabel(archived.media, bareLabel)) {
    return;
  }

  if (message.sticker) {
    const description = await ensureStickerDescription(api, message.sticker, {
      countSeen: isNewMessage,
    });
    if (description) {
      await updateMessageMedia({
        chatId,
        messageId: message.message_id,
        media: enrichMediaLabel(bareLabel, description),
      });
    }
    return;
  }

  const attachment = pickDescribableAttachment(message);
  if (!attachment) {
    return;
  }

  const description = await describeOnce(attachment.fileUniqueId, async () => {
    const image = await downloadTelegramImage(api, attachment.fileId);
    if (!image) {
      return null;
    }

    return describeAttachment({
      image,
      kind: attachment.kind,
      caption: message.caption,
    });
  });

  if (!description) {
    return;
  }

  await updateMessageMedia({
    chatId,
    messageId: message.message_id,
    media: enrichMediaLabel(bareLabel, description),
  });
}
