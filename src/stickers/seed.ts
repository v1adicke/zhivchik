import type { StickerEntry } from "./library";

export const SEED_STICKERS: Array<
  Pick<
    StickerEntry,
    | "id"
    | "fileId"
    | "fileUniqueId"
    | "emoji"
    | "kind"
    | "description"
    | "status"
    | "source"
  >
> = [];
