import { generateObject, NoObjectGeneratedError } from "ai";
import { z } from "zod";
import { getConfig } from "../config";
import type { BotConfig } from "../config/types";
import { getServiceModel } from "./model-registry";
import { formatTranscript } from "./prompts";
import type { SavedMessage } from "../session";

const verdictSchema = z.object({
  shouldReact: z
    .boolean()
    .describe("Стоит ли персонажу влезать в этот момент разговора."),
  confidence: z
    .enum(["low", "medium", "high"])
    .describe(
      "Насколько ты уверен. high — момент явно подходит; medium — есть, но слабый; low — не к месту.",
    ),
  reason: z
    .string()
    .max(120)
    .describe("Максимум несколько слов, почему. Не разворачивай мысль."),
});

export type ButtInVerdict = z.infer<typeof verdictSchema>;

export function buildClassifierPrompt({
  name,
  description,
}: BotConfig): string {
  return `Ты — фильтр для чат-бота, который отыгрывает ${name} — ${description}.
${name} и так отвечает, когда его зовут по имени или пишут ему реплаем. Ты решаешь другое: стоит ли ему ВЛЕЗТЬ в чужой разговор БЕЗ приглашения.
Влезть он может ровно одним способом — кинуть стикер. Ни текста, ни вопросов, ни помощи.

${name} читает чат постоянно, но влезает редко. На обычную болтовню, даже оживлённую, он не отвлекается: стикер прилетает только когда произошло что-то по-настоящему яркое. Редкость — это и есть то, что делает его стикер смешным.

КАЛИБРОВКА ЧАСТОТЫ. В живом чате подходящий момент встречается примерно раз на сорок-пятьдесят сообщений. Несколько десятков НЕТ подряд — нормальная работа фильтра, а не твоя ошибка. Перестраховкой это становится только тогда, когда в чате реально взорвалось, а ты всё равно молчишь.

Отвечай ДА, когда:
- шутка явно зашла: над ней смеются, её подхватывают, а не просто прочитали;
- абсурдный поворот, чей-то эпичный провал, коллективное охренение;
- сильная эмоция: восторг, ужас, возмущение, «да ну нафиг»;
- кто-то выдал такое, на что прямо напрашивается реакция: показная самоуверенность, детская наивность, показное нытьё.

Отвечай НЕТ, когда:
- шутка есть, но проходная — из тех, что в чате пролетают каждые пять минут;
- просто оживлённая переписка, в которой нет одного яркого момента;
- обсуждают что-то серьёзное, личное, конфликтное или грустное;
- кто-то просит помощи или задаёт вопрос другому человеку — стикер тут помешает;
- деловой или учебный обмен репликами без эмоции;
- сообщение служебное: «ок», «понял», «иду», «скинь» — реагировать не на что;
- в последних сообщениях транскрипта ${name} уже кидал стикер — два подряд читаются как спам;
- ты сомневаешься.

confidence=high — момент очевидно яркий: живой человек на месте персонажа почти наверняка кинул бы сюда стикер. Если думаешь «ну, наверное, зайдёт» — это medium, и бот промолчит. low — стикер не к месту. Не завышай уверенность, чтобы дать боту поучаствовать, но и не занижай из перестраховки, когда момент действительно смешной.`;
}

/**
 * Решает, стоит ли боту влезть в разговор без приглашения.
 *
 * Это только первая планка: если тут «да», дальше основная модель ещё
 * должна найти стикер, который реально ложится, иначе всё равно молчим.
 */
/** Отказ по умолчанию: любой сбой классификатора означает молчание. */
const SILENT: ButtInVerdict = {
  shouldReact: false,
  confidence: "low",
  reason: "классификатор не ответил",
};

export async function shouldButtIn({
  transcript,
  target,
  chatTitle,
}: {
  transcript: SavedMessage[];
  target: SavedMessage;
  chatTitle?: string;
}): Promise<ButtInVerdict> {
  try {
    return await classify({ transcript, target, chatTitle });
  } catch (error) {
    // Сбой классификатора не должен всплывать стектрейсом на каждое
    // сообщение чата: молчание — штатный исход, а не авария. Но деталей
    // должно хватать, чтобы понять причину без повторного деплоя.
    console.error(`[unprompted] классификатор упал: ${describeFailure(error)}`);
    return SILENT;
  }
}

/**
 * Разбор ошибки в одну строку. Для NoObjectGeneratedError важны причина
 * остановки и то, что модель успела сказать: по обрезанному JSON видно
 * упор в лимит токенов, по прозе — что провайдер потерял схему.
 */
function describeFailure(error: unknown): string {
  if (NoObjectGeneratedError.isInstance(error)) {
    const text = (error.text ?? "").replace(/\s+/g, " ").slice(0, 160);
    return [
      error.message,
      `finishReason=${error.finishReason}`,
      `outputTokens=${error.usage?.outputTokens}`,
      `text="${text}"`,
    ].join(" | ");
  }

  return error instanceof Error ? error.message : String(error);
}

async function classify({
  transcript,
  target,
  chatTitle,
}: {
  transcript: SavedMessage[];
  target: SavedMessage;
  chatTitle?: string;
}): Promise<ButtInVerdict> {
  const config = getConfig();
  const botLabel = `${config.name} (бот)`;
  const result = await generateObject({
    model: getServiceModel("classifier"),
    schema: verdictSchema,
    system: buildClassifierPrompt(config),
    temperature: 0,
    // Запас на размышления модели: при тесном лимите она обрывала JSON
    // на полуслове, и разбор падал целиком.
    maxOutputTokens: 800,
    prompt: [
      chatTitle ? `Чат: ${chatTitle}.` : "",
      "Последние сообщения чата:",
      formatTranscript(transcript, botLabel),
      "",
      "Сообщение, на которое решаешь реагировать:",
      formatTranscript([target], botLabel),
    ]
      .filter(Boolean)
      .join("\n"),
  });

  return result.object;
}
