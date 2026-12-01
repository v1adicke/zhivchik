import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  aliasSchema,
  cardLineAddSchema,
  episodeSchema,
  loreAddSchema,
  monthSummarySchema,
} from "../schema";

const itemKind = cardLineAddSchema.shape.kind;
const source = cardLineAddSchema.shape.source;
const subject = loreAddSchema.shape.subject;
const messageIds = cardLineAddSchema.shape.messageIds;
const date = z.string().describe("YYYY-MM-DD");
const until = date
  .optional()
  .describe("дата, когда запись перестала быть правдой");

export const claimSchema = z.object({
  text: z.string().describe("одно утверждение, как в карточке или в лоре"),
  source,
  subject,
  kind: itemKind,
  sensitive: z.boolean(),
  messageIds,
});

export const dayFileSchema = z.object({
  episodes: z.array(episodeSchema),
  claims: z.array(claimSchema),
});

const stateLine = cardLineAddSchema.omit({ personId: true }).extend({
  since: date,
  until,
});

export const peopleStateSchema = z.array(
  z.object({
    personId: z.number(),
    name: z.string(),
    lines: z.array(stateLine),
  }),
);

export const loreStateSchema = z.array(
  loreAddSchema.omit({ episodeIndex: true }).extend({ since: date, until }),
);

export const aliasesStateSchema = z.array(aliasSchema);

export const digestFileSchema = z.object({ digest: z.string() });

export const IMPORT_SCHEMAS = {
  "day.json": dayFileSchema,
  "month.json": monthSummarySchema,
  "people.json": peopleStateSchema,
  "lore.json": loreStateSchema,
  "aliases.json": aliasesStateSchema,
  "digest.json": digestFileSchema,
};

export async function writeJsonSchemas(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const [file, schema] of Object.entries(IMPORT_SCHEMAS)) {
    await Bun.write(
      join(dir, file),
      `${JSON.stringify(z.toJSONSchema(schema), null, 2)}\n`,
    );
  }
}
