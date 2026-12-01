import { normalizeText } from "../text-search";

type Day = { year: number; month: number; day: number };
type DateMatch = { from: Date; to: Date; phrase: string };

const DAY_MS = 86_400_000;

const MONTHS = [
  "январе",
  "феврале",
  "марте",
  "апреле",
  "мае",
  "июне",
  "июле",
  "августе",
  "сентябре",
  "октябре",
  "ноябре",
  "декабре",
];

const SEASONS: Record<string, number> = {
  весной: 2,
  летом: 5,
  осенью: 8,
  зимой: 11,
};

const NUMBERS: Record<string, number> = {
  один: 1,
  одну: 1,
  два: 2,
  две: 2,
  пару: 2,
  три: 3,
  четыре: 4,
  пять: 5,
  шесть: 6,
  семь: 7,
};

const word = (pattern: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}])(?:${pattern})(?![\\p{L}\\p{N}])`, "u");

function shiftDays(day: Day, days: number): Day {
  const date = new Date(Date.UTC(day.year, day.month, day.day + days));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth(),
    day: date.getUTCDate(),
  };
}

function monthEnd(year: number, month: number): Day {
  return shiftDays({ year, month: month + 1, day: 1 }, -1);
}

function mondayOf(day: Day): Day {
  const weekday = new Date(Date.UTC(day.year, day.month, day.day)).getUTCDay();
  return shiftDays(day, -((weekday + 6) % 7));
}

/** Месяц, который начался не позже текущего: «в декабре» в марте значит прошлый декабрь. */
function lastStart(today: Day, month: number): number {
  return month <= today.month ? today.year : today.year - 1;
}

function toRange(from: Day, to: Day, tzOffsetHours: number) {
  const shift = tzOffsetHours * 3_600_000;
  return {
    from: new Date(Date.UTC(from.year, from.month, from.day) - shift),
    to: new Date(Date.UTC(to.year, to.month, to.day) + DAY_MS - 1 - shift),
  };
}

function matchDays(text: string, today: Day): [Day, Day, string] | undefined {
  const single = (days: number, phrase: string): [Day, Day, string] => {
    const day = shiftDays(today, -days);
    return [day, day, phrase];
  };

  const ago = text.match(
    word(
      "(\\d+|один|одну|два|две|пару|три|четыре|пять|шесть|семь)?\\s*(дн[яейь]+|день|недел[июь]?)\\s+назад",
    ),
  );
  if (ago) {
    const count = ago[1] ? (NUMBERS[ago[1]] ?? Number(ago[1])) : 1;
    if (ago[2]!.startsWith("недел")) {
      const monday = mondayOf(shiftDays(today, -7 * count));
      return [monday, shiftDays(monday, 6), ago[0]];
    }
    return single(count, ago[0]);
  }

  for (const [pattern, days] of [
    ["позавчера", 2],
    ["вчера", 1],
    ["сегодня", 0],
  ] as const) {
    const found = text.match(word(pattern));
    if (found) {
      return single(days, found[0]);
    }
  }

  const week = text.match(word("на (этой|прошлой) неделе"));
  if (week) {
    const monday = mondayOf(today);
    return week[1] === "этой"
      ? [monday, today, week[0]]
      : [shiftDays(monday, -7), shiftDays(monday, -1), week[0]];
  }

  const lastMonth = text.match(word("в прошлом месяце"));
  if (lastMonth) {
    const start = shiftDays({ ...today, day: 1 }, -1);
    return [
      { ...start, day: 1 },
      monthEnd(start.year, start.month),
      lastMonth[0],
    ];
  }

  const lastYear = text.match(word("в прошлом году"));
  if (lastYear) {
    const year = today.year - 1;
    return [
      { year, month: 0, day: 1 },
      { year, month: 11, day: 31 },
      lastYear[0],
    ];
  }

  const newYear = text.match(word("на нг|на новый год"));
  if (newYear) {
    return [
      { year: today.year - 1, month: 11, day: 25 },
      { year: today.year, month: 0, day: 10 },
      newYear[0],
    ];
  }

  const month = text.match(word(`в (${MONTHS.join("|")})`));
  if (month) {
    const index = MONTHS.indexOf(month[1]!);
    const year = lastStart(today, index);
    return [{ year, month: index, day: 1 }, monthEnd(year, index), month[0]];
  }

  const season = text.match(word(Object.keys(SEASONS).join("|")));
  if (season) {
    const start = SEASONS[season[0]]!;
    const year = lastStart(today, start);
    return [
      { year, month: start, day: 1 },
      monthEnd(year, start + 2),
      season[0],
    ];
  }

  return undefined;
}

/** Ищет русское выражение времени и отдает его диапазон вместе с самой фразой. */
export function findDateRange(
  text: string,
  now: Date,
  tzOffsetHours: number,
): DateMatch | undefined {
  const local = new Date(now.getTime() + tzOffsetHours * 3_600_000);
  const today = {
    year: local.getUTCFullYear(),
    month: local.getUTCMonth(),
    day: local.getUTCDate(),
  };
  const found = matchDays(normalizeText(text), today);
  if (!found) {
    return undefined;
  }
  const [from, to, phrase] = found;
  return { ...toRange(from, to, tzOffsetHours), phrase };
}

export function parseDateRange(
  text: string,
  now: Date,
  tzOffsetHours: number,
): { from: Date; to: Date } | undefined {
  const found = findDateRange(text, now, tzOffsetHours);
  return found && { from: found.from, to: found.to };
}

/** Местный день в виде YYYY-MM-DD, так даты хранятся у эпизодов. */
export function localDay(date: Date, tzOffsetHours: number): string {
  return new Date(date.getTime() + tzOffsetHours * 3_600_000)
    .toISOString()
    .slice(0, 10);
}
