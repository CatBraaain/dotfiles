import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { readRegular } from "./scenario-schema.ts";

type Entry = { relative: string; bytes?: Buffer; mode?: number };

export function captureTree(root: string, exclude: string[] = []): Entry[] {
  const entries: Entry[] = [];
  function visit(relative: string) {
    const path = join(root, relative);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      entries.push({ relative });
      for (const name of readdirSync(path).sort()) {
        if (!exclude.includes(name)) visit(join(relative, name));
      }
    } else {
      entries.push({ relative, bytes: readRegular(path), mode: stat.mode & 0o777 });
    }
  }
  visit("");
  return entries;
}

export function restoreTree(entries: Entry[], root: string) {
  for (const { relative, bytes, mode } of entries) {
    const path = join(root, relative);
    if (bytes) writeFileSync(path, bytes, { mode });
    else mkdirSync(path, { recursive: true });
  }
}

export function captureFixture(name: string | undefined) {
  const path = name === undefined ? null : join(import.meta.dir, "..", "assets", "envs", name);
  const entries = path === null ? [] : captureTree(path);
  const setup = entries.find(({ relative }) => relative === "setup.ts");
  assert(!setup || setup.bytes, "setup.ts must be a regular file");
  assert(
    !entries.some(({ relative }) => relative === "AGENTS.md" || relative === ".git"),
    "Use a clean fixture without target instructions or repository state",
  );
  return { path, entries, setup };
}

export function makeRunDirectory(prefix: string) {
  const work = process.platform === "win32" ? "pi-work" : "work";
  const parent = resolve(tmpdir(), work, basename(process.cwd()) || "skill-eval");
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, prefix));
}

export function restoreFixture(fixture: ReturnType<typeof captureFixture>, cwd: string) {
  restoreTree(
    fixture.entries.filter((entry) => entry !== fixture.setup),
    cwd,
  );
}

export function saveFixtureSetup(fixture: ReturnType<typeof captureFixture>, root: string) {
  if (!fixture.setup?.bytes) return;
  const path = join(root, "setup.ts");
  writeFileSync(path, fixture.setup.bytes);
  return path;
}

export function trialEnvironment(run: string, ticketHome: string) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(?:PI_|GIT_|BASH_FUNC_|BASH_ENV$|ENV$|EVAL_APPROVED_PLAN$)/i.test(key),
    ),
  );
  return {
    ...inherited,
    TICKET_HOME: ticketHome,
    GIT_CONFIG_GLOBAL: join(run, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

export function runFixtureSetup(path: string | undefined, cwd: string, env: NodeJS.ProcessEnv) {
  if (!path) return;
  execFileSync(process.execPath, ["--no-env-file", path], {
    cwd,
    env,
    stdio: ["ignore", 2, 2],
  });
}
