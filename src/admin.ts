import type { User } from "@grammyjs/types";
import { getConfig } from "./config";
import { ConfigError } from "./config/load";

export function parseAdminIds(raw: string): number[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const id = Number(part);
      if (!/^[1-9]\d*$/.test(part) || !Number.isSafeInteger(id)) {
        throw new ConfigError(`ADMIN_IDS: «${part}» — не числовой id Telegram`);
      }
      return id;
    });
}

export function isAdmin(user: User | undefined): boolean {
  if (!user) {
    return false;
  }
  return (
    getConfig().admins.includes(user.id) ||
    parseAdminIds(process.env.ADMIN_IDS ?? "").includes(user.id)
  );
}
