import { expect, test } from "bun:test";
import {
  indexTerms,
  normalizeText,
  searchTerms,
  stem,
  tokenize,
} from "../src/text-search";

test("snowball matches the reference vocabulary", async () => {
  const rows = (await Bun.file("tests/fixtures/snowball-ru.tsv").text())
    .trim()
    .split("\n");
  expect(rows.length).toBeGreaterThanOrEqual(50);
  for (const row of rows) {
    const [word, expected] = row.split("\t");
    expect(stem(normalizeText(word!))).toBe(expected!.replaceAll("ё", "е"));
  }
});

test("word forms meet", () => {
  expect(searchTerms("пельмени")).toEqual(searchTerms("пельменей"));
  expect(indexTerms("Ёлка")).toBe(indexTerms("елка"));
});

test("stop words and short words stay out of queries", () => {
  expect(searchTerms("ну и что это было")).toEqual([]);
});

test("latin and digits pass through", () => {
  expect(indexTerms("deadline 2026")).toBe("deadline 2026");
});

test("sticker tokens use the snowball stem", () => {
  expect(tokenize("пиццу и пиццей")).toEqual(["пицц"]);
});
