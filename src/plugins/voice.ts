import { generateText, type LanguageModel } from "ai";
import { getChatModel } from "../ai/model-registry";
import { getConfig } from "../config";
import type { BotConfig } from "../config/types";
import { getSessionModelId, initial, type SessionData } from "../session";
import { fileSessionStorage } from "../session-storage";
import {
  isAiTelemetryEnabled,
  shouldRecordAiTelemetryInputs,
  shouldRecordAiTelemetryOutputs,
} from "../telemetry";

// с запасом на размышления, как у обычного ответа
const VOICE_OUTPUT_TOKENS = 8000;

export function buildVoicePrompt({ name, persona }: BotConfig): string {
  return `${persona.trim()}

${name}, тебе дали сообщение, которое надо передать в чат от себя. Перескажи его своими словами и в своем характере.
Сохрани все факты, ссылки, числа, команды, имена файлов и варианты выбора. Ничего не выдумывай, не добавляй и не выкидывай.
Верни только текст сообщения.`;
}

export async function voiceModelId(
  chatId?: number | string,
  readSession: (key: string) => Promise<SessionData | undefined> = (key) =>
    Promise.resolve(fileSessionStorage.read(key)),
): Promise<string> {
  if (chatId === undefined) {
    return getConfig().defaultModel;
  }
  const session = await readSession(`chat:${chatId}`);
  return getSessionModelId(session ?? initial());
}

export async function voiceText(
  text: string,
  opts: { chatId?: number | string; model?: LanguageModel } = {},
): Promise<string> {
  const model = opts.model ?? getChatModel(await voiceModelId(opts.chatId));
  const result = await generateText({
    model,
    system: buildVoicePrompt(getConfig()),
    prompt: text,
    maxOutputTokens: VOICE_OUTPUT_TOKENS,
    experimental_telemetry: {
      isEnabled: isAiTelemetryEnabled(),
      functionId: "zhivchik.voice",
      recordInputs: shouldRecordAiTelemetryInputs(),
      recordOutputs: shouldRecordAiTelemetryOutputs(),
    },
  });
  const voiced = result.text.trim();
  if (!voiced) {
    throw new Error("модель не пересказала текст, ответ пустой");
  }
  return voiced;
}
