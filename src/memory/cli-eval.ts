import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { initConfig } from "../config";
import { getMemoryDb, openMemoryDb } from "./db";
import {
  evalSamples,
  generateEvalSet,
  runEval,
  type EvalQuestion,
  type EvalResult,
} from "./eval";

const EVAL_FILE = "data/memory-eval.json";

const USAGE = `Использование:
  bun run memory:eval generate [--count 200] [--chat <id>] [--db <путь>] [--file <путь>]
  bun run memory:eval run [--db <путь>] [--file <путь>]`;

const MODES = [
  { name: "только FTS", channels: { fts: true, vector: false } },
  { name: "только векторы", channels: { fts: false, vector: true } },
  { name: "вместе", channels: { fts: true, vector: true } },
];

type EvalFile = { chatId: string; questions: EvalQuestion[] };

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

async function open(args: string[]): Promise<void> {
  await initConfig();
  const dbPath = flag(args, "--db");
  if (dbPath) {
    if (!existsSync(dbPath)) {
      throw new Error(`Базы ${dbPath} нет`);
    }
    openMemoryDb(dbPath);
  }
}

function biggestChat(): string {
  const row = getMemoryDb()
    .query(
      `SELECT chat_id FROM messages WHERE hidden = 0
       GROUP BY chat_id ORDER BY COUNT(*) DESC LIMIT 1`,
    )
    .get() as { chat_id: string } | null;
  if (!row) {
    throw new Error("В архиве нет сообщений");
  }
  return row.chat_id;
}

async function generate(args: string[]): Promise<void> {
  await open(args);
  const count = Number(flag(args, "--count") ?? 200);
  const chatId = flag(args, "--chat") ?? biggestChat();
  const path = flag(args, "--file") ?? EVAL_FILE;

  console.log(`Придумываю ${count} вопросов по чату ${chatId}`);
  const questions = await generateEvalSet(chatId, { count });
  const file: EvalFile = { chatId, questions };
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, JSON.stringify(file, null, 2));
  const none = questions.filter((q) => q.kind === "none").length;
  console.log(
    `Готово: ${questions.length} вопросов, из них ${none} без ответа, в ${path}`,
  );
}

const percent = (value: number) => `${Math.round(value * 100)}%`;

function table(rows: { name: string; result: EvalResult }[]): string {
  const header = [
    "режим",
    "hit@3",
    "без ответа",
    "шум",
    "шум боту",
    "помнишь тег",
    "p50, мс",
    "p95, мс",
  ];
  const body = rows.map(({ name, result }) => [
    name,
    percent(result.hitAt3),
    percent(result.abstention),
    percent(result.noise),
    percent(result.noiseToBot),
    percent(result.recallProbe),
    String(Math.round(result.p50ms)),
    String(Math.round(result.p95ms)),
  ]);
  const widths = header.map((title, i) =>
    Math.max(title.length, ...body.map((row) => row[i]!.length)),
  );
  return [header, ...body]
    .map((row) => row.map((cell, i) => cell.padEnd(widths[i]!)).join("  "))
    .join("\n");
}

async function run(args: string[]): Promise<void> {
  const path = flag(args, "--file") ?? EVAL_FILE;
  if (!existsSync(path)) {
    throw new Error(`Нет ${path}, сначала запусти generate`);
  }
  await open(args);
  const { chatId, questions } = (await Bun.file(path).json()) as EvalFile;

  // как в боте: его имена не открывают память
  const tokenId = Number(process.env.TELEGRAM_API_KEY?.split(":")[0]);
  const botId = Number.isInteger(tokenId) && tokenId > 0 ? tokenId : undefined;

  const samples = evalSamples(chatId, { botId });
  const rows = [];
  for (const mode of MODES) {
    rows.push({
      name: mode.name,
      result: await runEval(chatId, questions, {
        channels: mode.channels,
        botId,
        samples,
      }),
    });
  }
  console.log(`Вопросов: ${questions.length}\n`);
  console.log(table(rows));
}

async function main(args: string[]): Promise<void> {
  const [command, ...rest] = args;
  if (command === "generate") {
    return generate(rest);
  }
  if (command === "run") {
    return run(rest);
  }
  throw new Error(USAGE);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
