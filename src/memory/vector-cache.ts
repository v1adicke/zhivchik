export type CachedVectors = {
  model: string;
  refs: string[];
  vectors: Float32Array[];
};

export const vectorCache = new Map<string, CachedVectors>();

export function invalidateVectorCache(chatId: number | string): void {
  vectorCache.delete(String(chatId));
}

/** data_version меняется, только когда другое соединение записало в базу. */
export const cacheVersion: { value?: number } = {};
