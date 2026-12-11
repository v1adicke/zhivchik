import { afterAll } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultConfig } from "../src/config/defaults";
import type { BotConfig } from "../src/config/types";

export function testConfig(overrides: Partial<BotConfig> = {}): BotConfig {
  return { ...defaultConfig(), ...overrides };
}

export async function writeConfigDir(
  files: Record<string, string>,
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zhivchik-config-"));
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  return dir;
}

export function restoreEnvAfterAll(names: string[]): void {
  const saved = names.map((name) => [name, process.env[name]] as const);
  afterAll(() => {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });
}

/** Запрос без ответа: падает по сигналу, а без него через секунду. */
export function hang(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason));
    setTimeout(() => reject(new Error("nobody dropped the request")), 1000);
  });
}
