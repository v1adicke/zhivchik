import type { Api } from "grammy";
import type { Sticker } from "@grammyjs/types";
import { describeSticker } from "../ai/describe-image";
import { downloadTelegramImage } from "../telegram-files";
import {
  getStickersAwaitingDescription,
  rememberSticker,
  setStickerDescription,
  type StickerEntry,
} from "./library";

/**
 * Стикеры, для которых описание уже генерится. Держим промис, а не флаг:
 * архив чата ждёт то же самое описание, что и библиотека, и второй раз
 * гонять Грока по тому же стикеру незачем.
 */
const inFlight = new Map<string, Promise<string | null>>();

/**
 * Какой файл скармливать vision-модели. Анимированные и видео-стикеры
 * приходят как .tgs и .webm — их модель не прочитает, поэтому берём
 * статичную превьюшку.
 */
function describableFileId(entry: StickerEntry): string | undefined {
  return entry.kind === "static" ? entry.fileId : entry.thumbnailFileId;
}

async function runDescription(
  api: Api,
  entry: StickerEntry,
): Promise<string | null> {
  try {
    const fileId = describableFileId(entry);
    if (!fileId) {
      throw new Error("no describable file for sticker");
    }

    const image = await downloadTelegramImage(api, fileId);
    if (!image) {
      throw new Error("sticker file is not a readable image");
    }

    const description = await describeSticker({
      image,
      emoji: entry.emoji,
      setName: entry.setName,
    });

    await setStickerDescription({
      id: entry.id,
      description,
      status: "ready",
    });
    return description;
  } catch (error) {
    console.error(`[stickers] не удалось описать ${entry.id}:`, error);

    // Рабочее описание неудачной попыткой не затираем: стикер без
    // описания выпадает из подбора совсем, а перегенерацию по /recapture
    // легко запустить на моргнувшей vision-модели.
    if (!entry.description) {
      await setStickerDescription({
        id: entry.id,
        description: null,
        status: "failed",
      });
    }
    return null;
  }
}

function generateDescription(
  api: Api,
  entry: StickerEntry,
): Promise<string | null> {
  const running = inFlight.get(entry.id);
  if (running) {
    return running;
  }

  const job = runDescription(api, entry).finally(() => {
    inFlight.delete(entry.id);
  });
  inFlight.set(entry.id, job);
  return job;
}

/**
 * Запоминает стикер из чата и отдаёт его описание, дожидаясь фоновой
 * генерации, если она идёт. Архиву чата нужно то же описание, что и
 * библиотеке.
 *
 * countSeen — засчитать показ в seenCount. Реплай на старый стикер
 * показом не считается, иначе счётчик раздувают ответы, а не сам стикер.
 */
export async function ensureStickerDescription(
  api: Api,
  sticker: Sticker,
  { countSeen }: { countSeen: boolean },
): Promise<string | null> {
  const { entry } = await rememberSticker(sticker, { countSeen });
  if (entry.status === "ready" && entry.description) {
    return entry.description;
  }

  return generateDescription(api, entry);
}

/**
 * Описывает стикер заново, даже если описание уже есть. Нужно команде
 * /recapture: описание пишет LLM, и иногда она промахивается мимо смысла
 * или мема, а от описания зависит, когда бот этот стикер кинет.
 *
 * Стикер, которого ещё нет в библиотеке, попутно заводится: middleware
 * ингестит вложения фоном, и на свежий стикер команда легко успевает
 * раньше. Показ при этом не засчитываем — команда не показ.
 */
export async function recaptureStickerDescription(
  api: Api,
  sticker: Sticker,
): Promise<{
  entry: StickerEntry;
  previous: string | null;
  description: string | null;
}> {
  const { entry } = await rememberSticker(sticker, { countSeen: false });

  // entry — живой объект библиотеки, генерация перезапишет ему описание,
  // поэтому прежнее значение снимаем до неё.
  const previous = entry.description;
  const description = await generateDescription(api, entry);

  return { entry, previous, description };
}

/**
 * Догоняет стикеры без описания при старте: бот мог упасть между
 * сохранением и генерацией, а vision-модель — моргнуть. Без догона такой
 * стикер навсегда остался бы невидимым для подбора.
 */
export async function resumeStickerDescriptions(api: Api): Promise<void> {
  const awaiting = await getStickersAwaitingDescription();
  if (awaiting.length === 0) {
    return;
  }

  console.log(`[stickers] догоняю описания: ${awaiting.length}`);
  for (const entry of awaiting) {
    void generateDescription(api, entry);
  }
}
