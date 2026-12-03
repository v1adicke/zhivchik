import { isAdminId } from "../admin";
import { getConfig } from "../config";
import type { SavedMessage } from "../session";
import { indexTerms, normalizeText, searchTerms } from "../text-search";
import { botNames, withoutBot, withoutOwnerNames } from "./bot-names";
import { getResetMessageId, searchArchive } from "./archive";
import { findDateRange, localDay } from "./dates";
import { getMemoryDb } from "./db";
import { pendingNotes } from "./notes";
import { personAliases, personName, resolvePeople } from "./people";
import { renderMemoryBlock } from "./prompts";
import { archiveStats, type ArchiveStats } from "./rarity";
import {
  activeCard,
  countEntries,
  getDigest,
  getEpisode,
  getLoreItem,
  lastSleptMessageId,
  pendingForgetHides,
  searchEpisodes,
  searchLore,
} from "./store";
import type { Episode, LoreItem, Subject } from "./types";
import { embedQuery, hasVectors, vectorScores, type EmbedFn } from "./vectors";

export const RECALL_TUNING = {
  /** Больше пунктов памяти за раз не вставляется. */
  maxItems: 3,
  /** Больше карточек людей за раз не вставляется. */
  maxCards: 4,
  /** Столько часов не повторяется то, что бот уже сказал. */
  cooldownHours: 24,
  /** Столько сегодняшних сообщений из архива. */
  todayLimit: 3,
  /** Воображаемые сообщения, где слово было один раз: в молодом чате слово не кажется ни редким, ни частым. */
  pseudoMessages: 10_000,
  /** Запись памяти по длине как столько сообщений: слово весит, насколько оно реже случайного попадания в запись. */
  entryMessages: 20,
  /** Слово чаще, чем в одном сообщении из стольких, считается словом этого чата. */
  commonEvery: 250,
  /** Во столько раз больше весит слово, которое совпало целым тегом или триггером. */
  tagWeight: 1.5,
  /** Столько редкости сверх ln(числа записей) хватает, чтобы запись прошла сама. */
  minEvidence: 6.5,
  /** Столько хватает, если в записи есть названный человек. */
  minPersonEvidence: 4,
  /** Столько хватает, если прямо просят вспомнить. */
  minRecallEvidence: 5,
  /** Столько самых редких слов идет в поиск по словам. */
  maxQueryTerms: 16,
  /** С просьбой вспомнить пускает и такое сходство по смыслу. */
  minVectorScore: 0.5,
  /** Столько очков оценки дает сходство по смыслу 1.0. */
  vectorWeight: 10,
  /** Вес слов из последних реплик: они только сортируют. */
  contextWeight: 0.5,
  /** На столько меняет оценку каждая ступень важности от средней. */
  importanceStep: 0.05,
  /** На столько свежая запись весит больше старой. */
  recencyBoost: 0.1,
  /** За столько дней прибавка за свежесть падает в e раз. */
  recencyDays: 365,
  /** Длиннее блок памяти не бывает, лишнее отрезается. */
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
  /** Имя бота в Telegram: оно может отличаться от имени в конфиге. */
  botName?: string;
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
  vectorScore: number;
};

/** Сумма редкости слов цели, которые есть в записи. */
type Evidence = {
  /** Слова темы, без имен названных людей. */
  topic: number;
  /** Имена названных людей: только для порядка. */
  names: number;
  /** Слова последних реплик: только для порядка. */
  context: number;
  /** Тег или триггер, совпавший целиком. */
  tag?: string;
};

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

function hasPhrase(stems: Set<string>, phrase: string): boolean {
  const parts = indexTerms(phrase).split(" ").filter(Boolean);
  return parts.length > 0 && parts.every((part) => stems.has(part));
}

/** Доля сообщений архива со стеммом, сглаженная воображаемыми сообщениями. */
function shareOf(stats: ArchiveStats, stem: string): number {
  return (stats.docs(stem) + 1) / (stats.total + RECALL_TUNING.pseudoMessages);
}

/** Минус логарифм шанса, что стемм попал в запись случайно. */
function rarityOf(stats: ArchiveStats, stem: string): number {
  return Math.max(
    0,
    -Math.log(shareOf(stats, stem) * RECALL_TUNING.entryMessages),
  );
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
  const names = botNames(key, {
    id: input.botId,
    username: input.botUsername,
    name: input.botName,
  });
  const notBot = (term: string) => !names.owner.has(term);
  // дальше везде работает текст без обращений к боту
  const text = withoutBot(input.text, names);
  const parent = withoutBot(input.parent ?? "", names);
  const recent = input.recent.map((line) => withoutBot(line, names));
  const vectorText = [text, parent, ...recent].filter(Boolean).join("\n");

  const vectorQuery =
    channels.vector && hasVectors(key) && /\p{L}/u.test(vectorText)
      ? embedQuery(vectorText, { embed: opts.embed })
      : Promise.resolve(undefined);

  const normalized = normalizeText(text);
  const named = resolvePeople(key, text).filter((id) => id !== input.botId);
  const explicit = EXPLICIT_RECALL.test(normalized);
  const dates = findDateRange(text, input.now, tz);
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
    parent,
  ].join(" ");
  // частые слова этого чата ничего не говорят о теме, как и общие слова чатов
  const stats = archiveStats();
  const meaningful = (term: string) =>
    notBot(term) && shareOf(stats, term) * RECALL_TUNING.commonEvery <= 1;
  const targetTerms = queryTerms(targetText).filter(meaningful);
  const aliases = named.flatMap((id) => personAliases(key, id)).join(" ");
  const nameStems = new Set(indexTerms(aliases).split(" ").filter(notBot));
  nameStems.delete("");
  // «Сергея» и «Сергей» дают разные стеммы, а человек тот же
  const isName = (term: string) =>
    [...nameStems].some(
      (name) =>
        name === term ||
        (Math.min(name.length, term.length) >= 3 &&
          (name.startsWith(term) || term.startsWith(name))),
    );
  const topicTerms = targetTerms.filter((term) => !isName(term));
  // в поиск идут самые редкие слова, иначе длинная простыня тормозит FTS
  const rarest = (terms: string[]) =>
    [...terms]
      .sort((a, b) => rarityOf(stats, b) - rarityOf(stats, a))
      .slice(0, RECALL_TUNING.maxQueryTerms);
  const todayTerms = rarest(targetTerms);
  const lexicalTerms = [
    ...new Set([...todayTerms, ...searchTerms(aliases).filter(notBot)]),
  ];
  const contextTerms = queryTerms(recent.join(" ")).filter(
    (term) =>
      meaningful(term) &&
      !targetTerms.includes(term) &&
      !lexicalTerms.includes(term),
  );
  const contextQuery = rarest(contextTerms);

  const candidates = new Map<string, Candidate>();
  const add = (entry: Entry) => {
    if (!candidates.has(entry.ref)) {
      candidates.set(entry.ref, { entry, vectorScore: 0 });
    }
  };
  const searchFts = (terms: string[]) => {
    searchEpisodes(key, terms, { ...days, limit: CANDIDATES }).forEach(
      ({ episode }) => add(fromEpisode(episode)),
    );
    searchLore(key, terms, { limit: CANDIDATES })
      .map(({ item }) => fromLore(item))
      .filter((entry) => inRange(entry, days))
      .forEach(add);
  };
  if (channels.fts && lexicalTerms.length) {
    searchFts(lexicalTerms);
    // разговор вокруг поднимает то, что уже нашлось по самому сообщению
    if (contextQuery.length) {
      searchFts([...lexicalTerms, ...contextQuery]);
    }
  }

  const vector = await vectorQuery;
  if (vector) {
    const similarity = vectorScores(key, vector);
    [...similarity]
      .sort((a, b) => b[1] - a[1])
      .slice(0, CANDIDATES)
      .forEach(([ref]) => {
        const entry = liveEntry(key, ref);
        if (entry && inRange(entry, days)) {
          add(entry);
        }
      });
    // сходство есть и у тех, кого нашли слова, иначе векторный список получал бы фору
    for (const candidate of candidates.values()) {
      candidate.vectorScore = similarity.get(candidate.entry.ref) ?? 0;
    }
  }

  const targetSet = new Set(targetTerms);
  const evidenceOf = (entry: Entry): Evidence => {
    const stems = entryStems(key, entry);
    const tagged = new Set<string>();
    let tag: string | undefined;
    for (const trigger of entry.triggers) {
      // фраза считается, только если в цели есть все ее значимые слова
      const parts = queryTerms(trigger).filter(meaningful);
      if (!parts.length || !parts.every((part) => targetSet.has(part))) {
        continue;
      }
      parts.forEach((part) => tagged.add(part));
      if (parts.some((part) => !isName(part))) {
        tag ??= trigger;
      }
    }
    const sum = (terms: Iterable<string>, weight = (_: string) => 1) =>
      [...terms]
        .filter((term) => stems.has(term))
        .reduce(
          (total, term) => total + rarityOf(stats, term) * weight(term),
          0,
        );
    return {
      topic: sum(topicTerms, (term) =>
        tagged.has(term) ? RECALL_TUNING.tagWeight : 1,
      ),
      names: sum(nameStems),
      context: sum(contextTerms),
      tag,
    };
  };
  // Случайных совпадений тем больше, чем больше записей: порог растет на ln их числа.
  const chance = Math.log(Math.max(1, countEntries(key)));
  const reasonFor = (candidate: Candidate, evidence: Evidence) => {
    const over = (min: number) => evidence.topic >= min + chance;
    const strong = over(RECALL_TUNING.minEvidence);
    if (strong && evidence.tag) {
      return `слово «${evidence.tag}»`;
    }
    const person = candidate.entry.people.find((id) => named.includes(id));
    if (person !== undefined && over(RECALL_TUNING.minPersonEvidence)) {
      return `упомянут ${personName(key, person)}`;
    }
    if (strong) {
      return "похожие слова в разговоре";
    }
    if (
      explicit &&
      (over(RECALL_TUNING.minRecallEvidence) ||
        candidate.vectorScore >= RECALL_TUNING.minVectorScore)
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
      const evidence = evidenceOf(candidate.entry);
      const reason = reasonFor(candidate, evidence);
      if (!reason) {
        return [];
      }
      const { entry } = candidate;
      const ageDays = Math.max(
        0,
        (todayTime - Date.parse(entry.date)) / DAY_MS,
      );
      // порядок решает совпадение, важность и свежесть только поправляют
      const score =
        (evidence.topic +
          evidence.names +
          RECALL_TUNING.contextWeight * evidence.context +
          RECALL_TUNING.vectorWeight * candidate.vectorScore) *
        (1 + RECALL_TUNING.importanceStep * (entry.importance - 3)) *
        (1 +
          RECALL_TUNING.recencyBoost *
            Math.exp(-ageDays / RECALL_TUNING.recencyDays));
      return [{ entry, reason, score }];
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
            [...lexicalTerms, ...contextQuery],
            input.transcriptIds,
          )
        : [],
    triggers: entry.triggers
      .map((trigger) => withoutOwnerNames(trigger, names).trim())
      .filter(Boolean),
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
    today: todayTerms.length
      ? searchArchive(key, todayTerms, {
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
