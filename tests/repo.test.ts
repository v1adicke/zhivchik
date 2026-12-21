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

type Step = { uses?: string; run?: string; with?: Record<string, unknown> };
type Workflow = {
  on: unknown;
  permissions?: Record<string, string>;
  jobs: Record<
    string,
    { needs?: string | string[]; uses?: string; steps?: Step[] }
  >;
};

const workflow = async (name: string) =>
  Bun.YAML.parse(await read(`.github/workflows/${name}`)) as Workflow;
const steps = (w: Workflow) =>
  Object.values(w.jobs).flatMap((job) => job.steps ?? []);

test("ci runs every check on the pinned bun", async () => {
  const ci = await workflow("ci.yml");
  const commands = steps(ci)
    .map((step) => step.run ?? "")
    .join("\n");
  for (const command of [
    "bun install --frozen-lockfile",
    "bun run typecheck",
    "bun run lint",
    "bun run format:check",
    "bun run test",
  ]) {
    expect(commands).toContain(command);
  }
  const setup = steps(ci).find((step) =>
    step.uses?.startsWith("oven-sh/setup-bun"),
  );
  expect(setup?.with?.["bun-version"]).toBe("1.4.4");
});

test("release builds the image only after checks, on version tags", async () => {
  const release = await workflow("release.yml");
  expect(JSON.stringify(release.on)).toContain("v*");
  expect(release.permissions?.packages).toBe("write");
  const image = Object.values(release.jobs).find((job) =>
    (job.steps ?? []).some((step) =>
      step.uses?.startsWith("docker/build-push-action"),
    ),
  );
  expect(image?.needs).toBeDefined();
  expect(JSON.stringify(image)).toContain("ghcr.io");
});

test("release reuses the ci checks", async () => {
  const release = await workflow("release.yml");
  expect(release.jobs.checks?.uses).toBe("./.github/workflows/ci.yml");
});

test("readme covers env vars and commands and stays short", async () => {
  const readme = await read("README.md");
  const vars = (await read(".env.example"))
    .split("\n")
    .map((line) => line.split("=")[0]!)
    .filter(
      (name) =>
        /^[A-Z_]+$/.test(name) &&
        !name.startsWith("OTEL") &&
        !name.startsWith("AI_TELEMETRY"),
    );
  for (const name of vars) {
    expect(readme).toContain(name);
  }
  for (const command of ["/setup", "/settings", "/myid", "/allow"]) {
    expect(readme).toContain(command);
  }
  expect(readme.split("\n").length).toBeLessThanOrEqual(100);
  expect((await read("DEPLOY.md")).split("\n").length).toBeLessThanOrEqual(120);
});

test("deploy commands work without docker and back up root-owned files", async () => {
  const deploy = await read("DEPLOY.md");
  expect(deploy).toContain("bun install --production --ignore-scripts");
  expect(deploy).toContain("sudo tar");
});

test("only the root config and data folders are ignored", () => {
  const ignored = (path: string) =>
    Bun.spawnSync(["git", "check-ignore", "--no-index", "-q", path])
      .exitCode === 0;
  expect(ignored("config/bot.yaml")).toBe(true);
  expect(ignored("data/settings.json")).toBe(true);
  expect(ignored("src/config/new.ts")).toBe(false);
  expect(ignored("src/data/new.ts")).toBe(false);
});

test("release builds the image for amd64 and arm64", async () => {
  const release = await workflow("release.yml");
  const build = steps(release).find((step) =>
    step.uses?.startsWith("docker/build-push-action"),
  );
  expect(String(build?.with?.platforms)).toContain("linux/amd64");
  expect(String(build?.with?.platforms)).toContain("linux/arm64");
  expect(
    steps(release).some((step) =>
      step.uses?.startsWith("docker/setup-qemu-action"),
    ),
  ).toBe(true);
});

test("the project has a license and a changelog", async () => {
  expect(await read("LICENSE")).toContain("MIT License");
  expect(await read("CHANGELOG.md")).toContain("## 1.0.0");
});

test("the config guide describes plugins", async () => {
  const guide = await read("CONFIG.md");
  for (const word of [
    "config/plugins",
    "voice",
    "remember",
    "onStop",
    "onReply",
  ]) {
    expect(guide).toContain(word);
  }
});

test("the config guide describes the memory commands", async () => {
  const guide = await read("CONFIG.md");
  for (const command of ["memory:import", "memory:eval"]) {
    expect(guide).toContain(command);
  }
});

test("the changelog starts with the latest release", async () => {
  const log = await read("CHANGELOG.md");
  expect(log.match(/^## .*/m)?.[0]).toBe("## 1.5.2");
});

type Def = {
  type: string;
  shape?: Record<string, { _zod: { def: Def } }>;
  innerType?: { _zod: { def: Def } };
  element?: { _zod: { def: Def } };
  valueType?: { _zod: { def: Def } };
};

function schemaKeys(def: Def): string[] {
  if (def.shape) {
    return Object.entries(def.shape).flatMap(([key, value]) => [
      key,
      ...schemaKeys(value._zod.def),
    ]);
  }
  const inner = def.innerType ?? def.element ?? def.valueType;
  return inner ? schemaKeys(inner._zod.def) : [];
}

test("the config guide covers every bot.yaml field", async () => {
  const { botFileSchema } = await import("../src/config/schema");
  const guide = await read("CONFIG.md");
  const keys = new Set(
    schemaKeys((botFileSchema as unknown as { _zod: { def: Def } })._zod.def),
  );
  const missing = [...keys].filter((key) => !guide.includes(`\`${key}\``));
  expect(missing).toEqual([]);
});

test("every env var the code reads is documented", async () => {
  const docs = (
    await Promise.all(
      ["README.md", "DEPLOY.md", "CONFIG.md", "CONTRIBUTING.md"].map(read),
    )
  ).join("\n");
  const glob = new Bun.Glob("src/**/*.ts");
  const vars = new Set<string>();
  for await (const file of glob.scan(".")) {
    for (const match of (await read(file)).matchAll(
      /process\.env\.([A-Z_]+)/g,
    )) {
      vars.add(match[1]!);
    }
  }
  expect([...vars].filter((name) => !docs.includes(name))).toEqual([]);
});

test("contributing explains checks, commits and releases", async () => {
  const guide = await read("CONTRIBUTING.md");
  for (const text of [
    "bun install",
    "bun run typecheck",
    "bun run lint",
    "bun run format:check",
    "bun test",
    "Conventional Commits",
    "git tag v",
    "CHANGELOG.md",
  ]) {
    expect(guide).toContain(text);
  }
});

test("readme links the config and contributing guides", async () => {
  const readme = await read("README.md");
  expect(readme).toContain("(CONFIG.md)");
  expect(readme).toContain("(CONTRIBUTING.md)");
});
