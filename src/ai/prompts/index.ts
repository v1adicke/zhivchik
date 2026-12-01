import { CORE_RULES_TEMPLATE } from "./core";
import {
  CONTEXT_RULES_TEMPLATE,
  DECISION_SCRIPT_TEMPLATE,
  UNPROMPTED_RULES,
  buildChatMetaSuffix,
} from "./context";
import { ACTIVE_CHARACTER, type Character } from "./character";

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
} from "./context";
export {
  ACTIVE_CHARACTER,
  DEFAULT_CHARACTER,
  type Character,
} from "./character";

function fillTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (full, key: string) => {
    if (key in vars) {
      return vars[key]!;
    }
    console.warn(`[prompt] неизвестный плейсхолдер ${full}`);
    return full;
  });
}

export type BuildSystemPromptOptions = {
  /** "smart" — полный промпт; "simple" — короткий для слабых моделей. */
  mode: "smart" | "simple";
  userName: string;
  chatTitle?: string;
  chatType?: string;
  /** Активный персонаж. По умолчанию — ACTIVE_CHARACTER. */
  character?: Character;
  /** Бот влезает без приглашения: только стикер или тишина. */
  unprompted?: boolean;
  /**
   * Умеет ли модель вызывать тулы. Если нет — из промпта убираются все
   * упоминания тулов: без них модель не отправляет стикер, а пишет
   * название тула текстом.
   */
  tools?: boolean;
  /** Тулы эмулируются текстовыми маркерами — стикеры всё равно доступны. */
  textProtocol?: boolean;
};

export function buildSystemPrompt(opts: BuildSystemPromptOptions): string {
  const character = opts.character ?? ACTIVE_CHARACTER;
  const meta = buildChatMetaSuffix({
    userName: opts.userName,
    chatTitle: opts.chatTitle,
    chatType: opts.chatType,
  });

  if (opts.mode === "simple") {
    return `${character.simplePrompt}${meta}`;
  }

  const tools = opts.tools ?? true;
  // Без тулов промолчать можно только пустым ответом — обработчик такой
  // ответ уже понимает и не шлёт ничего.
  const noReplyInstruction = tools
    ? "используй sendNoMessage"
    : "не пиши ничего, верни пустой ответ";

  const core = fillTemplate(CORE_RULES_TEMPLATE, {
    characterName: character.name,
    characterRoleShort: character.roleShort,
    characterSelfRefusalLine: character.selfRefusalLine,
  });
  const context = fillTemplate(CONTEXT_RULES_TEMPLATE, {
    characterSelfLabel: character.selfLabel,
    noReplyInstruction,
  });
  const decision = fillTemplate(DECISION_SCRIPT_TEMPLATE, {
    characterDecisionSteps: character.decisionSteps,
    noReplyInstruction,
  });
  const lore = fillTemplate(character.loreBlock, {
    characterStickerRules:
      tools || opts.textProtocol ? character.stickerRules : "",
  }).replace(/\n{3,}/g, "\n\n");

  // UNPROMPTED_RULES идёт последним и заменяет скрипт решений: там свой,
  // куда более строгий выбор из двух вариантов.
  const sections = opts.unprompted
    ? [core, lore, context, UNPROMPTED_RULES]
    : [core, lore, context, decision];
  return `${sections.join("\n\n")}${meta}`;
}
