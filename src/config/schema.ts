import { z } from "zod";

z.config(z.locales.ru());

const reasoning = z.enum(["none", "low", "medium", "high"]);

const serviceModel = z
  .object({
    provider: z.string().min(1).default("openrouter"),
    model: z.string().min(1),
    provider_order: z.array(z.string().min(1)).optional(),
    reasoning: reasoning.optional(),
  })
  .strict();

const model = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    provider: z.string().min(1),
    model: z.string().min(1),
    vision: z.boolean().default(false),
    tools: z.boolean().default(true),
    provider_order: z.array(z.string().min(1)).optional(),
    reasoning: reasoning.optional(),
  })
  .strict();

export const botFileSchema = z
  .object({
    name: z.string().trim().min(1).optional(),
    aliases: z.array(z.string().trim().min(1)).optional(),
    description: z.string().min(1).optional(),
    admins: z.array(z.number().int().positive()).optional(),
    start_message: z.string().min(1).optional(),
    timezone_offset_hours: z
      .number()
      .min(-12)
      .max(14)
      .multipleOf(0.25)
      .optional(),
    refusal_phrases: z.array(z.string().min(1)).optional(),
    core_rules: z.enum(["default", "none", "file"]).optional(),
    features: z
      .object({
        images: z.boolean().optional(),
        voice: z.boolean().optional(),
        unprompted_stickers: z.boolean().optional(),
        media_ingest: z.boolean().optional(),
        web_search: z.boolean().optional(),
      })
      .strict()
      .optional(),
    providers: z
      .record(
        z.string(),
        z.discriminatedUnion("type", [
          z
            .object({
              type: z.literal("openai-compatible"),
              base_url: z.url(),
              api_key_env: z.string().min(1),
            })
            .strict(),
          z
            .object({
              type: z.literal("anthropic"),
              base_url: z.url().optional(),
              api_key_env: z.string().min(1),
            })
            .strict(),
        ]),
      )
      .optional(),
    memory: z
      .object({
        sleep_hour: z.number().int().min(0).max(23).optional(),
      })
      .strict()
      .optional(),
    models: z.array(model).min(1).optional(),
    default_model: z.string().min(1).optional(),
    service_models: z
      .object({
        classifier: serviceModel.optional(),
        sticker_picker: serviceModel.optional(),
        vision: serviceModel.optional(),
        media_vision: serviceModel.optional(),
        memory: serviceModel.optional(),
        embedding: z
          .object({
            provider: z.string().min(1).default("openrouter"),
            model: z.string().min(1),
          })
          .strict()
          .optional(),
        image: z
          .object({
            provider: z.string().min(1).optional(),
            model: z.string().min(1),
            quality: z.enum(["low", "medium", "high", "auto"]).optional(),
          })
          .strict()
          .optional(),
        tts: z
          .object({
            model: z.string().min(1).optional(),
            voice: z.string().min(1).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((file, ctx) => {
    if (file.providers && "openrouter" in file.providers) {
      ctx.addIssue({
        code: "custom",
        path: ["providers", "openrouter"],
        message: "openrouter встроен, объявлять его не нужно",
      });
    }
  });

export type BotFile = z.infer<typeof botFileSchema>;

export const stickersFileSchema = z.array(
  z
    .object({
      id: z.string().min(1),
      fileId: z.string().min(1),
      fileUniqueId: z.string().min(1).optional(),
      emoji: z.string().optional(),
      kind: z.enum(["static", "animated", "video"]),
      description: z.string().min(1),
      status: z.literal("ready").default("ready"),
      source: z.literal("seed").default("seed"),
    })
    .strict(),
);
