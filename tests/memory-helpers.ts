import type { SavedMessage } from "../src/session";

export function msg(partial: Partial<SavedMessage> & { id: number }) {
  return {
    from: "Аня",
    isBot: false,
    isFromMe: false,
    kind: "text",
    text: "привет",
    date: 1,
    ...partial,
  } satisfies SavedMessage;
}
