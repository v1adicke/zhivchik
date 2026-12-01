import { Menu } from "@grammyjs/menu";
import { CHAT_MODELS, getChatModelLabel } from "../ai/model-registry";
import { getSessionModelId } from "../session";
import type { MyContext } from "../types";

export const settingsMenu = new Menu<MyContext>("settings");

for (const model of CHAT_MODELS) {
  settingsMenu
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

export function settingsMenuLabel(modelId: string): string {
  return `Текущая модель: ${getChatModelLabel(modelId)}`;
}
