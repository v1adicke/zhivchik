import { join, resolve } from "node:path";
import { loadConfig } from "./load";
import type { BotConfig } from "./types";

let current: BotConfig | null = null;

export async function initConfig(
  dir = process.env.CONFIG_DIR ?? "config",
): Promise<BotConfig> {
  current = await loadConfig(dir);
  return current;
}

export function getConfig(): BotConfig {
  if (!current) {
    throw new Error("config is not loaded, call initConfig() first");
  }
  return current;
}

export function setConfig(config: BotConfig): void {
  current = config;
}

const CONFIG_FILES = [
  "bot.yaml",
  "persona.md",
  "decision.md",
  "core.md",
  "stickers.json",
];

// одна строка при старте, чтобы было видно, какой конфиг подхватился
export async function describeConfig(
  dir: string,
  config: BotConfig,
): Promise<string> {
  const found: string[] = [];
  for (const name of CONFIG_FILES) {
    if (await Bun.file(join(dir, name)).exists()) {
      found.push(name);
    }
  }
  if (found.length === 0) {
    return `[config] в ${resolve(dir)} конфига нет, работаю на умолчаниях`;
  }
  return `[config] ${resolve(dir)}: ${found.join(", ")}; имя «${config.name}», модель ${config.defaultModel}`;
}

// стикеры бывают только из stickers.json или выученные в чате
export function stickersAvailable(config: BotConfig): boolean {
  return config.stickers.length > 0 || config.features.mediaIngest;
}

export function withTelegramName(
  config: BotConfig,
  firstName: string,
): BotConfig {
  return config.name ? config : { ...config, name: firstName };
}
