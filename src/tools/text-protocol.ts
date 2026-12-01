import type { ReactionType } from "@grammyjs/types";
import { addNote } from "../memory";
import { getStickerById, type StickerEntry } from "../stickers/library";
import { TELEGRAM_REACTIONS, type TelegramToolContext } from "./telegram";

/**
 * Тулы для моделей, у которых их нет.
 *
 * Яндексовые эндпоинты принимают tools в запросе и показывают их модели,
 * но обратно структурированный вызов не присылают — в текст утекает
 * пересказ инструкции. Здесь вместо этого договорённость на словах:
 * модель пишет маркер строкой, мы вырезаем его из ответа и выполняем
 * сами. Так тулы и работали до появления function calling.
 *
 * Только односторонние действия: всё, что требует ответа модели на
 * результат (поиск стикеров), потребовало бы второго запроса.
 */
const MARKER_PATTERN =
  /\[\[\s*(стикер|реакция|запомнить|забыть)\s*:\s*([^\]]+?)\s*\]\]/gu;

const REACTIONS = new Set<string>(TELEGRAM_REACTIONS);

export function buildTextProtocolPrompt(stickers: StickerEntry[]): string {
  const lines = [
    "[ДЕЙСТВИЯ]",
    "Кроме обычного текста ты можешь совершить действие — для этого напиши в ответе особую строку. Из сообщения она вырезается, собеседник её не увидит.",
    "[[реакция: 👍]] — поставить реакцию на сообщение собеседника. Сочетается с текстом.",
    "[[запомнить: факт]] — запомнить про этот чат что-то устойчивое: имена, привычки, договорённости. Только если об этом прямо попросили, не для разовых реплик.",
    "[[забыть: о чём]] — забыть что-то, если об этом прямо попросили.",
  ];

  if (stickers.length > 0) {
    lines.push(
      "[[стикер: id]] — отправить стикер ВМЕСТО текста. Отправил стикер — значит промолчал словами, поэтому больше ничего в ответе не пиши.",
    );
  }

  lines.push(
    "Пиши строку ровно так, с двойными квадратными скобками. Других действий у тебя нет — не выдумывай их и не описывай словами то, чего не можешь.",
    "Чтобы промолчать, верни пустой ответ.",
  );

  if (stickers.length > 0) {
    lines.push(
      "",
      "Доступные стикеры (id: описание):",
      stickers
        .map(
          (entry) =>
            `${entry.id}: ${entry.description}${
              entry.emoji ? ` ${entry.emoji}` : ""
            }`,
        )
        .join("\n"),
    );
  }

  return lines.join("\n");
}

type ParsedMarker = { kind: string; value: string };

function parseMarkers(text: string): {
  markers: ParsedMarker[];
  cleaned: string;
} {
  const markers: ParsedMarker[] = [];

  const cleaned = text
    .replace(MARKER_PATTERN, (_full, kind: string, value: string) => {
      markers.push({ kind, value: value.trim() });
      return "";
    })
    // После вырезания остаются пустые строки и двойные пробелы.
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { markers, cleaned };
}

async function applyMarker(
  marker: ParsedMarker,
  context: TelegramToolContext,
): Promise<void> {
  const { api, chatId, messageId, outbox } = context;

  if (marker.kind === "реакция") {
    if (!REACTIONS.has(marker.value)) {
      console.error(`[text-protocol] неизвестная реакция: ${marker.value}`);
      return;
    }
    await api
      .setMessageReaction(chatId, messageId, [
        { type: "emoji", emoji: marker.value } as ReactionType,
      ])
      .catch((error: unknown) => {
        console.error("[text-protocol] реакция не поставилась:", error);
      });
    return;
  }

  if (marker.kind === "запомнить" || marker.kind === "забыть") {
    const text = marker.value;
    if (text.length < 3 || text.length > 500) {
      return;
    }
    addNote({
      chatId,
      kind: marker.kind === "запомнить" ? "remember" : "forget",
      text,
      authorId: context.fromId,
    });
    return;
  }

  // Стикер кладём в outbox, а не отправляем: порядок сообщений задаёт
  // обработчик, ровно как для нативного sendSticker.
  if (!outbox) {
    return;
  }
  const entry = await getStickerById(marker.value);
  if (!entry || entry.status !== "ready") {
    console.error(`[text-protocol] неизвестный стикер: ${marker.value}`);
    return;
  }
  outbox.sticker = { stickerId: entry.id };
}

/**
 * Выполняет действия, о которых модель попросила маркерами, и возвращает
 * текст без них. Маркеры не должны доехать до собеседника, даже если
 * действие не удалось.
 */
export async function applyTextProtocol({
  text,
  context,
}: {
  text: string;
  context: TelegramToolContext;
}): Promise<string> {
  const { markers, cleaned } = parseMarkers(text);

  for (const marker of markers) {
    try {
      await applyMarker(marker, context);
    } catch (error) {
      console.error(`[text-protocol] ${marker.kind} не удалось:`, error);
    }
  }

  // Стикер взаимоисключающий с текстом — как и у нативного sendSticker.
  return context.outbox?.sticker ? "" : cleaned;
}
