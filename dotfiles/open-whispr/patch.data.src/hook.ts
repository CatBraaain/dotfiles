import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  isManagedLinuxOpenWhisprApp,
  linuxDataHome,
  linuxOpenWhisprAppDir,
} from "../app-path.data";
import {
  inspectArchive,
  patchArchive,
  promptHashOf,
  unpatchArchive,
  verifyArchive,
} from "./patch";

export type HookPlatform = "linux" | "win32";
export type PathEnv = Record<string, string | undefined>;
export type HookTarget = { platform: HookPlatform; asarPath: string };
export type HookStatus =
  "applied" | "unchanged" | "prepared" | "skipped" | "error";
export type HookOutcome = {
  target: HookTarget;
  status: HookStatus;
  detail: string;
};

const WINDOWS_APP_DIR_SUFFIX = join("Programs", "OpenWhispr");

export function defaultAsarPath(platform: HookPlatform, env: PathEnv): string {
  if (platform === "win32") {
    return join(
      env.LOCALAPPDATA || homedir(),
      WINDOWS_APP_DIR_SUFFIX,
      "resources",
      "app.asar",
    );
  }
  return join(linuxOpenWhisprAppDir(env), "resources", "app.asar");
}

export function requireManagedDefaultAsar(
  target: HookTarget,
  env: PathEnv,
): void {
  if (
    target.platform === "linux" &&
    target.asarPath === defaultAsarPath("linux", env) &&
    lstatSync(target.asarPath, { throwIfNoEntry: false }) &&
    !isManagedLinuxOpenWhisprApp(linuxOpenWhisprAppDir(env))
  ) {
    throw new Error(
      `not a managed OpenWhispr installation: ${target.asarPath}`,
    );
  }
}

export function backupBaseDir(platform: HookPlatform, env: PathEnv): string {
  if (platform === "win32")
    return join(env.LOCALAPPDATA || homedir(), "openwhispr-patch");
  return join(linuxDataHome(env), "openwhispr-patch");
}

export function backupDirFor(
  platform: HookPlatform,
  env: PathEnv,
  version: string,
  backupKey: string,
): string {
  return join(
    backupBaseDir(platform, env),
    "backups",
    `${version}-${backupKey}`,
  );
}

export function installInPlace(
  sourcePath: string,
  asarPath: string,
  platform: HookPlatform,
): void {
  const tempPath = `${asarPath}.ow-patch.tmp`;
  let copied = false;
  try {
    copyFileSync(sourcePath, tempPath, constants.COPYFILE_EXCL);
    copied = true;
    renameSync(tempPath, asarPath);
  } catch (error) {
    if (copied) rmSync(tempPath);
    const hint =
      platform === "win32"
        ? "quit OpenWhispr, then retry"
        : "check that the user can write to the resources directory, then retry";
    throw new Error(
      `cannot write ${asarPath}: ${(error as Error).message}\n${hint}`,
    );
  }
}

export function runPatchHook(options: {
  platform: HookPlatform;
  env: PathEnv;
  prompt: string;
  targets?: HookTarget[];
}): HookOutcome[] {
  const targets = options.targets ?? [
    {
      platform: options.platform,
      asarPath: defaultAsarPath(options.platform, options.env),
    },
  ];
  return targets.map((target) =>
    patchTarget(target, options.env, options.prompt),
  );
}

function patchTarget(
  target: HookTarget,
  env: PathEnv,
  prompt: string,
): HookOutcome {
  try {
    return patchTargetOrThrow(target, env, prompt);
  } catch (error) {
    return { target, status: "error", detail: (error as Error).message };
  }
}

function patchTargetOrThrow(
  target: HookTarget,
  env: PathEnv,
  prompt: string,
): HookOutcome {
  const { platform, asarPath } = target;
  requireManagedDefaultAsar(target, env);
  let asar: Buffer;
  try {
    asar = readFileSync(asarPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        target,
        status: "skipped",
        detail: `OpenWhispr is not installed: ${asarPath}`,
      };
    }
    throw error;
  }
  const inspection = inspectArchive(asar);
  if (inspection.isPartial) {
    throw new Error(`partially patched archive: ${asarPath}`);
  }
  const desiredPromptHash = promptHashOf(prompt.trim());
  if (inspection.marker?.promptHash === desiredPromptHash) {
    return {
      target,
      status: "unchanged",
      detail: `already patched with prompt ${desiredPromptHash} (version ${inspection.version}): ${asarPath}`,
    };
  }

  const wasPatched = inspection.marker !== undefined;
  const original = wasPatched ? unpatchArchive(asar).restored : asar;
  const { patched, backupKey, promptHash } = patchArchive(original, prompt);
  const mismatches = verifyArchive(patched);
  if (mismatches.length > 0) {
    throw new Error(
      `patched archive failed verification: ${mismatches.slice(0, 5).join(", ")}`,
    );
  }

  const version = inspection.version;
  const dir = backupDirFor(platform, env, version, backupKey);
  mkdirSync(dir, { recursive: true });
  const backupPath = join(dir, "app.asar");
  writeFileSync(backupPath, original);
  const patchedPath = join(dir, "app.asar.patched");
  writeFileSync(patchedPath, patched);

  try {
    installInPlace(patchedPath, asarPath, platform);
  } catch (error) {
    return { target, status: "prepared", detail: (error as Error).message };
  }
  const action = wasPatched ? "re-patched with prompt" : "patched with prompt";
  return {
    target,
    status: "applied",
    detail: `${action} ${promptHash} (version ${version}); backup: ${backupPath}`,
  };
}

export function formatOutcome(outcome: HookOutcome): string {
  const code = outcome.status === "error" ? "APPLY_FAILED" : "OK";
  const detail = outcome.detail.split("\n").join("; ");
  return `status=${outcome.status} code=${code} target=${outcome.target.platform} detail=${detail}`;
}
