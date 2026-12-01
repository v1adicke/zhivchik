import { escapeHtml } from "./telegram-text";

export function findRefusal(
  text: string,
  phrases: string[],
): string | undefined {
  return phrases.find((phrase) => text.includes(phrase));
}

// дальше текст уходит с parse_mode HTML, а модель вполне может написать < или &
export function formatRefusal(text: string, phrase: string): string {
  const bold = `<b>${escapeHtml(phrase)}</b>`;
  if (text.trim() === phrase) {
    return bold;
  }
  return escapeHtml(text)
    .replace(escapeHtml(phrase), `\n\n${bold}`)
    .replace(/^\n+/, "");
}
