import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ApplyHookLog } from "./apply-log.ts";
import { compareCodeUnits } from "./compare.ts";
import {
  ensureHookDirectory,
  forwardHookOutput,
  hookCommand,
  removeEmptyHookDirectories,
  removeHookSnapshot,
  writeHookSnapshot,
} from "./hook-runner.ts";
import { hookPlatform, isBuildHookName, isPostHookName } from "./path-mapping.ts";

type Hook = { name: string; contents: string };

type HookFolder = {
  relativePath: string;
  hooks: Hook[];
  postHooks: Hook[];
  children: HookFolder[];
};

export type HookEvent = (
  path: string,
  status: "start" | "success" | "failure",
  elapsedSeconds: number,
) => void;

export async function collectHooks(distDir: string, platform: string): Promise<HookFolder> {
  async function walk(directory: string, relativePath: string): Promise<HookFolder | undefined> {
    const entries = (await readdir(directory, { withFileTypes: true })).sort((left, right) =>
      compareCodeUnits(left.name, right.name),
    );
    const hooks: Hook[] = [];
    const postHooks: Hook[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !isBuildHookName(entry.name)) continue;
      // OS-modified hooks (spec: SPEC.md §フックシステム) only run when the
      // build platform matches the modifier; other platforms treat them as
      // absent.
      const hookPlatformName = hookPlatform(entry.name);
      if (hookPlatformName !== undefined && hookPlatformName !== platform) continue;
      const entryPath = join(directory, entry.name);
      const hook: Hook = { name: entry.name, contents: await readFile(entryPath, "utf8") };
      if (isPostHookName(entry.name)) postHooks.push(hook);
      else hooks.push(hook);
    }
    const children: HookFolder[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === "node_modules") continue;
      const childPath = relativePath === "" ? entry.name : `${relativePath}/${entry.name}`;
      const child = await walk(join(directory, entry.name), childPath);
      if (child) children.push(child);
    }
    const hasAnyHook = hooks.length > 0 || postHooks.length > 0 || children.length > 0;
    return hasAnyHook ? { relativePath, hooks, postHooks, children } : undefined;
  }
  const root = await walk(distDir, "");
  return root ?? { relativePath: "", hooks: [], postHooks: [], children: [] };
}

type HookRunContext = {
  distDir: string;
  homeRoot: string;
  failures: Error[];
  onHookEvent?: HookEvent;
  hookLog?: ApplyHookLog;
};

export async function runHooks(
  root: HookFolder,
  distDir: string,
  homeRoot: string,
  onHookEvent?: HookEvent,
  hookLog?: ApplyHookLog,
): Promise<void> {
  hookLog?.begin(collectHookPaths(root));
  const context: HookRunContext = { distDir, homeRoot, failures: [], onHookEvent, hookLog };
  await runFolder(root, context);
  if (context.failures.length > 0) {
    throw new Error(context.failures.map((failure) => failure.message).join("\n"));
  }
}

function collectHookPaths(folder: HookFolder): string[] {
  return [
    ...folder.hooks.map((hook) => hookDistRelativePath(folder, hook)),
    ...folder.children.flatMap(collectHookPaths),
    ...folder.postHooks.map((hook) => hookDistRelativePath(folder, hook)),
  ];
}

function hookDistRelativePath(folder: HookFolder, hook: Hook): string {
  return folder.relativePath === "" ? hook.name : `${folder.relativePath}/${hook.name}`;
}

async function runFolder(folder: HookFolder, context: HookRunContext): Promise<void> {
  const folderDistDir =
    folder.relativePath === ""
      ? context.distDir
      : join(context.distDir, ...folder.relativePath.split("/"));
  await runSerially(folder.hooks);
  await Promise.all(folder.children.map((child) => runFolder(child, context)));
  await runSerially(folder.postHooks);

  async function runSerially(hooks: Hook[]): Promise<void> {
    for (const hook of hooks) {
      const hasFailure = context.failures.length > 0;
      const folderExists = existsSync(folderDistDir);
      if (hasFailure || !folderExists) return;
      const relativePath = hookDistRelativePath(folder, hook);
      try {
        await runHook(hook, relativePath, folderDistDir, context);
      } catch (error) {
        const reason = toError(error).message;
        context.failures.push(
          new Error(`local build hook report failed: ${relativePath} (${reason})`),
        );
      }
    }
  }
}

async function runHook(
  hook: Hook,
  relativePath: string,
  hookDistDir: string,
  context: HookRunContext,
): Promise<void> {
  const { distDir, homeRoot, onHookEvent, hookLog } = context;
  const started = performance.now();
  onHookEvent?.(relativePath, "start", 0);
  let createdDirectories: string[] = [];
  let snapshotPath: string | undefined;
  let failure: Error | undefined;
  try {
    createdDirectories = await ensureHookDirectory(hookDistDir, distDir);
    if (!relativePath.endsWith(".ts"))
      throw new Error(`build hook has unsupported extension: ${relativePath}`);

    snapshotPath = await writeHookSnapshot(hookDistDir, hook.name, hook.contents);
    await runChildProcess(
      hookCommand(resolve(snapshotPath)),
      hookDistDir,
      {
        ...process.env,
        DOTFILES_DIST_DIR: resolve(distDir),
        DOTFILES_HOME_ROOT: resolve(homeRoot),
        DOTFILES_MANAGER_SRC: import.meta.dir,
      },
      relativePath,
      hookLog,
    );
  } catch (error) {
    failure = describeHookFailure(relativePath, toError(error));
    context.failures.push(failure);
  }
  try {
    if (snapshotPath !== undefined) await removeHookSnapshot(snapshotPath, distDir);
    await removeEmptyHookDirectories(createdDirectories);
  } catch (error) {
    const cleanupFailure = describeHookFailure(relativePath, toError(error));
    context.failures.push(cleanupFailure);
    failure ??= cleanupFailure;
  }
  await report(failure === undefined);

  async function report(succeeded: boolean): Promise<void> {
    const seconds = (performance.now() - started) / 1000;
    onHookEvent?.(relativePath, succeeded ? "success" : "failure", seconds);
    await hookLog?.finish(relativePath, succeeded, seconds.toFixed(2));
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function describeHookFailure(relativePath: string, error: Error): Error {
  const keepsPath =
    error.message.startsWith(`local build hook failed: ${relativePath} (`) ||
    error.message === `build hook has unsupported extension: ${relativePath}`;
  return keepsPath
    ? error
    : new Error(`local build hook failed: ${relativePath} (${error.message})`);
}

async function runChildProcess(
  command: string[],
  cwd: string,
  env: Record<string, string | undefined>,
  relativePath: string,
  hookLog?: ApplyHookLog,
): Promise<void> {
  const proc = Bun.spawn(command, {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await forwardHookOutput(proc, relativePath, hookLog);
  if (exitCode !== 0) {
    const reason = proc.signalCode ? `signal ${proc.signalCode}` : `exit code ${exitCode}`;
    throw new Error(`local build hook failed: ${relativePath} (${reason})`);
  }
}
