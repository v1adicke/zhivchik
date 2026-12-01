import { MockLanguageModelV3 } from "ai/test";
import {
  getMemoryDb,
  rememberMessage,
  writeSleep,
  type MemoryWrite,
  type SleepMeta,
  type SleepResult,
} from "../src/memory";
import type { SavedMessage } from "../src/session";

export const BOT_ID = 100;
const AUTHORS = [
  { fromId: 7, from: "Аня" },
  { fromId: 8, from: "Боря" },
  { fromId: 9, from: "Вера" },
];

export function msg(partial: Partial<SavedMessage> & { id: number }) {
  return {
    from: "Аня",
    isBot: false,
    isFromMe: false,
    kind: "text",
    text: "привет",
    date: 1,
    ...partial,
  } satisfies SavedMessage;
}

export function meta(partial: Partial<SleepMeta> = {}): SleepMeta {
  return {
    kind: "night",
    fromMessageId: 1,
    toMessageId: 1,
    inputTokens: 100,
    outputTokens: 50,
    date: "2026-11-01",
    ...partial,
  };
}

export function emptyWrite(): MemoryWrite {
  return {
    episodes: [],
    cardLines: { add: [], close: [] },
    lore: { add: [], close: [] },
    aliases: [],
    notesDone: [],
    forgotten: [],
  };
}

type EpisodeInput = Partial<MemoryWrite["episodes"][number]>;

export function writeWithEpisodes(episodes: EpisodeInput[]): MemoryWrite {
  return {
    ...emptyWrite(),
    episodes: episodes.map((episode) => ({
      date: "2026-11-01",
      kind: "day",
      text: "вечер",
      tags: [],
      participants: [],
      quotes: [],
      firstMessageId: 1,
      lastMessageId: 10,
      importance: 3,
      sensitive: false,
      ...episode,
    })),
  };
}

export function sampleWrite(): MemoryWrite {
  return {
    ...writeWithEpisodes([
      {
        tags: ["пельмени"],
        text: "лепили пельмени",
        participants: [7],
        quotes: [{ messageId: 3, text: "тесто уже готово" }],
      },
    ]),
    cardLines: {
      add: [
        {
          personId: 7,
          text: "учится на третьем курсе",
          source: 7,
          kind: "fact",
          since: "2026-11-01",
          sensitive: false,
          messageIds: [3],
        },
      ],
      close: [],
    },
    digest: "выжимка",
  };
}

export async function fakeEmbed(texts: string[]): Promise<Float32Array[]> {
  return texts.map((text) => {
    const vector = new Float32Array(1024);
    for (const word of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
      if (!word) {
        continue;
      }
      let hash = 0;
      for (const char of word) {
        hash = (hash * 31 + char.codePointAt(0)!) % 1024;
      }
      vector[hash] = (vector[hash] ?? 0) + 1;
    }
    const length = Math.hypot(...vector) || 1;
    return vector.map((value) => value / length);
  });
}

/**
 * Сообщения 1..count раз в минуту до `now`, первое от бота (если он отвечал),
 * остальные по кругу от Ани, Бори и Веры.
 */
export function seedChat(
  chatId: number,
  count: number,
  opts: {
    textLength?: number;
    botReplied?: boolean;
    lastSleepDaysAgo?: number;
    now?: Date;
  } = {},
): void {
  const now = opts.now ?? new Date();
  const start = Math.floor(now.getTime() / 1000) - count * 60;
  const text = (id: number) =>
    opts.textLength
      ? `про пельмени и тесто ${id} `
          .repeat(opts.textLength)
          .slice(0, opts.textLength)
      : `реплика ${id}`;
  for (let id = 1; id <= count; id++) {
    const fromBot = id === 1 && opts.botReplied !== false;
    const author = fromBot
      ? { fromId: BOT_ID, from: "Бот" }
      : AUTHORS[id % AUTHORS.length]!;
    rememberMessage(
      chatId,
      msg({
        id,
        ...author,
        isBot: fromBot,
        isFromMe: fromBot,
        text: text(id),
        date: start + id * 60,
      }),
    );
  }
  if (opts.lastSleepDaysAgo !== undefined) {
    writeSleep(
      chatId,
      emptyWrite(),
      meta({ fromMessageId: 0, toMessageId: 0 }),
    );
    const at = new Date(
      now.getTime() - opts.lastSleepDaysAgo * 86_400_000,
    ).toISOString();
    getMemoryDb().run(
      "UPDATE sleeps SET started_at = ?1, finished_at = ?1 WHERE chat_id = ?2",
      [at, String(chatId)],
    );
  }
}

export function emptySleepResult(): SleepResult {
  return {
    episodes: [],
    cardLines: { add: [], close: [] },
    lore: { add: [], close: [] },
    aliases: [],
    notesDone: [],
    forgotten: [],
    digest: "выжимка",
  };
}

type GenerateResult = Awaited<ReturnType<MockLanguageModelV3["doGenerate"]>>;

function reply(text: string): GenerateResult {
  return {
    content: [{ type: "text", text }],
    finishReason: { unified: "stop", raw: "end_turn" },
    usage: {
      inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 200, text: 200, reasoning: 0 },
    },
    warnings: [],
  };
}

/** Модель, которая на любой запрос отвечает этим JSON, а если дан gate, то после него. */
export function mockSleep(
  result: unknown,
  gate?: Promise<unknown>,
): MockLanguageModelV3 {
  return new MockLanguageModelV3({
    doGenerate: async () => {
      await gate;
      return reply(JSON.stringify(result));
    },
  });
}

export function mockThrows(error: Error): MockLanguageModelV3 {
  return new MockLanguageModelV3({
    doGenerate: async () => {
      throw error;
    },
  });
}

export function promptText(model: MockLanguageModelV3, call = 0): string {
  const prompt = model.doGenerateCalls[call]?.prompt ?? [];
  return prompt
    .flatMap((message) =>
      typeof message.content === "string"
        ? [message.content]
        : message.content.flatMap((part) =>
            part.type === "text" ? [part.text] : [],
          ),
    )
    .join("\n");
}

/**
 * Как mockSleep, но каждая часть получает свой ответ: все ссылки на
 * сообщения переставлены на первое и последнее сообщение части.
 */
export function mockSleepEach(result: SleepResult): MockLanguageModelV3 {
  const model: MockLanguageModelV3 = new MockLanguageModelV3({
    doGenerate: async () => {
      const prompt = promptText(model, model.doGenerateCalls.length - 1);
      const ids = [...prompt.matchAll(/^#(\d+) \[/gm)].map((m) => Number(m[1]));
      const first = ids[0]!;
      const last = ids.at(-1)!;
      return reply(
        JSON.stringify({
          ...result,
          episodes: result.episodes.map((episode) => ({
            ...episode,
            quotes: episode.quotes.map((quote) => ({
              ...quote,
              messageId: first,
            })),
            firstMessageId: first,
            lastMessageId: last,
          })),
          cardLines: {
            add: result.cardLines.add.map((line) => ({
              ...line,
              messageIds: [first],
            })),
            close: [],
          },
          lore: {
            add: result.lore.add.map((item) => ({
              ...item,
              messageIds: [first],
            })),
            close: [],
          },
        }),
      );
    },
  });
  return model;
}
