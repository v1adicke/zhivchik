import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Composer, type Api, type Bot } from "grammy";
import type { Message } from "grammy/types";
import { isAdminId } from "../admin";
import { ConfigError } from "../config/load";
import { rememberMessage } from "../memory";
import { toSavedMessage } from "../session";
import type { MyContext } from "../types";
import { voiceText } from "./voice";

export const PLUGIN_SETUP_TIMEOUT_MS = 10_000;
export const PLUGIN_STOP_TIMEOUT_MS = 5_000;

export type PluginApi = {
  bot: Composer<MyContext>;
  telegram: Api;
  remember(chatId: number | string, message: Message): void;
  voice(text: string, opts?: { chatId?: number | string }): Promise<string>;
  isAdmin(userId: number): boolean;
  configDir: string;
  onStop(fn: () => unknown): void;
};

export type Plugin = {
  name: string;
  setup(api: PluginApi): unknown;
};

export type RunningPlugins = {
  middleware: Composer<MyContext>;
  stop(): Promise<void>;
};

export async function loadPlugins(configDir: string): Promise<Plugin[]> {
  const dir = join(configDir, "plugins");
  let entries: string[];
  try {
    entries = (await readdir(dir)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const plugins: Plugin[] = [];
  for (const entry of entries) {
    const file = await pluginFile(join(dir, entry));
    if (!file) {
      continue;
    }
    const label = `plugins/${entry}`;
    let loaded: unknown;
    try {
      const module = (await import(pathToFileURL(file).href)) as {
        default?: unknown;
      };
      loaded = module.default;
    } catch (error) {
      throw new ConfigError(`${label}: не загрузился: ${errorText(error)}`);
    }
    if (!isPlugin(loaded)) {
      throw new ConfigError(
        `${label}: export default должен быть объектом с name и setup`,
      );
    }
    if (plugins.some((plugin) => plugin.name === loaded.name)) {
      throw new ConfigError(`${label}: плагин «${loaded.name}» уже есть`);
    }
    plugins.push(loaded);
  }
  return plugins;
}

export async function startPlugins(
  plugins: Plugin[],
  deps: {
    bot: Bot<MyContext>;
    configDir: string;
    setupTimeoutMs?: number;
    stopTimeoutMs?: number;
  },
): Promise<RunningPlugins> {
  const stopTimeoutMs = deps.stopTimeoutMs ?? PLUGIN_STOP_TIMEOUT_MS;
  const middleware = new Composer<MyContext>();
  const stops: Array<() => unknown> = [];

  for (const plugin of plugins) {
    const composer = new Composer<MyContext>();
    const own: Array<() => unknown> = [];
    let failed = false;
    const api: PluginApi = {
      bot: composer,
      telegram: deps.bot.api,
      remember: (chatId, message) => {
        rememberMessage(
          chatId,
          toSavedMessage(message, { botId: deps.bot.botInfo.id }),
        );
      },
      voice: (text, opts) => voiceText(text, opts),
      isAdmin: isAdminId,
      configDir: deps.configDir,
      // setup мог доработать после таймаута: такой плагин уже выключен,
      // его хук вызываем сразу
      onStop: (fn) => {
        if (failed) {
          void runStops([fn], stopTimeoutMs);
        } else {
          own.push(fn);
        }
      },
    };

    try {
      await withTimeout(
        Promise.resolve().then(() => plugin.setup(api)),
        deps.setupTimeoutMs ?? PLUGIN_SETUP_TIMEOUT_MS,
        "setup",
      );
    } catch (error) {
      failed = true;
      console.error(
        `[plugins] ${plugin.name} не запустился, работаю без него: ${errorText(error)}`,
      );
      await runStops(own, stopTimeoutMs);
      continue;
    }
    middleware.use(composer);
    stops.push(...own);
    console.log(`[plugins] ${plugin.name} запущен`);
  }

  return { middleware, stop: () => runStops(stops, stopTimeoutMs) };
}

async function pluginFile(path: string): Promise<string | undefined> {
  const info = await stat(path);
  if (info.isFile()) {
    return /\.(ts|js)$/.test(path) && !path.endsWith(".d.ts")
      ? path
      : undefined;
  }
  const index = join(path, "index.ts");
  const indexInfo = await stat(index).catch(() => undefined);
  return info.isDirectory() && indexInfo?.isFile() ? index : undefined;
}

function isPlugin(value: unknown): value is Plugin {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const { name, setup } = value as Partial<Plugin>;
  return (
    typeof name === "string" &&
    name.trim() !== "" &&
    typeof setup === "function"
  );
}

async function runStops(
  fns: Array<() => unknown>,
  timeoutMs: number,
): Promise<void> {
  for (const fn of [...fns].reverse()) {
    try {
      await withTimeout(Promise.resolve().then(fn), timeoutMs, "хук остановки");
    } catch (error) {
      console.error(`[plugins] при остановке: ${errorText(error)}`);
    }
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  what: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${what} не закончился за ${ms / 1000} с`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
