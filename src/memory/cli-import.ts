import { resolveNamesChecked, type ExportName } from "./import/names";
import { prepareImport, readTelegramExport } from "./import/prepare";

const USAGE =
  "Использование: bun run memory:import prepare <экспорт> <папка> [--bot-id N] [--tz 3] [--names <file.json>]";

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function positional(args: string[]): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i]!.startsWith("--")) {
      i++;
    } else {
      values.push(args[i]!);
    }
  }
  return values;
}

async function main(args: string[]): Promise<void> {
  const [command, ...rest] = args;
  const [exportPath, outDir] = positional(rest);
  if (command !== "prepare" || !exportPath || !outDir) {
    throw new Error(USAGE);
  }

  const token = process.env.TELEGRAM_API_KEY;
  const namesFile = flag(rest, "--names");
  if (!token && !namesFile) {
    throw new Error(
      "Нужен TELEGRAM_API_KEY или --names. Имена в экспорте Telegram Desktop это имена из контактов того, кто выгружал, а не настоящие, поэтому настоящие берутся у бота через Bot API.",
    );
  }

  const botIdFlag = flag(rest, "--bot-id");
  const tokenBotId = token ? Number(token.split(":")[0]) : undefined;
  const botId = botIdFlag ? Number(botIdFlag) : tokenBotId;
  const tzOffsetHours = Number(flag(rest, "--tz") ?? 0);

  console.log("Читаю экспорт");
  const parsed = await readTelegramExport(exportPath, { botId });
  const ids = parsed.participants.map((p) => p.id);
  const overrides: Record<string, string> = namesFile
    ? await Bun.file(namesFile).json()
    : {};

  const names: Record<number, ExportName> = token
    ? await resolveNamesChecked(parsed.chatId, ids, {
        token,
        log: console.log,
      })
    : {};
  for (const [id, name] of Object.entries(overrides)) {
    names[Number(id)] = { ...names[Number(id)], name };
  }

  const result = await prepareImport(exportPath, outDir, {
    names,
    botId,
    tzOffsetHours,
    parsed,
  });
  console.log(
    `Готово: ${result.messages} сообщений, ${result.days} дней, ${result.files} файлов в ${outDir}`,
  );
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
