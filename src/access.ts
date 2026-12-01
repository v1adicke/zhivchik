import { readFile } from "node:fs/promises";
import type { CommandContext, MiddlewareFn, NextFunction } from "grammy";
import type { User } from "@grammyjs/types";
import { writeJsonFile } from "./json-file";
import { isAdmin } from "./admin";
import { escapeHtml, replyInChunks } from "./telegram-text";
import type { MyContext } from "./types";

const accessPath = process.env.ACCESS_FILE ?? "data/access.json";

type AllowedUser = {
  userId: number;
  username?: string;
  firstName?: string;
  addedAt: string;
  addedBy: number;
};

/** Чат, где боту разрешено влезать в разговор незваным стикером. */
type AutoReplyChat = {
  chatId: number;
  title?: string;
  enabledAt: string;
  enabledBy: number;
};

type AccessFile = {
  allowedUsers: Record<string, AllowedUser>;
  autoReplyChats: Record<string, AutoReplyChat>;
};

type AccessTarget = {
  userId: number;
  username?: string;
  firstName?: string;
};

let writeQueue: Promise<unknown> = Promise.resolve();

function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(task, task);
  writeQueue = next.catch(() => undefined);
  return next;
}

function userKey(userId: number | string): string {
  return String(userId);
}

function userLabel(user: AccessTarget): string {
  let username = "no username";
  let firstName = "";

  if (user.username) {
    username = user.username;
  }

  if (user.firstName) {
    firstName = `, ${user.firstName}`;
  }

  return `${user.userId}: ${username}${firstName}`;
}

function userCodeLabel(user: AccessTarget): string {
  return `<code>${escapeHtml(userLabel(user))}</code>`;
}

/**
 * Файл проверяется на каждом сообщении, причём до accessControl, поэтому
 * держим его в памяти. Кэш сбрасывается при любой записи.
 */
let cache: AccessFile | null = null;

async function readAccessFile(): Promise<AccessFile> {
  if (cache) {
    return cache;
  }

  try {
    const raw = await readFile(accessPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<AccessFile>;
    cache = {
      allowedUsers: parsed.allowedUsers ?? {},
      autoReplyChats: parsed.autoReplyChats ?? {},
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    cache = { allowedUsers: {}, autoReplyChats: {} };
  }

  return cache;
}

async function writeAccessFile(access: AccessFile): Promise<void> {
  await writeJsonFile(accessPath, access);
  cache = access;
}

function commandArg(ctx: MyContext): string {
  const text = ctx.msg?.text ?? "";
  return text.replace(/^\/\S+\s*/, "").trim();
}

function accessTargetFromUser(user: User): AccessTarget {
  return {
    userId: user.id,
    username: user.username,
    firstName: user.first_name,
  };
}

function accessTargetFromCommand(
  ctx: CommandContext<MyContext>,
): AccessTarget | null {
  const repliedUser = ctx.msg?.reply_to_message?.from;
  if (repliedUser) {
    return accessTargetFromUser(repliedUser);
  }

  const arg = commandArg(ctx);
  if (!/^\d+$/.test(arg)) {
    return null;
  }

  return { userId: Number(arg) };
}

export async function isAllowed(user: User | undefined): Promise<boolean> {
  if (!user) {
    return false;
  }

  if (isAdmin(user)) {
    return true;
  }

  const access = await readAccessFile();
  return access.allowedUsers[userKey(user.id)] != null;
}

export function accessControl(): MiddlewareFn<MyContext> {
  return async (ctx: MyContext, next: NextFunction) => {
    if (await isAllowed(ctx.from)) {
      await next();
      return;
    }

    if (ctx.chat?.type === "private" && ctx.from) {
      await ctx.reply(`нет доступа, твой id: ${ctx.from.id}`);
    }
  };
}

async function requireAdmin(ctx: CommandContext<MyContext>): Promise<boolean> {
  if (isAdmin(ctx.from)) {
    return true;
  }

  await ctx.reply("нет прав");
  return false;
}

export async function allowCommand(
  ctx: CommandContext<MyContext>,
): Promise<void> {
  if (!(await requireAdmin(ctx))) {
    return;
  }

  const target = accessTargetFromCommand(ctx);
  if (!target || !ctx.from) {
    await ctx.reply("используй /allow 123456789 или reply на сообщение");
    return;
  }
  const addedBy = ctx.from.id;

  await enqueueWrite(async () => {
    const access = await readAccessFile();
    access.allowedUsers[userKey(target.userId)] = {
      ...target,
      addedAt: new Date().toISOString(),
      addedBy,
    };
    await writeAccessFile(access);
  });

  await ctx.reply(`добавил: ${userLabel(target)}`);
}

export async function denyCommand(
  ctx: CommandContext<MyContext>,
): Promise<void> {
  if (!(await requireAdmin(ctx))) {
    return;
  }

  const target = accessTargetFromCommand(ctx);
  if (!target) {
    await ctx.reply("используй /deny 123456789 или reply на сообщение");
    return;
  }

  const removed = await enqueueWrite(async () => {
    const access = await readAccessFile();
    const existed = access.allowedUsers[userKey(target.userId)] != null;
    delete access.allowedUsers[userKey(target.userId)];
    await writeAccessFile(access);
    return existed;
  });

  await ctx.reply(removed ? `удалил: ${target.userId}` : "такого id нет");
}

/** Разрешено ли боту влезать в этот чат незваным стикером. */
export async function isAutoReplyChat(
  chatId: number | string,
): Promise<boolean> {
  const access = await readAccessFile();
  return access.autoReplyChats[String(chatId)] != null;
}

export async function autoReplyCommand(
  ctx: CommandContext<MyContext>,
): Promise<void> {
  if (!(await requireAdmin(ctx))) {
    return;
  }

  const chat = ctx.chat;
  if (!chat || !ctx.from) {
    return;
  }

  const arg = commandArg(ctx).toLowerCase();
  const key = String(chat.id);

  if (arg !== "on" && arg !== "off") {
    const enabled = await isAutoReplyChat(chat.id);
    await ctx.reply(
      [
        `незваные стикеры тут: ${enabled ? "включены" : "выключены"}`,
        `chat_id: ${chat.id}`,
        "переключить: /autoreply on | /autoreply off",
      ].join("\n"),
    );
    return;
  }

  const enabledBy = ctx.from.id;
  const title = "title" in chat ? chat.title : undefined;

  await enqueueWrite(async () => {
    const access = await readAccessFile();
    if (arg === "on") {
      access.autoReplyChats[key] = {
        chatId: chat.id,
        title,
        enabledAt: new Date().toISOString(),
        enabledBy,
      };
    } else {
      delete access.autoReplyChats[key];
    }
    await writeAccessFile(access);
  });

  await ctx.reply(
    arg === "on"
      ? "буду иногда влезать сюда стикером, если момент прям просится)"
      : "больше не влезаю сюда без спроса",
  );
}

export async function whitelistCommand(
  ctx: CommandContext<MyContext>,
): Promise<void> {
  if (!(await requireAdmin(ctx))) {
    return;
  }

  const access = await readAccessFile();
  const users = Object.values(access.allowedUsers);
  if (users.length === 0) {
    await ctx.reply("whitelist пуст");
    return;
  }

  await replyInChunks(ctx, users.map(userCodeLabel).join("\n"), {
    parseMode: "HTML",
  });
}
