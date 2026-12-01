/**
 * Примитивный полнотекстовый поиск, общий для поиска по архиву чата
 * и для подбора стикеров. Точность тут не нужна — это подсказка модели,
 * а не полноценный поисковый движок.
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

/**
 * Грубый стеммер: отрезает окончание, чтобы «пиццу» и «пиццей»
 * искались одинаково.
 */
export function stem(token: string): string {
  return token.length >= 5
    ? token.slice(0, Math.max(4, token.length - 2))
    : token;
}

export function tokenize(text: string): string[] {
  const matched = text.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu);
  if (!matched) {
    return [];
  }

  const tokens = matched
    .filter((token) => !STOP_WORDS.has(token))
    .map((token) => stem(token));
  return [...new Set(tokens)];
}

/** Сколько уникальных слов запроса встретилось в тексте. */
export function countMatchingTokens(
  haystack: string,
  tokens: string[],
): number {
  let score = 0;
  for (const token of tokens) {
    if (haystack.includes(token)) {
      score++;
    }
  }
  return score;
}
