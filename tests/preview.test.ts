import { expect, test } from "bun:test";
import { loadConfig } from "../src/config/load";
import { writeConfigDir } from "./helpers";

test("example config is valid", async () => {
  const config = await loadConfig("config.example");
  expect(config.name).toBe("Саша");
  expect(config.aliases).toEqual(["саша", "санёк"]);
  expect(config.decisionSteps).toContain("Шаг 1.");
});

test("preview prints all three prompts", async () => {
  const dir = await writeConfigDir({
    "bot.yaml": "name: Саша\nfeatures:\n  media_ingest: true\n",
  });
  const run = Bun.spawnSync(["bun", "run", "src/prompt-preview.ts", dir]);
  const out = run.stdout.toString();
  expect(run.exitCode).toBe(0);
  expect(out.startsWith("=== личка ===")).toBe(true);
  for (const header of ["=== группа ===", "=== незваный ==="]) {
    expect(out).toContain(header);
  }
  expect(out).toContain("Саша (ты)");
  expect(out).toContain("[ТЕБЯ НЕ ЗВАЛИ");
});

test("preview shows the web search rules when the bot searches", async () => {
  const dir = await writeConfigDir({
    "bot.yaml": "features:\n  web_search: true\n  media_ingest: true\n",
  });
  const run = Bun.spawnSync(["bun", "run", "src/prompt-preview.ts", dir]);
  const out = run.stdout.toString();
  expect(run.exitCode).toBe(0);
  const [own = "", group = "", unprompted] = out.split(
    /=== группа ===|=== незваный ===/,
  );
  expect(own).toContain("Поиск в интернете:");
  expect(group).toContain("Поиск в интернете:");
  expect(unprompted).toBeDefined();
  expect(unprompted).not.toContain("Поиск в интернете:");
});

test("preview fails on a broken config", async () => {
  const dir = await writeConfigDir({ "bot.yaml": "colour: red\n" });
  const run = Bun.spawnSync(["bun", "run", "src/prompt-preview.ts", dir]);
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString()).toContain("colour");
});

test("preview fails on a broken plugin", async () => {
  const dir = await writeConfigDir({
    "plugins/bad.ts": `export default { name: "x" };`,
  });
  const run = Bun.spawnSync(["bun", "run", "src/prompt-preview.ts", dir]);
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString()).toContain("plugins/bad.ts");
});

test("preview lists plugins", async () => {
  const dir = await writeConfigDir({
    "plugins/ping.ts": `export default { name: "ping", setup() {} };`,
  });
  const run = Bun.spawnSync(["bun", "run", "src/prompt-preview.ts", dir]);
  expect(run.exitCode).toBe(0);
  expect(run.stdout.toString()).toContain("=== плагины ===\nping");
});

const preview = (dir: string) =>
  Bun.spawnSync(["bun", "run", "src/prompt-preview.ts", dir]).stdout.toString();

test("preview shows actions for models without tools", async () => {
  const dir = await writeConfigDir({
    "bot.yaml":
      "models:\n  - { id: a, label: A, provider: openrouter, model: x/a, tools: false }\n",
  });
  expect(preview(dir)).toContain("[ДЕЙСТВИЯ]");
});

test("preview skips the unprompted prompt without stickers", () => {
  expect(preview("config.example")).not.toContain("=== незваный ===");
});
