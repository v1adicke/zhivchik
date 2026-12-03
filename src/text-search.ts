/**
 * Нормализация и русский стемминг (Snowball), общие для поиска по архиву
 * чата, памяти и подбора стикеров.
 */

const STOP_WORDS = new Set([
  "или",
  "если",
  "как",
  "что",
  "чтобы",
  "это",
  "этом",
  "того",
  "когда",
  "почему",
  "тебя",
  "тебе",
  "меня",
  "мне",
  "там",
  "тут",
  "они",
  "она",
  "оно",
  "был",
  "была",
  "было",
  "были",
  "быть",
  "есть",
  "для",
  "над",
  "под",
  "про",
  "при",
  "так",
  "уже",
  "еще",
  "ещё",
  "нет",
  "да",
  "ну",
  "вот",
  "бы",
  "же",
  "ли",
  "the",
  "and",
  "for",
  "you",
  "not",
  "but",
]);

const VOWELS = "аеиоуыэюя";

const PERFECTIVE_GERUND: Array<[string, boolean]> = [
  ["в", true],
  ["вши", true],
  ["вшись", true],
  ["ив", false],
  ["ивши", false],
  ["ившись", false],
  ["ыв", false],
  ["ывши", false],
  ["ывшись", false],
];
const REFLEXIVE = ["ся", "сь"];
const ADJECTIVE = [
  "ее",
  "ие",
  "ые",
  "ое",
  "ими",
  "ыми",
  "ей",
  "ий",
  "ый",
  "ой",
  "ем",
  "им",
  "ым",
  "ом",
  "его",
  "ого",
  "ему",
  "ому",
  "их",
  "ых",
  "ую",
  "юю",
  "ая",
  "яя",
  "ою",
  "ею",
];
const PARTICIPLE: Array<[string, boolean]> = [
  ["ем", true],
  ["нн", true],
  ["вш", true],
  ["ющ", true],
  ["щ", true],
  ["ивш", false],
  ["ывш", false],
  ["ующ", false],
];
const VERB: Array<[string, boolean]> = [
  ...[
    "ла",
    "на",
    "ете",
    "йте",
    "ли",
    "й",
    "л",
    "ем",
    "н",
    "ло",
    "но",
    "ет",
    "ют",
    "ны",
    "ть",
    "ешь",
    "нно",
  ].map((ending): [string, boolean] => [ending, true]),
  ...[
    "ила",
    "ыла",
    "ена",
    "ейте",
    "уйте",
    "ите",
    "или",
    "ыли",
    "ей",
    "уй",
    "ил",
    "ыл",
    "им",
    "ым",
    "ен",
    "ило",
    "ыло",
    "ено",
    "ят",
    "ует",
    "уют",
    "ит",
    "ыт",
    "ены",
    "ить",
    "ыть",
    "ишь",
    "ую",
    "ю",
  ].map((ending): [string, boolean] => [ending, false]),
];
const NOUN = [
  "а",
  "ев",
  "ов",
  "ие",
  "ье",
  "е",
  "иями",
  "ями",
  "ами",
  "еи",
  "ии",
  "и",
  "ией",
  "ей",
  "ой",
  "ий",
  "й",
  "иям",
  "ям",
  "ием",
  "ем",
  "ам",
  "ом",
  "о",
  "у",
  "ах",
  "иях",
  "ях",
  "ы",
  "ь",
  "ию",
  "ью",
  "ю",
  "ия",
  "ья",
  "я",
];

/** Нижний регистр, «ё» как «е». */
export function normalizeText(text: string): string {
  return text.toLowerCase().replaceAll("ё", "е");
}

/**
 * Ищет самое длинное окончание из списка не левее границы `from`.
 * Пары помечены `true`, если перед окончанием обязательна «а» или «я».
 */
function matchEnding(
  word: string,
  from: number,
  endings: ReadonlyArray<string | [string, boolean]>,
): string | undefined {
  let best: string | undefined;
  for (const entry of endings) {
    const [ending, needsA] = typeof entry === "string" ? [entry, false] : entry;
    const start = word.length - ending.length;
    if (best !== undefined && ending.length <= best.length) {
      continue;
    }
    if (start < from || !word.endsWith(ending)) {
      continue;
    }
    if (needsA && (start - 1 < from || !"ая".includes(word[start - 1]!))) {
      continue;
    }
    best = ending;
  }
  return best;
}

function dropEnding(
  word: string,
  from: number,
  endings: ReadonlyArray<string | [string, boolean]>,
): string | undefined {
  const ending = matchEnding(word, from, endings);
  return ending === undefined ? undefined : word.slice(0, -ending.length);
}

function isVowel(char: string | undefined): boolean {
  return char !== undefined && VOWELS.includes(char);
}

/** Позиция после первой гласной, а затем первой согласной за ней. */
function regionAfter(word: string, from: number): number {
  for (let i = from + 1; i < word.length; i++) {
    if (!isVowel(word[i]) && isVowel(word[i - 1])) {
      return i + 1;
    }
  }
  return word.length;
}

/** Русский Snowball; латиница и цифры остаются как есть. */
export function stem(token: string): string {
  if (!/^[а-я]+$/.test(token)) {
    return token;
  }

  let rv = 0;
  while (rv < token.length && !isVowel(token[rv])) {
    rv++;
  }
  rv = Math.min(rv + 1, token.length);
  const r1 = regionAfter(token, 0);
  const r2 = regionAfter(token, r1 - 1);

  let word = token;
  const gerund = dropEnding(word, rv, PERFECTIVE_GERUND);
  if (gerund !== undefined) {
    word = gerund;
  } else {
    word = dropEnding(word, rv, REFLEXIVE) ?? word;
    const adjective = dropEnding(word, rv, ADJECTIVE);
    if (adjective !== undefined) {
      word = dropEnding(adjective, rv, PARTICIPLE) ?? adjective;
    } else {
      word = dropEnding(word, rv, VERB) ?? dropEnding(word, rv, NOUN) ?? word;
    }
  }

  if (word.length > rv && word.endsWith("и")) {
    word = word.slice(0, -1);
  }
  if (word.length - 3 >= r2 && word.endsWith("ость")) {
    word = word.slice(0, -4);
  } else if (word.length - 3 >= r2 && word.endsWith("ост")) {
    word = word.slice(0, -3);
  }

  const superlative = dropEnding(word, rv, ["ейш", "ейше"]);
  if (superlative !== undefined) {
    word = superlative.endsWith("нн") ? superlative.slice(0, -1) : superlative;
  } else if (word.length - 2 >= rv && word.endsWith("нн")) {
    word = word.slice(0, -1);
  } else if (word.length - 1 >= rv && word.endsWith("ь")) {
    word = word.slice(0, -1);
  }
  return word;
}

const WORD_PATTERN = /[\p{L}\p{N}_]+/gu;

function words(text: string, minLength: number): string[] {
  const matched = normalizeText(text).match(WORD_PATTERN) ?? [];
  return matched.filter((word) => word.length >= minLength);
}

/** Стеммы всех слов от двух букв, для колонок FTS. */
export function indexTerms(text: string): string {
  return words(text, 2).map(stem).join(" ");
}

/** Уникальные стеммы без стоп-слов от трёх букв, для запросов. */
export function searchTerms(text: string): string[] {
  const terms = words(text, 3)
    .filter((word) => !STOP_WORDS.has(word))
    .map(stem);
  return [...new Set(terms)];
}

/** То же от двух букв: так считаются теги вроде «ИИ». */
export function tagTerms(text: string): string[] {
  const terms = words(text, 2)
    .filter((word) => !STOP_WORDS.has(word))
    .map(stem);
  return [...new Set(terms)];
}

export function tokenize(text: string): string[] {
  return searchTerms(text);
}

/** Сколько уникальных слов запроса встретилось в тексте. */
export function countMatchingTokens(
  haystack: string,
  tokens: string[],
): number {
  const text = normalizeText(haystack);
  let score = 0;
  for (const token of tokens) {
    if (text.includes(token)) {
      score++;
    }
  }
  return score;
}
