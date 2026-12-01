import { formatTranscript } from "../ai/prompts";
import type { MemoryBlock } from "./recall";

export const MEMORY_RULES = `[ПАМЯТЬ ЧАТА]
Это фон, а не тема для разговора. Если ответ без факта отсюда не хуже, факт не нужен.
Не говори «я помню», «насколько я знаю», «ты же говорил» и не показывай, что заглядывал в память.
Не рассказывай о человеке, пока о нем не спросили.`;

export function renderMemoryBlock(
  block: MemoryBlock,
  selfLabel: string,
): string | undefined {
  const sections: string[] = [];

  if (block.digest) {
    sections.push(`О чате:\n${block.digest}`);
  }
  if (block.cards.length) {
    const cards = block.cards.map(
      (card) =>
        `${card.name}:\n${card.lines.map((line) => `- ${line}`).join("\n")}`,
    );
    sections.push(`Люди в разговоре:\n${cards.join("\n")}`);
  }
  if (block.items.length) {
    const items = block.items.map((item) =>
      [
        `- ${item.date}: ${item.text} (${item.reason})`,
        ...item.quotes.map((quote) => `  > ${quote}`),
      ].join("\n"),
    );
    sections.push(`Может пригодиться:\n${items.join("\n")}`);
  }
  if (block.today.length) {
    sections.push(
      `Раньше сегодня:\n${formatTranscript(block.today, selfLabel)}`,
    );
  }
  const requests = [
    ...block.remember.map((text) => `- запомнить: ${text}`),
    ...block.forget.map((text) => `- не вспоминать: ${text}`),
  ];
  if (requests.length) {
    sections.push(`Свежие просьбы:\n${requests.join("\n")}`);
  }

  return sections.length ? [MEMORY_RULES, ...sections].join("\n\n") : undefined;
}
