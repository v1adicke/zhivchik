import type { Api } from "grammy";
import type { PhotoSize } from "@grammyjs/types";

export type DownloadedImage = {
  image: Uint8Array;
  mediaType: string;
};

/** Самый крупный вариант фото из тех, что прислал Telegram. */
export function getLargestPhoto(
  photos: PhotoSize[] | undefined,
): PhotoSize | null {
  if (!photos?.length) {
    return null;
  }
  return photos.reduce((largest, photo) =>
    photo.width * photo.height > largest.width * largest.height
      ? photo
      : largest,
  );
}

/**
 * Определяет mime по расширению из file_path. Возвращает undefined для
 * форматов, которые vision-модели не читают: .tgs (анимированный стикер)
 * и .webm (видео-стикер).
 */
export function getImageMediaType(
  filePath: string | undefined,
): string | undefined {
  if (!filePath) {
    return undefined;
  }
  if (filePath.endsWith(".png")) {
    return "image/png";
  }
  if (filePath.endsWith(".webp")) {
    return "image/webp";
  }
  if (filePath.endsWith(".jpg") || filePath.endsWith(".jpeg")) {
    return "image/jpeg";
  }
  return undefined;
}

export async function downloadTelegramImage(
  api: Api,
  fileId: string,
): Promise<DownloadedImage | null> {
  const file = await api.getFile(fileId);
  if (!file.file_path) {
    return null;
  }

  const mediaType = getImageMediaType(file.file_path);
  if (!mediaType) {
    return null;
  }

  const token = process.env.TELEGRAM_API_KEY;
  if (!token) {
    return null;
  }

  const response = await fetch(
    `https://api.telegram.org/file/bot${token}/${file.file_path}`,
  );
  if (!response.ok) {
    throw new Error(`Telegram file download failed: ${response.status}`);
  }

  return {
    image: new Uint8Array(await response.arrayBuffer()),
    mediaType,
  };
}
