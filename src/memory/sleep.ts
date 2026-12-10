import {
  extractJsonMiddleware,
  generateText,
  JSONParseError,
  NoObjectGeneratedError,
  Output,
  stepCountIs,
  tool,
  TypeValidationError,
  wrapLanguageModel,
  type LanguageModel,
  type LanguageModelMiddleware,
  type ModelMessage,
} from "ai";
import { z } from "zod";
import { isAdminId } from "../admin";
import { getServiceModel } from "../ai/model-registry";
import { getConfig } from "../config";
import type { SavedMessage } from "../session";
import { searchTerms } from "../text-search";
import {
  countMessagesAfter,
  getArchivedMessage,
  getAuthorMessages,
  getMessagesAfter,
  knownAuthors,
  searchArchive,
} from "./archive";
import { localDay } from "./dates";
import { getMemoryDb } from "./db";
import { pendingNotes } from "./notes";
import { personAliases, personName, resolvePeople } from "./people";
import {
  buildRefreshPrompt,
  buildSleepPrompt,
  formatEpisode,
  formatLoreItem,
  SLEEP_RULES,
  type SleepForget,
  type SleepInput,
  type SleepPerson,
} from "./prompts";
import { isLocked, shouldSleep } from "./schedule";
import {
  refreshResultSchema,
  sleepResultSchema,
  type RefreshResult,
  type SleepResult,
} from "./schema";
import {
  activeCard,
  cardLinesByIds,
  episodesByIds,
  forgetList,
  getDigest,
  loreByIds,
  lastSleptMessageId,
  monthEpisodes,
  ownedIds,
  recentLore,
  searchEpisodes,
  searchLore,
  writeSleep,
} from "./store";
import {
  formatSleepLine,
  formatSleepTranscript,
  messageDay,
  splitByDays,
} from "./transcript";
import type { LoreItem, MemoryWrite, Subject } from "./types";
import { defaultEmbed, embedItems, type EmbedFn } from "./vectors";

export const SLEEP_CHUNK_CHARS = 300_000;
export const SLEEP_TOOL_STEPS = 6;
export const SLEEP_MAX_OUTPUT_TOKENS = 32_000;
/** Потолок одного чата за ночь: большой хвост дочитывается в следующие ночи. */
export const SLEEP_NIGHT_LIMITS = { parts: 6, inputTokens: 1_500_000 };

// больше сообщений за раз не читаем, даже если с прошлого сна прошли годы
const SLEEP_WINDOW = 20_000;
const LORE_FOUND = 40;
const LORE_RECENT_DAYS = 30;
const MONTH_EPISODES = 200;
const TOOL_RESULTS = 10;
const MEMORY_RESULTS = 5;
const MONTH_IMPORTANCE = 3;
const RARE_ACTIVE_DAYS = 30;
const RARE_WEEK_DAYS = 7;
const RARE_WEEK_MESSAGES = 20;
const REFRESH_MESSAGES = 50;
const DAY_MS = 86_400_000;

export type SleepDeps = {
  model?: LanguageModel;
  embed?: EmbedFn;
  now?: () => Date;
  isAdmin?: (userId: number) => boolean;
  /** Планировщик прерывает сон при остановке бота. */
  signal?: AbortSignal;
};

export type SleepOutcome = {
  status: "done" | "skipped" | "failed";
  sleeps: number;
  messages: number;
  inputTokens: number;
  outputTokens: number;
};

type Deps = Required<Omit<SleepDeps, "signal">> & { signal?: AbortSignal };

type Usage = { inputTokens: number; outputTokens: number };

type PartContext = Omit<SleepInput, "transcript" | "lastPart" | "month"> & {
  month?: NonNullable<SleepInput["month"]> & {
    firstMessageId: number;
    lastMessageId: number;
  };
};

let defaults: SleepDeps = {};
const sleeping = new Set<string>();

export function setSleepDeps(deps: SleepDeps): void {
  defaults = deps;
}

function resolveDeps(deps: SleepDeps): Deps {
  const merged = { ...defaults, ...deps };
  return {
    model: withTextSchema(merged.model ?? getServiceModel("memory")),
    embed: merged.embed ?? defaultEmbed,
    now: merged.now ?? (() => new Date()),
    isAdmin: merged.isAdmin ?? isAdminId,
    signal: merged.signal,
  };
}

export function isAnthropic(model: LanguageModel): boolean {
  return typeof model !== "string" && model.provider === "anthropic.messages";
}

/**
 * Anthropic собирает из схемы ответа грамматику, и для сна она выходит больше
 * разрешенной. Поэтому схема уходит текстом, а ответ проверяет zod.
 */
const textSchema: LanguageModelMiddleware = {
  specificationVersion: "v3",
  transformParams: async ({ params: { responseFormat, ...params } }) => {
    if (responseFormat?.type !== "json" || !responseFormat.schema) {
      return { ...params, responseFormat };
    }
    const content = `Когда закончишь с инструментами, ответь одним JSON по этой схеме, без пояснений и markdown. Обязательные поля есть всегда, пустые списки пиши как [].\n${JSON.stringify(responseFormat.schema)}`;
    return {
      ...params,
      prompt: [{ role: "system", content }, ...params.prompt],
    };
  },
};

function withTextSchema(model: LanguageModel): LanguageModel {
  return typeof model !== "string" &&
    model.specificationVersion === "v3" &&
    isAnthropic(model)
    ? wrapLanguageModel({
        model,
        middleware: [textSchema, extractJsonMiddleware()],
      })
    : model;
}

/**
 * Правила и часть разговора одинаковы на всех шагах с инструментами, поэтому
 * у Anthropic они помечаются для кэша и со второго шага читаются из него.
 */
function sleepMessages(model: LanguageModel, task: string): ModelMessage[] {
  const cache = isAnthropic(model)
    ? {
        providerOptions: {
          anthropic: { cacheControl: { type: "ephemeral" as const } },
        },
      }
    : {};
  return [
    { role: "system", content: SLEEP_RULES, ...cache },
    { role: "user", content: task, ...cache },
  ];
}

/** Без тел ответов: в них текст чата, а в логе ему не место. */
function describeError(error: unknown): string {
  if (NoObjectGeneratedError.isInstance(error)) {
    return `${error.message} (finishReason ${error.finishReason})`;
  }
  if (
    TypeValidationError.isInstance(error) ||
    JSONParseError.isInstance(error)
  ) {
    return error.name;
  }
  return error instanceof Error ? error.message : String(error);
}

function usageOf(usage: {
  inputTokens?: number;
  outputTokens?: number;
}): Usage {
  return {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
  };
}

function tzOffset(): number {
  return getConfig().timezoneOffsetHours;
}

/** Первая часть окна: целые дни подряд, пока транскрипт влезает в часть. */
function firstPart(window: SavedMessage[]): SavedMessage[] {
  const opts = { tzOffsetHours: tzOffset() };
  const [first, ...rest] = splitByDays(window, {
    ...opts,
    maxChars: SLEEP_CHUNK_CHARS,
  });
  let part = first!;
  for (const piece of rest) {
    const joined = [...part, ...piece];
    if (formatSleepTranscript(joined, opts).length > SLEEP_CHUNK_CHARS) {
      break;
    }
    part = joined;
  }
  return part;
}

function personFor(chatId: string, id: number): SleepPerson {
  const name = personName(chatId, id);
  return {
    id,
    name,
    aliases: [...new Set(personAliases(chatId, id))].filter(
      (alias) => alias !== name,
    ),
    lines: activeCard(chatId, id),
  };
}

/** Месяц, который закончился с прошлого сна, если его итога еще нет. */
function endedMonth(
  chatId: string,
  part: SavedMessage[],
): PartContext["month"] {
  const pointer = lastSleptMessageId(chatId);
  const before =
    pointer === undefined ? undefined : getArchivedMessage(chatId, pointer);
  if (!before) {
    return undefined;
  }
  const month = messageDay(before, tzOffset()).slice(0, 7);
  const latest = messageDay(part.at(-1)!, tzOffset()).slice(0, 7);
  const episodes = monthEpisodes(chatId, month);
  if (latest <= month || episodes.some((e) => e.kind === "month")) {
    return undefined;
  }
  const important = new Set(
    [...episodes]
      .sort((a, b) => b.importance - a.importance)
      .slice(0, MONTH_EPISODES),
  );
  return {
    month,
    episodes: episodes.filter((episode) => important.has(episode)),
    firstMessageId: Math.min(
      ...episodes.map((episode) => episode.firstMessageId),
      before.id,
    ),
    lastMessageId: Math.max(
      ...episodes.map((episode) => episode.lastMessageId),
      before.id,
    ),
  };
}

/** Список забытого с авторами: забытое не-админом касается только его самого. */
function forgetsFor(chatId: string, deps: Deps): SleepForget[] {
  return forgetList(chatId).map((forget) => ({
    text: forget.text,
    authorId: forget.authorId,
    authorName:
      forget.authorId === undefined
        ? undefined
        : personName(chatId, forget.authorId),
    admin: forget.authorId !== undefined && deps.isAdmin(forget.authorId),
  }));
}

function gatherContext(
  chatId: string,
  part: SavedMessage[],
  deps: Deps,
): PartContext {
  const notes = pendingNotes(chatId);
  const forgetNotes = notes.filter((note) => note.kind === "forget");
  const texts = part
    .map((message) => [message.text, message.media].filter(Boolean).join(" "))
    .join("\n");
  const authors = part
    .filter((message) => !message.isFromMe && message.fromId !== undefined)
    .map((message) => message.fromId!);
  const forgetters = forgetNotes.flatMap((note) => note.authorId ?? []);
  const named = resolvePeople(
    chatId,
    [texts, ...notes.map((note) => note.text)].join("\n"),
  );

  const sinceDay = localDay(
    new Date(deps.now().getTime() - LORE_RECENT_DAYS * DAY_MS),
    tzOffset(),
  );
  const lore = new Map<number, LoreItem>();
  const loreTerms = searchTerms(
    [texts, ...forgetNotes.map((note) => note.text)].join("\n"),
  );
  for (const { item } of searchLore(chatId, loreTerms, {
    limit: LORE_FOUND,
  })) {
    lore.set(item.id, item);
  }
  for (const item of recentLore(chatId, sinceDay)) {
    lore.set(item.id, item);
  }

  return {
    people: [...new Set([...authors, ...named, ...forgetters])].map((id) =>
      personFor(chatId, id),
    ),
    lore: [...lore.values()].sort((a, b) => a.id - b.id),
    digest: getDigest(chatId),
    notes: notes.map((note) => ({
      id: note.id,
      kind: note.kind,
      text: note.text,
      authorId: note.authorId,
      authorName:
        note.authorId === undefined
          ? undefined
          : personName(chatId, note.authorId),
      admin: note.authorId !== undefined && deps.isAdmin(note.authorId),
    })),
    forgets: forgetsFor(chatId, deps),
    month: endedMonth(chatId, part),
  };
}

function sleepTools(chatId: string, beforeId: number) {
  const query = z.object({ query: z.string().describe("слова для поиска") });
  return {
    searchArchive: tool({
      description: `Ищет старые сообщения чата до этой части разговора, до ${TOOL_RESULTS} штук.`,
      inputSchema: query,
      execute: async ({ query }) => {
        const found = searchArchive(chatId, searchTerms(query), {
          toId: beforeId - 1,
          limit: TOOL_RESULTS,
        });
        const opts = { tzOffsetHours: tzOffset() };
        return found.length
          ? found
              .map(
                (message) =>
                  `${messageDay(message, opts.tzOffsetHours)} ${formatSleepLine(message, opts)}`,
              )
              .join("\n")
          : "ничего не нашлось";
      },
    }),
    searchMemory: tool({
      description: "Ищет по уже записанной памяти чата: эпизодам и лору.",
      inputSchema: query,
      execute: async ({ query }) => {
        const terms = searchTerms(query);
        const lines = [
          ...searchEpisodes(chatId, terms, { limit: MEMORY_RESULTS }).map(
            ({ episode }) => formatEpisode(episode),
          ),
          ...searchLore(chatId, terms, { limit: MEMORY_RESULTS }).map(
            ({ item }) => formatLoreItem(item),
          ),
        ];
        return lines.length ? lines.join("\n") : "ничего не нашлось";
      },
    }),
  };
}

type Checker = {
  inPart: Map<number, SavedMessage>;
  people: Set<number>;
  drop: (what: string) => void;
};

function checker(
  chatId: string,
  messages: SavedMessage[],
  personIds: (number | string)[],
): Checker {
  return {
    inPart: new Map(messages.map((message) => [message.id, message])),
    people: knownAuthors(
      chatId,
      personIds.filter((id): id is number => typeof id === "number"),
    ),
    drop: (what) => console.warn(`[memory] сон чата ${chatId}: ${what}`),
  };
}

/** Почему запись нельзя писать, или undefined, если можно. */
function refsProblem(
  check: Checker,
  messageIds: number[],
  people: (number | string)[],
): string | undefined {
  const outside = messageIds.filter((id) => !check.inPart.has(id));
  if (outside.length) {
    return `сообщений ${outside.join(", ")} нет в части`;
  }
  const unknown = people.filter(
    (id) => typeof id === "number" && !check.people.has(id),
  );
  return unknown.length
    ? `людей ${unknown.join(", ")} нет в архиве чата`
    : undefined;
}

function sinceOf(check: Checker, messageIds: number[]): string {
  const ids = messageIds.length ? messageIds : [...check.inPart.keys()];
  const latest = check.inPart.get(Math.max(...ids))!;
  return messageDay(latest, tzOffset());
}

function checkCards(
  chatId: string,
  check: Checker,
  result: Pick<RefreshResult, "cardLines" | "aliases">,
  allowed: (personId: number) => boolean,
): Pick<MemoryWrite, "cardLines" | "aliases"> {
  const add = result.cardLines.add.filter((line, index) => {
    const problem = allowed(line.personId)
      ? refsProblem(check, line.messageIds, [line.personId, line.source])
      : `про ${line.personId} здесь писать нельзя`;
    if (problem) {
      check.drop(`строка карточки ${index} выкинута: ${problem}`);
    }
    return !problem;
  });
  const owned = ownedIds(
    chatId,
    "people_lines",
    result.cardLines.close.map((close) => close.id),
  );
  const close = result.cardLines.close.filter((close) => {
    if (!owned.has(close.id)) {
      check.drop(`закрытие строки ${close.id} выкинуто: такой строки нет`);
    }
    return owned.has(close.id);
  });
  const aliases = result.aliases.filter((alias, index) => {
    const problem = !alias.alias.trim()
      ? "оно пустое"
      : refsProblem(check, [], [alias.personId]);
    if (problem) {
      check.drop(`прозвище ${index} выкинуто: ${problem}`);
    }
    return !problem;
  });
  return {
    cardLines: {
      add: add.map((line) => ({
        ...line,
        since: sinceOf(check, line.messageIds),
      })),
      close: close.map(({ id }) => ({ id, reason: "outdated" as const })),
    },
    aliases: aliases.map(({ personId, alias }) => ({
      personId,
      alias: alias.trim(),
    })),
  };
}

function checkEpisodes(
  check: Checker,
  episodes: SleepResult["episodes"],
): { written: MemoryWrite["episodes"]; index: Map<number, number> } {
  const written: MemoryWrite["episodes"] = [];
  const index = new Map<number, number>();
  episodes.forEach((episode, position) => {
    const problem = refsProblem(
      check,
      [episode.firstMessageId, episode.lastMessageId],
      episode.participants,
    );
    if (problem) {
      check.drop(`эпизод ${position} выкинут: ${problem}`);
      return;
    }
    const quotes = episode.quotes.filter((quote) =>
      check.inPart.has(quote.messageId),
    );
    if (quotes.length < episode.quotes.length) {
      check.drop(`эпизод ${position}: выкинуты цитаты не из этой части`);
    }
    const firstMessageId = Math.min(
      episode.firstMessageId,
      episode.lastMessageId,
    );
    index.set(position, written.length);
    written.push({
      ...episode,
      quotes,
      firstMessageId,
      lastMessageId: Math.max(episode.firstMessageId, episode.lastMessageId),
      date: messageDay(check.inPart.get(firstMessageId)!, tzOffset()),
      kind: "day",
    });
  });
  return { written, index };
}

function monthSummary(
  check: Checker,
  result: SleepResult,
  context: PartContext,
  episodes: MemoryWrite["episodes"],
): MemoryWrite["episodes"] {
  const summary = result.monthSummary;
  if (!summary) {
    return [];
  }
  const month = context.month;
  if (summary.month !== month?.month) {
    check.drop(`итог месяца ${summary.month} выкинут: его не просили`);
    return [];
  }
  const fresh = episodes.filter((episode) =>
    episode.date.startsWith(month.month),
  );
  return [
    {
      date: `${month.month}-01`,
      kind: "month",
      text: summary.text,
      tags: summary.tags,
      participants: [],
      quotes: [],
      firstMessageId: month.firstMessageId,
      lastMessageId: Math.max(
        month.lastMessageId,
        ...fresh.map((episode) => episode.lastMessageId),
      ),
      importance: MONTH_IMPORTANCE,
      sensitive: summary.sensitive,
    },
  ];
}

/**
 * Что из просьб «забудь» можно выполнить: админ забывает все, остальные
 * свои строки карточки и лор о себе, эпизоды только админ. Модели не верим.
 */
function checkForgotten(
  chatId: string,
  check: Checker,
  result: SleepResult,
  notes: SleepInput["notes"],
): { forgotten: MemoryWrite["forgotten"]; done: number[] } {
  const pending = new Map(
    notes.filter((note) => note.kind === "forget").map((n) => [n.id, n]),
  );
  const forgotten: MemoryWrite["forgotten"] = [];
  const done: number[] = [];
  for (const entry of result.forgotten) {
    const note = pending.get(entry.noteId);
    if (!note || done.includes(note.id)) {
      check.drop(`забывание заметки ${entry.noteId} выкинуто: ее нет`);
      continue;
    }
    done.push(note.id);
    const mine = (id: Subject) => note.admin || id === note.authorId;
    const cardLineIds = cardLinesByIds(chatId, entry.cardLineIds)
      .filter((line) => mine(line.personId))
      .map((line) => line.id);
    const loreIds = loreByIds(chatId, entry.loreIds)
      .filter((item) => mine(item.subject))
      .map((item) => item.id);
    const episodeIds = note.admin
      ? episodesByIds(chatId, entry.episodeIds).map((episode) => episode.id)
      : [];
    const asked = new Set([
      ...entry.cardLineIds.map((id) => `card:${id}`),
      ...entry.loreIds.map((id) => `lore:${id}`),
      ...entry.episodeIds.map((id) => `episode:${id}`),
    ]);
    const allowed = cardLineIds.length + loreIds.length + episodeIds.length;
    if (allowed < asked.size) {
      check.drop(`заметка ${note.id}: часть записей забыть нельзя`);
    }
    if (allowed > 0 || note.admin) {
      forgotten.push({
        noteId: note.id,
        authorId: note.authorId,
        cardLineIds,
        loreIds,
        episodeIds,
        summary: entry.summary.trim() || note.text,
      });
    }
  }
  return { forgotten, done };
}

function checkResult(
  chatId: string,
  part: SavedMessage[],
  result: SleepResult,
  context: PartContext,
  lastPart: boolean,
): MemoryWrite {
  const check = checker(chatId, part, [
    ...result.episodes.flatMap((episode) => episode.participants),
    ...result.cardLines.add.flatMap((line) => [line.personId, line.source]),
    ...result.lore.add.flatMap((item) => [item.source, item.subject]),
    ...result.aliases.map((alias) => alias.personId),
  ]);

  const episodes = checkEpisodes(check, result.episodes);
  const cards = checkCards(chatId, check, result, () => true);

  const loreAdd = result.lore.add.flatMap((item, position) => {
    const { episodeIndex, ...rest } = item;
    const problem =
      episodeIndex !== undefined && !result.episodes[episodeIndex]
        ? `эпизода ${episodeIndex} нет в ответе`
        : refsProblem(check, item.messageIds, [item.source, item.subject]);
    if (problem) {
      check.drop(`лор ${position} выкинут: ${problem}`);
      return [];
    }
    const mapped =
      episodeIndex === undefined ? undefined : episodes.index.get(episodeIndex);
    if (episodeIndex !== undefined && mapped === undefined) {
      check.drop(`лор ${position}: его эпизод выкинут, пишется без ссылки`);
    }
    return [
      {
        ...rest,
        since: sinceOf(check, item.messageIds),
        ...(mapped === undefined ? {} : { episodeIndex: mapped }),
      },
    ];
  });
  const ownedLore = ownedIds(
    chatId,
    "lore",
    result.lore.close.map((close) => close.id),
  );
  const loreClose = result.lore.close.filter((close) => {
    if (!ownedLore.has(close.id)) {
      check.drop(`закрытие лора ${close.id} выкинуто: такого лора нет`);
    }
    return ownedLore.has(close.id);
  });

  const remember = new Set(
    context.notes
      .filter((note) => note.kind === "remember")
      .map((note) => note.id),
  );
  const forgotten = checkForgotten(chatId, check, result, context.notes);
  const digest = result.digest.trim();

  return {
    episodes: [
      ...episodes.written,
      ...monthSummary(check, result, context, episodes.written),
    ],
    cardLines: cards.cardLines,
    lore: {
      add: loreAdd,
      close: loreClose.map(({ id }) => ({ id, reason: "outdated" as const })),
    },
    aliases: cards.aliases,
    digest: lastPart && digest ? digest : undefined,
    notesDone: [
      ...result.notesDone.filter((id) => remember.has(id)),
      ...forgotten.done,
    ],
    forgotten: forgotten.forgotten,
  };
}

/** Один сон одной части. Возвращает undefined, если чат успели заблокировать. */
async function sleepPart(
  chatId: string,
  part: SavedMessage[],
  lastPart: boolean,
  deps: Deps,
): Promise<Usage | undefined> {
  const context = gatherContext(chatId, part, deps);
  const task = buildSleepPrompt({
    ...context,
    transcript: formatSleepTranscript(part, { tzOffsetHours: tzOffset() }),
    lastPart,
  });
  const result = await generateText({
    model: deps.model,
    messages: sleepMessages(deps.model, task),
    output: Output.object({ schema: sleepResultSchema }),
    tools: sleepTools(chatId, part[0]!.id),
    stopWhen: stepCountIs(SLEEP_TOOL_STEPS),
    // на последнем шаге инструменты выключены, иначе ответа может не быть
    prepareStep: ({ stepNumber }) =>
      stepNumber === SLEEP_TOOL_STEPS - 1 ? { toolChoice: "none" } : {},
    maxOutputTokens: SLEEP_MAX_OUTPUT_TOKENS,
    abortSignal: deps.signal,
  });
  const write = checkResult(chatId, part, result.output, context, lastPart);
  if (isLocked(chatId, deps.now())) {
    console.warn(`[memory] сон чата ${chatId} прерван: идет импорт`);
    return undefined;
  }

  const usage = usageOf(result.totalUsage);
  const last = part.at(-1)!;
  const { episodeIds, loreIds } = writeSleep(chatId, write, {
    kind: "night",
    fromMessageId: part[0]!.id,
    toMessageId: last.id,
    ...usage,
    date: messageDay(last, tzOffset()),
  });
  console.log(
    `[memory] сон чата ${chatId}: ${part.length} сообщений, вход ${usage.inputTokens}, выход ${usage.outputTokens} токенов`,
  );
  await embedItems(
    chatId,
    [
      ...episodeIds.map((id) => `episode:${id}`),
      ...loreIds.map((id) => `lore:${id}`),
    ],
    deps.embed,
  );
  return usage;
}

export async function sleepChat(
  chatId: string,
  deps: SleepDeps & { force?: boolean } = {},
): Promise<SleepOutcome> {
  const outcome: SleepOutcome = {
    status: "skipped",
    sleeps: 0,
    messages: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
  const now = (deps.now ?? defaults.now ?? (() => new Date()))();
  if (
    sleeping.has(chatId) ||
    isLocked(chatId, now) ||
    (!deps.force && !shouldSleep(chatId, now))
  ) {
    return outcome;
  }

  sleeping.add(chatId);
  try {
    const resolved = resolveDeps(deps);
    let cursor = lastSleptMessageId(chatId) ?? -1;
    for (;;) {
      const window = getMessagesAfter(chatId, cursor, SLEEP_WINDOW);
      if (window.length === 0) {
        break;
      }
      const part = firstPart(window);
      const lastPart =
        part.length === window.length && window.length < SLEEP_WINDOW;
      const usage = await sleepPart(chatId, part, lastPart, resolved);
      if (!usage) {
        break;
      }
      outcome.status = "done";
      outcome.sleeps++;
      outcome.messages += part.length;
      outcome.inputTokens += usage.inputTokens;
      outcome.outputTokens += usage.outputTokens;
      cursor = part.at(-1)!.id;
      if (lastPart) {
        break;
      }
      if (
        outcome.sleeps >= SLEEP_NIGHT_LIMITS.parts ||
        outcome.inputTokens >= SLEEP_NIGHT_LIMITS.inputTokens
      ) {
        const left = countMessagesAfter(
          chatId,
          cursor,
          Number.MAX_SAFE_INTEGER,
        );
        console.warn(
          `[memory] сон чата ${chatId}: потолок ночи, еще ${left} сообщений подождут следующей ночи`,
        );
        break;
      }
    }
  } catch (error) {
    console.error(
      `[memory] сон чата ${chatId} не удался: ${describeError(error)}`,
    );
    outcome.status = "failed";
  } finally {
    sleeping.delete(chatId);
  }
  return outcome;
}

/** Кто писал за месяц, но меньше RARE_WEEK_MESSAGES раз за неделю. */
function rareMembers(chatId: string, now: Date): number[] {
  const seconds = Math.floor(now.getTime() / 1000);
  const rows = getMemoryDb()
    .query(
      `SELECT from_id AS id FROM messages
       WHERE chat_id = ?1 AND date >= ?2 AND hidden = 0 AND is_from_me = 0
         AND is_bot = 0 AND from_id IS NOT NULL
       GROUP BY from_id
       HAVING SUM(date >= ?3) < ?4
       ORDER BY MAX(id) DESC`,
    )
    .all(
      chatId,
      seconds - (RARE_ACTIVE_DAYS * DAY_MS) / 1000,
      seconds - (RARE_WEEK_DAYS * DAY_MS) / 1000,
      RARE_WEEK_MESSAGES,
    ) as { id: number }[];
  return rows.map((row) => row.id);
}

/**
 * Частые участники вытесняют редких из внимания сна, поэтому раз в неделю
 * карточки редких освежаются по их последним сообщениям.
 */
export async function refreshRareCards(
  chatId: string,
  deps: SleepDeps = {},
): Promise<boolean> {
  try {
    const resolved = resolveDeps(deps);
    const opts = { tzOffsetHours: tzOffset() };
    const people: (SleepPerson & { transcript: string })[] = [];
    const messages: SavedMessage[] = [];
    let size = 0;
    for (const id of rareMembers(chatId, resolved.now())) {
      const own = getAuthorMessages(chatId, id, REFRESH_MESSAGES);
      const transcript = formatSleepTranscript(own, opts);
      if (size + transcript.length > SLEEP_CHUNK_CHARS) {
        break;
      }
      size += transcript.length;
      people.push({ ...personFor(chatId, id), transcript });
      messages.push(...own);
    }
    if (people.length === 0) {
      return false;
    }

    const result = await generateText({
      model: resolved.model,
      prompt: buildRefreshPrompt({
        people,
        forgets: forgetsFor(chatId, resolved),
      }),
      output: Output.object({ schema: refreshResultSchema }),
      maxOutputTokens: SLEEP_MAX_OUTPUT_TOKENS,
      abortSignal: resolved.signal,
    });
    const output = result.output;
    const members = new Set(people.map((person) => person.id));
    const check = checker(chatId, messages, [
      ...output.cardLines.add.flatMap((line) => [line.personId, line.source]),
      ...output.aliases.map((alias) => alias.personId),
    ]);
    const cards = checkCards(chatId, check, output, (id) => members.has(id));

    const usage = usageOf(result.totalUsage);
    const pointer = lastSleptMessageId(chatId) ?? 0;
    writeSleep(
      chatId,
      {
        episodes: [],
        ...cards,
        lore: { add: [], close: [] },
        notesDone: [],
        forgotten: [],
      },
      {
        kind: "refresh",
        fromMessageId: pointer,
        toMessageId: pointer,
        ...usage,
        date: localDay(resolved.now(), opts.tzOffsetHours),
      },
    );
    console.log(
      `[memory] карточки чата ${chatId} освежены: ${people.length} человек, вход ${usage.inputTokens}, выход ${usage.outputTokens} токенов`,
    );
    return true;
  } catch (error) {
    console.error(
      `[memory] карточки чата ${chatId} не освежились: ${describeError(error)}`,
    );
    return false;
  }
}
