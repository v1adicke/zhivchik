import { CommandGroup } from "@grammyjs/commands";
import type { CommandContext } from "grammy";
import { isAdmin } from "./admin";
import { getConfig } from "./config";
import {
  activeCard,
  clearMemory,
  countDerived,
  countMessages,
  getDigest,
  lastSleep,
  personName,
  rememberMessage,
  resetChatContext,
  resolvePeople,
  sleepChat,
  tokensSince,
  undoLastSleep,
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

const MONTH_MS = 30 * 86_400_000;

function localTime(iso: string): string {
  const shifted = new Date(
    new Date(iso).getTime() + getConfig().timezoneOffsetHours * 3_600_000,
  );
  return shifted.toISOString().slice(0, 16).replace("T", " ");
}

botCommands.command("clearmemory", "Стереть память чата", async (ctx) => {
  if (!isAdmin(ctx.from)) {
    await ctx.reply("только для админов");
    return;
  }
  clearMemory(ctx.chat.id);
  await ctx.reply("память чата стерта, архив на месте");
});

botCommands.command("memory", "Что я помню про этот чат", async (ctx) => {
  const chatId = ctx.chat.id;
  const who = ctx.match.trim();

  if (who) {
    if (!isAdmin(ctx.from)) {
      await ctx.reply("карточки смотрят только админы");
      return;
    }
    const [personId] = resolvePeople(chatId, who);
    if (personId === undefined) {
      await ctx.reply("такого человека не знаю");
      return;
    }
    // в группе карточку видят все, кто в чате, а не только админ
    const card = activeCard(chatId, personId).filter(
      (line) => ctx.chat.type === "private" || !line.sensitive,
    );
    const name = personName(chatId, personId);
    await replyInChunks(
      ctx,
      card.length > 0
        ? [name, ...card.map((line) => `- ${line.text}`)].join("\n")
        : `про ${name} пока ничего`,
    );
    return;
  }

  const counts = countDerived(chatId);
  const sleep = lastSleep(chatId);
  const lines = [
    getDigest(chatId) ?? "пока пусто",
    "",
    `людей ${counts.people}, эпизодов ${counts.episodes}, лора ${counts.lore}, сообщений в архиве ${countMessages(chatId)}`,
    !sleep
      ? "последний сон: еще не было"
      : sleep.kind === "clear"
        ? `память стерта: ${localTime(sleep.finishedAt)}`
        : `последний сон: ${localTime(sleep.finishedAt)}, ${sleep.inputTokens}/${sleep.outputTokens} токенов`,
    `за месяц: ${tokensSince(chatId, new Date(Date.now() - MONTH_MS))} токенов`,
  ];
  await replyInChunks(ctx, lines.join("\n"));
});

/** Сон идет минутами, а апдейты обрабатываются по одному: ждать его нельзя. */
async function sleepAndReport(ctx: CommandContext<MyContext>): Promise<void> {
  try {
    const outcome = await sleepChat(String(ctx.chat.id), { force: true });
    await ctx.reply(
      outcome.status === "failed"
        ? "сон не удался, подробности в логе"
        : outcome.status === "skipped"
          ? "спать нечего"
          : `поспал: ${outcome.messages} сообщений, ${outcome.inputTokens}/${outcome.outputTokens} токенов`,
    );
  } catch (error) {
    console.error(
      `[memory] /sleep в чате ${ctx.chat.id}:`,
      error instanceof Error ? error.message : error,
    );
  }
}

botCommands.command(
  "sleep",
  "Заснуть и разобрать память сейчас",
  async (ctx) => {
    if (!isAdmin(ctx.from)) {
      await ctx.reply("только для админов");
      return;
    }
    await ctx.reply("засыпаю");
    void sleepAndReport(ctx);
  },
);

const UNDO_REPLIES: Record<ReturnType<typeof undoLastSleep>, string> = {
  undone: "последний сон откатил",
  nothing: "откатывать нечего",
  import:
    "импорт истории не откатывается, иначе ночью пришлось бы перечитать весь архив",
  cleared: "после /clearmemory откатывать нечего",
};

botCommands.command("undosleep", "Откатить последний сон", async (ctx) => {
  if (!isAdmin(ctx.from)) {
    await ctx.reply("только для админов");
    return;
  }
  await ctx.reply(UNDO_REPLIES[undoLastSleep(ctx.chat.id)]);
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
