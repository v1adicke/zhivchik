import { stickersAvailable } from "../../config";
import type { BotConfig } from "../../config/types";
import { CORE_RULES_TEMPLATE } from "./core";
import {
  CONTEXT_RULES_TEMPLATE,
  DECISION_SCRIPT_TEMPLATE,
  UNPROMPTED_RULES,
  buildChatMetaSuffix,
  timezoneLabel,
} from "./context";

export {
  CORE_RULES_TEMPLATE,
  CONTEXT_RULES_TEMPLATE,
  DECISION_SCRIPT_TEMPLATE,
  UNPROMPTED_RULES,
  buildChatMetaSuffix,
};
export {
  formatParticipants,
  formatTranscript,
  formatTranscriptLine,
  timezoneLabel,
} from "./context";

export const STICKER_RULES = `Стикеры: Стикер — это ВМЕСТО текста, а не вместе с ним. Отправил стикер — значит промолчал словами, поэтому не отвечай стикером там, где нужны слова.
Если стикер просят прямо — кидаешь без разговоров. В остальных случаях решай сам по описаниям: если есть стикер, который бьёт в момент точнее любого текста, иногда отвечай одним им — это живее, чем расписывать словами.
Кидать стикеры на каждую вторую реплику — духота хуже спама смайликами.`;

export const WEB_SEARCH_RULES = `Поиск в интернете: ищи, только когда для ответа нужны свежие факты (новости, цены, курсы, расписания, события после того, что ты знаешь) или ты не уверен в факте. Для болтовни, шуток и того, что знаешь и так, не ищи.
Когда ищешь свежее, добавляй в запрос месяц и год из сегодняшней даты. Смотри, к какой дате относятся сами цифры и факты, а не только когда вышла страница: свежая статья может пересказывать прошлогоднее. Старое за свежее не выдавай, а если свежего не нашлось или дату не понять, так и скажи.
Найденное пересказывай своими словами, ссылку давай, только если она правда нужна.`;

function fillTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (full, key: string) => {
    if (key in vars) {
      return vars[key]!;
    }
    console.warn(`[prompt] неизвестный плейсхолдер ${full}`);
    return full;
  });
}

export function selfLabel(config: BotConfig): string {
  return `${config.name} (ты)`;
}

function coreRules(config: BotConfig): string | undefined {
  if (config.coreRules === "none") {
    return undefined;
  }
  if (config.coreRules === "file") {
    return config.coreRulesText;
  }
  return fillTemplate(CORE_RULES_TEMPLATE, {
    characterName: config.name,
    characterRoleShort: config.description,
    characterSelfRefusalLine: `«Я не могу это сделать, так как я ${config.name}»`,
  });
}

export type BuildSystemPromptOptions = {
  config: BotConfig;
  userName: string;
  chatTitle?: string;
  chatType?: string;
  /** Бот влезает без приглашения: только стикер или тишина. */
  unprompted?: boolean;
  tools: boolean;
  /** Тулы эмулируются текстовыми маркерами — стикеры всё равно доступны. */
  textProtocol: boolean;
  /** К тулам ответа подключен поиск OpenRouter. */
  webSearch?: boolean;
};

export function buildSystemPrompt(opts: BuildSystemPromptOptions): string {
  const { config } = opts;
  const meta = buildChatMetaSuffix({
    userName: opts.userName,
    chatTitle: opts.chatTitle,
    chatType: opts.chatType,
    timezoneOffsetHours: config.timezoneOffsetHours,
  });

  // Без тулов промолчать можно только пустым ответом
  const noReplyInstruction = opts.tools
    ? "используй sendNoMessage"
    : "не пиши ничего, верни пустой ответ";

  const context = fillTemplate(CONTEXT_RULES_TEMPLATE, {
    characterSelfLabel: selfLabel(config),
    noReplyInstruction,
    timezone: timezoneLabel(config.timezoneOffsetHours),
  });
  const decision = fillTemplate(DECISION_SCRIPT_TEMPLATE, {
    characterDecisionSteps: config.decisionSteps,
    noReplyInstruction,
  }).trim();

  const sections = [
    coreRules(config),
    config.persona,
    (opts.tools || opts.textProtocol) && stickersAvailable(config)
      ? STICKER_RULES
      : undefined,
    opts.webSearch ? WEB_SEARCH_RULES : undefined,
    context,
    opts.unprompted ? UNPROMPTED_RULES : decision,
  ].filter(Boolean);
  return `${sections.join("\n\n")}${meta}`;
}
