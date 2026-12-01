import { CommandGroup } from "@grammyjs/commands";
import type { CommandContext } from "grammy";
import { getConfig } from "./config";
import {
  clearPendingNotes,
  countMessages,
  pendingNotes,
  rememberMessage,
  resetChatContext,
} from "./memory";
import { getSessionModelId, toSavedMessage } from "./session";
import { recaptureStickerDescription } from "./stickers/ingest";
import { findStickerByFile, stickerKind } from "./stickers/library";
import { replyInChunks } from "./telegram-text";
import type { MyContext } from "./types";
import { settingsMenu, settingsMenuLabel } from "./menus/settings";

export const botCommands = new CommandGroup<MyContext>();

botCommands.command("start", "Запустить бота", async (ctx) => {
  const sent = await ctx.reply(getConfig().startMessage);
  await rememberMessage(
    ctx.chat.id,
    toSavedMessage(sent, { botId: ctx.me.id, isFromMe: true }),
  );
});

export async function settingsCommand(
  ctx: CommandContext<MyContext>,
): Promise<void> {
  const sent = await ctx.reply(
    settingsMenuLabel(getSessionModelId(ctx.session)),
    {
      reply_markup: settingsMenu,
    },
  );
  await rememberMessage(
    ctx.chat.id,
    toSavedMessage(sent, { botId: ctx.me.id, isFromMe: true }),
  );
}

botCommands.command("clear", "Сбросить контекст", async (ctx) => {
  const hidden = await resetChatContext(ctx.chat.id);
  await ctx.reply(`контекст сброшен, ${hidden} сообщений ушло в архив)`);
});

botCommands.command("clearmemory", "Сбросить воспоминания", async (ctx) => {
  clearPendingNotes(ctx.chat.id);
  await ctx.reply("воспоминания сброшены)");
});

botCommands.command("memory", "Что я помню про этот чат", async (ctx) => {
  const notes = pendingNotes(ctx.chat.id).filter(
    (note) => note.kind === "remember",
  );
  const lines = [
    `в архиве: ${countMessages(ctx.chat.id)} сообщений`,
    `заметок: ${notes.length}`,
  ];

  if (notes.length > 0) {
    lines.push("", ...notes.map((note) => `- ${note.text}`));
  }

  // Заметок может набраться много — в одно сообщение они не влезают.
  await replyInChunks(ctx, lines.join("\n"));
});

const STICKER_STATUS_LABEL: Record<string, string> = {
  ready: "описан",
  pending: "описание генерится",
  failed: "описание не удалось",
};

botCommands.command(
  "check",
  "Что я знаю про этот стикер (реплаем на стикер)",
  async (ctx) => {
    const sticker = ctx.msg?.reply_to_message?.sticker ?? ctx.msg?.sticker;

    if (!sticker) {
      await ctx.reply("ответь этой командой на стикер");
      return;
    }

    const entry = await findStickerByFile({
      fileUniqueId: sticker.file_unique_id,
      fileId: sticker.file_id,
    });

    if (!entry) {
      await ctx.reply("такого стикера у меня в библиотеке нет");
      return;
    }

    const lines = [
      `id: ${entry.id}`,
      `описание: ${entry.description ?? "—"}`,
      `статус: ${STICKER_STATUS_LABEL[entry.status] ?? entry.status}`,
      `тип: ${entry.kind}`,
      `emoji: ${entry.emoji ?? "—"}`,
      `набор: ${entry.setName ?? "—"}`,
      `видел раз: ${entry.seenCount}`,
      `откуда: ${entry.source === "seed" ? "встроенный" : "выучен в чате"}`,
    ];

    await ctx.reply(lines.join("\n"));
  },
);

botCommands.command(
  "recapture",
  "Переописать стикер заново (реплаем на стикер)",
  async (ctx) => {
    const sticker = ctx.msg?.reply_to_message?.sticker ?? ctx.msg?.sticker;

    if (!sticker) {
      await ctx.reply("ответь этой командой на стикер");
      return;
    }

    await ctx.replyWithChatAction("typing").catch(() => {});

    const { entry, previous, description } = await recaptureStickerDescription(
      ctx.api,
      sticker,
    );

    if (!description) {
      await ctx.reply(
        previous
          ? `не смог переописать ${entry.id}, оставил прежнее описание`
          : `не смог описать ${entry.id}`,
      );
      return;
    }

    await ctx.reply(
      [
        `id: ${entry.id}`,
        `было: ${previous ?? "—"}`,
        `стало: ${description}`,
        // Сид курируется руками, и applySeed вернёт описание только для
        // стикера, которого в библиотеке нет вообще, — значит, не вернёт.
        entry.source === "seed"
          ? "(стикер из stickers.json, его описание теперь перекрыто)"
          : undefined,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  },
);

function stickerCodeBlock(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/`/g, "\\`");
}

botCommands.command(
  "capturesticker",
  "Получить file_id стикера",
  async (ctx) => {
    const sticker = ctx.msg?.reply_to_message?.sticker ?? ctx.msg?.sticker;

    if (!sticker) {
      await ctx.reply("ответь этой командой на стикер");
      return;
    }

    // Форма записи для stickers.json. Стикеры из чата попадают в
    // библиотеку сами, сид нужен для курируемых руками.
    const stickerEntry = {
      id: "replace-me",
      fileId: sticker.file_id,
      fileUniqueId: sticker.file_unique_id,
      emoji: sticker.emoji,
      kind: stickerKind(sticker),
      description: "Replace me",
      status: "ready",
      source: "seed",
    };

    await ctx.reply(
      [
        `emoji: ${sticker.emoji ?? "-"}`,
        `type: ${sticker.type}`,
        `set: ${sticker.set_name ?? "-"}`,
        `file_unique_id: ${sticker.file_unique_id}`,
        "",
        "```ts",
        stickerCodeBlock(JSON.stringify(stickerEntry, null, 2)),
        "```",
      ].join("\n"),
    );
  },
);
