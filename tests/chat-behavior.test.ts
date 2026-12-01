import { expect, test } from "bun:test";
import type { User } from "@grammyjs/types";
import { isAdmin, parseAdminIds } from "../src/admin";
import { setConfig, withTelegramName } from "../src/config";
import { isAddressedByName, stripAddress } from "../src/messages";
import { findRefusal, formatRefusal } from "../src/refusal";
import { restoreEnvAfterAll, testConfig } from "./helpers";

restoreEnvAfterAll(["ADMIN_IDS"]);

test("name and aliases", () => {
  expect(isAddressedByName("Саша, привет", ["Саша", "санёк"])).toBe(true);
  expect(isAddressedByName("эй санёк!", ["Саша", "санёк"])).toBe(true);
  expect(isAddressedByName("саша, ты тут?", ["Саша"])).toBe(true);
  expect(isAddressedByName("Сашамаша пришла", ["Саша"])).toBe(false);
  expect(isAddressedByName("привет всем", ["", "Саша"])).toBe(false);
});

test("regex characters in aliases", () => {
  expect(isAddressedByName("эй c++ ответь", ["c++"])).toBe(true);
  expect(() => isAddressedByName("что угодно", ["(", "саша."])).not.toThrow();
});

test("stripAddress removes the call", () => {
  expect(stripAddress("Саша, как дела", ["Саша"])).toBe("как дела");
  expect(stripAddress("санёк: как дела", ["Саша", "санёк"])).toBe("как дела");
  expect(stripAddress("@my_bot как дела", ["Саша"], "my_bot")).toBe("как дела");
});

test("refusal phrases", () => {
  expect(findRefusal("ну нет. ОТКАЗ", ["ОТКАЗ"])).toBe("ОТКАЗ");
  expect(findRefusal("всё ок", [])).toBeUndefined();
  expect(formatRefusal("a < b ОТКАЗ", "ОТКАЗ")).toBe(
    "a &lt; b \n\n<b>ОТКАЗ</b>",
  );
  expect(formatRefusal(" ОТКАЗ ", "ОТКАЗ")).toBe("<b>ОТКАЗ</b>");
});

test("admins from config and env", () => {
  expect(parseAdminIds("1, 2")).toEqual([1, 2]);
  expect(() => parseAdminIds("abc")).toThrow();
  process.env.ADMIN_IDS = "7";
  setConfig(testConfig({ admins: [5] }));
  expect([
    isAdmin({ id: 5 } as User),
    isAdmin({ id: 7 } as User),
    isAdmin({ id: 9 } as User),
    isAdmin(undefined),
  ]).toEqual([true, true, false, false]);
});

test("empty name falls back to telegram name", () => {
  expect(withTelegramName(testConfig({ name: "" }), "Робот").name).toBe(
    "Робот",
  );
  expect(withTelegramName(testConfig({ name: "Саша" }), "Робот").name).toBe(
    "Саша",
  );
});

test("names next to quotes, dashes and ellipsis", () => {
  expect(isAddressedByName("«Саша», ответь", ["Саша"])).toBe(true);
  expect(isAddressedByName('"Саша" привет', ["Саша"])).toBe(true);
  expect(isAddressedByName("Саша… ты тут", ["Саша"])).toBe(true);
  expect(isAddressedByName("Саша— ответь", ["Саша"])).toBe(true);
  expect(isAddressedByName("привет,Саша", ["Саша"])).toBe(true);
  expect(isAddressedByName("Сашамаша пришла", ["Саша"])).toBe(false);
  expect(isAddressedByName("пиши c++ код", ["c++"])).toBe(true);
});
