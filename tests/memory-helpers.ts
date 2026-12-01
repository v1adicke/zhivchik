import type { MemoryWrite, SleepMeta } from "../src/memory";
import type { SavedMessage } from "../src/session";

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
