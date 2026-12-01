import { generateText } from "ai";
import {
  getChatModel,
  MEDIA_VISION_MODEL_ID,
  VISION_MODEL_ID,
} from "./model-registry";

export type DescribableImage = {
  image: Uint8Array;
  mediaType?: string;
};

/** Больше параллельных описаний не запускаем: пачка стикеров не должна выстрелить залпом. */
const MAX_CONCURRENT_DESCRIPTIONS = 3;

let activeDescriptions = 0;
const waitingForSlot: Array<() => void> = [];

async function withDescriptionSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activeDescriptions >= MAX_CONCURRENT_DESCRIPTIONS) {
    await new Promise<void>((resolve) => {
      waitingForSlot.push(resolve);
    });
  }

  activeDescriptions++;
  try {
    return await task();
  } finally {
    activeDescriptions--;
    waitingForSlot.shift()?.();
  }
}

async function askVisionModel({
  modelId,
  system,
  prompt,
  image,
  maxOutputTokens,
}: {
  modelId: string;
  system: string;
  prompt: string;
  image: DescribableImage;
  maxOutputTokens: number;
}): Promise<string> {
  const result = await withDescriptionSlot(() =>
    generateText({
      model: getChatModel(modelId),
      system,
      maxOutputTokens,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            {
              type: "image",
              image: image.image,
              mediaType: image.mediaType,
            },
          ],
        },
      ],
    }),
  );

  return result.text.trim();
}

/**
 * Короткое описание стикера для библиотеки. Пишется так, чтобы по нему
 * было понятно, когда стикер уместно кинуть, — именно по этому тексту
 * потом идёт подбор кандидатов и выбор модели.
 */
export async function describeSticker({
  image,
  emoji,
  setName,
}: {
  image: DescribableImage;
  emoji?: string;
  setName?: string;
}): Promise<string> {
  const hints = [
    emoji ? `Эмодзи стикера: ${emoji}.` : undefined,
    setName ? `Набор: ${setName}.` : undefined,
  ]
    .filter(Boolean)
    .join(" ");

  const description = await askVisionModel({
    modelId: MEDIA_VISION_MODEL_ID,
    system:
      "Ты описываешь стикеры для каталога. Отвечай одной строкой по-русски, без вступлений, кавычек и markdown.",
    prompt: [
      "Опиши этот стикер: что на нём изображено и какую эмоцию или реакцию он выражает.",
      "Формулируй так, чтобы по описанию было понятно, в какой момент разговора его уместно кинуть.",
      "Максимум 15 слов.",
      hints,
    ]
      .filter(Boolean)
      .join(" "),
    image,
    maxOutputTokens: 120,
  });

  if (!description) {
    throw new Error("Vision model returned an empty sticker description");
  }

  return description;
}

/** Что за вложение описываем — влияет на формулировку запроса. */
export type AttachmentKind =
  | "photo"
  | "animation"
  | "video"
  | "video_note"
  | "document";

const ATTACHMENT_SUBJECT: Record<AttachmentKind, string> = {
  photo: "фотографию из чата",
  animation: "первый кадр гифки",
  video: "превью видео",
  video_note: "превью видеокружка",
  document: "превью файла",
};

/**
 * Описание вложения для архива чата. Попадает в транскрипт вместо голого
 * «[фото]», поэтому важнее суть и вайб, чем перечисление деталей: бот
 * должен понимать, о чём вообще был тот мем, когда о нём вспомнят позже.
 */
export async function describeAttachment({
  image,
  kind,
  caption,
}: {
  image: DescribableImage;
  kind: AttachmentKind;
  caption?: string;
}): Promise<string> {
  const subject = ATTACHMENT_SUBJECT[kind];
  const description = await askVisionModel({
    modelId: MEDIA_VISION_MODEL_ID,
    system:
      "Ты описываешь вложения из чата для архива, чтобы по описанию можно было вспомнить, что там было. Отвечай одной строкой по-русски, без вступлений, кавычек и markdown.",
    prompt: [
      `Опиши ${subject}: что на нём происходит и в чём соль.`,
      "Если это мем или скриншот — передай шутку и перескажи текст на картинке.",
      "Максимум 25 слов.",
      caption ? `Подпись автора: «${caption}».` : "",
    ]
      .filter(Boolean)
      .join(" "),
    image,
    maxOutputTokens: 200,
  });

  if (!description) {
    throw new Error("Vision model returned an empty attachment description");
  }

  return description;
}

/**
 * Описание картинки для моделей без vision: результат подкладывается
 * в текст сообщения, а отвечает уже выбранная пользователем модель.
 */
export async function describeImage(image: DescribableImage): Promise<string> {
  const description = await askVisionModel({
    modelId: VISION_MODEL_ID,
    system:
      "Ты описываешь изображения для собеседника, который их не видит. Отвечай по-русски, без вступлений и markdown.",
    prompt:
      "Опиши, что изображено на картинке: объекты, люди, текст, если он есть, общее настроение. Только то, что реально видно, без догадок. 1-3 предложения.",
    image,
    maxOutputTokens: 400,
  });

  if (!description) {
    throw new Error("Vision model returned an empty image description");
  }

  return description;
}
