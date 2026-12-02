import { isAdminId } from "../admin";
import { getConfig } from "../config";
import type { SavedMessage } from "../session";
import { indexTerms, normalizeText, searchTerms } from "../text-search";
import { getResetMessageId, searchArchive } from "./archive";
import { findDateRange, localDay } from "./dates";
import { getMemoryDb } from "./db";
import { pendingNotes } from "./notes";
import { personAliases, personName, resolvePeople } from "./people";
import { renderMemoryBlock } from "./prompts";
import {
  activeCard,
  getDigest,
  getEpisode,
  getLoreItem,
  lastSleptMessageId,
  pendingForgetHides,
  searchEpisodes,
  searchLore,
} from "./store";
import type { Episode, LoreItem, Subject } from "./types";
import { embedQuery, hasVectors, searchVectors, type EmbedFn } from "./vectors";

export const RECALL_TUNING = {
  maxItems: 3,
  maxCards: 4,
  cooldownHours: 24,
  todayLimit: 3,
  rrfK: 60,
  minVectorScore: 0.5,
  /** Сколько разных слов сообщения должно совпасть, если нет тега, триггера или имени. */
  minSharedTerms: 2,
  blockCharBudget: 10_000,
};

const CARD_LINES = 12;
const CANDIDATES = 20;
const QUOTES = 3;
const LORE_IMPORTANCE = 3;
const DAY_MS = 86_400_000;
const EXPLICIT_RECALL =
  /помнишь|помните|в тот раз|когда мы|было же|напомни|вспомни/;

/** Слова, которыми полон любой чат: по ним память не ищется. */
const CHAT_WORDS = new Set(
  searchTerms(`привет приветик здравствуйте пока всем всех все весь
    кто кого кому кем чего чем где куда откуда зачем сколько какой такой
    который чей мой твой наш ваш свой себя сам этот эта эти тот
    сегодня сейчас потом тогда теперь опять снова всегда никогда иногда
    тоже также очень просто вообще кстати конечно наверное наверно типа
    короче реально вроде может можно нужно надо нельзя хорошо плохо много
    мало только даже ничего никто ладно давай давайте норм нормально окей
    спасибо спс пожалуйста согласен понял поняла думаю думаешь думает
    думать знаю знаешь знает хочу хочешь хочет могу можешь будет буду
    будешь иду идет идешь пойду пошли сказал говорю говорит смотри слушай
    спать сплю спит поспать спокойной доброе блин круто жесть
    lol okay`),
);
const LAUGHTER = /^(?:[ах]+|[хе]+|[хи]+|ы+|лол|кек|ор|ржу)$/;

/** Стеммы запроса без слов, которые ничего не говорят о теме. */
function queryTerms(text: string): string[] {
  return searchTerms(text).filter(
    (term) => !CHAT_WORDS.has(term) && !LAUGHTER.test(term),
  );
}

export type MemoryItem = {
  ref: string;
  date: string;
  text: string;
  reason: string;
  quotes: string[];
  /** Теги эпизода или триггеры лора: по ним видно, что бот это произнес. */
  triggers: string[];
};

export type MemoryBlock = {
  digest?: string;
  cards: { name: string; lines: string[] }[];
  items: MemoryItem[];
  today: SavedMessage[];
  remember: string[];
  forget: string[];
  injected: string[];
};

export type RecallInput = {
  chatId: number | string;
  chatType?: string;
  speakerId?: number;
  addresseeId?: number;
  /** Id бота: его имена не открывают память, карточки у него нет. */
  botId?: number;
  botUsername?: string;
  text: string;
  /** Сообщение, на которое отвечает target: оно задает тему наравне с ним. */
  parent?: string;
  /** Последние реплики разговора влияют только на порядок, а не на то, пройдет ли запись. */
  recent: string[];
  transcriptIds: Set<number>;
  now: Date;
};

type Entry = {
  ref: string;
  /** Пункты одного эпизода делят группу: в блок попадает только один. */
  group: string;
  date: string;
  text: string;
  triggers: string[];
  people: number[];
  importance: number;
  sensitive: boolean;
  subject?: Subject;
  episode?: Episode;
};

type Candidate = {
  entry: Entry;
  rrf: number;
  vectorScore: number;
};

type Hit = { entry: Entry; score: number };
type Scored = { entry: Entry; reason: string; score: number };

function fromEpisode(episode: Episode): Entry {
  const ref = `episode:${episode.id}`;
  return {
    ref,
    group: ref,
    date: episode.date,
    text: episode.text,
    triggers: episode.tags,
    people: episode.participants,
    importance: episode.importance,
    sensitive: episode.sensitive,
    episode,
  };
}

function fromLore(item: LoreItem): Entry {
  const ref = `lore:${item.id}`;
  return {
    ref,
    group: item.episodeId === undefined ? ref : `episode:${item.episodeId}`,
    date: item.since,
    text: item.text,
    triggers: item.triggers,
    people: typeof item.subject === "number" ? [item.subject] : [],
    importance: LORE_IMPORTANCE,
    sensitive: item.sensitive,
    subject: item.subject,
  };
}

/** Вектор мог пережить запись, к которой относится: такие попадания не годятся. */
function liveEntry(chatId: string, ref: string): Entry | undefined {
  const [kind, rawId] = ref.split(":");
  const id = Number(rawId);
  if (kind === "episode") {
    const episode = getEpisode(id);
    return episode?.chatId === chatId ? fromEpisode(episode) : undefined;
  }
  if (kind === "lore") {
    const item = getLoreItem(id);
    return item?.chatId === chatId && item.until === undefined
      ? fromLore(item)
      : undefined;
  }
  return undefined;
}

/** Эпизод случился в эти дни; лор годится, если к концу диапазона уже был правдой. */
function inRange(
  entry: Entry,
  days: { fromDay: string; toDay: string } | undefined,
): boolean {
  if (!days) {
    return true;
  }
  return entry.episode
    ? entry.date >= days.fromDay && entry.date <= days.toDay
    : entry.date <= days.toDay;
}

/** Слова фразы без имен бота, у стеммов цели они уже вырезаны. */
function hasPhrase(
  stems: Set<string>,
  phrase: string,
  skip: Set<string> = new Set(),
): boolean {
  const parts = indexTerms(phrase)
    .split(" ")
    .filter((part) => part && !skip.has(part));
  return parts.length > 0 && parts.every((part) => stems.has(part));
}

/** Стеммы всех имен бота: имя и клички из конфига, @username и прозвища из базы. */
function botStems(chatId: string, input: RecallInput): Set<string> {
  const config = getConfig();
  const names = [
    config.name,
    ...config.aliases,
    input.botUsername ?? "",
    ...(input.botId === undefined ? [] : personAliases(chatId, input.botId)),
  ];
  return new Set(indexTerms(names.join(" ")).split(" ").filter(Boolean));
}

/** Слова с стеммами бота вырезаются в любом падеже. */
function withoutBot(text: string, bot: Set<string>): string {
  return bot.size
    ? text.replace(/[\p{L}\p{N}_]+/gu, (word) =>
        bot.has(indexTerms(word)) ? " " : word,
      )
    : text;
}

/** Те же поля, что в FTS: у эпизода теги, люди, цитаты и рассказ, у лора триггеры и текст. */
function entryStems(chatId: string, entry: Entry): Set<string> {
  const fields = [entry.text, entry.triggers.join(" ")];
  if (entry.episode) {
    fields.push(
      entry.episode.quotes.map((quote) => quote.text).join(" "),
      entry.people.map((id) => personName(chatId, id)).join(" "),
    );
  }
  return new Set(indexTerms(fields.join(" ")).split(" "));
}

/** Одинаковые оценки делят место, иначе при равенстве решал бы порядок выдачи. */
function addRanked(
  candidates: Map<string, Candidate>,
  hits: Hit[],
  mark?: (candidate: Candidate, score: number) => void,
): void {
  let place = 0;
  hits.forEach((hit, index) => {
    if (index === 0 || hit.score !== hits[index - 1]!.score) {
      place = index + 1;
    }
    const candidate = candidates.get(hit.entry.ref) ?? {
      entry: hit.entry,
      rrf: 0,
      vectorScore: 0,
    };
    candidate.rrf += 1 / (RECALL_TUNING.rrfK + place);
    mark?.(candidate, hit.score);
    candidates.set(hit.entry.ref, candidate);
  });
}

function allowed(entry: Entry, input: RecallInput): boolean {
  if (!entry.sensitive) {
    return true;
  }
  return entry.episode
    ? input.chatType === "private"
    : entry.subject === input.speakerId;
}

function mentionedSince(chatId: string, since: number): Set<string> {
  const rows = getMemoryDb()
    .query("SELECT ref FROM mentions WHERE chat_id = ? AND at > ?")
    .all(chatId, since) as { ref: string }[];
  return new Set(rows.map((row) => row.ref));
}

function episodeQuotes(
  chatId: string,
  episode: Episode,
  terms: string[],
  exclude: Set<number>,
): string[] {
  const found = terms.length
    ? searchArchive(chatId, terms, {
        fromId: episode.firstMessageId,
        toId: episode.lastMessageId,
        exclude,
        limit: QUOTES,
      })
    : [];
  if (found.length) {
    return found.map(
      (message) =>
        `${message.from}: ${[message.media, message.text].filter(Boolean).join(" ")}`,
    );
  }
  return episode.quotes.slice(0, QUOTES).map((quote) => quote.text);
}

function cardsFor(
  chatId: string,
  input: RecallInput,
  named: number[],
  hidden: Set<string>,
): MemoryBlock["cards"] {
  const ids = new Set(
    [input.speakerId, input.addresseeId, ...named].filter(
      (id): id is number => id !== undefined && id !== input.botId,
    ),
  );
  const cards: MemoryBlock["cards"] = [];
  for (const id of ids) {
    if (cards.length >= RECALL_TUNING.maxCards) {
      break;
    }
    const lines = activeCard(chatId, id)
      .filter((line) => !line.sensitive || id === input.speakerId)
      .filter((line) => !hidden.has(`card:${line.id}`))
      .slice(-CARD_LINES)
      .map((line) => line.text);
    if (lines.length) {
      cards.push({ name: personName(chatId, id), lines });
    }
  }
  return cards;
}

/** Лучшие по оценке, не больше одного на эпизод; при равенстве тот, чьих людей еще нет. */
function pickItems(sorted: Scored[]): Scored[] {
  const chosen: Scored[] = [];
  const groups = new Set<string>();
  const covered = new Set<number>();
  let pool = sorted;
  while (chosen.length < RECALL_TUNING.maxItems) {
    pool = pool.filter((c) => !groups.has(c.entry.group));
    const top = pool[0];
    if (!top) {
      break;
    }
    const pick =
      pool.find(
        (c) =>
          c.score === top.score &&
          !c.entry.people.some((id) => covered.has(id)),
      ) ?? top;
    chosen.push(pick);
    groups.add(pick.entry.group);
    pick.entry.people.forEach((id) => covered.add(id));
    pool = pool.filter((c) => c !== pick);
  }
  return chosen;
}

export async function recallMemory(
  input: RecallInput,
  opts: {
    embed?: EmbedFn;
    channels?: { fts: boolean; vector: boolean };
    isAdmin?: (userId: number) => boolean;
  } = {},
): Promise<MemoryBlock> {
  const key = String(input.chatId);
  const hidden = pendingForgetHides(key, opts.isAdmin ?? isAdminId);
  const channels = opts.channels ?? { fts: true, vector: true };
  const tz = getConfig().timezoneOffsetHours;
  const bot = botStems(key, input);
  const notBot = (term: string) => !bot.has(term);

  const vectorQuery =
    channels.vector && hasVectors(key)
      ? embedQuery(
          withoutBot(
            [input.text, input.parent ?? "", ...input.recent]
              .filter(Boolean)
              .join("\n"),
            bot,
          ),
          { embed: opts.embed },
        )
      : Promise.resolve(undefined);

  const normalized = normalizeText(input.text);
  const named = resolvePeople(key, input.text).filter(
    (id) => id !== input.botId,
  );
  const explicit = EXPLICIT_RECALL.test(normalized);
  const dates = findDateRange(input.text, input.now, tz);
  const today = localDay(input.now, tz);
  const fromDay = dates && localDay(dates.from, tz);
  const toDay = dates && localDay(dates.to, tz);
  // Сегодняшнее приходит через архив, эпизоды есть только до последнего сна.
  const days =
    fromDay && toDay && !(fromDay === today && toDay === today)
      ? { fromDay, toDay }
      : undefined;
  const targetText = [
    dates ? normalized.replace(dates.phrase, " ") : normalized,
    input.parent ?? "",
  ].join(" ");
  const targetTerms = queryTerms(targetText).filter(notBot);
  const lexicalTerms = [
    ...new Set([
      ...targetTerms,
      ...searchTerms(
        named.flatMap((id) => personAliases(key, id)).join(" "),
      ).filter(notBot),
    ]),
  ];
  const contextTerms = queryTerms(input.recent.join(" ")).filter(
    (term) => notBot(term) && !lexicalTerms.includes(term),
  );

  const candidates = new Map<string, Candidate>();
  const searchFts = (terms: string[]) => {
    const episodes = searchEpisodes(key, terms, {
      ...days,
      limit: CANDIDATES,
    }).map(({ episode, rank }) => ({
      entry: fromEpisode(episode),
      score: rank,
    }));
    const lore = searchLore(key, terms, { limit: CANDIDATES })
      .map(({ item, rank }) => ({ entry: fromLore(item), score: rank }))
      .filter((hit) => inRange(hit.entry, days));
    for (const hits of [episodes, lore]) {
      addRanked(candidates, hits);
    }
  };
  if (channels.fts && lexicalTerms.length) {
    searchFts(lexicalTerms);
    // разговор вокруг поднимает то, что уже нашлось по самому сообщению
    if (contextTerms.length) {
      searchFts([...lexicalTerms, ...contextTerms]);
    }
  }

  const vector = await vectorQuery;
  if (vector) {
    const hits = searchVectors(key, vector, CANDIDATES).flatMap((hit) => {
      const entry = liveEntry(key, hit.ref);
      return entry && inRange(entry, days) ? [{ entry, score: hit.score }] : [];
    });
    addRanked(candidates, hits, (candidate, score) => {
      candidate.vectorScore = Math.max(candidate.vectorScore, score);
    });
  }

  const targetStems = new Set(
    indexTerms(`${input.text} ${input.parent ?? ""}`)
      .split(" ")
      .filter(notBot),
  );
  const reasonFor = ({ entry, vectorScore }: Candidate) => {
    const trigger = entry.triggers.find((t) => hasPhrase(targetStems, t, bot));
    if (trigger) {
      return `слово «${trigger}»`;
    }
    const person = entry.people.find((id) => named.includes(id));
    if (person !== undefined) {
      return `упомянут ${personName(key, person)}`;
    }
    const stems = entryStems(key, entry);
    const shared = targetTerms.filter((term) => stems.has(term)).length;
    if (shared >= RECALL_TUNING.minSharedTerms) {
      return "похожие слова в разговоре";
    }
    if (
      explicit &&
      (shared > 0 || vectorScore >= RECALL_TUNING.minVectorScore)
    ) {
      return "просьба вспомнить";
    }
    return undefined;
  };

  const mentioned = mentionedSince(
    key,
    input.now.getTime() - RECALL_TUNING.cooldownHours * 3_600_000,
  );
  const todayTime = Date.parse(today);
  const passed: Scored[] = [...candidates.values()]
    .filter(
      (c) =>
        !mentioned.has(c.entry.ref) &&
        !hidden.has(c.entry.ref) &&
        allowed(c.entry, input),
    )
    .flatMap((candidate) => {
      const reason = reasonFor(candidate);
      if (!reason) {
        return [];
      }
      const ageDays = Math.max(
        0,
        (todayTime - Date.parse(candidate.entry.date)) / DAY_MS,
      );
      const score =
        candidate.rrf *
        (0.6 + 0.1 * candidate.entry.importance) *
        (0.5 + 0.5 * Math.exp(-ageDays / 180));
      return [{ entry: candidate.entry, reason, score }];
    })
    .sort((a, b) => b.score - a.score);

  const chosen = pickItems(passed);
  const best = chosen.find((c) => c.entry.episode)?.entry.episode;
  const items = chosen.map(({ entry, reason }) => ({
    ref: entry.ref,
    date: entry.date,
    text: entry.text,
    reason,
    quotes:
      entry.episode && entry.episode === best
        ? episodeQuotes(
            key,
            best,
            [...lexicalTerms, ...contextTerms],
            input.transcriptIds,
          )
        : [],
    triggers: entry.triggers,
  }));

  const sleptUntil = Math.max(
    lastSleptMessageId(key) ?? -1,
    getResetMessageId(key) ?? -1,
  );
  const notes = pendingNotes(key);
  const block: MemoryBlock = {
    digest: getDigest(key),
    cards: cardsFor(key, input, named, hidden),
    items,
    today: lexicalTerms.length
      ? searchArchive(key, lexicalTerms, {
          afterId: sleptUntil,
          exclude: input.transcriptIds,
          limit: RECALL_TUNING.todayLimit,
        })
      : [],
    remember: notes
      .filter((note) => note.kind === "remember")
      .map((note) =>
        note.authorId === undefined
          ? note.text
          : `${personName(key, note.authorId)}: ${note.text}`,
      ),
    forget: notes
      .filter((note) => note.kind === "forget")
      .map((note) => note.text),
    injected: [],
  };

  const size = () => renderMemoryBlock(block, "")?.length ?? 0;
  while (block.today.length && size() > RECALL_TUNING.blockCharBudget) {
    block.today.shift();
  }
  while (block.items.length && size() > RECALL_TUNING.blockCharBudget) {
    block.items.pop();
  }
  block.injected = block.items.map((item) => item.ref);
  return block;
}

/** Незваному режиму память нужна только как общий фон. */
export function digestBlock(chatId: number | string): MemoryBlock {
  return {
    digest: getDigest(chatId),
    cards: [],
    items: [],
    today: [],
    remember: [],
    forget: [],
    injected: [],
  };
}

export function detectMentions(
  block: MemoryBlock,
  replyText: string,
): string[] {
  const stems = new Set(indexTerms(replyText).split(" "));
  return block.items
    .filter(
      (item) =>
        item.triggers.some((trigger) => hasPhrase(stems, trigger)) ||
        item.quotes.some((quote) => {
          const terms = searchTerms(quote);
          const hits = terms.filter((term) => stems.has(term)).length;
          return terms.length >= 2 && hits * 2 >= terms.length;
        }),
    )
    .map((item) => item.ref);
}

/** Журнал упоминаний не стоит ответа: ошибка только пишется в лог. */
export function recordMentions(
  chatId: number | string,
  block: MemoryBlock,
  replyText: string,
  at: Date,
): void {
  try {
    const insert = getMemoryDb().query(
      "INSERT INTO mentions (chat_id, ref, at) VALUES (?, ?, ?)",
    );
    for (const ref of detectMentions(block, replyText)) {
      insert.run(String(chatId), ref, at.getTime());
    }
  } catch (error) {
    console.error(
      `[memory] чат ${chatId}: упоминания не записались:`,
      error instanceof Error ? error.message : error,
    );
  }
}
