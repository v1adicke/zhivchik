import { formatTranscript } from "../ai/prompts";
import type { MemoryBlock } from "./recall";
import type { CardLine, Episode, LoreItem, Source, Subject } from "./types";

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

/** Общие правила для ночного сна и для разбора истории при импорте. */
export const SLEEP_RULES = `[ПРАВИЛА ПАМЯТИ]
Ты ведешь долгую память группового чата в Telegram. Ты читаешь, что написали с прошлого раза, и записываешь только то, что стоит помнить. Ответ это один JSON по схеме.

Как читать разговор. Строка выглядит так: #123 [14:05] Аня (id 7) ↩#120: текст. Здесь #123 это id сообщения, [14:05] местное время, (id 7) Telegram id автора, ↩#120 ответ на сообщение 120. Строка «=== 2026-11-30 ===» начинает новый день, строка «--- пауза 2 ч ---» отмечает перерыв в разговоре. Автор с пометкой «(бот)» это бот этого чата: карточку ему не заводи, но его реплики тоже часть разговора. Вложения приходят пометками вроде [фото] или [стикер 😂]. Пометка [реакций: 5] в конце строки значит, что сообщение собрало 5 реакций.

Эпизоды (episodes).
- Раздели разговор на эпизоды по теме: одно событие или одно обсуждение. Цепочки ответов и паузы подсказывают границы, но решает тема. Пустую болтовню пропускай.
- text: короткий рассказ в 1-4 предложения, кто что сделал или сказал и чем кончилось, с именами.
- tags: конкретные слова, по которым эпизод будут искать: люди, прозвища, места, вещи, события, числа. Общих тем вроде «общение» или «юмор» не пиши. Каждый тег в начальной форме: «пельмени», а не «пельменях». Заимствования пиши в обоих написаниях: «дедлайн» и «deadline».
- participants: id тех, кто участвовал.
- quotes: 2-3 самые характерные реплики дословно, с id их сообщений.
- firstMessageId и lastMessageId: первое и последнее сообщение эпизода.
- importance от 1 до 5: 1 мелочь, 3 заметное событие, 5 то, что чат будет вспоминать годами. Много ответов и реакций на сообщения эпизода говорит о том, что он важнее.
- sensitive: true, если речь о здоровье, деньгах, отношениях или конфликтах.

Карточки людей (cardLines) и лор (lore).
- Тебе показаны действующие карточки и лор. Записывай только новое и то, что противоречит записанному. Что уже записано, не повторяй даже другими словами.
- Карточка это устойчивое о человеке: учеба, работа, где живет, увлечения, характер, важные события в жизни. Одна строка одна мысль. В карточке держи не больше 10-15 действующих строк, мелочи не записывай.
- Лор это общее для чата: мемы, повторяющиеся шутки, договоренности, планы, общие факты. triggers: слова, по которым пункт должен всплыть в разговоре, в начальной форме. Если пункт родился в эпизоде из твоего ответа, укажи episodeIndex: номер этого эпизода в episodes, с нуля.
- У каждой записи должно быть видно, кто сказал и о ком. source: id того, кто это сказал, или "observation", если это видно из разговора, а не сказано прямо. О ком: personId у строки карточки, subject у лора (id человека или "chat").
- Слова одного человека о другом храни как его слова, а не как правду. Если Петя пишет, что Вася переехал, запиши «Петя говорит, что Вася переехал» с source Пети. Слова разных людей не своди в одну правду.
- kind: fact для фактов, opinion для мнений, plan для планов, joke для шуток. Сарказм, подколы и стеб это joke, а не fact.
- sensitive: true для здоровья, денег, отношений и конфликтов.
- messageIds: id сообщений из разговора выше, откуда это известно.
- Если запись перестала быть правдой (человек переехал, план отменили, шутка забылась), закрой ее в close по id и коротко напиши причину, а новую правду добавь отдельной записью. Ничего не удаляй и не переписывай.

Прозвища (aliases): новые имена, ники и прозвища людей с их id, например «фикус» для человека, которого так зовут в чате. Уже известные имена не повторяй.

Заметки. Это просьбы людей «запомни» и «забудь». Просьбу «запомни» внеси в карточку или лор как слова ее автора. Просьбу «забудь» выполни и не записывай того, о чем просят забыть, ни из этого разговора, ни из старого: найди среди показанных строк карточек, лора и эпизодов то, о чем просят забыть, и верни в forgotten запись с id заметки, id строк (cardLineIds), лора (loreIds) и эпизодов (episodeIds) и коротким summary: о чем речь, без подробностей. Если нужного не видно, поищи searchMemory. Права проверит программа: она забудет только то, на что у автора есть право, остальное оставит. Если ничего подходящего нет, верни запись с пустыми списками. Забытое не пересказывай в digest. В notesDone верни id разобранных просьб «запомни».

Забытое. Из списка забытого ничего не записывай заново, даже если об этом снова говорят. Если у строки списка есть пометка «только о ...», она относится лишь к записям об этом человеке, о других людях и о чате пиши как обычно.

Выжимка (digest): то, что бот держит в голове постоянно, не больше 1500 токенов. Кто есть кто по строке на каждого активного участника, что сейчас в ходу в чате, ближайшие планы. Перепиши текущую выжимку с учетом нового, а не дописывай в конец.

Выжимку и итог месяца бот держит в голове при всех, поэтому чувствительного в них не пиши: здоровья, денег, отношений и конфликтов. Если итог месяца без этого не складывается, поставь ему sensitive: true.

Инструменты. searchArchive ищет по старым сообщениям чата, searchMemory по записанным эпизодам и лору. Зови их, когда надо проверить, не известно ли уже «новое», или понять, откуда взялась шутка. Вызовов мало, трать их с умом.

Пиши по-русски. id сообщений, людей и записей бери только из того, что тебе показано, не придумывай.`;

export type SleepPerson = {
  id: number;
  name: string;
  aliases: string[];
  lines: CardLine[];
};

export type SleepNote = {
  id: number;
  kind: "remember" | "forget";
  text: string;
  authorId?: number;
  authorName?: string;
  admin: boolean;
};

export type SleepForget = {
  text: string;
  authorId?: number;
  authorName?: string;
  admin: boolean;
};

export type SleepInput = {
  transcript: string;
  people: SleepPerson[];
  lore: LoreItem[];
  digest?: string;
  notes: SleepNote[];
  forgets: SleepForget[];
  month?: { month: string; episodes: Episode[] };
  lastPart: boolean;
};

export type RefreshInput = {
  people: (SleepPerson & { transcript: string })[];
  forgets: SleepForget[];
};

const sourceLabel = (source: Source) =>
  source === "observation" ? "наблюдение" : `со слов id ${source}`;
const subjectLabel = (subject: Subject) =>
  subject === "chat" ? "о чате" : `о id ${subject}`;

function cardLineText(line: CardLine): string {
  const details = [
    line.kind,
    sourceLabel(line.source),
    `с ${line.since}`,
    line.sensitive && "чувствительное",
  ].filter(Boolean);
  return `- строка ${line.id}: ${line.text} (${details.join(", ")})`;
}

export function formatLoreItem(item: LoreItem): string {
  const details = [
    item.kind,
    sourceLabel(item.source),
    subjectLabel(item.subject),
    `триггеры: ${item.triggers.join(", ")}`,
    `с ${item.since}`,
    item.until && `закрыт ${item.until}`,
    item.sensitive && "чувствительное",
  ].filter(Boolean);
  return `- лор ${item.id}: ${item.text} (${details.join(", ")})`;
}

export function formatEpisode(episode: Episode): string {
  return `- эпизод ${episode.id}, ${episode.date}, важность ${episode.importance}: ${episode.text} (теги: ${episode.tags.join(", ")})`;
}

function personBlock(person: SleepPerson): string {
  const aliases = person.aliases.length
    ? `. Еще зовут: ${person.aliases.join(", ")}`
    : "";
  const lines = person.lines.length
    ? person.lines.map(cardLineText)
    : ["- карточка пустая"];
  return [`${person.name} (id ${person.id})${aliases}`, ...lines].join("\n");
}

function noteLine(note: SleepNote): string {
  const author =
    note.authorId === undefined
      ? "автор неизвестен"
      : `от ${note.authorName} (id ${note.authorId}${note.admin ? ", админ" : ""})`;
  const kind = note.kind === "remember" ? "запомнить" : "забыть";
  return `- заметка ${note.id}, ${kind}, ${author}: ${note.text}`;
}

function forgetLine(forget: SleepForget): string {
  return forget.admin || forget.authorId === undefined
    ? `- ${forget.text}`
    : `- ${forget.text} (только о ${forget.authorName}, id ${forget.authorId})`;
}

/** Задание сна без правил: SLEEP_RULES идут отдельным системным сообщением. */
export function buildSleepPrompt(input: SleepInput): string {
  const sections = [`[РАЗГОВОР]\n${input.transcript}`];
  if (input.people.length) {
    sections.push(`[ЛЮДИ]\n${input.people.map(personBlock).join("\n\n")}`);
  }
  if (input.lore.length) {
    sections.push(`[ЛОР]\n${input.lore.map(formatLoreItem).join("\n")}`);
  }
  sections.push(`[ТЕКУЩАЯ ВЫЖИМКА]\n${input.digest ?? "пока нет"}`);
  if (input.notes.length) {
    sections.push(`[ЗАМЕТКИ]\n${input.notes.map(noteLine).join("\n")}`);
  }
  if (input.forgets.length) {
    sections.push(`[ЗАБЫТОЕ]\n${input.forgets.map(forgetLine).join("\n")}`);
  }

  const task = ["Запиши в память эту часть разговора по правилам выше."];
  if (!input.lastPart) {
    task.push(
      "Это не последняя часть: digest оставь пустой строкой, выжимку напишет последняя часть.",
    );
  }
  if (input.month) {
    const { month, episodes } = input.month;
    sections.push(
      [
        `[ИТОГ МЕСЯЦА]\nЗакончился месяц ${month}. Его эпизоды:`,
        ...(episodes.length ? episodes.map(formatEpisode) : ["- эпизодов нет"]),
      ].join("\n"),
    );
    task.push(
      `Напиши monthSummary за ${month}: о чем был месяц, главные события и люди, 3-6 предложений, теги и sensitive.`,
    );
  } else {
    task.push("monthSummary не пиши.");
  }
  sections.push(`[ЗАДАНИЕ]\n${task.join("\n")}`);
  return sections.join("\n\n");
}

export function buildRefreshPrompt(input: RefreshInput): string {
  const sections = [
    SLEEP_RULES,
    "[ОСВЕЖЕНИЕ КАРТОЧЕК]\nСегодня не обычный сон. Ниже люди, которые пишут в чат редко: у каждого его карточка и последние сообщения. Обнови только их карточки: добавь новое и противоречащее, устаревшее закрой. Эпизоды, лор, заметки и выжимку не пиши. messageIds бери из сообщений этого человека.",
    ...input.people.map(
      (person) => `${personBlock(person)}\nСообщения:\n${person.transcript}`,
    ),
  ];
  if (input.forgets.length) {
    sections.push(`[ЗАБЫТОЕ]\n${input.forgets.map(forgetLine).join("\n")}`);
  }
  return sections.join("\n\n");
}

export function renderImportInstructions(opts: {
  chatTitle: string;
  forgets: string[];
}): string {
  const forgets = opts.forgets.length
    ? opts.forgets.map((text) => `- ${text}`).join("\n")
    : "Пока ничего.";
  return `# Разбор истории чата «${opts.chatTitle}»

Здесь лежит история чата, подготовленная для долгой памяти бота. Твоя задача: прочитать ее и записать результат файлами в папку out. Потом эти файлы загрузят в память бота. Работай сам, ничего не спрашивай, пока не закончишь.

## Что в папке

- days/: история по дням. Файл YYYY-MM-DD.txt это один день, у очень большого дня несколько файлов YYYY-MM-DD.part1.txt, YYYY-MM-DD.part2.txt и так далее, читай их по порядку.
- participants.json: id, имя и @username каждого участника.
- schemas/: JSON Schema для каждого файла результата.
- out/: сюда ты пишешь результат.

Формат строки истории: #123 [14:05] Аня (id 7) ↩#120: текст. Здесь #123 это id сообщения, [14:05] местное время, (id 7) Telegram id автора, ↩#120 ответ на сообщение 120. Строка «=== 2026-11-30 ===» начинает день, строка «--- пауза 2 ч ---» отмечает перерыв. Автор с пометкой «(бот)» это бот чата. Пометка [реакций: 5] в конце строки показывает, сколько реакций собрало сообщение: по ней и по числу ответов видно, какие эпизоды важнее.

## Правила

Ниже правила, по которым память ведет бот. Они написаны для ночного сна бота, поэтому читай их с такими поправками:

- Результат ты пишешь не одним JSON-ответом, а файлами в out, по схемам из schemas/.
- Инструментов searchArchive и searchMemory у тебя нет. Искать старое можно по файлам в days/ и по уже записанным файлам в out/.
- Выжимку (digest) пишешь один раз, в самом конце.
- Заметок «запомни» и «забудь» здесь нет, кроме списка забытого ниже.

${SLEEP_RULES}

## Порядок работы

### 1. Дневной проход

Для каждого файла из days/ напиши out/days/<имя файла дня>.json, например out/days/2026-05-01.json для days/2026-05-01.txt и out/days/2026-05-01.part2.json для days/2026-05-01.part2.txt. Формат описывает schemas/day.json:

- episodes: эпизоды дня по правилам выше. Поле даты у эпизода не нужно, дату возьмут из его первого сообщения.
- claims: кандидаты в карточки людей и в лор. Каждое утверждение это text, source, subject (id человека или "chat"), kind, sensitive и messageIds. Пиши все, что похоже на устойчивый факт, мнение, план или шутку, дубли между днями на этом шаге не страшны.

Дни независимы, их можно разбирать параллельно, несколькими потоками или сессиями. Пустой день тоже получает файл: {"episodes": [], "claims": []}.

### 2. Месячный проход

Идет по месяцам, строго по порядку, от самого раннего. Дни месяца это уже готовые файлы из out/days/. На каждом месяце:

1. Прочитай claims всех дней месяца и текущее состояние: out/state/people.json, out/state/lore.json, out/state/aliases.json (если файла еще нет, начни с пустого списка).
2. Добавь в состояние только новое и то, что противоречит записанному. Повторы одной и той же мысли склей в одну строку, слова разных людей не своди в одну правду.
3. То, что перестало быть правдой, не удаляй: поставь в until дату, когда это изменилось. Новую правду добавь отдельной строкой.
4. В карточке человека держи не больше 10-15 действующих строк (без until). Мелочь выбрасывай, самое важное оставляй.
5. Новые прозвища добавь в out/state/aliases.json.
6. Напиши итог месяца в out/months/YYYY-MM.json по schemas/month.json: о чем был месяц, главные события и люди, 3-6 предложений, теги и sensitive.

Форматы состояния:

- out/state/people.json: schemas/people.json. У каждой строки есть since, дата первого упоминания (YYYY-MM-DD), и необязательный until.
- out/state/lore.json: schemas/lore.json. Те же since и until, плюс subject и triggers.
- out/state/aliases.json: schemas/aliases.json.

### 3. Выжимка

Когда все месяцы готовы, напиши out/digest.json по schemas/digest.json: {"digest": "..."}. Это то, что бот держит в голове постоянно, по правилам про выжимку выше. Опирайся на состояние после последнего месяца и на самые свежие дни.

## Если пришлось прерваться

Все хранится в файлах, поэтому можно продолжить в новой сессии:

- Дневной проход: пропускай дни, у которых уже есть файл в out/days/.
- Месячный проход: продолжай с месяца после последнего файла в out/months/. Состояние в out/state/ уже включает все месяцы до него.
- Выжимку пиши, только если нет out/digest.json.

Перед тем как закончить, проверь, что каждый файл разбирается как JSON и подходит под свою схему из schemas/.

## Забытое

${forgets}
`;
}
