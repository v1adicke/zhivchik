import { randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const queues = new Map<string, Promise<unknown>>();

// пишем во временный файл и подменяем rename'ом: упавший посреди записи
// процесс оставит старый файл целым, а не обрезанный JSON
export function writeJsonFile(
  path: string,
  value: unknown,
  options: { mode?: number } = {},
): Promise<void> {
  const data = JSON.stringify(value, null, 2);
  const tmpPath = `${path}.${randomUUID()}.tmp`;

  const next = (queues.get(path) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      await mkdir(dirname(path), { recursive: true });
      // rename подложит новый файл, поэтому права берём у старого
      const mode = await stat(path).then(
        (info) => info.mode & 0o777,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") {
            return options.mode;
          }
          throw error;
        },
      );
      try {
        await writeFile(tmpPath, data, { encoding: "utf8", mode });
        // umask режет права при создании, chmod возвращает их точно
        if (mode !== undefined) {
          await chmod(tmpPath, mode);
        }
        await rename(tmpPath, path);
      } catch (error) {
        await rm(tmpPath, { force: true });
        throw error;
      }
    });

  queues.set(path, next);
  return next;
}
