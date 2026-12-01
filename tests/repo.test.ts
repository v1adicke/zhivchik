import { expect, test } from "bun:test";

const read = (path: string) => Bun.file(path).text();

test("dockerfile pins bun and installs from the lockfile", async () => {
  const text = await read("Dockerfile");
  expect(text).toContain("FROM oven/bun:1.4.4");
  expect(text).toContain("bun install --frozen-lockfile --production");
  expect(text).not.toContain("COPY . .");
});

test("secrets, data and config stay out of the image", async () => {
  const lines = (await read(".dockerignore")).split("\n");
  for (const entry of [".env", "data", "config", ".git"]) {
    expect(lines).toContain(entry);
  }
});

test("compose takes secrets from .env and mounts config read-only", async () => {
  const compose = Bun.YAML.parse(await read("docker-compose.yml")) as {
    services: Record<
      string,
      { env_file: string | string[]; volumes: string[] }
    >;
  };
  const service = Object.values(compose.services)[0]!;
  expect([service.env_file].flat()).toContain(".env");
  expect(service.volumes).toEqual(
    expect.arrayContaining(["./config:/app/config:ro", "./data:/app/data"]),
  );
});
