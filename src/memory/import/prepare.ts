import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { SavedMessage } from "../../session";
import { renderImportInstructions } from "../prompts";
import { SLEEP_CHUNK_CHARS } from "../sleep";
import { formatSleepTranscript, messageDay, splitByDays } from "../transcript";
import { unknownName, type ExportName } from "./names";
import { writeJsonSchemas } from "./files";
import { parseTelegramExport, type ParsedExport } from "./telegram-export";

export type PrepareOptions = {
  names: Record<number, ExportName>;
  botId?: number;
  tzOffsetHours?: number;
  forgets?: string[];
  /** Уже разобранный экспорт, чтобы не читать большой файл дважды. */
  parsed?: ParsedExport;
};

export async function readTelegramExport(
  path: string,
  opts: { botId?: number } = {},
): Promise<ParsedExport> {
  return parseTelegramExport(await Bun.file(path).json(), opts);
}

/** Подписывает сообщения экспорта настоящими именами и ярлыками пересылок. */
export function signMessages(
  parsed: ParsedExport,
  names: Record<number, ExportName>,
): SavedMessage[] {
  const nameOf = (id: number) => names[id]?.name ?? unknownName(id);
  const participantIds = new Set(parsed.participants.map((p) => p.id));
  return parsed.messages.map((message) => {
    const id = message.fromId;
    const forwardedId = parsed.forwardedFromUser[message.id];
    return {
      ...message,
      from: id === undefined ? message.from : nameOf(id),
      username: id === undefined ? undefined : names[id]?.username,
      forward:
        forwardedId !== undefined && participantIds.has(forwardedId)
          ? nameOf(forwardedId)
          : message.forward,
    };
  });
}

export async function prepareImport(
  exportPath: string,
  outDir: string,
  opts: PrepareOptions,
): Promise<{ days: number; files: number; messages: number }> {
  const tzOffsetHours = opts.tzOffsetHours ?? 0;
  const parsed =
    opts.parsed ??
    (await readTelegramExport(exportPath, { botId: opts.botId }));

  const nameOf = (id: number) => opts.names[id]?.name ?? unknownName(id);
  const messages = signMessages(parsed, opts.names);

  const pieces = splitByDays(messages, {
    tzOffsetHours,
    botId: opts.botId,
    maxChars: SLEEP_CHUNK_CHARS,
  });
  const perDay = new Map<string, typeof pieces>();
  for (const piece of pieces) {
    const day = messageDay(piece[0]!, tzOffsetHours);
    perDay.set(day, [...(perDay.get(day) ?? []), piece]);
  }

  await mkdir(join(outDir, "days"), { recursive: true });
  await mkdir(join(outDir, "out"), { recursive: true });
  for (const [day, parts] of perDay) {
    for (const [index, piece] of parts.entries()) {
      const name = parts.length === 1 ? day : `${day}.part${index + 1}`;
      await Bun.write(
        join(outDir, "days", `${name}.txt`),
        `${formatSleepTranscript(piece, { tzOffsetHours, botId: opts.botId })}\n`,
      );
    }
  }

  const participants = parsed.participants.map(({ id }) => ({
    id,
    name: nameOf(id),
    username: opts.names[id]?.username,
  }));
  await Bun.write(
    join(outDir, "participants.json"),
    `${JSON.stringify(participants, null, 2)}\n`,
  );
  await Bun.write(
    join(outDir, "INSTRUCTIONS.md"),
    renderImportInstructions({
      chatTitle: parsed.type === "private" ? "личный чат" : parsed.title,
      forgets: opts.forgets ?? [],
    }),
  );
  await writeJsonSchemas(join(outDir, "schemas"));

  return { days: perDay.size, files: pieces.length, messages: messages.length };
}
