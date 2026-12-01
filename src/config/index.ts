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
