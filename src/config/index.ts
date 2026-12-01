import { join, resolve } from "node:path";
import {
  applySettings,
  loadSettings,
  saveSettings,
  type BotSettings,
} from "../settings";
import { ConfigError, loadConfig } from "./load";
import type { BotConfig } from "./types";

let fileConfig: BotConfig | null = null;
let settings: BotSettings = {};
let settingsPath = "data/settings.json";
let telegramName = "";
let current: BotConfig | null = null;

function compose(): BotConfig {
  if (!fileConfig) {
    throw new Error("config is not loaded, call initConfig() first");
  }
  return withTelegramName(applySettings(fileConfig, settings), telegramName);
}

export function checkProviderKeys(config: BotConfig): void {
  for (const [name, provider] of Object.entries(config.providers)) {
    if (!process.env[provider.apiKeyEnv]) {
      throw new ConfigError(
        `bot.yaml: providers.${name}.api_key_env: переменная окружения ${provider.apiKeyEnv} не задана`,
      );
    }
  }
}

export async function initConfig(
  dir = process.env.CONFIG_DIR ?? "config",
  path = process.env.SETTINGS_FILE ?? "data/settings.json",
): Promise<BotConfig> {
  const loaded = await loadConfig(dir);
  checkProviderKeys(loaded);
  settings = await loadSettings(path);
  settingsPath = path;
  fileConfig = loaded;
  current = compose();
  return current;
}

export function setTelegramName(name: string): void {
  telegramName = name;
  current = compose();
}

export function getSettings(): BotSettings {
  return settings;
}

export async function updateSettings(patch: BotSettings): Promise<BotConfig> {
  const next: BotSettings = {
    ...settings,
    ...patch,
    ...(patch.features
      ? { features: { ...settings.features, ...patch.features } }
      : {}),
    ...(patch.serviceModels
      ? {
          serviceModels: {
            ...settings.serviceModels,
            ...patch.serviceModels,
            tts: {
              ...settings.serviceModels?.tts,
              ...patch.serviceModels.tts,
            },
          },
        }
      : {}),
  };
  await saveSettings(settingsPath, next);
  settings = next;
  current = compose();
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
  hasKey: boolean,
): Promise<string> {
  const found: string[] = [];
  for (const name of CONFIG_FILES) {
    if (await Bun.file(join(dir, name)).exists()) {
      found.push(name);
    }
  }
  const summary =
    found.length === 0
      ? `[config] в ${resolve(dir)} конфига нет, работаю на умолчаниях`
      : `[config] ${resolve(dir)}: ${found.join(", ")}; имя «${config.name}», модель ${config.defaultModel}`;
  return hasKey
    ? summary
    : `${summary}\n[config] ключ OpenRouter не задан, задай его в /setup`;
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
