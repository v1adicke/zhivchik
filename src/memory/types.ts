export type ItemKind = "fact" | "opinion" | "joke" | "plan";
export type Source = number | "observation";
export type Subject = number | "chat";
export type CloseReason = "outdated" | "forgotten";

export type CardLine = {
  id: number;
  chatId: string;
  personId: number;
  text: string;
  source: Source;
  kind: ItemKind;
  since: string;
  until?: string;
  sensitive: boolean;
  messageIds: number[];
};

export type Episode = {
  id: number;
  chatId: string;
  date: string;
  kind: "day" | "month";
  text: string;
  tags: string[];
  participants: number[];
  quotes: { messageId: number; text: string }[];
  firstMessageId: number;
  lastMessageId: number;
  importance: 1 | 2 | 3 | 4 | 5;
  sensitive: boolean;
};

export type LoreItem = {
  id: number;
  chatId: string;
  text: string;
  source: Source;
  subject: Subject;
  kind: ItemKind;
  triggers: string[];
  since: string;
  until?: string;
  sensitive: boolean;
  episodeId?: number;
  messageIds: number[];
};

export type MemoryWrite = {
  episodes: Omit<Episode, "id" | "chatId">[];
  cardLines: {
    add: Omit<CardLine, "id" | "chatId" | "until">[];
    close: { id: number; reason: CloseReason }[];
  };
  lore: {
    add: (Omit<LoreItem, "id" | "chatId" | "until" | "episodeId"> & {
      episodeIndex?: number;
    })[];
    close: { id: number; reason: CloseReason }[];
  };
  aliases: { personId: number; alias: string }[];
  digest?: string;
  notesDone: number[];
  forgotten: {
    noteId: number;
    authorId?: number;
    cardLineIds: number[];
    loreIds: number[];
    episodeIds: number[];
    summary: string;
  }[];
};

export type SleepMeta = {
  kind: "night" | "import" | "refresh";
  fromMessageId: number;
  toMessageId: number;
  inputTokens: number;
  outputTokens: number;
  date: string;
};

export type SleepRecord = {
  id: number;
  chatId: string;
  kind: SleepMeta["kind"];
  startedAt: string;
  finishedAt: string;
  fromMessageId: number;
  toMessageId: number;
  inputTokens: number;
  outputTokens: number;
};
