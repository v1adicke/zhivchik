import { autoRetry } from "@grammyjs/auto-retry";
import { stream } from "@grammyjs/stream";
import { session, type Bot } from "grammy";
import {
  accessControl,
  allowCommand,
  autoReplyCommand,
  denyCommand,
  whitelistCommand,
} from "./access";
import { botCommands, settingsCommand } from "./commands";
import { getConfig } from "./config";
import { ingestMessageMedia } from "./media/ingest";
import { rememberChatMeta, rememberMessage } from "./memory";
import { settingsMenu } from "./menus/settings";
import { handleMessage } from "./messages";
import type { RunningPlugins } from "./plugins";
import { initial, toSavedMessage } from "./session";
import { fileSessionStorage } from "./session-storage";
import { registerSetup, setupGate } from "./setup";
import type { MyContext } from "./types";
import { unpromptedStickers } from "./unprompted";

// Пока бот лежал, телеграм копит сообщения до суток и потом отдает все разом
const STALE_SECONDS = 5 * 60;

export function setupBot(
  bot: Bot<MyContext>,
  plugins?: Pick<RunningPlugins, "middleware" | "reply">,
): void {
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

  // ввод /setup разбирается до памяти: ключ и персона не должны попасть в архив чата
  registerSetup(bot);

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

  // Старое сообщение остается в памяти, но отвечать на него уже поздно
  bot.use(async (ctx, next) => {
    const date = ctx.message?.date;
    if (date !== undefined && Date.now() / 1000 - date > STALE_SECONDS) {
      return;
    }
    await next();
  });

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

  if (plugins) {
    bot.use(plugins.middleware);
  }

  bot.on("message", (ctx) => handleMessage(ctx, plugins?.reply));
}
