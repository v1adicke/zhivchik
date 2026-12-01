import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config/defaults";
import type { BotConfig } from "../src/config/types";

export function testConfig(overrides: Partial<BotConfig> = {}): BotConfig {
  return { ...defaultConfig(), ...overrides };
}

export async function writeConfigDir(
  files: Record<string, string>,
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "persona-bot-config-"));
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(dir, name), content);
  }
  return dir;
}
