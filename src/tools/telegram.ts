import { tool, type ToolSet } from "ai";
import { InputFile, type Api } from "grammy";
import type { ReactionType } from "@grammyjs/types";
import { z } from "zod";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { getOpenRouterKey, getTtsSettings } from "../ai/model-registry";
import { getConfig } from "../config";
import { generateImage, type ToolImage } from "./images";
import { toSpeechInput, withoutVoiceTags } from "./voice-tags";
import { addNote, rememberMessage } from "../memory";
import { enrichMediaLabel, toSavedMessage } from "../session";
import {
  getStickerById,
  searchStickers,
  type StickerEntry,
} from "../stickers/library";
import { STICKER_SEARCH_LIMIT } from "../types";

export const TELEGRAM_REACTIONS = [
  "👍",
  "👎",
  "❤",
  "🔥",
  "🥰",
  "👏",
  "😁",
  "🤔",
  "🤯",
  "😱",
  "🤬",
  "😢",
  "🎉",
  "🤩",
  "🤮",
  "💩",
  "🙏",
  "👌",
  "🤡",
  "😍",
  "💯",
  "🤣",
  "⚡",
  "🏆",
  "💔",
  "😈",
  "😭",
  "👀",
  "😡",
] as const;

const GEMINI_TTS_OUTPUT_FORMAT = "pcm";
const GEMINI_TTS_SAMPLE_RATE = 24000;
const GEMINI_TTS_CHANNELS = 1;
const TTS_TIMEOUT_MS = 120_000;
const FFMPEG_PATHS = [
  process.env.FFMPEG_PATH,
  "/opt/homebrew/bin/ffmpeg",
  "/usr/local/bin/ffmpeg",
  "/usr/bin/ffmpeg",
  "ffmpeg",
].filter((path): path is string => Boolean(path));
const execFileAsync = promisify(execFile);

type ChatAction =
  | "typing"
  | "record_video"
  | "upload_video"
  | "record_voice"
  | "upload_voice"
  | "upload_document"
  | "upload_photo"
  | "choose_sticker"
  | "find_location"
  | "record_video_note"
  | "upload_video_note";

export const TELEGRAM_TOOL_DEFINITIONS = [
  {
    name: "reactToMessage",
    description:
      "Set one Telegram emoji reaction on the user's message when a reaction is more natural than a text reply.",
    suppressesTextResponse: false,
  },
  {
    name: "searchStickers",
    description:
      "Search the sticker library by meaning to find a sticker that fits the moment.",
    suppressesTextResponse: false,
  },
  {
    name: "sendSticker",
    description:
      "Reply with one of the available Telegram stickers instead of a text reply.",
    suppressesTextResponse: true,
  },
  {
    name: "sendNoMessage",
    description:
      "Finish without sending a text message. Use after a reaction, sticker, or voice message, or when no text reply is needed.",
    suppressesTextResponse: true,
  },
  {
    name: "noteForMemory",
    description:
      "Note a request to remember or forget something. Call only when someone asks directly to remember or forget it.",
    suppressesTextResponse: false,
  },
  {
    name: "generateVoiceMessage",
    description:
      "Generate a short spoken audio reply from text and send it as a Telegram voice message.",
    suppressesTextResponse: true,
  },
  {
    name: "generateImage",
    description:
      "Draw an image or edit the attached one and send it as a Telegram photo.",
    suppressesTextResponse: true,
  },
] as const;

/**
 * Намерения, которые тулы регистрируют вместо немедленной отправки.
 * Нужно, чтобы порядок сообщений задавался обработчиком, а не тем,
 * на каком шаге модель вызвала тул.
 */
export type TelegramOutbox = {
  sticker?: { stickerId: string };
};

export type TelegramToolContext = {
  api: Api;
  chatId: number | string;
  messageId: number;
  messageThreadId?: number;
  /** Кто написал сообщение: заметки памяти хранят автора просьбы. */
  fromId?: number;
  images?: ToolImage[];
  /** Куда тулы складывают отложенные действия. */
  outbox?: TelegramOutbox;
  /** Стикеры, доступные модели на выбор. Пусто — тул не даётся. */
  stickerCandidates?: StickerEntry[];
  /**
   * Давать ли searchStickers в незваном режиме. Тул не терминальный, и
   * каждый вызов стоит лишнего запроса с полным промптом, поэтому он
   * оправдан только когда библиотека не влезла в список кандидатов
   * целиком — иначе модель и так видит каждый стикер.
   */
  allowStickerSearch?: boolean;
  /**
   * "unprompted" — бот влезает в разговор без приглашения. Тогда у него
   * есть ровно два выхода: стикер или тишина, поэтому всё остальное
   * (текст, реакции, голосовое, запоминание фактов) недоступно.
   */
  mode?: "invited" | "unprompted";
};

function formatStickerCandidates(entries: StickerEntry[]): string {
  return entries
    .map(
      (entry) =>
        `${entry.id}: ${entry.description}${
          entry.emoji ? ` ${entry.emoji}` : ""
        }`,
    )
    .join("\n");
}

async function generateGeminiSpeech({
  text,
  instructions,
}: {
  text: string;
  instructions?: string;
}): Promise<{ audio: Uint8Array; format: string }> {
  const apiKey = getOpenRouterKey();
  if (!apiKey) {
    throw new Error("OpenRouter key is required for TTS.");
  }

  const tts = getTtsSettings();
  const response = await fetch("https://openrouter.ai/api/v1/audio/speech", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: tts.model,
      // input звучит дословно, поэтому манера речи идёт отдельным полем
      input: toSpeechInput(text),
      ...(instructions ? { instructions } : {}),
      voice: tts.voice,
      response_format: GEMINI_TTS_OUTPUT_FORMAT,
    }),
    signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    throw new Error(
      `OpenRouter TTS failed: ${response.status} ${response.statusText}${
        errorText ? `: ${errorText}` : ""
      }`,
    );
  }

  return convertPcmToOggOpus(new Uint8Array(await response.arrayBuffer()));
}

async function convertPcmToOggOpus(
  pcm: Uint8Array,
): Promise<{ audio: Uint8Array; format: string }> {
  const dir = await mkdtemp(join(tmpdir(), "zhivchik-tts-"));
  const inputPath = join(dir, "voice.pcm");
  const outputPath = join(dir, "voice.ogg");

  try {
    await writeFile(inputPath, pcm);
    await runFfmpeg([
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "s16le",
      "-ar",
      String(GEMINI_TTS_SAMPLE_RATE),
      "-ac",
      String(GEMINI_TTS_CHANNELS),
      "-i",
      inputPath,
      "-c:a",
      "libopus",
      "-b:a",
      "32k",
      "-vbr",
      "on",
      outputPath,
    ]);

    return {
      audio: new Uint8Array(await readFile(outputPath)),
      format: "ogg",
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runFfmpeg(args: string[]): Promise<void> {
  const errors: string[] = [];

  for (const ffmpegPath of FFMPEG_PATHS) {
    try {
      await execFileAsync(ffmpegPath, args);
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${ffmpegPath}: ${message}`);
    }
  }

  throw new Error(
    `ffmpeg executable not found or failed. Set FFMPEG_PATH. Tried: ${errors.join(
      " | ",
    )}`,
  );
}

export function createTelegramTools({
  api,
  chatId,
  messageId,
  messageThreadId,
  fromId,
  images,
  outbox,
  stickerCandidates = [],
  allowStickerSearch = false,
  mode = "invited",
}: TelegramToolContext): ToolSet {
  const replyParameters = { message_id: messageId };
  const unprompted = mode === "unprompted";

  // платные генерации не ретраим: упало — пусть модель ответит текстом
  const failed = new Set<string>();
  const withoutRetry = async <T>(
    name: string,
    task: () => Promise<T>,
  ): Promise<T> => {
    if (failed.has(name)) {
      throw new Error(
        `${name} already failed for this message. Do not call it again, reply with text.`,
      );
    }
    try {
      return await task();
    } catch (error) {
      failed.add(name);
      throw error;
    }
  };

  const withChatAction = async <T>(
    action: ChatAction,
    task: () => Promise<T>,
  ): Promise<T> => {
    await api
      .sendChatAction(chatId, action, { message_thread_id: messageThreadId })
      .catch(() => {});

    const actionInterval = setInterval(() => {
      api
        .sendChatAction(chatId, action, { message_thread_id: messageThreadId })
        .catch(() => {});
    }, 4000);

    try {
      return await task();
    } finally {
      clearInterval(actionInterval);
    }
  };

  const tools: ToolSet = {
    reactToMessage: tool({
      description:
        "Set one Telegram emoji reaction on the user's message when a reaction is more natural than a text reply.",
      inputSchema: z.object({
        emoji: z
          .enum(TELEGRAM_REACTIONS)
          .describe("The Telegram reaction emoji to set."),
        isBig: z
          .boolean()
          .optional()
          .describe("Use a big reaction animation when it fits the message."),
      }),
      execute: async ({ emoji, isBig }) => {
        api
          .setMessageReaction(
            chatId,
            messageId,
            [{ type: "emoji", emoji } satisfies ReactionType],
            { is_big: isBig },
          )
          .catch((error: unknown) => {
            console.error("[tool reactToMessage] failed:", error);
          });

        return { ok: true, reaction: emoji };
      },
    }),

    sendNoMessage: tool({
      description:
        "Finish without sending a text message. Use after a reaction, sticker, or voice message, or when no text reply is needed.",
      inputSchema: z.object({
        reason: z
          .string()
          .min(1)
          .max(160)
          .optional()
          .describe("Short internal reason why no text reply is needed."),
      }),
      execute: async ({ reason }) => {
        return { ok: true, noMessage: true, reason };
      },
    }),

    noteForMemory: tool({
      description:
        "Note a request to remember or forget something, to be handled in the chat's nightly memory update. Call only when someone asks directly to remember or forget it. Do not use it for facts nobody asked to remember or for one-off messages.",
      inputSchema: z.object({
        kind: z
          .enum(["remember", "forget"])
          .describe("remember to keep something, forget to drop it."),
        text: z
          .string()
          .min(3)
          .max(500)
          .describe(
            "A concise statement of what to remember or forget, in the words of the request.",
          ),
      }),
      execute: async ({ kind, text }) => {
        const saved = addNote({ chatId, kind, text, authorId: fromId });
        return { ok: true, id: saved.id, kind: saved.kind, text: saved.text };
      },
    }),

    generateVoiceMessage: tool({
      description:
        "Generate a short spoken audio reply from text and send it as a Telegram voice message with Gemini TTS. The text is read aloud word for word, so emotion, tone and pace go to instructions, never to the text.",
      inputSchema: z.object({
        text: z
          .string()
          .min(1)
          .max(900)
          .describe(
            "Only the words to say out loud. For a momentary sound add an inline tag in angle brackets, in English: <laugh>, <giggle>, <sigh>, <gasp>, <cry>, <scream>, <whispers>. For a pause write an ellipsis. Use them only when they fit the reply.",
          ),
        instructions: z
          .string()
          .min(1)
          .max(300)
          .optional()
          .describe(
            'Optional delivery for the whole message, a short phrase in English: emotion, tone, pace or volume, for example "joyful, shouting" or "slow sad whisper". It is not spoken.',
          ),
      }),
      execute: async ({ text, instructions }) => {
        const audio = await withoutRetry("generateVoiceMessage", () =>
          withChatAction("record_voice", () =>
            generateGeminiSpeech({ text, instructions }),
          ),
        );

        const sent = await api.sendVoice(
          chatId,
          new InputFile(audio.audio, `voice.${audio.format}`),
          {
            message_thread_id: messageThreadId,
            reply_parameters: replyParameters,
          },
        );
        await rememberMessage(chatId, {
          ...toSavedMessage(sent, { isFromMe: true }),
          text: withoutVoiceTags(text),
        });

        return { ok: true, messageId: sent.message_id };
      },
    }),

    generateImage: tool({
      description: `Draw a picture and send it as a Telegram photo instead of a text reply. Use it when someone asks you to draw, generate or edit an image.${
        images?.length
          ? ` The message has ${images.length} attached image(s): set editAttached to edit or restyle them.`
          : ""
      }`,
      inputSchema: z.object({
        prompt: z
          .string()
          .min(3)
          .max(2000)
          .describe(
            "Detailed description of the picture in English. Any text that must appear in the picture goes in quotes, in its original language.",
          ),
        editAttached: z
          .boolean()
          .optional()
          .describe("Use the attached images as the source to edit."),
        caption: z
          .string()
          .max(1024)
          .optional()
          .describe(
            "Optional short caption under the photo, in your own voice.",
          ),
      }),
      execute: async ({ prompt, editAttached, caption }) => {
        if (editAttached && !images?.length) {
          throw new Error("There is no attached image to edit.");
        }

        const image = await withoutRetry("generateImage", () =>
          withChatAction("upload_photo", () =>
            generateImage({
              prompt,
              sources: editAttached ? images : undefined,
            }),
          ),
        );

        const sent = await api.sendPhoto(
          chatId,
          new InputFile(image, "image.png"),
          {
            caption,
            message_thread_id: messageThreadId,
            reply_parameters: replyParameters,
          },
        );
        const saved = toSavedMessage(sent, { isFromMe: true });
        await rememberMessage(chatId, {
          ...saved,
          media:
            saved.media && enrichMediaLabel(saved.media, prompt.slice(0, 200)),
        });

        return { ok: true, messageId: sent.message_id };
      },
    }),
  };

  const { features } = getConfig();
  if (!features.voice) {
    delete tools.generateVoiceMessage;
  }
  if (!features.images) {
    delete tools.generateImage;
  }

  // Тул собирается на каждое сообщение из отобранных кандидатов: держать
  // всю библиотеку в enum и в описании — это тысячи токенов в каждом
  // запросе и разъезжающаяся точность выбора.
  if (outbox && stickerCandidates.length > 0) {
    tools.searchStickers = tool({
      description:
        "Search the sticker library by meaning. Use it when you decided a sticker would land but none of the ones listed in sendSticker fits — describe the vibe, emotion, or subject you want and you get back matching sticker ids.",
      inputSchema: z.object({
        query: z
          .string()
          .min(2)
          .max(200)
          .describe(
            "What the sticker should convey, in Russian. E.g. «недоверчивое удивление» or «кот».",
          ),
      }),
      execute: async ({ query }) => {
        const found = await searchStickers({
          query,
          limit: STICKER_SEARCH_LIMIT,
        });
        return {
          count: found.length,
          stickers: found.map((entry) => ({
            id: entry.id,
            description: entry.description,
            emoji: entry.emoji,
          })),
        };
      },
    });

    tools.sendSticker = tool({
      description: `Reply with a sticker INSTEAD of a text reply — calling this means you send no text at all, so never use it when the message needs words.\nUse it when the user explicitly asks for a sticker, or when a sticker nails the moment better than anything you could write. Judge the fit yourself from the descriptions.\nIf nothing here fits but you still want a sticker, call searchStickers and send an id it returns.\nAvailable stickers:\n${formatStickerCandidates(
        stickerCandidates,
      )}`,
      inputSchema: z.object({
        stickerId: z
          .string()
          .min(1)
          .describe(
            "The id of the sticker to send: either from the list above or from searchStickers results.",
          ),
      }),
      execute: async ({ stickerId }) => {
        const entry = await getStickerById(stickerId);
        if (!entry || entry.status !== "ready") {
          throw new Error(
            `No sticker with id "${stickerId}". Call searchStickers to see what exists.`,
          );
        }

        outbox.sticker = { stickerId };
        return { ok: true, queued: true, stickerId };
      },
    });
  }

  // Незваным бот может только кинуть стикер или промолчать. Убираем
  // остальное здесь, а не собираем отдельный набор, чтобы определения
  // тулов не разъезжались по двум веткам.
  //
  // searchStickers даётся только при allowStickerSearch: он НЕ
  // терминальный, и поиск стоит ещё одного запроса с полным промптом.
  // Пока библиотека влезает в список кандидатов целиком, искать в ней
  // нечего — модель уже видит каждый стикер.
  if (unprompted) {
    const allowed = new Set(["sendSticker", "sendNoMessage"]);
    if (allowStickerSearch) {
      allowed.add("searchStickers");
    }
    for (const name of Object.keys(tools)) {
      if (!allowed.has(name)) {
        delete tools[name];
      }
    }
  }

  return tools;
}
