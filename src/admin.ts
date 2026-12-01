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

export function isAdminId(id: number): boolean {
  return (
    getConfig().admins.includes(id) ||
    parseAdminIds(process.env.ADMIN_IDS ?? "").includes(id)
  );
}

export function isAdmin(user: User | undefined): boolean {
  return user ? isAdminId(user.id) : false;
}
