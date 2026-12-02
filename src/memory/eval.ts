import { generateObject, type LanguageModel } from "ai";
import { z } from "zod";
import { getServiceModel } from "../ai/model-registry";
import type { SavedMessage } from "../session";
import { randomWindows } from "./archive";
import { recallMemory } from "./recall";
import { providerOptions } from "./sleep";
import { getEpisode } from "./store";
import type { EmbedFn } from "./vectors";

const KINDS = ["who", "when", "what", "nickname", "plan", "none"] as const;
const WINDOW_SIZE = 40;
const LINE_CHARS = 300;
const NONE_SHARE = 5;

export type EvalQuestion = {
  question: string;
  kind: (typeof KINDS)[number];
  goldMessageIds: number[];
};

export type EvalResult = {
  hitAt3: number;
  abstention: number;
  p50ms: number;
  p95ms: number;
};

const questionsSchema = z.object({
  questions: z.array(
    z.object({
      question: z.string(),
      kind: z.enum(KINDS),
      messageIds: z.array(z.number().int()),
    }),
  ),
});

const ANSWERABLE_PROMPT = `Ты проверяешь память бота на чате. Ниже кусок переписки, у каждого сообщения есть номер.
Придумай один или два вопроса, которые участник чата мог бы задать боту позже и ответ на которые есть в этом куске.
Вопрос пиши так, как его написал бы человек в чате, коротко и без номеров. Виды вопросов: who (кто что делал), when (когда было), what (что обсуждали), nickname (кто как кого называл), plan (о чем договорились).
В messageIds укажи номера сообщений, из которых виден ответ.`;

const NONE_PROMPT = `Ты проверяешь память бота на чате. Ниже кусок переписки, у каждого сообщения есть номер.
Придумай один вопрос в том же духе, что и этот чат, но про то, чего в этой переписке не было и не могло быть.
Вопрос пиши так, как его написал бы человек в чате. Вид вопроса none, messageIds пустой.`;

function line(message: SavedMessage): string {
  const text = [message.text, message.media].filter(Boolean).join(" ");
  return `#${message.id} ${message.from}: ${text.slice(0, LINE_CHARS)}`;
}

function windowText(window: SavedMessage[]): string {
  return window
    .filter((message) => message.text || message.media)
    .map(line)
    .join("\n");
}

async function askQuestions(
  model: LanguageModel,
  system: string,
  window: SavedMessage[],
): Promise<z.infer<typeof questionsSchema>["questions"]> {
  const result = await generateObject({
    model,
    schema: questionsSchema,
    system,
    providerOptions: providerOptions(model),
    prompt: windowText(window),
  });
  return result.object.questions;
}

export async function generateEvalSet(
  chatId: string,
  opts: { count: number; model?: LanguageModel },
): Promise<EvalQuestion[]> {
  const model = opts.model ?? getServiceModel("memory");
  const noneCount = Math.max(1, Math.round(opts.count / NONE_SHARE));
  const answerableCount = Math.max(1, opts.count - noneCount);

  const answerable: EvalQuestion[] = [];
  const none: EvalQuestion[] = [];
  const windows = randomWindows(chatId, WINDOW_SIZE, opts.count * 2).filter(
    (window) => window.length > 0,
  );

  for (const window of windows) {
    if (answerable.length >= answerableCount && none.length >= noneCount) {
      break;
    }
    const ids = new Set(window.map((message) => message.id));
    if (answerable.length < answerableCount) {
      for (const item of await askQuestions(model, ANSWERABLE_PROMPT, window)) {
        const gold = item.messageIds.filter((id) => ids.has(id));
        if (item.kind !== "none" && gold.length > 0) {
          answerable.push({
            question: item.question,
            kind: item.kind,
            goldMessageIds: gold,
          });
        }
      }
    } else {
      for (const item of await askQuestions(model, NONE_PROMPT, window)) {
        none.push({
          question: item.question,
          kind: "none",
          goldMessageIds: [],
        });
      }
    }
  }

  return [...answerable.slice(0, answerableCount), ...none.slice(0, noneCount)];
}

function percentile(sorted: number[], share: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  return sorted[
    Math.min(sorted.length - 1, Math.floor(sorted.length * share))
  ]!;
}

export async function runEval(
  chatId: string,
  questions: EvalQuestion[],
  opts: {
    channels: { fts: boolean; vector: boolean };
    embed?: EmbedFn;
    botId?: number;
  },
): Promise<EvalResult> {
  let hits = 0;
  let withAnswer = 0;
  let abstained = 0;
  let withoutAnswer = 0;
  const times: number[] = [];

  for (const item of questions) {
    const started = performance.now();
    const block = await recallMemory(
      {
        chatId,
        botId: opts.botId,
        text: item.question,
        recent: [],
        transcriptIds: new Set(),
        now: new Date(),
      },
      opts,
    );
    times.push(performance.now() - started);

    if (item.goldMessageIds.length === 0) {
      withoutAnswer++;
      if (block.items.length === 0) {
        abstained++;
      }
      continue;
    }

    withAnswer++;
    const found = new Set<number>(block.today.map((message) => message.id));
    for (const memory of block.items) {
      const [kind, id] = memory.ref.split(":");
      const episode = kind === "episode" ? getEpisode(Number(id)) : undefined;
      if (!episode) {
        continue;
      }
      for (const gold of item.goldMessageIds) {
        if (gold >= episode.firstMessageId && gold <= episode.lastMessageId) {
          found.add(gold);
        }
      }
      for (const quote of episode.quotes) {
        found.add(quote.messageId);
      }
    }
    if (item.goldMessageIds.some((gold) => found.has(gold))) {
      hits++;
    }
  }

  times.sort((a, b) => a - b);
  return {
    hitAt3: withAnswer ? hits / withAnswer : 0,
    abstention: withoutAnswer ? abstained / withoutAnswer : 1,
    p50ms: percentile(times, 0.5),
    p95ms: percentile(times, 0.95),
  };
}
