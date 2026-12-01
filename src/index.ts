import "dotenv/config";
import { Bot, session } from "grammy";
import { autoRetry } from "@grammyjs/auto-retry";
import { stream } from "@grammyjs/stream";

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
import { flushMemory, rememberChatMeta, rememberMessage } from "./memory";
import { initial, toSavedMessage } from "./session";
import { fileSessionStorage } from "./session-storage";
import type { MyContext } from "./types";
import { settingsMenu } from "./menus/settings";
import { botCommands, settingsCommand } from "./commands";
import { handleMessage } from "./messages";
import {
  accessControl,
  allowCommand,
  autoReplyCommand,
  denyCommand,
  whitelistCommand,
} from "./access";
import { registerSetup, setupGate } from "./setup";
import { unpromptedStickers } from "./unprompted";
import { ingestMessageMedia } from "./media/ingest";
import { resumeStickerDescriptions } from "./stickers/ingest";
import { flushStickers } from "./stickers/library";

initializeTelemetry();

const token = process.env.TELEGRAM_API_KEY;
if (!token) {
  throw new Error("TELEGRAM_API_KEY is required");
}

const configDir = process.env.CONFIG_DIR ?? "config";
try {
  await initConfig(configDir);
  parseAdminIds(process.env.ADMIN_IDS ?? "");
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

bot.api.config.use(autoRetry());
bot.use(stream());
bot.use(
  session({
    initial,
    storage: fileSessionStorage,
    getSessionKey: (ctx) =>
      ctx.chat?.id !== undefined ? `chat:${ctx.chat.id}` : undefined,
  }),
);
bot.use(settingsMenu);

// Пишем в память ВСЁ, что видит бот, — до проверки доступа, иначе
// в групповом чате из контекста выпадают все, кого нет в вайтлисте.
bot.use(async (ctx, next) => {
  const message = ctx.message ?? ctx.editedMessage;

  if (message && ctx.chat) {
    const botId = ctx.me.id;
    const chatId = ctx.chat.id;

    await rememberChatMeta({
      chatId,
      title: "title" in ctx.chat ? ctx.chat.title : undefined,
      type: ctx.chat.type,
    });

    for (const target of [message.reply_to_message, message]) {
      if (!target) {
        continue;
      }

      const isNewMessage = await rememberMessage(
        chatId,
        toSavedMessage(target, { botId }),
      );

      // Вложения описываем vision-моделью и дописываем описание в архив, стикеры
      // попутно копятся в библиотеку. Всё фоном: это горячий путь обработки
      // сообщения, ждать здесь сетевые вызовы нельзя.
      if (getConfig().features.mediaIngest) {
        void ingestMessageMedia(ctx.api, chatId, target, {
          isNewMessage,
        }).catch((error: unknown) => {
          console.error("[media] ингест не удался:", error);
        });
      }
    }
  }

  await next();
});

registerSetup(bot);
bot.use(setupGate());

// Выше accessControl: влезать бот должен на реплики всех участников чата,
// а не только тех, кто в вайтлисте пользователей. Ограничитель здесь свой —
// вайтлист чатов через /autoreply.
bot.use(unpromptedStickers());

bot.use(accessControl());

bot.command("allow", allowCommand);
bot.command("deny", denyCommand);
bot.command("whitelist", whitelistCommand);
bot.command("autoreply", autoReplyCommand);
bot.command("settings", settingsCommand);
bot.use(botCommands);

bot.on("message", handleMessage);

await botCommands.setCommands(bot);

// Бот мог упасть между сохранением стикера и генерацией описания —
// без догона такой стикер навсегда остался бы невидимым для подбора.
if (getConfig().features.mediaIngest) {
  void resumeStickerDescriptions(bot.api);
}

async function stop() {
  bot.stop();
  await flushMemory();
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
