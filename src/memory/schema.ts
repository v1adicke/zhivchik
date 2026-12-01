import { z } from "zod";

const messageIds = z
  .array(z.number())
  .describe("id сообщений из транскрипта, откуда это известно");
const source = z
  .union([z.number(), z.literal("observation")])
  .describe(
    "кто это сказал: id человека или observation, если видно по разговору",
  );
const kind = z.enum(["fact", "opinion", "joke", "plan"]);

export const episodeSchema = z.object({
  text: z.string().describe("короткий рассказ: кто что сделал и чем кончилось"),
  tags: z.array(z.string()),
  participants: z.array(z.number()).describe("id участников"),
  quotes: z
    .array(z.object({ messageId: z.number(), text: z.string() }))
    .describe("2-3 дословные реплики"),
  firstMessageId: z.number(),
  lastMessageId: z.number(),
  importance: z.literal([1, 2, 3, 4, 5]),
  sensitive: z.boolean(),
});

export const cardLineAddSchema = z.object({
  personId: z.number().describe("о ком строка"),
  text: z.string(),
  source,
  kind,
  sensitive: z.boolean(),
  messageIds,
});

export const loreAddSchema = cardLineAddSchema.omit({ personId: true }).extend({
  subject: z
    .union([z.number(), z.literal("chat")])
    .describe("о ком: id человека или chat"),
  triggers: z.array(z.string()),
  episodeIndex: z
    .number()
    .optional()
    .describe("номер эпизода-источника в episodes этого ответа, с нуля"),
});

export const closeSchema = z.object({
  id: z.number(),
  reason: z.string().describe("что изменилось, коротко"),
});

export const aliasSchema = z.object({
  personId: z.number(),
  alias: z.string(),
});

export const monthSummarySchema = z.object({
  month: z.string().describe("YYYY-MM"),
  text: z.string(),
  tags: z.array(z.string()),
  sensitive: z.boolean().describe("true, если без чувствительного итога нет"),
});

export const forgottenSchema = z.object({
  noteId: z.number().describe("id заметки «забыть»"),
  cardLineIds: z.array(z.number()),
  loreIds: z.array(z.number()),
  episodeIds: z.array(z.number()),
  summary: z.string().describe("суть забытого в одной короткой фразе"),
});

export const sleepResultSchema = z.object({
  episodes: z.array(episodeSchema),
  cardLines: z.object({
    add: z.array(cardLineAddSchema),
    close: z.array(closeSchema),
  }),
  lore: z.object({
    add: z.array(loreAddSchema),
    close: z.array(closeSchema),
  }),
  aliases: z.array(aliasSchema),
  monthSummary: monthSummarySchema.optional(),
  notesDone: z.array(z.number()),
  forgotten: z.array(forgottenSchema),
  digest: z.string(),
});

export const refreshResultSchema = z.object({
  cardLines: z.object({
    add: z.array(cardLineAddSchema),
    close: z.array(closeSchema),
  }),
  aliases: z.array(aliasSchema),
});

export type SleepResult = z.infer<typeof sleepResultSchema>;
export type RefreshResult = z.infer<typeof refreshResultSchema>;
