import { expect, test } from "bun:test";
import { writeConfigDir } from "./helpers";

test("broken config stops the bot with one readable line", async () => {
  const dir = await writeConfigDir({ "bot.yaml": "colour: red\n" });
  const run = Bun.spawnSync(["bun", "src/index.ts"], {
    env: { ...process.env, CONFIG_DIR: dir, TELEGRAM_API_KEY: "1:x" },
  });
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString()).toContain("colour");
  expect(run.stderr.toString()).not.toMatch(/^\s+at /m);
});

test("missing telegram token is one readable line", async () => {
  const dir = await writeConfigDir({});
  const run = Bun.spawnSync(["bun", "src/index.ts"], {
    env: { ...process.env, CONFIG_DIR: dir, TELEGRAM_API_KEY: "" },
  });
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString()).toContain("TELEGRAM_API_KEY");
  expect(run.stderr.toString()).not.toMatch(/^\s+at /m);
});

test("a broken plugin stops the bot with one readable line", async () => {
  const dir = await writeConfigDir({
    "plugins/bad.ts": `export default { name: "x" };`,
  });
  const run = Bun.spawnSync(["bun", "src/index.ts"], {
    env: { ...process.env, CONFIG_DIR: dir, TELEGRAM_API_KEY: "1:x" },
  });
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString()).toContain("plugins/bad.ts");
  expect(run.stderr.toString()).not.toMatch(/^\s+at /m);
});
