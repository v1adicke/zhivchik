export type ExportName = { name: string; username?: string };

type ChatMemberResponse = {
  ok: boolean;
  result?: {
    user: { first_name: string; last_name?: string; username?: string };
  };
  parameters?: { retry_after?: number };
};

const RETRIES = 3;

export const unknownName = (id: number) => `участник ${id}`;

async function getChatMember(
  chatId: string,
  userId: number,
  opts: { token: string; fetch: typeof fetch },
): Promise<ChatMemberResponse | undefined> {
  const url = `https://api.telegram.org/bot${opts.token}/getChatMember?chat_id=${encodeURIComponent(chatId)}&user_id=${userId}`;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    try {
      const response = await opts.fetch(url);
      const body = (await response.json()) as ChatMemberResponse;
      const wait = body.parameters?.retry_after;
      if (response.status === 429 && wait && attempt < RETRIES) {
        await Bun.sleep(wait * 1000);
        continue;
      }
      return body;
    } catch {
      // ошибку сети не разбираем: в ее тексте может быть адрес с токеном
      return undefined;
    }
  }
  return undefined;
}

/**
 * Настоящие имена участников через Bot API. Имена из экспорта Telegram Desktop
 * это имена из контактов выгружавшего, поэтому сюда они не попадают.
 */
export async function resolveExportNames(
  chatId: string,
  ids: number[],
  opts: { token: string; fetch?: typeof fetch },
): Promise<Record<number, ExportName>> {
  const names: Record<number, ExportName> = {};
  for (const id of ids) {
    const body = await getChatMember(chatId, id, {
      token: opts.token,
      fetch: opts.fetch ?? fetch,
    });
    const user = body?.ok ? body.result?.user : undefined;
    names[id] = user
      ? {
          name: [user.first_name, user.last_name].filter(Boolean).join(" "),
          username: user.username,
        }
      : { name: unknownName(id) };
  }
  return names;
}
