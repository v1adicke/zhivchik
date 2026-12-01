import { expect, test } from "bun:test";
import { localDay, parseDateRange } from "../src/memory/dates";

const now = new Date("2026-12-01T09:00:00Z");

function range(text: string, at = now): [string, string] | undefined {
  const found = parseDateRange(text, at, 3);
  return found ? [localDay(found.from, 3), localDay(found.to, 3)] : undefined;
}

test("relative days", () => {
  expect(range("сегодня")).toEqual(["2026-12-01", "2026-12-01"]);
  expect(range("вчера")).toEqual(["2026-11-30", "2026-11-30"]);
  expect(range("позавчера")).toEqual(["2026-11-29", "2026-11-29"]);
  expect(range("3 дня назад")).toEqual(["2026-11-28", "2026-11-28"]);
  expect(range("две недели назад")).toEqual(["2026-11-16", "2026-11-22"]);
});

test("weeks, months, seasons, years", () => {
  expect(range("на этой неделе")).toEqual(["2026-11-30", "2026-12-01"]);
  expect(range("на прошлой неделе")).toEqual(["2026-11-23", "2026-11-29"]);
  expect(range("в прошлом месяце")).toEqual(["2026-11-01", "2026-11-30"]);
  expect(range("в мае")).toEqual(["2026-05-01", "2026-05-31"]);
  expect(range("летом")).toEqual(["2026-06-01", "2026-08-31"]);
  expect(range("в прошлом году")).toEqual(["2025-01-01", "2025-12-31"]);
  expect(range("на нг")).toEqual(["2025-12-25", "2026-01-10"]);
  expect(range("что было на Новый год")).toEqual(["2025-12-25", "2026-01-10"]);
});

test("a month or a season ahead means the last one", () => {
  const march = new Date("2026-03-10T09:00:00Z");
  expect(range("в декабре", march)).toEqual(["2025-12-01", "2025-12-31"]);
  expect(range("осенью", march)).toEqual(["2025-09-01", "2025-11-30"]);
  expect(range("зимой", march)).toEqual(["2025-12-01", "2026-02-28"]);
});

test("the local day follows the offset", () => {
  const lateEvening = new Date("2026-11-30T22:30:00Z");
  expect(range("вчера", lateEvening)).toEqual(["2026-11-30", "2026-11-30"]);
});

test("no date, no range", () => {
  expect(parseDateRange("пойдем гулять", now, 3)).toBeUndefined();
  expect(parseDateRange("вмае и летомнее", now, 3)).toBeUndefined();
});
