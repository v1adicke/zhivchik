import { createOpenRouter } from "@openrouter/ai-sdk-provider";

export const DEFAULT_CHAT_MODEL_ID = "openrouter-gemini-3.1-flash-lite";

/**
 * Модель, которой описываем фото, когда выбранная в чате модель не умеет
 * vision. Дешёвая и принимает изображения.
 */
export const VISION_MODEL_ID = "openrouter-gemini-3.1-flash-lite";

/**
 * Модель, которой описываем вложения для памяти: стикеры для библиотеки,
 * фото, гифки и видео в архиве чата. Отдельно от VISION_MODEL_ID — здесь
 * важнее чутьё на юмор и мем-контекст, чем цена и скорость.
 */
export const MEDIA_VISION_MODEL_ID = "xai-grok-4.3";

const SMART_CAPABILITIES = {
  smart: true,
  vision: true,
  tools: true,
} as const;

/**
 * Умеет tools и структурированный контекст, но изображения не принимает.
 * Сверено по architecture.input_modalities в API OpenRouter — модель без
 * vision отвечает на картинку ошибкой «No endpoints found that support
 * image input», поэтому флаг обязан быть честным.
 */
// Простых моделей больше нет — все умеют тулы и структурированный
// контекст. Оставлено закомментированным: код для простого промпта в
// prompt.ts никуда не делся, и вернуть слабую модель — это раскомментить
// три строки.
// const SIMPLE_CAPABILITIES = {
//   smart: false,
//   vision: false,
//   tools: false,
// } as const;

const SMART_TEXT_ONLY_CAPABILITIES = {
  smart: true,
  vision: false,
  tools: true,
} as const;

export const CHAT_MODELS = [
  {
    id: "xai-grok-4.3",
    label: "Grok 4.3",
    capabilities: SMART_CAPABILITIES,
  },
  {
    id: "openrouter-deepseek-v4.1-flash",
    label: "DeepSeek V4.1 Flash",
    capabilities: SMART_CAPABILITIES,
  },
  {
    id: "openrouter-glm-5.2",
    label: "GLM 5.2",
    capabilities: SMART_TEXT_ONLY_CAPABILITIES,
  },
  {
    id: "openrouter-hy3",
    label: "Hy3",
    capabilities: SMART_TEXT_ONLY_CAPABILITIES,
  },
  {
    id: "openrouter-gemini-3.1-flash-lite",
    label: "Gemini 3.1 Flash Lite",
    capabilities: SMART_CAPABILITIES,
  },
  {
    id: "openrouter-claude-haiku-4.5",
    label: "Claude Haiku 4.5",
    capabilities: SMART_CAPABILITIES,
  },
  {
    id: "openrouter-qwen3.5-flash-02-23",
    label: "Qwen 3.5 Flash",
    capabilities: SMART_CAPABILITIES,
  },
  {
    id: "openrouter-mistral-large-2512",
    label: "Mistral Large",
    capabilities: SMART_CAPABILITIES,
  },
] as const;

export type ChatModelId = (typeof CHAT_MODELS)[number]["id"];
export type ChatModelCapabilities =
  (typeof CHAT_MODELS)[number]["capabilities"];

const openrouter = createOpenRouter({
  apiKey: process.env.OPENROUTER_API_KEY ?? "",
});

const grok43 = openrouter.chat("x-ai/grok-4.3");
const deepseekV41Flash = openrouter.chat("deepseek/deepseek-v4.1-flash");

const glm52 = openrouter.chat("z-ai/glm-5.2");

const hy3 = openrouter.chat("tencent/hy3");
const gemini31FlashLite = openrouter.chat("google/gemini-3.1-flash-lite");
const claudeHaiku45 = openrouter.chat("anthropic/claude-haiku-4.5");
const qwen35Flash = openrouter.chat("qwen/qwen3.5-flash-02-23");
const mistralLarge = openrouter.chat("mistralai/mistral-large-2512");

/**
 * Общая настройка служебных вызовов gpt-oss.
 *
 * reasoning.effort=low обязателен: это reasoning-модель, и на средних
 * настройках она съедала весь бюджет вывода размышлениями, обрывая ответ
 * на полуслове. Для узких служебных решений долго думать незачем.
 *
 * require_parameters отсекает провайдеров, которые молча выбрасывают
 * неподдерживаемые параметры: без него запрос мог уехать туда, где нет
 * ни structured_outputs, ни tools, и ответ приходил прозой.
 */
const CHEAP_SERVICE_OPTIONS = {
  extraBody: {
    reasoning: { effort: "low" },
    provider: { require_parameters: true },
  },
} as const;

/**
 * Модель для незваного стикера — вторая стадия автоответа.
 *
 * Раньше сюда шла выбранная в /settings модель чата, и это была главная
 * статья расхода на автоответы: подбор стикера отправляет заметно больше
 * токенов, чем классификатор, а GLM 5.2 у запинненного baidu/fp8 стоит
 * $1.40 за миллион входных против $0.037 у gpt-oss — разница в 38 раз.
 *
 * Задача тут узкая и на характер не влияет: выбрать стикер из готового
 * списка описаний или промолчать. Текст модель не пишет — тула для него
 * в этом режиме нет, так что дешёвая модель ничего не портит.
 *
 * Не входит в CHAT_MODELS: это служебная модель, а не выбор пользователя.
 */
export const UNPROMPTED_MODEL_ID = "openai/gpt-oss-120b";

export const unpromptedModel = openrouter.chat(
  UNPROMPTED_MODEL_ID,
  CHEAP_SERVICE_OPTIONS,
);

/**
 * Отбирает стикеры-кандидаты, когда библиотека переросла лимит промпта.
 * Раньше на этом месте было совпадение слов сырого сообщения с
 * описаниями — оно почти ничего не находило и добивало список просто
 * популярными. Дешёвая модель читает описания и отбирает по смыслу.
 */
export const stickerPickerModel = openrouter.chat(
  "openai/gpt-oss-120b",
  CHEAP_SERVICE_OPTIONS,
);

/**
 * Классификатор незваных ответов. Крутится на КАЖДОМ сообщении чатов из
 * вайтлиста, поэтому взята дешёвая модель. Не входит в CHAT_MODELS —
 * это служебная модель, а не выбор пользователя.
 */
export const classifierModel = openrouter.chat(
  "openai/gpt-oss-120b",
  CHEAP_SERVICE_OPTIONS,
);

export function isChatModelId(value: unknown): value is ChatModelId {
  return CHAT_MODELS.some((model) => model.id === value);
}

export function getChatModelId(value: unknown): ChatModelId {
  return isChatModelId(value) ? value : DEFAULT_CHAT_MODEL_ID;
}

export function getChatModelCapabilities(
  modelId: unknown,
): ChatModelCapabilities {
  const safeModelId = getChatModelId(modelId);

  return (
    CHAT_MODELS.find((model) => model.id === safeModelId)?.capabilities ??
    SMART_CAPABILITIES
  );
}

export function supportsSmartFeatures(modelId: unknown): boolean {
  return getChatModelCapabilities(modelId).smart;
}

/** Умеет ли модель вызывать тулы. Без этого промпт про них молчит. */
export function supportsTools(modelId: unknown): boolean {
  return getChatModelCapabilities(modelId).tools;
}

export function supportsVision(modelId: unknown): boolean {
  return getChatModelCapabilities(modelId).vision;
}

export function getChatModelLabel(modelId: unknown): string {
  const safeModelId = getChatModelId(modelId);

  return (
    CHAT_MODELS.find((model) => model.id === safeModelId)?.label ?? safeModelId
  );
}

export function getChatModel(modelId: unknown) {
  switch (getChatModelId(modelId)) {
    case "openrouter-claude-haiku-4.5":
      return claudeHaiku45;

    case "openrouter-gemini-3.1-flash-lite":
      return gemini31FlashLite;

    case "openrouter-deepseek-v4.1-flash":
      return deepseekV41Flash;

    case "openrouter-glm-5.2":
      return glm52;

    case "openrouter-hy3":
      return hy3;

    case "xai-grok-4.3":
      return grok43;

    case "openrouter-qwen3.5-flash-02-23":
      return qwen35Flash;

    case "openrouter-mistral-large-2512":
      return mistralLarge;
  }
}
