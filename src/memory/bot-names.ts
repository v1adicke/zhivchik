import { getConfig } from "../config";
import { normalizeText, stem } from "../text-search";
import { personAliases } from "./people";

const WORD = /[\p{L}\p{N}_]+/gu;
const MIN_STORED_LETTERS = 4;
const CONSONANTS = "бвгджзйклмнпрстфхцчшщ";
export const FLEETING = new RegExp(
  `^(.+[${CONSONANTS}])[оеё]([${CONSONANTS}])$`,
  "u",
);
export const OBLIQUE_ENDINGS = ["а", "у", "ом", "е"];

/** Имена бота: что выбрал владелец и что записали сон или импорт. */
export type BotNames = {
  /** Стеммы слов, которые вырезаются везде. */
  owner: Set<string>;
  /** Однословные прозвища: вырезаются только там, где к боту обращаются. */
  singles: Set<string>;
  /** Многословные прозвища: вырезаются, когда в тексте есть все слова. */
  phrases: Set<string>[][];
};

/** Стемм слова и его косвенных форм с беглой гласной: шнурок и шнурка, санек и санька. */
export function wordStems(word: string): Set<string> {
  const norm = normalizeText(word);
  const stems = new Set([stem(norm)]);
  const match = FLEETING.exec(norm);
  if (match) {
    const [, head, last] = match as unknown as [string, string, string];
    for (const base of [`${head}${last}`, `${head}ь${last}`]) {
      for (const ending of OBLIQUE_ENDINGS) {
        stems.add(stem(`${base}${ending}`));
      }
    }
  }
  stems.delete("");
  return stems;
}

function wordsOf(text: string): string[] {
  return normalizeText(text).match(WORD) ?? [];
}

export function botNames(
  chatId: number | string,
  bot: { id?: number; username?: string; name?: string },
): BotNames {
  const config = getConfig();
  const names: BotNames = {
    owner: new Set(),
    singles: new Set(),
    phrases: [],
  };
  const owned = [config.name, ...config.aliases, bot.name, bot.username];
  for (const word of wordsOf(owned.filter(Boolean).join(" "))) {
    wordStems(word).forEach((s) => names.owner.add(s));
  }
  const stored = bot.id === undefined ? [] : personAliases(chatId, bot.id);
  for (const alias of stored) {
    const words = wordsOf(alias);
    if (words.join("").length < MIN_STORED_LETTERS) {
      continue;
    }
    if (words.length === 1) {
      wordStems(words[0]!).forEach((s) => names.singles.add(s));
    } else if (words.length > 1) {
      names.phrases.push(words.map(wordStems));
    }
  }
  return names;
}

const intersects = (stems: Set<string>, other: Set<string>) =>
  [...stems].some((s) => other.has(s));

function cut(text: string, names: BotNames, ownerOnly: boolean): string {
  const tokens = [...text.matchAll(WORD)].map((m) => ({
    start: m.index!,
    end: m.index! + m[0].length,
    stems: wordStems(m[0]),
  }));
  const present = new Set(tokens.flatMap((t) => [...t.stems]));
  const phrases = ownerOnly
    ? []
    : names.phrases.filter((words) =>
        words.every((stems) => intersects(stems, present)),
      );
  const last = tokens.length - 1;
  const doomed = tokens.filter((token, index) => {
    if (intersects(token.stems, names.owner)) {
      return true;
    }
    if (ownerOnly) {
      return false;
    }
    if (
      phrases.some((words) => words.some((s) => intersects(token.stems, s)))
    ) {
      return true;
    }
    if (!intersects(token.stems, names.singles)) {
      return false;
    }
    // обращение: первое слово или слово после запятой в конце сообщения
    return (
      index === 0 ||
      (index === last &&
        /,\s*$/.test(text.slice(0, token.start)) &&
        /^[\s?!.…)]*$/.test(text.slice(token.end)))
    );
  });
  let result = text;
  for (const token of doomed.reverse()) {
    result = `${result.slice(0, token.start)} ${result.slice(token.end)}`;
  }
  return result;
}

/** Текст без обращений к боту: так он не открывает память и не попадает в запросы. */
export function withoutBot(text: string, names: BotNames): string {
  return cut(text, names, false);
}

/** Только то, что выбрал владелец: так чистятся триггеры записей. */
export function withoutOwnerNames(text: string, names: BotNames): string {
  return cut(text, names, true);
}
