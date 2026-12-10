import { generateObject, type LanguageModel } from "ai";
import { z } from "zod";
import { getServiceModel } from "../ai/model-registry";
import { getConfig } from "../config";
import type { SavedMessage } from "../session";
import { searchTerms } from "../text-search";
import { randomWindows } from "./archive";
import { botNames, withoutBot } from "./bot-names";
import { localDay } from "./dates";
import { getMemoryDb } from "./db";
import {
  commonStem,
  recallMemory,
  stemRarity,
  type MemoryBlock,
} from "./recall";
import { isAnthropic } from "./sleep";
import { getEpisode } from "./store";
import type { EmbedFn } from "./vectors";

/**
 * Новые модели Anthropic отвечают 400 на принудительный tool_choice, а без
 * этой опции @ai-sdk/anthropic может просить JSON принудительным вызовом тула.
 */
function providerOptions(model: LanguageModel) {
  return isAnthropic(model)
    ? { anthropic: { structuredOutputMode: "outputFormat" as const } }
    : undefined;
}

const KINDS = ["who", "when", "what", "nickname", "plan", "none"] as const;
const WINDOW_SIZE = 40;
const LINE_CHARS = 300;
const NONE_SHARE = 5;
const NOISE_SAMPLES = 300;
const NOISE_SEED = 1;
const NOISE_MIN_CHARS = 15;
const PROBES = 300;

export type EvalQuestion = {
  question: string;
  kind: (typeof KINDS)[number];
  goldMessageIds: number[];
};

export type EvalResult = {
  hitAt3: number;
  abstention: number;
  /** Доля обычных сообщений чата, к которым память подмешала запись из другого дня. */
  noise: number;
  /** То же для сообщений боту: ответов ему и сообщений с его именем. */
  noiseToBot: number;
  /** Доля эпизодов, которые находит «помнишь <самый редкий тег>?». */
  recallProbe: number;
  p50ms: number;
  p95ms: number;
};

/** «помнишь <тег>?» к случайному эпизоду. */
export type RecallProbe = { episodeId: number; text: string };

export type EvalSamples = {
  all: NoiseSample[];
  toBot: NoiseSample[];
  probes: RecallProbe[];
};

export type NoiseSample = {
  id: number;
  fromId?: number;
  text: string;
  parent?: string;
  date: number;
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

/** mulberry32: один seed дает одну и ту же выборку от запуска к запуску. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function shuffle<T>(items: T[], seed: number): T[] {
  const random = seeded(seed);
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  return items;
}

/** Случайные сообщения чата не от бота и отдельно сообщения боту. */
export function noiseSamples(
  chatId: string,
  opts: { count: number; seed: number; botId?: number },
): { all: NoiseSample[]; toBot: NoiseSample[] } {
  const db = getMemoryDb();
  const ids = db
    .query(
      `SELECT m.id, COALESCE(p.is_from_me = 1 OR p.from_id = ?2, 0) AS reply
       FROM messages m
       LEFT JOIN messages p ON p.chat_id = m.chat_id
         AND p.id = m.reply_to_message_id AND p.hidden = 0
       WHERE m.chat_id = ?1 AND m.hidden = 0 AND m.is_from_me = 0
         AND (?2 IS NULL OR m.from_id IS NOT ?2) AND length(m.text) >= ?3
       ORDER BY m.id`,
    )
    .all(chatId, opts.botId ?? null, NOISE_MIN_CHARS) as {
    id: number;
    reply: number;
  }[];
  const fetch = db.query(
    `SELECT m.id, m.from_id, m.text, m.date, p.text AS parent
     FROM messages m
     LEFT JOIN messages p ON p.chat_id = m.chat_id
       AND p.id = m.reply_to_message_id AND p.hidden = 0
     WHERE m.chat_id = ? AND m.id = ?`,
  );
  const sample = (id: number): NoiseSample => {
    const row = fetch.get(chatId, id) as {
      id: number;
      from_id: number | null;
      text: string;
      date: number;
      parent: string | null;
    };
    return {
      id: row.id,
      fromId: row.from_id ?? undefined,
      text: row.text,
      parent: row.parent ?? undefined,
      date: row.date,
    };
  };

  shuffle(ids, opts.seed);
  const all = ids.slice(0, opts.count).map((row) => sample(row.id));
  const names = botNames(chatId, { id: opts.botId });
  const toBot: NoiseSample[] = [];
  for (const row of ids) {
    if (toBot.length >= opts.count) {
      break;
    }
    const candidate = sample(row.id);
    if (
      row.reply === 1 ||
      withoutBot(candidate.text, names) !== candidate.text
    ) {
      toBot.push(candidate);
    }
  }
  return { all, toBot };
}

/** Случайные эпизоды и самый редкий однословный тег каждого, без имен бота и частых слов. */
export function recallProbes(
  chatId: string,
  opts: { count: number; seed: number; botId?: number },
): RecallProbe[] {
  const rows = getMemoryDb()
    .query(
      `SELECT id, tags FROM episodes
       WHERE chat_id = ? AND forgotten = 0 AND sensitive = 0 ORDER BY id`,
    )
    .all(chatId) as { id: number; tags: string }[];
  const names = botNames(chatId, { id: opts.botId });
  const probes: RecallProbe[] = [];
  for (const row of shuffle(rows, opts.seed)) {
    if (probes.length >= opts.count) {
      break;
    }
    const [rarest] = (JSON.parse(row.tags) as string[])
      .filter((tag) => withoutBot(tag, names) === tag)
      .flatMap((tag) => {
        const terms = searchTerms(tag);
        return terms.length === 1 && !commonStem(terms[0]!)
          ? [{ tag, rarity: stemRarity(terms[0]!) }]
          : [];
      })
      .sort((a, b) => b.rarity - a.rarity);
    if (rarest) {
      probes.push({ episodeId: row.id, text: `помнишь ${rarest.tag}?` });
    }
  }
  return probes;
}

/** Выборки одного прогона: одни и те же для всех режимов. */
export function evalSamples(
  chatId: string,
  opts: { botId?: number; count?: number; seed?: number } = {},
): EvalSamples {
  const pick = {
    count: opts.count ?? NOISE_SAMPLES,
    seed: opts.seed ?? NOISE_SEED,
    botId: opts.botId,
  };
  return {
    ...noiseSamples(chatId, pick),
    probes: recallProbes(chatId, { ...pick, count: opts.count ?? PROBES }),
  };
}

export async function runEval(
  chatId: string,
  questions: EvalQuestion[],
  opts: {
    channels: { fts: boolean; vector: boolean };
    embed?: EmbedFn;
    botId?: number;
    samples?: EvalSamples;
  },
): Promise<EvalResult> {
  let hits = 0;
  let withAnswer = 0;
  let abstained = 0;
  let withoutAnswer = 0;
  const times: number[] = [];
  const timed = async (run: () => Promise<MemoryBlock>) => {
    const started = performance.now();
    const block = await run();
    times.push(performance.now() - started);
    return block;
  };

  for (const item of questions) {
    const block = await timed(() =>
      recallMemory(
        {
          chatId,
          botId: opts.botId,
          text: item.question,
          recent: [],
          transcriptIds: new Set(),
          now: new Date(),
        },
        opts,
      ),
    );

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

  const tz = getConfig().timezoneOffsetHours;
  const noisy = async (sample: NoiseSample) => {
    const now = new Date(sample.date * 1000);
    const block = await timed(() =>
      recallMemory(
        {
          chatId,
          botId: opts.botId,
          speakerId: sample.fromId,
          text: sample.text,
          parent: sample.parent,
          recent: [],
          transcriptIds: new Set([sample.id]),
          now,
        },
        opts,
      ),
    );
    // запись своего дня скорее пересказ этого разговора, а будущей тогда еще не было
    const day = localDay(now, tz);
    return block.items.some((item) => item.date < day);
  };
  const share = async (samples: NoiseSample[]) => {
    let count = 0;
    for (const sample of samples) {
      if (await noisy(sample)) {
        count++;
      }
    }
    return samples.length ? count / samples.length : 0;
  };
  const samples = opts.samples ?? evalSamples(chatId, { botId: opts.botId });
  const noise = await share(samples.all);
  const noiseToBot = await share(samples.toBot);

  let found = 0;
  for (const probe of samples.probes) {
    const block = await recallMemory(
      {
        chatId,
        botId: opts.botId,
        text: probe.text,
        recent: [],
        transcriptIds: new Set(),
        now: new Date(),
      },
      opts,
    );
    if (block.items.some((item) => item.ref === `episode:${probe.episodeId}`)) {
      found++;
    }
  }
  times.sort((a, b) => a - b);
  return {
    hitAt3: withAnswer ? hits / withAnswer : 0,
    abstention: withoutAnswer ? abstained / withoutAnswer : 1,
    noise,
    noiseToBot,
    recallProbe: samples.probes.length ? found / samples.probes.length : 0,
    p50ms: percentile(times, 0.5),
    p95ms: percentile(times, 0.95),
  };
}
