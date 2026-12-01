import { expect, test } from "bun:test";
import { loadConfig } from "../src/config/load";
import { writeConfigDir } from "./helpers";

test("example config is valid", async () => {
  const config = await loadConfig("config.example");
  expect(config.name).toBe("Саша");
  expect(config.aliases).toEqual(["саша", "санёк"]);
  expect(config.decisionSteps).toContain("Шаг 1.");
});

test("preview prints all three prompts", () => {
  const run = Bun.spawnSync([
    "bun",
    "run",
    "src/prompt-preview.ts",
    "config.example",
  ]);
  const out = run.stdout.toString();
  expect(run.exitCode).toBe(0);
  expect(out.startsWith("=== личка ===")).toBe(true);
  for (const header of ["=== группа ===", "=== незваный ==="]) {
    expect(out).toContain(header);
  }
  expect(out).toContain("Саша (ты)");
  expect(out).toContain("[ТЕБЯ НЕ ЗВАЛИ");
});

test("preview fails on a broken config", async () => {
  const dir = await writeConfigDir({ "bot.yaml": "colour: red\n" });
  const run = Bun.spawnSync(["bun", "run", "src/prompt-preview.ts", dir]);
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString()).toContain("colour");
});
