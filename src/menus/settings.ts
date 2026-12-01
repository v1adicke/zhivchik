import { Menu } from "@grammyjs/menu";
import { getChatModelLabel, getChatModels } from "../ai/model-registry";
import { getSessionModelId } from "../session";
import type { MyContext } from "../types";

// модели берутся из конфига, а он загружается уже после импорта модулей
export const settingsMenu: Menu<MyContext> = new Menu<MyContext>(
  "settings",
).dynamic((_ctx, range) => {
  for (const model of getChatModels()) {
    range
      .text(
        (ctx) =>
          `${getSessionModelId(ctx.session) === model.id ? "[x]" : "[ ]"} ${
            model.label
          }`,
        async (ctx) => {
          if (getSessionModelId(ctx.session) === model.id) {
            ctx.menu.update();
            return;
          }

          ctx.session.modelId = model.id;
          await ctx.editMessageText(`Текущая модель: ${model.label}`, {
            reply_markup: settingsMenu,
          });
        },
      )
      .row();
  }
});

export function settingsMenuLabel(modelId: string): string {
  return `Текущая модель: ${getChatModelLabel(modelId)}`;
}
