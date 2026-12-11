import "dotenv/config";
import { Bot } from "grammy";

import { initializeTelemetry, shutdownTelemetry } from "./telemetry";
import {
  describeConfig,
  getConfig,
  getSettings,
  initConfig,
  setTelegramName,
} from "./config";
import { parseAdminIds } from "./admin";
import { ConfigError } from "./config/load";
import { openRouterKey } from "./settings";
import {
  closeMemoryDb,
  embedMissing,
  migrateJsonMemory,
  openMemoryDb,
  startSleepScheduler,
} from "./memory";
import type { MyContext } from "./types";
import { botCommands } from "./commands";
import { setupBot } from "./bot";
import { loadPlugins, startPlugins, type Plugin } from "./plugins";
import { resumeStickerDescriptions } from "./stickers/ingest";
import { flushStickers } from "./stickers/library";

initializeTelemetry();

const configDir = process.env.CONFIG_DIR ?? "config";
const token = process.env.TELEGRAM_API_KEY ?? "";
let plugins: Plugin[] = [];
try {
  if (!token) {
    throw new ConfigError(
      "TELEGRAM_API_KEY не задан, впиши в .env токен от @BotFather",
    );
  }
  await initConfig(configDir);
  parseAdminIds(process.env.ADMIN_IDS ?? "");
  plugins = await loadPlugins(configDir);
} catch (error) {
  if (!(error instanceof ConfigError)) {
    throw error;
  }
  console.error(error.message);
  process.exit(1);
}

const bot = new Bot<MyContext>(token);
await bot.init();
setTelegramName(bot.botInfo.first_name);
console.log(
  await describeConfig(
    configDir,
    getConfig(),
    Boolean(openRouterKey(getSettings())),
  ),
);

// без своего обработчика grammY на первой же ошибке останавливает polling
bot.catch((error) => {
  console.error(
    `[bot] апдейт ${error.ctx.update.update_id} упал:`,
    error.error,
  );
});

openMemoryDb();
const migrated = migrateJsonMemory();
if (migrated) {
  console.log(
    `[memory] перенесено из json: чатов ${migrated.chats}, сообщений ${migrated.messages}, заметок ${migrated.notes}`,
  );
}
const stopSleep = startSleepScheduler();
// векторы могли не досчитаться до остановки или после смены модели эмбеддингов
void embedMissing().catch((error) => {
  console.warn(
    "[memory] эмбеддинги не досчитались:",
    error instanceof Error ? error.message : error,
  );
});

const runningPlugins = await startPlugins(plugins, { bot, configDir });
setupBot(bot, runningPlugins.middleware);

await botCommands.setCommands(bot);

// Бот мог упасть между сохранением стикера и генерацией описания —
// без догона такой стикер навсегда остался бы невидимым для подбора.
if (getConfig().features.mediaIngest) {
  void resumeStickerDescriptions(bot.api);
}

async function stop() {
  bot.stop();
  await runningPlugins.stop();
  stopSleep();
  closeMemoryDb();
  await flushStickers();
  await shutdownTelemetry();
}

process.once("SIGINT", () => {
  void stop();
});
process.once("SIGTERM", () => {
  void stop();
});

bot.start();
