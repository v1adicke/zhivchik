import { generateObject } from "ai";
import { z } from "zod";
import { getServiceModel } from "../ai/model-registry";
import { getConfig } from "../config";
import type { BotConfig } from "../config/types";
import { STICKER_SHORTLIST_LIMIT } from "../types";
import {
  getUsableStickers,
  pickStickerCandidates,
  type StickerEntry,
} from "./library";

export type StickerSelection = {
  /** Что уйдёт модели в описание тула sendSticker. */
  candidates: StickerEntry[];
  /** Влезла ли библиотека целиком — тогда отбирать было не по чему. */
  complete: boolean;
  /** Отбирала ли модель по смыслу (иначе — по словам и популярности). */
  semantic: boolean;
};

const shortlistSchema = z.object({
  stickerIds: z
    .array(z.string())
    .describe("id подходящих стикеров, самые уместные первыми"),
});

export function buildStickerPickerPrompt({
  name,
  description,
}: BotConfig): string {
  return `Ты подбираешь стикеры для чат-бота, который отыгрывает ${name} — ${description}.
Тебе дают сообщение из чата и каталог стикеров с описаниями. Верни id тех, которые уместно кинуть в ответ на это сообщение.
Отбирай по смыслу и настроению, а не по совпадению слов: описание «кот с растерянной мордой» подходит под растерянность, даже если слова «кот» в сообщении нет.
Порядок важен — самые уместные первыми. Бери только то, что действительно ложится; если подходит три стикера, верни три, а не двадцать.
Если не подходит вообще ничего, верни пустой список. Не выдумывай id, которых нет в каталоге.`;
}

function formatCatalog(entries: StickerEntry[]): string {
  return entries.map((entry) => `${entry.id}: ${entry.description}`).join("\n");
}

async function askModelForShortlist(
  query: string,
  usable: StickerEntry[],
): Promise<StickerEntry[]> {
  const result = await generateObject({
    model: getServiceModel("stickerPicker"),
    schema: shortlistSchema,
    system: buildStickerPickerPrompt(getConfig()),
    temperature: 0,
    // Ответ — короткий список id, но модель reasoning-овая, и на тесном
    // лимите она обрывала JSON на полуслове.
    maxOutputTokens: 800,
    prompt: [
      "Сообщение из чата:",
      query,
      "",
      `Каталог стикеров (не больше ${STICKER_SHORTLIST_LIMIT} в ответе):`,
      formatCatalog(usable),
    ].join("\n"),
  });

  // Модель вполне может выдумать id, поэтому сверяем с каталогом.
  const byId = new Map(usable.map((entry) => [entry.id, entry]));
  return result.object.stickerIds
    .map((id) => byId.get(id))
    .filter((entry): entry is StickerEntry => entry != null)
    .slice(0, STICKER_SHORTLIST_LIMIT);
}

/**
 * Отбирает стикеры, которые увидит основная модель.
 *
 * Пока библиотека влезает в лимит — уходит целиком, и никакого отбора не
 * нужно: пусть решает та модель, что пишет ответ. Когда переросла, отбор
 * делает дешёвая модель по смыслу описаний. Раньше на этом месте было
 * совпадение слов сырого сообщения с описаниями: на «ну и хуйню вы
 * придумали» оно не находило ничего и отдавало просто популярные.
 *
 * Любой сбой отбора роняет нас обратно на слова и популярность —
 * молчание из-за недоступной служебной модели было бы хуже.
 */
export async function selectStickerCandidates({
  query,
  limit,
}: {
  query: string;
  limit: number;
}): Promise<StickerSelection> {
  const usable = await getUsableStickers();

  if (usable.length <= limit) {
    return { candidates: usable, complete: true, semantic: false };
  }

  const fallback = async (): Promise<StickerSelection> => ({
    candidates: await pickStickerCandidates({ query, limit }),
    complete: false,
    semantic: false,
  });

  // Без текста отбирать не по чему: у сообщения могло не быть ни подписи,
  // ни слов — только картинка или стикер.
  if (query.trim().length === 0) {
    return fallback();
  }

  try {
    const picked = await askModelForShortlist(query, usable);
    if (picked.length > 0) {
      return {
        candidates: picked.slice(0, limit),
        complete: false,
        semantic: true,
      };
    }
  } catch (error) {
    console.error("[stickers] отбор кандидатов не удался:", error);
  }

  return fallback();
}

/**
 * Стикеры для ответа. Большую библиотеку модель с тулами ищет сама, когда уже
 * решила кинуть стикер: почти все ответы обходятся без него, а отбор стоил
 * запроса со всем каталогом. Порядок по id, чтобы описание тула не менялось
 * от ответа к ответу и попадало в кэш провайдера.
 */
export async function stickersForReply({
  query,
  limit,
  tools,
}: {
  query: string;
  limit: number;
  tools: boolean;
}): Promise<{
  stickerCandidates: StickerEntry[];
  allowStickerSearch: boolean;
}> {
  if (!tools) {
    const { candidates } = await selectStickerCandidates({ query, limit });
    return { stickerCandidates: candidates, allowStickerSearch: false };
  }
  const usable = await getUsableStickers();
  return usable.length > limit
    ? { stickerCandidates: [], allowStickerSearch: true }
    : {
        stickerCandidates: usable.sort((a, b) => a.id.localeCompare(b.id)),
        allowStickerSearch: false,
      };
}
