import type { User } from "@grammyjs/types";

export function parseAdminIds(raw: string): number[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const id = Number(part);
      if (!/^[1-9]\d*$/.test(part) || !Number.isSafeInteger(id)) {
        throw new Error(`ADMIN_IDS: "${part}" is not a Telegram user id`);
      }
      return id;
    });
}

const adminIds = new Set(parseAdminIds(process.env.ADMIN_IDS ?? ""));

export function isAdmin(user: User | undefined): boolean {
  return user != null && adminIds.has(user.id);
}
