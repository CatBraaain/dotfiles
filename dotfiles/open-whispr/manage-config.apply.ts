#!/usr/bin/env bun
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { isManagedLinuxOpenWhisprApp, linuxOpenWhisprAppDir } from "./app-path.data";

declare const EMBEDDED_MANAGED_KEYS_YAML: string | null | undefined;

export const MANAGED_KEYS_FILE = "managed-keys.data.yaml";

export type ManagedStorageTarget = { key: string; value: string };

export type HookErrorCode = "INVALID_INPUT" | "LOCKED" | "APPLY_FAILED";

const exitCodeByError: Record<HookErrorCode, number> = {
  INVALID_INPUT: 2,
  LOCKED: 3,
  APPLY_FAILED: 5,
};

const harnessExitLocked = 23;
const harnessExitInvalidArguments = 90;

export class HookError extends Error {
  constructor(
    readonly code: HookErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export type PlatformName = "linux" | "win32";
export type PathEnv = Record<string, string | undefined>;

const linuxProfileSuffix = join(".config", "open-whispr");
const windowsAppDirSuffix = join("Programs", "OpenWhispr");
const windowsProfileSuffix = "open-whispr";
const expectedAsarPackageName = "open-whispr";
const linuxAppBinaryName = "open-whispr-app";
const windowsAppBinaryName = "OpenWhispr.exe";
const defaultHarnessTimeoutMs = 90_000;
const defaultHookLockWaitMs = 20_000;
const hookLockStaleMs = 30 * 60_000;
const bridgeFileSuffix = join(".openwhispr", "cli-bridge.json");
const bridgeHealthTimeoutMs = 3_000;
const bridgeRequestTimeoutMs = 30_000;
const profileInUseDetail =
  "The OpenWhispr profile is in use, so settings were not applied. Quit OpenWhispr and run apply again.";
const storageDeferredWarning =
  "Storage keys were not checked or applied because OpenWhispr is running. Quit OpenWhispr and run apply again.";

export type ResolvedPaths = {
  platform: PlatformName;
  managedKeysDir: string;
  profileDir: string;
  bridgeFilePath: string | null;
  appDir: string;
  appBinaryName: string;
  timeouts: { harnessMs: number; lockWaitMs: number };
  isE2E: boolean;
};

function resolveManagedKeysDir(env: PathEnv, isE2E: boolean): string {
  if (!isE2E) return import.meta.dir;
  const dir = env.OPENWHISPR_E2E_MANAGED_KEYS ?? "";
  if (!isAbsolute(dir) || !isAbsoluteTmpPath(dir))
    throw new HookError(
      "INVALID_INPUT",
      "e2e managed keys dir must be an absolute path under tmpdir",
    );
  return dir;
}

function resolveBridgeFilePath(env: PathEnv, isE2E: boolean): string | null {
  if (!isE2E) return join(homedir(), bridgeFileSuffix);
  const bridgeFile = env.OPENWHISPR_E2E_BRIDGE_FILE;
  if (bridgeFile === undefined) return null;
  if (!isAbsolute(bridgeFile) || !isAbsoluteTmpPath(bridgeFile))
    throw new HookError("INVALID_INPUT", "e2e bridge file must be an absolute path under tmpdir");
  return bridgeFile;
}

function isAbsoluteTmpPath(path: string): boolean {
  const tempRoot = tmpdir();
  return path === tempRoot || path.startsWith(tempRoot + "/") || path.startsWith(tempRoot + "\\");
}

function linuxPaths(platform: PlatformName, env: PathEnv, isE2E: boolean): ResolvedPaths {
  const timeouts = {
    harnessMs: defaultHarnessTimeoutMs,
    lockWaitMs: defaultHookLockWaitMs,
  };
  const homeDir = env.HOME ?? "";
  const productionProfileDir = homeDir ? join(homeDir, linuxProfileSuffix) : null;
  const managedKeysDir = resolveManagedKeysDir(env, isE2E);
  const bridgeFilePath = resolveBridgeFilePath(env, isE2E);
  if (!isE2E) {
    if (!homeDir) throw new HookError("INVALID_INPUT", "HOME is not set");
    return {
      platform,
      managedKeysDir,
      profileDir: productionProfileDir!,
      bridgeFilePath,
      appDir: linuxOpenWhisprAppDir(env),
      appBinaryName: linuxAppBinaryName,
      timeouts,
      isE2E,
    };
  }
  if (!env.OPENWHISPR_E2E_PROFILE && !productionProfileDir)
    throw new HookError("INVALID_INPUT", "HOME is not set");
  const e2eProfile = env.OPENWHISPR_E2E_PROFILE ?? productionProfileDir!;
  const e2eAppDir = env.OPENWHISPR_E2E_APP_DIR ?? linuxOpenWhisprAppDir(env);
  if (!isAbsolute(e2eProfile) || !isAbsoluteTmpPath(e2eProfile))
    throw new HookError("INVALID_INPUT", "e2e profile must be an absolute path under tmpdir");
  return {
    platform,
    managedKeysDir,
    profileDir: e2eProfile,
    bridgeFilePath,
    appDir: e2eAppDir,
    appBinaryName: linuxAppBinaryName,
    timeouts,
    isE2E,
  };
}

function windowsPaths(platform: PlatformName, env: PathEnv, isE2E: boolean): ResolvedPaths {
  const appData = env.APPDATA ?? "";
  if (!appData) throw new HookError("INVALID_INPUT", "APPDATA is not set");
  const localAppData = env.LOCALAPPDATA ?? "";
  if (!localAppData) throw new HookError("INVALID_INPUT", "LOCALAPPDATA is not set");
  const timeouts = {
    harnessMs: defaultHarnessTimeoutMs,
    lockWaitMs: defaultHookLockWaitMs,
  };
  const productionProfileDir = join(appData, windowsProfileSuffix);
  const productionAppDir = join(localAppData, windowsAppDirSuffix);
  const managedKeysDir = resolveManagedKeysDir(env, isE2E);
  const bridgeFilePath = resolveBridgeFilePath(env, isE2E);
  if (!isE2E)
    return {
      platform,
      managedKeysDir,
      profileDir: productionProfileDir,
      bridgeFilePath,
      appDir: productionAppDir,
      appBinaryName: windowsAppBinaryName,
      timeouts,
      isE2E,
    };
  const e2eProfile = env.OPENWHISPR_E2E_PROFILE ?? productionProfileDir;
  const e2eAppDir = env.OPENWHISPR_E2E_APP_DIR ?? productionAppDir;
  if (!isAbsolute(e2eProfile) || !isAbsoluteTmpPath(e2eProfile))
    throw new HookError("INVALID_INPUT", "e2e profile must be an absolute path under tmpdir");
  return {
    platform,
    managedKeysDir,
    profileDir: e2eProfile,
    bridgeFilePath,
    appDir: e2eAppDir,
    appBinaryName: windowsAppBinaryName,
    timeouts,
    isE2E,
  };
}

export function resolvePaths(platform: string, env: PathEnv): ResolvedPaths {
  if (platform === "linux") return linuxPaths("linux", env, env.OPENWHISPR_E2E === "1");
  if (platform === "win32") return windowsPaths("win32", env, env.OPENWHISPR_E2E === "1");
  throw new HookError("INVALID_INPUT", `unsupported platform: ${platform}`);
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function validateManagedKeys(raw: unknown): ManagedStorageTarget[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new HookError("INVALID_INPUT", "managed keys file must be a mapping with a keys array");
  const keys = (raw as { keys?: unknown }).keys;
  if (!Array.isArray(keys) || keys.length === 0)
    throw new HookError("INVALID_INPUT", "managed keys file must list a non-empty keys array");
  const declared = new Set<string>();
  const targets: ManagedStorageTarget[] = [];
  for (const entry of keys) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry))
      throw new HookError("INVALID_INPUT", "managed keys entries must be mappings");
    const { key, value } = entry as { key?: unknown; value?: unknown };
    if (typeof key !== "string" || key === "")
      throw new HookError("INVALID_INPUT", "managed key must be a non-empty string");
    if (declared.has(key))
      throw new HookError("INVALID_INPUT", `managed key is duplicated: ${key}`);
    declared.add(key);
    if (typeof value !== "string")
      throw new HookError("INVALID_INPUT", `managed key must declare a string value: ${key}`);
    if (value.includes("\0"))
      throw new HookError("INVALID_INPUT", `managed key value contains NUL: ${key}`);
    if (value.trim() === "")
      throw new HookError("INVALID_INPUT", `managed key value is blank: ${key}`);
    targets.push({ key, value });
  }
  return targets;
}

export function validateDictionary(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw))
    throw new HookError("INVALID_INPUT", "dictionary must be a string array");
  const words = new Map<string, string>();
  for (const word of raw) {
    if (typeof word !== "string" || word.includes("\0"))
      throw new HookError("INVALID_INPUT", "dictionary words must be strings without NUL");
    const trimmed = word.trim();
    const key = trimmed.toLowerCase();
    if (trimmed && !words.has(key)) words.set(key, trimmed);
  }
  return [...words.values()];
}

export type SnippetDeclaration = { trigger: string; replacement: string };

export function validateSnippets(raw: unknown): SnippetDeclaration[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw))
    throw new HookError(
      "INVALID_INPUT",
      "snippets must be an array of trigger and replacement pairs",
    );
  const snippets = new Map<string, SnippetDeclaration>();
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry))
      throw new HookError("INVALID_INPUT", "snippet entries must be mappings");
    const { trigger, replacement } = entry as { trigger?: unknown; replacement?: unknown };
    if (typeof trigger !== "string" || typeof replacement !== "string")
      throw new HookError("INVALID_INPUT", "snippet must declare a string trigger and replacement");
    if (trigger.includes("\0") || replacement.includes("\0"))
      throw new HookError("INVALID_INPUT", "snippet trigger and replacement must not contain NUL");
    const trimmedTrigger = trigger.trim();
    const trimmedReplacement = replacement.trim();
    if (trimmedTrigger === "" || trimmedReplacement === "") continue;
    const key = trimmedTrigger.toLowerCase();
    if (!snippets.has(key))
      snippets.set(key, { trigger: trimmedTrigger, replacement: trimmedReplacement });
  }
  return [...snippets.values()];
}

export type ManagedConfig = {
  keys: ManagedStorageTarget[];
  dictionary?: string[];
  snippets?: SnippetDeclaration[];
};

export function loadManagedConfig(baseDir: string): ManagedConfig {
  const declarationPath = join(baseDir, MANAGED_KEYS_FILE);
  let text: string;
  try {
    text = readFileSync(declarationPath, "utf8");
  } catch {
    throw new HookError("INVALID_INPUT", `managed keys file is missing: ${declarationPath}`);
  }
  return parseManagedConfig(text, declarationPath);
}

function parseManagedConfig(text: string, declarationPath: string): ManagedConfig {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    if (error instanceof HookError) throw error;
    throw new HookError("INVALID_INPUT", `managed keys file is not valid YAML: ${declarationPath}`);
  }
  const keys = validateManagedKeys(raw);
  const declaration = raw as { dictionary?: unknown; snippets?: unknown };
  const dictionary =
    declaration.dictionary === undefined ? undefined : validateDictionary(declaration.dictionary);
  const snippets =
    declaration.snippets === undefined ? undefined : validateSnippets(declaration.snippets);
  return { keys, dictionary, snippets };
}

export function loadManagedKeys(baseDir: string): ManagedStorageTarget[] {
  return loadManagedConfig(baseDir).keys;
}

export function managedKeysSha256(
  targets: ManagedStorageTarget[],
  dictionary?: string[],
  snippets?: SnippetDeclaration[],
): string {
  const storage = targets.map((target) => `${target.key}\0${target.value}`).join("\0");
  if (dictionary === undefined && snippets === undefined) return sha256Hex(storage);
  return sha256Hex(JSON.stringify({ storage, dictionary, snippets }));
}

export type RegistrationOutcome = {
  status: "applied" | "unchanged" | "skipped" | "error";
  code: "OK" | HookErrorCode;
  keysSha256: string | null;
  detail?: string;
  warning?: string;
};

export function formatStatusLine(outcome: RegistrationOutcome): string {
  return [
    `status=${outcome.status}`,
    `code=${outcome.code}`,
    `keys_sha256=${outcome.keysSha256 ?? "-"}`,
  ].join(" ");
}

// ---------------------------------------------------------------- app identity

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! +
    (bytes[offset + 1]! << 8) +
    (bytes[offset + 2]! << 16) +
    (bytes[offset + 3]! << 24)
  );
}

export function parseAsarPackageName(asarBytes: Uint8Array): string {
  return parseAsarPackageNameRanges(
    (start, end) => asarBytes.subarray(start, end),
    asarBytes.length,
  );
}

function parseAsarPackageNameRanges(
  readRange: (start: number, end: number) => Uint8Array,
  fileSize: number,
): string {
  const fail = () => new HookError("INVALID_INPUT", "installed app.asar has an unexpected format");
  const prefix = readRange(0, 16);
  if (prefix.length < 16 || readUInt32LE(prefix, 0) !== 4) throw fail();
  const headerPickleLength = readUInt32LE(prefix, 4);
  const headerPayloadLength = readUInt32LE(prefix, 8);
  const jsonLength = readUInt32LE(prefix, 12);
  if (headerPickleLength !== headerPayloadLength + 4) throw fail();
  if (16 + jsonLength > fileSize) throw fail();
  let header: { files?: Record<string, { offset?: string; size?: number }> };
  try {
    header = JSON.parse(new TextDecoder().decode(readRange(16, 16 + jsonLength)));
  } catch {
    throw fail();
  }
  const packageEntry = header.files?.["package.json"];
  if (packageEntry?.offset === undefined || packageEntry.size === undefined) throw fail();
  const dataStart = 8 + headerPickleLength;
  const packageStart = dataStart + Number(packageEntry.offset);
  const packageEnd = packageStart + packageEntry.size;
  if (packageStart < dataStart || packageEnd > fileSize || packageEnd < packageStart) throw fail();
  try {
    const packageJson = JSON.parse(new TextDecoder().decode(readRange(packageStart, packageEnd)));
    if (typeof packageJson.name !== "string") throw fail();
    return packageJson.name;
  } catch (error) {
    if (error instanceof HookError) throw error;
    throw fail();
  }
}

function isAppDirMissing(appDir: string): boolean {
  try {
    lstatSync(appDir);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export function verifyAppIdentity(appDir: string): void {
  const asarPath = join(appDir, "resources", "app.asar");
  let fd: number;
  try {
    fd = openSync(asarPath, "r");
  } catch {
    throw new HookError("INVALID_INPUT", `installed app package is missing: ${asarPath}`);
  }
  try {
    const fileSize = fstatSync(fd).size;
    const packageName = parseAsarPackageNameRanges(
      (start, end) => readAsarRange(fd, start, end),
      fileSize,
    );
    if (packageName !== expectedAsarPackageName)
      throw new HookError(
        "INVALID_INPUT",
        `installed app has unexpected package name: ${packageName}`,
      );
  } finally {
    closeSync(fd);
  }
}

function readAsarRange(fd: number, start: number, end: number): Buffer {
  const length = end - start;
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const bytes = readSync(fd, buffer, read, length - read, start + read);
    if (bytes <= 0) break;
    read += bytes;
  }
  if (read < length)
    throw new HookError("INVALID_INPUT", "installed app.asar has an unexpected format");
  return buffer;
}

export function isRecognizedProfile(profileDir: string): boolean {
  try {
    if (statSync(profileDir).isDirectory())
      return (
        existsSync(join(profileDir, "Preferences")) || existsSync(join(profileDir, "Local Storage"))
      );
  } catch {
    return false;
  }
  return false;
}

// ------------------------------------------------------------ command lookup

async function runCommandDefault(
  command: string[],
): Promise<{ exitCode: number | null; stdout: string }> {
  return await new Promise((resolve) => {
    const child = spawn(command[0]!, command.slice(1), { windowsHide: true });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.on("error", () => resolve({ exitCode: null, stdout }));
    child.on("close", (exitCode) => resolve({ exitCode, stdout }));
  });
}

const executablePathCache = new Map<string, string | null>();

async function findExecutable(name: string): Promise<string | null> {
  if (executablePathCache.has(name)) return executablePathCache.get(name) ?? null;
  const which = process.platform === "win32" ? "where" : "which";
  const { stdout } = await runCommandDefault([which, name]);
  const resolved = stdout.trim().split("\n")[0]?.trim() || null;
  executablePathCache.set(name, resolved);
  return resolved;
}

// ------------------------------------------------------------ shadow runtime

export function buildHarnessPackageJson(): string {
  return (
    JSON.stringify(
      {
        name: "open-whispr-config-harness",
        version: "1.0.0",
        main: "main.js",
      },
      null,
      2,
    ) + "\n"
  );
}

export function buildHarnessSource(): string {
  return (
    [
      'const { app, BrowserWindow, session } = require("electron");',
      'const nodeCrypto = require("node:crypto");',
      'const nodeFs = require("node:fs");',
      'const nodePath = require("node:path");',
      'const nodeUrl = require("node:url");',
      "",
      "const profile = process.env.OW_HARNESS_PROFILE;",
      "const mode = process.env.OW_HARNESS_MODE;",
      'const targets = JSON.parse(process.env.OW_HARNESS_TARGETS_JSON || "[]");',
      'const words = JSON.parse(process.env.OW_HARNESS_DICTIONARY_JSON || "null");',
      'const snippets = JSON.parse(process.env.OW_HARNESS_SNIPPETS_JSON || "null");',
      `if (!profile || !nodePath.isAbsolute(profile)) process.exit(${harnessExitInvalidArguments});`,
      'if ((mode === "read" || mode === "apply") && targets.length === 0) process.exit(90);',
      "",
      'app.setPath("userData", profile);',
      'app.setPath("sessionData", profile);',
      "",
      "const emit = (payload) => console.log(JSON.stringify(Object.assign({ mode: mode }, payload)));",
      'const sha256 = (value) => nodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");',
      "",
      "if (!app.requestSingleInstanceLock()) {",
      '  emit({ status: "locked" });',
      `  app.exit(${harnessExitLocked});`,
      "} else {",
      'app.on("second-instance", () => {});',
      "app.whenReady().then(async () => {",
      "  session.defaultSession.webRequest.onBeforeRequest((details, callback) =>",
      '    callback({ cancel: !details.url.startsWith("file:") }));',
      '  session.defaultSession.protocol.handle("file", () =>',
      '    new Response("<!doctype html><title>open-whispr cleanup registration harness</title>"));',
      "  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));",
      "  const window = new BrowserWindow({",
      "    show: false,",
      "    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },",
      "  });",
      '  const inertPageUrl = nodeUrl.pathToFileURL(nodePath.join(profile, "ow-harness-inert.html")).href;',
      "  await window.loadURL(inertPageUrl);",
      "  const readStorageMap = () => window.webContents.executeJavaScript(",
      '    "JSON.stringify(Object.fromEntries(Object.entries(localStorage)))");',
      "  const readKey = (key) => window.webContents.executeJavaScript(",
      '    "(function () { const value = localStorage.getItem(" + JSON.stringify(key) + "); return value === null ? null : String(value); })()"',
      "  );",
      "  const setKey = (key, value) => window.webContents.executeJavaScript(",
      '    "localStorage.setItem(" + JSON.stringify(key) + ", " + JSON.stringify(value) + ")"',
      "  );",
      "  const removeKey = (key) => window.webContents.executeJavaScript(",
      '    "localStorage.removeItem(" + JSON.stringify(key) + ")"',
      "  );",
      "",
      '  if (mode === "hold") {',
      '    emit({ status: "hold-ready" });',
      '    setTimeout(() => app.quit(), Number(process.env.OW_HARNESS_HOLD_MS || "60000"));',
      "    return;",
      "  }",
      '  if (mode === "seed") {',
      '    const seedMap = JSON.parse(process.env.OW_HARNESS_SEED_JSON || "{}");',
      "    const before = JSON.parse(await readStorageMap());",
      "    for (const entry of Object.entries(seedMap)) await setKey(entry[0], entry[1]);",
      "    session.defaultSession.flushStorageData();",
      "    const after = JSON.parse(await readStorageMap());",
      '    emit({ status: "seeded", before: before, after: after });',
      '  } else if (mode === "dump") {',
      '    if (process.env.OW_HARNESS_ALLOW_DUMP !== "1") process.exit(' +
        harnessExitInvalidArguments +
        ");",
      "    const storage = JSON.parse(await readStorageMap());",
      '    emit({ status: "dump", storage: storage });',
      '  } else if (mode === "read") {',
      "    const current = {};",
      "    for (const target of targets) {",
      "      const value = await readKey(target.key);",
      "      current[target.key] = { value: value, sha256: value === null ? null : sha256(value), equals: value === target.value };",
      "    }",
      '    emit({ status: "ok", current: current });',
      `  } else if (mode === "apply") {
    const before = Object.create(null);
    const applied = [];
    const restoreFailed = [];
    let database = null;
    let dictionary = null;
    let missing = [];
    let removals = [];
    let snippetsMissing = [];
    let snippetsRemoved = 0;
    let snippetsList = null;
    let migrationDir = null;
    let migrated = false;
    const databasePath = nodePath.join(profile, "transcriptions.db");
    let result;
    function wordKey(word) { return word.trim().toLowerCase(); }
    function snippetKey(snippet) { return snippet.trigger.trim().toLowerCase(); }
    function snippetPair(snippet) { return JSON.stringify([snippet.trigger.trim(), snippet.replacement.trim()]); }
    async function backupDatabase(source, destination) {
      const backup = await source.backup(destination);
      if (backup.totalPages === 0) throw new Error("database backup did not transfer any pages");
    }
    try {
      for (const target of targets) before[target.key] = await readKey(target.key);
      if (words !== null || snippets !== null) {
        const asar = process.env.OW_HARNESS_APP_ASAR;
        if (!asar || !nodePath.isAbsolute(asar)) throw new Error("installed app.asar path is missing");
        const DatabaseManager = require(nodePath.join(asar, "src", "helpers", "database.js"));
        const SQLite = require(nodePath.join(asar, "node_modules", "better-sqlite3"));
        const appApi = DatabaseManager.prototype;
        function requireAppApi(names, message) {
          const absent = names.filter((name) => typeof appApi[name] !== "function");
          if (absent.length > 0) throw new Error(message + ": " + absent.join(", "));
        }
        requireAppApi(["_dictionaryWriteStatements"], "installed app does not support dictionary statements");
        if (words !== null)
          requireAppApi(["getDictionary", "applyDictionaryChanges", "_dictionaryRows", "_deleteDictionaryRow"], "installed app does not support dictionary delta registration");
        if (snippets !== null)
          requireAppApi(["getSnippets", "setSnippets"], "installed app does not support snippet registration");
        database = new SQLite(databasePath, { fileMustExist: true });
        dictionary = Object.create(DatabaseManager.prototype);
        dictionary.db = database;
        if (typeof dictionary._registerKeyFolding === "function") dictionary._registerKeyFolding();
        try {
          dictionary._dictionaryWriteStatements();
        } catch (error) {
          if (error.code !== "SQLITE_ERROR" || !error.message.startsWith("no such column:")) throw error;
          if (typeof dictionary.initDatabase !== "function")
            throw new Error("installed app does not support database migration: " + error.message);
          migrationDir = nodeFs.mkdtempSync(nodePath.join(profile, ".openwhispr-db-migration-"));
          await backupDatabase(database, nodePath.join(migrationDir, "transcriptions.db"));
          database.close();
          database = null;
          dictionary.db = null;
          dictionary.activeAccountId = null;
          const userDataPath = app.getPath("userData");
          try {
            app.setPath("userData", migrationDir);
            dictionary.initDatabase();
          } finally {
            database = dictionary.db;
            app.setPath("userData", userDataPath);
          }
          dictionary._dictionaryWriteStatements();
          migrated = true;
        }
        if (words !== null) {
          const existing = new Set(dictionary.getDictionary().map(wordKey));
          missing = words.filter((word) => !existing.has(wordKey(word)));
          const declared = new Set(words.map(wordKey));
          removals = dictionary._dictionaryRows().rows.filter((row) =>
            !row.deleted_at && !declared.has(wordKey(row.word)));
        }
        if (snippets !== null) {
          const current = dictionary.getSnippets();
          const declaredPairs = new Set(snippets.map(snippetPair));
          const declaredKeys = new Set(snippets.map(snippetKey));
          snippetsMissing = snippets.filter((snippet) =>
            !current.some((entry) => snippetPair(entry) === snippetPair(snippet)));
          snippetsRemoved = current.filter((entry) => !declaredKeys.has(snippetKey(entry))).length;
          snippetsList = current.filter((entry) => declaredPairs.has(snippetPair(entry))).concat(snippetsMissing);
        }
      }
      const changedTargets = targets.filter((target) => before[target.key] !== target.value);
      const dictionaryChanged = missing.length > 0 || removals.length > 0;
      const snippetsChanged = snippetsMissing.length > 0 || snippetsRemoved > 0;
      if (changedTargets.length === 0 && !dictionaryChanged && !snippetsChanged && !migrated) {
        result = { status: "unchanged" };
      } else {
        if (dictionaryChanged || snippetsChanged) database.exec("BEGIN IMMEDIATE");
        for (const target of changedTargets) {
          applied.push(target.key);
          await setKey(target.key, target.value);
        }
        if (removals.length > 0) {
          const statements = dictionary._dictionaryWriteStatements();
          for (const row of removals) {
            if (dictionary._deleteDictionaryRow(statements, row) !== true)
              throw new Error("dictionary row removal failed");
          }
        }
        if (missing.length > 0) {
          const delta = dictionary.applyDictionaryChanges({ add: missing });
          if (delta.success !== true) throw new Error("dictionary delta registration failed");
        }
        if (snippetsChanged) {
          const registered = dictionary.setSnippets(snippetsList);
          if (registered.success !== true) throw new Error("snippet registration failed");
        }
        session.defaultSession.flushStorageData();
        for (const target of targets) {
          if (await readKey(target.key) !== target.value)
            throw new Error("storage verification failed for " + target.key);
        }
        if (words !== null) {
          const registered = new Set(dictionary.getDictionary().map(wordKey));
          const declared = new Set(words.map(wordKey));
          if (registered.size !== declared.size ||
              !words.every((word) => registered.has(wordKey(word))))
            throw new Error("dictionary verification failed");
        }
        if (snippets !== null) {
          const declaredPairs = new Set(snippets.map(snippetPair));
          const registered = dictionary.getSnippets();
          if (registered.length !== snippets.length ||
              !registered.every((entry) => declaredPairs.has(snippetPair(entry))))
            throw new Error("snippet verification failed");
        }
        if (database && database.inTransaction) database.exec("COMMIT");
        if (migrated) {
          if (["-wal", "-shm", "-journal"].some((suffix) => nodeFs.existsSync(databasePath + suffix)))
            throw new Error("profile database still has SQLite sidecar files; close all database connections");
          if (!nodeFs.statSync(databasePath).isFile()) throw new Error("existing database file is missing");
          await backupDatabase(database, databasePath);
        }
        result = {
          status: "applied",
          applied: applied,
          dictionaryAdded: missing.length,
          dictionaryRemoved: removals.length,
          snippetsAdded: snippetsMissing.length,
          snippetsRemoved: snippetsRemoved,
        };
      }
    } catch (error) {
      if (database && database.inTransaction) {
        try { database.exec("ROLLBACK"); }
        catch (rollbackError) { if (!migrationDir) restoreFailed.push("dictionary"); }
      }
      for (const key of applied) {
        try {
          if (before[key] === null) await removeKey(key);
          else await setKey(key, before[key]);
          if (await readKey(key) !== before[key]) restoreFailed.push(key);
        } catch (restoreError) { restoreFailed.push(key); }
      }
      try { session.defaultSession.flushStorageData(); }
      catch (flushError) { restoreFailed.push("storage"); }
      result = {
        status: restoreFailed.length > 0 ? "restore-failed" : "error",
        detail: "config registration failed: " + String(error && error.message || error),
        before: before,
        restoreFailed: restoreFailed,
      };
    } finally {
      if (database) {
        try { database.close(); }
        catch (closeError) {
          if (!result) throw closeError;
          result.detail = [result.detail, "database close failed: " + String(closeError && closeError.message || closeError)].filter(Boolean).join("; ");
        }
      }
      if (migrationDir) {
        try {
          if (database && database.open)
            result.detail = [result.detail, "staged database retained at " + migrationDir + ": connection is still open"].filter(Boolean).join("; ");
          else nodeFs.rmSync(migrationDir, { recursive: true, force: true });
        } catch (cleanupError) {
          result.detail = [result.detail, "staged database retained at " + migrationDir + ": " + String(cleanupError && cleanupError.message || cleanupError)].filter(Boolean).join("; ");
        }
      }
    }
    emit(result);
    try {
      window.destroy();
      app.quit();
    } catch (shutdownError) {
      result.detail = [result.detail, "harness shutdown failed: " + String(shutdownError && shutdownError.message || shutdownError)].filter(Boolean).join("; ");
      emit(result);
      app.exit(0);
    }
    return;`,
      "  } else {",
      `    process.exit(${harnessExitInvalidArguments});`,
      "  }",
      "  session.defaultSession.flushStorageData();",
      "  window.destroy();",
      "  app.quit();",
      "}).catch((error) => { console.error(String((error && error.stack) || error)); app.exit(1); });",
      "}",
    ].join("\n") + "\n"
  );
}

function isUninstallerEntry(name: string): boolean {
  return /^uninstall/i.test(name);
}

function linkFileOrCopy(source: string, destination: string): void {
  let resolved = source;
  try {
    resolved = realpathSync(source);
  } catch {}
  try {
    linkSync(resolved, destination);
  } catch {
    copyFileSync(resolved, destination);
  }
}

function linkTreeOrCopy(source: string, destination: string): void {
  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const childSource = join(source, entry.name);
    const childDestination = join(destination, entry.name);
    if (statSync(childSource).isDirectory()) linkTreeOrCopy(childSource, childDestination);
    else linkFileOrCopy(childSource, childDestination);
  }
}

export async function ensureShadowRuntime(appDir: string, platform: PlatformName): Promise<string> {
  const appBinaryName = platform === "linux" ? linuxAppBinaryName : windowsAppBinaryName;
  const electronBinaryName = platform === "linux" ? "electron" : "electron.exe";
  const sourceBinary = join(appDir, appBinaryName);
  let binaryStat;
  try {
    binaryStat = statSync(sourceBinary);
  } catch {
    throw new HookError("INVALID_INPUT", `installed app binary is missing: ${sourceBinary}`);
  }
  const binaryMtimeMs = Math.round(binaryStat.mtimeMs);
  const runtimeDir = join(
    tmpdir(),
    `openwhispr-register-runtime-${platform}-${binaryStat.size}-${binaryMtimeMs}`,
  );
  const harnessHash = sha256Hex(buildHarnessSource());
  const manifestPath = join(runtimeDir, ".runtime-manifest.json");
  try {
    const stored = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      version?: unknown;
      size?: unknown;
      mtimeMs?: unknown;
      harness?: unknown;
    };
    if (
      stored.version === 4 &&
      stored.size === binaryStat.size &&
      stored.mtimeMs === binaryMtimeMs &&
      stored.harness === harnessHash &&
      existsSync(join(runtimeDir, electronBinaryName))
    )
      return runtimeDir;
  } catch {}
  const binaryHash = sha256Hex(readFileSync(sourceBinary));
  const manifest = JSON.stringify({
    version: 4,
    sha256: binaryHash,
    size: binaryStat.size,
    mtimeMs: binaryMtimeMs,
    harness: harnessHash,
  });

  const stagingDir = await mkdtemp(join(tmpdir(), "openwhispr-runtime-"));
  try {
    for (const entry of readdirSync(appDir, { withFileTypes: true })) {
      if (entry.name === "resources" || entry.name === appBinaryName) continue;
      if (isUninstallerEntry(entry.name)) continue;
      if (platform === "linux" && entry.name === "open-whispr") continue;
      const source = join(appDir, entry.name);
      const destination = join(stagingDir, entry.name);
      if (statSync(source).isDirectory()) linkTreeOrCopy(source, destination);
      else linkFileOrCopy(source, destination);
    }
    const electronPath = join(stagingDir, electronBinaryName);
    if (platform === "linux") {
      let linked = false;
      try {
        linkSync(realpathSync(sourceBinary), electronPath);
        linked = true;
      } catch {}
      if (!linked || (statSync(electronPath).mode & 0o777) !== 0o755) {
        if (linked) unlinkSync(electronPath);
        copyFileSync(sourceBinary, electronPath);
        chmodSync(electronPath, 0o755);
      }
    } else {
      linkFileOrCopy(sourceBinary, electronPath);
    }
    const appOverlayDir = join(stagingDir, "resources", "app");
    await mkdir(appOverlayDir, { recursive: true });
    await writeFile(join(appOverlayDir, "package.json"), buildHarnessPackageJson());
    await writeFile(join(appOverlayDir, "main.js"), buildHarnessSource());
    await writeFile(join(stagingDir, ".runtime-manifest.json"), manifest);
    await rm(runtimeDir, { recursive: true, force: true });
    await rename(stagingDir, runtimeDir);
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true });
    throw error;
  }
  return runtimeDir;
}

// ------------------------------------------------------------- harness runner

export type HarnessMode = "read" | "apply" | "seed" | "dump" | "hold";

export type HarnessPayload = {
  status: string;
  detail?: string;
  dictionaryAdded?: number;
  dictionaryRemoved?: number;
  snippetsAdded?: number;
  snippetsRemoved?: number;
  current?: Record<string, { value: string | null; sha256: string | null; equals: boolean }>;
  applied?: string[];
  restoreFailed?: string[];
  before?: Record<string, string | null>;
  after?: Record<string, string | null>;
  storage?: Record<string, string>;
};

export type HarnessOutcome =
  | { kind: "ok"; payload: HarnessPayload }
  | { kind: "locked" }
  | {
      kind: "error";
      exitCode: number | null;
      timedOut: boolean;
      stdout: string;
    };

export type HarnessRun = {
  outcome: HarnessOutcome;
  child: ChildProcess | null;
  cleanup: () => Promise<void>;
};

function killProcessTree(child: ChildProcess, platform: PlatformName): void {
  if (!child.pid) return;
  try {
    if (platform === "linux") process.kill(-child.pid, "SIGKILL");
    else
      spawn("taskkill", ["/F", "/T", "/PID", String(child.pid)], {
        windowsHide: true,
      });
  } catch {}
}

export async function runHarnessMode(options: {
  mode: HarnessMode;
  runtimeDir: string;
  profileDir: string;
  platform: PlatformName;
  targets?: ManagedStorageTarget[];
  dictionary?: string[];
  snippets?: SnippetDeclaration[];
  appDir?: string;
  seedJson?: string;
  allowDump?: boolean;
  holdMs?: number;
  env: PathEnv;
  timeoutMs?: number;
  keepAlive?: boolean;
}): Promise<HarnessRun> {
  const electronName = options.platform === "linux" ? "electron" : "electron.exe";
  const electronPath = join(options.runtimeDir, electronName);
  const electronArgs =
    options.platform === "linux"
      ? ["--disable-gpu", "--disable-setuid-sandbox", `--user-data-dir=${options.profileDir}`]
      : ["--disable-gpu", `--user-data-dir=${options.profileDir}`];
  let command: string[] = [electronPath, ...electronArgs];
  let useSessionDisplay = false;
  if (options.platform === "linux") {
    const unsharePath = await findExecutable("unshare");
    const xvfbRunPath = await findExecutable("xvfb-run");
    if (xvfbRunPath) {
      command = [
        ...(unsharePath ? [unsharePath, "--user", "--map-current-user", "--net"] : []),
        xvfbRunPath,
        "-a",
        "--server-args=-screen 0 800x600x24 -nolisten tcp",
        electronPath,
        ...electronArgs,
      ];
    } else if (options.env.DISPLAY) {
      useSessionDisplay = true;
    } else {
      throw new HookError(
        "APPLY_FAILED",
        "no display server and no xvfb-run for the storage helper",
      );
    }
  }
  const isolatedHome = await mkdtemp(join(tmpdir(), "openwhispr-harness-home-"));
  const childEnv: Record<string, string> = {
    PATH: options.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: isolatedHome,
    XDG_CONFIG_HOME: join(isolatedHome, "config"),
    XDG_CACHE_HOME: join(isolatedHome, "cache"),
    LANG: options.env.LANG ?? "C.UTF-8",
    OW_HARNESS_PROFILE: options.profileDir,
    OW_HARNESS_MODE: options.mode,
  };
  if (options.platform === "win32") {
    childEnv.SystemRoot = options.env.SystemRoot ?? "C:\\Windows";
    childEnv.USERPROFILE = isolatedHome;
    const isolatedTemp = join(isolatedHome, "temp");
    await mkdir(isolatedTemp, { recursive: true });
    childEnv.TEMP = isolatedTemp;
    childEnv.TMP = isolatedTemp;
  }
  if (useSessionDisplay) childEnv.DISPLAY = options.env.DISPLAY!;
  if (options.targets !== undefined)
    childEnv.OW_HARNESS_TARGETS_JSON = JSON.stringify(options.targets);
  if (options.dictionary !== undefined)
    childEnv.OW_HARNESS_DICTIONARY_JSON = JSON.stringify(options.dictionary);
  if (options.snippets !== undefined)
    childEnv.OW_HARNESS_SNIPPETS_JSON = JSON.stringify(options.snippets);
  if (options.appDir !== undefined)
    childEnv.OW_HARNESS_APP_ASAR = join(options.appDir, "resources", "app.asar");
  if (options.seedJson !== undefined) childEnv.OW_HARNESS_SEED_JSON = options.seedJson;
  if (options.allowDump) childEnv.OW_HARNESS_ALLOW_DUMP = "1";
  if (options.holdMs !== undefined) childEnv.OW_HARNESS_HOLD_MS = String(options.holdMs);

  const child = spawn(command[0]!, command.slice(1), {
    env: childEnv,
    windowsHide: true,
    detached: options.platform === "linux",
  });
  let stdout = "";
  child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(child, options.platform);
  }, options.timeoutMs ?? defaultHarnessTimeoutMs);

  const cleanup = async () => {
    clearTimeout(timer);
    try {
      await rm(isolatedHome, { recursive: true, force: true });
    } catch (error) {
      console.error("harness temporary cleanup failed:", error);
    }
  };
  const parseLastLine = (): (HarnessPayload & { mode: string }) | null => {
    const lines = stdout.trim().split("\n");
    const lastLine = lines[lines.length - 1] ?? "";
    try {
      return JSON.parse(lastLine) as HarnessPayload & { mode: string };
    } catch {
      return null;
    }
  };
  const waitForFirstLine = options.keepAlive === true;

  const outcome = await new Promise<HarnessOutcome>((resolve) => {
    let settled = false;
    const settle = (result: HarnessOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.stdout?.on("data", () => {
      if (!waitForFirstLine || settled) return;
      const payload = parseLastLine();
      if (payload) settle({ kind: "ok", payload });
    });
    child.on("error", (error) =>
      settle({
        kind: "error",
        exitCode: null,
        timedOut: false,
        stdout: `spawn error: ${String(error)}`,
      }),
    );
    child.on("close", (exitCode, signal) => {
      const payload = parseLastLine();
      if (payload?.status === "locked") return settle({ kind: "locked" });
      if (
        payload &&
        (exitCode === 0 || payload.status === "restore-failed" || payload.status === "error")
      )
        return settle({ kind: "ok", payload });
      settle({
        kind: "error",
        exitCode,
        timedOut,
        stdout: `${stdout}\nstderr: ${stderr}\nsignal: ${String(signal)}`,
      });
    });
  });
  if (options.keepAlive !== true) await cleanup();
  return { outcome, child: options.keepAlive === true ? child : null, cleanup };
}

// ----------------------------------------------------------------- lock files

export async function acquireHookLock(
  profileDir: string,
  waitMs = defaultHookLockWaitMs,
): Promise<() => Promise<void>> {
  const lockPath = join(
    tmpdir(),
    `openwhispr-manage-config-${sha256Hex(profileDir).slice(0, 16)}.lock`,
  );
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx");
      closeSync(fd);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let lockAgeMs = 0;
      try {
        lockAgeMs = Date.now() - statSync(lockPath).mtimeMs;
      } catch {
        continue;
      }
      if (lockAgeMs > hookLockStaleMs) {
        await rm(lockPath, { force: true });
        continue;
      }
      if (Date.now() >= deadline)
        throw new HookError("LOCKED", "another config registration run is in progress");
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  return async () => {
    await rm(lockPath, { force: true });
  };
}

export function recoveryRecordPath(profileDir: string): string {
  return join(
    tmpdir(),
    `openwhispr-manage-config-recovery-${sha256Hex(profileDir).slice(0, 16)}.json`,
  );
}

export type RecoveryRecord = {
  phase: string;
  keys: Array<{
    key: string;
    previousValue: string | null;
    previousSha256: string | null;
  }>;
  keysSha256: string | null;
  recordedAt: string;
};

export async function writeRecoveryRecord(
  profileDir: string,
  record: Omit<RecoveryRecord, "recordedAt">,
): Promise<void> {
  const fullRecord: RecoveryRecord = {
    ...record,
    recordedAt: new Date().toISOString(),
  };
  await writeFile(recoveryRecordPath(profileDir), JSON.stringify(fullRecord, null, 2) + "\n", {
    mode: 0o600,
  });
}

export async function clearRecoveryRecord(profileDir: string): Promise<void> {
  await rm(recoveryRecordPath(profileDir), { force: true });
}

// ---------------------------------------------------------- running app bridge

export type BridgeConnection = { port: number; token: string };

export function parseBridgeFile(text: string): BridgeConnection | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const { port, token } = raw as { port?: unknown; token?: unknown };
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) return null;
  if (typeof token !== "string" || token === "") return null;
  return { port, token };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function fetchBridgeJson(
  bridge: BridgeConnection,
  path: string,
  options: { method: "GET" | "POST"; body?: unknown; timeoutMs?: number },
): Promise<unknown> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(new URL(path, `http://127.0.0.1:${bridge.port}`), {
      method: options.method,
      headers: {
        Authorization: `Bearer ${bridge.token}`,
        ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(options.timeoutMs ?? bridgeRequestTimeoutMs),
    });
    text = await response.text();
  } catch (error) {
    throw new HookError(
      "APPLY_FAILED",
      `CLI bridge request failed for ${path}: ${describeError(error)}`,
    );
  }
  if (!response.ok)
    throw new HookError(
      "APPLY_FAILED",
      `CLI bridge returned HTTP ${response.status} for ${path}: ${text.slice(0, 200)}`,
    );
  try {
    return JSON.parse(text);
  } catch {
    throw new HookError("APPLY_FAILED", `CLI bridge returned invalid JSON for ${path}`);
  }
}

export async function detectRunningBridge(
  bridgeFilePath: string | null,
  healthTimeoutMs = bridgeHealthTimeoutMs,
): Promise<BridgeConnection | null> {
  if (bridgeFilePath === null) return null;
  const bridge = parseBridgeFile(await readFile(bridgeFilePath, "utf8").catch(() => ""));
  if (!bridge) return null;
  const isHealthy = await fetchBridgeJson(bridge, "/v1/health", {
    method: "GET",
    timeoutMs: healthTimeoutMs,
  }).then(
    () => true,
    () => false,
  );
  return isHealthy ? bridge : null;
}

function wordKey(word: string): string {
  return word.trim().toLowerCase();
}

function snippetKey(snippet: SnippetDeclaration): string {
  return snippet.trigger.trim().toLowerCase();
}

function snippetPair(snippet: SnippetDeclaration): string {
  return JSON.stringify([snippet.trigger.trim(), snippet.replacement.trim()]);
}

async function fetchBridgeData<T>(
  bridge: BridgeConnection,
  path: string,
  isValidEntry: (entry: unknown) => entry is T,
): Promise<T[]> {
  const payload = await fetchBridgeJson(bridge, path, { method: "GET" });
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data))
    throw new HookError("APPLY_FAILED", `CLI bridge returned an unexpected payload for ${path}`);
  const entries: T[] = [];
  for (const entry of data) {
    if (!isValidEntry(entry))
      throw new HookError("APPLY_FAILED", `CLI bridge returned an unexpected payload for ${path}`);
    entries.push(entry);
  }
  return entries;
}

function isSnippet(entry: unknown): entry is SnippetDeclaration {
  if (typeof entry !== "object" || entry === null) return false;
  const { trigger, replacement } = entry as { trigger?: unknown; replacement?: unknown };
  return typeof trigger === "string" && typeof replacement === "string";
}

function isString(entry: unknown): entry is string {
  return typeof entry === "string";
}

type BridgeChange = { label: string; added: number; removed: number };

async function reconcileDictionaryThroughBridge(
  bridge: BridgeConnection,
  dictionary: string[],
): Promise<BridgeChange> {
  const listPath = "/v1/dictionary/list";
  const before = await fetchBridgeData(bridge, listPath, isString);
  const existingKeys = new Set(before.map(wordKey));
  const declaredKeys = new Set(dictionary.map(wordKey));
  const add = dictionary.filter((word) => !existingKeys.has(wordKey(word)));
  const remove = before.filter((word) => !declaredKeys.has(wordKey(word)));
  if (add.length === 0 && remove.length === 0) return { label: "dictionary", added: 0, removed: 0 };
  await fetchBridgeJson(bridge, "/v1/dictionary/update", { method: "POST", body: { add, remove } });
  const after = await fetchBridgeData(bridge, listPath, isString);
  const afterKeys = new Set(after.map(wordKey));
  if (
    afterKeys.size !== declaredKeys.size ||
    !dictionary.every((word) => afterKeys.has(wordKey(word)))
  )
    throw new HookError("APPLY_FAILED", "dictionary verification failed through the CLI bridge");
  return { label: "dictionary", added: add.length, removed: remove.length };
}

async function reconcileSnippetsThroughBridge(
  bridge: BridgeConnection,
  snippets: SnippetDeclaration[],
): Promise<BridgeChange> {
  const listPath = "/v1/snippets/list";
  const before = await fetchBridgeData(bridge, listPath, isSnippet);
  const beforePairs = new Set(before.map(snippetPair));
  const declaredKeys = new Set(snippets.map(snippetKey));
  const add = snippets.filter((snippet) => !beforePairs.has(snippetPair(snippet)));
  const remove = before.filter((snippet) => !declaredKeys.has(snippetKey(snippet)));
  if (add.length === 0 && remove.length === 0) return { label: "snippets", added: 0, removed: 0 };
  await fetchBridgeJson(bridge, "/v1/snippets/update", {
    method: "POST",
    body: { add, remove: remove.map((snippet) => snippet.trigger) },
  });
  const after = await fetchBridgeData(bridge, listPath, isSnippet);
  const afterPairs = new Set(after.map(snippetPair));
  if (
    after.length !== snippets.length ||
    !snippets.every((snippet) => afterPairs.has(snippetPair(snippet)))
  )
    throw new HookError("APPLY_FAILED", "snippet verification failed through the CLI bridge");
  return { label: "snippets", added: add.length, removed: remove.length };
}

async function reconcileThroughBridge(
  bridge: BridgeConnection,
  targets: { dictionary?: string[]; snippets?: SnippetDeclaration[] },
): Promise<{ status: "applied" | "unchanged"; detail: string }> {
  const changes: BridgeChange[] = [];
  if (targets.dictionary !== undefined)
    changes.push(await reconcileDictionaryThroughBridge(bridge, targets.dictionary));
  if (targets.snippets !== undefined)
    changes.push(await reconcileSnippetsThroughBridge(bridge, targets.snippets));
  const summary = changes
    .map((change) => `${change.label} +${change.added} -${change.removed}`)
    .join(", ");
  if (changes.some((change) => change.added > 0 || change.removed > 0))
    return {
      status: "applied",
      detail: `OpenWhispr is running; applied through its CLI bridge: ${summary}.`,
    };
  return {
    status: "unchanged",
    detail: `OpenWhispr is running; the declaration already matches: ${summary}.`,
  };
}

// ------------------------------------------------------------- orchestration

export async function manageConfig(options: {
  platform: PlatformName;
  env: PathEnv;
}): Promise<RegistrationOutcome> {
  let releaseHookLock: (() => Promise<void>) | null = null;
  let keysSha256: string | null = null;
  try {
    const paths = resolvePaths(options.platform, options.env);
    const embeddedYaml =
      !paths.isE2E && typeof EMBEDDED_MANAGED_KEYS_YAML !== "undefined"
        ? EMBEDDED_MANAGED_KEYS_YAML
        : undefined;
    if (embeddedYaml === null) {
      throw new HookError("INVALID_INPUT", `managed keys file is missing: ${MANAGED_KEYS_FILE}`);
    }
    const {
      keys: targets,
      dictionary,
      snippets,
    } = embeddedYaml === undefined
      ? loadManagedConfig(paths.managedKeysDir)
      : parseManagedConfig(embeddedYaml, MANAGED_KEYS_FILE);
    keysSha256 = managedKeysSha256(targets, dictionary, snippets);
    if (paths.platform === "linux" && isAppDirMissing(paths.appDir))
      return {
        status: "skipped",
        code: "OK",
        keysSha256,
        detail: `OpenWhispr is not installed at ${paths.appDir}; settings were not applied`,
      };
    const recognizedProfile = isRecognizedProfile(paths.profileDir);
    if (recognizedProfile)
      releaseHookLock = await acquireHookLock(paths.profileDir, paths.timeouts.lockWaitMs);
    if (paths.platform === "linux" && !paths.isE2E && !isManagedLinuxOpenWhisprApp(paths.appDir))
      throw new HookError("INVALID_INPUT", `not a managed OpenWhispr installation: ${paths.appDir}`);
    verifyAppIdentity(paths.appDir);
    if (!recognizedProfile)
      return {
        status: "skipped",
        code: "OK",
        keysSha256,
        detail: `OpenWhispr userData is not initialized: ${paths.profileDir}; launch and quit OpenWhispr, then run apply again`,
      };
    const bridge = await detectRunningBridge(paths.bridgeFilePath);
    if (bridge) {
      const running = await applyThroughRunningApp(bridge, { dictionary, snippets, keysSha256 });
      return running;
    }
    const runtimeDir = await ensureShadowRuntime(paths.appDir, paths.platform);
    const run = await runHarnessMode({
      mode: "apply",
      targets,
      dictionary,
      snippets,
      appDir: paths.appDir,
      runtimeDir,
      profileDir: paths.profileDir,
      platform: paths.platform,
      env: options.env,
      timeoutMs: paths.timeouts.harnessMs,
    });
    if (run.outcome.kind === "locked") {
      return {
        status: "skipped",
        code: "LOCKED",
        keysSha256,
        detail: profileInUseDetail,
      };
    }
    if (run.outcome.kind === "error")
      throw new HookError(
        "APPLY_FAILED",
        `config registration harness failed: ${run.outcome.stdout}`,
      );
    const payload = run.outcome.payload;
    if (payload.status === "restore-failed") {
      await writeRecoveryRecord(paths.profileDir, {
        phase: "apply",
        keys: Object.entries(payload.before ?? {}).map(([key, previousValue]) => ({
          key,
          previousValue,
          previousSha256: previousValue === null ? null : sha256Hex(previousValue),
        })),
        keysSha256,
      });
    }
    if (payload.status !== "applied" && payload.status !== "unchanged")
      throw new HookError("APPLY_FAILED", payload.detail ?? "config registration failed");
    try {
      await clearRecoveryRecord(paths.profileDir);
    } catch (error) {
      console.error("recovery record cleanup failed:", error);
    }
    return { status: payload.status, code: "OK", keysSha256, detail: payload.detail };
  } catch (error) {
    const hookError =
      error instanceof HookError ? error : new HookError("APPLY_FAILED", String(error));
    return {
      status: "error",
      code: hookError.code,
      keysSha256,
      detail: hookError.message,
    };
  } finally {
    try {
      await releaseHookLock?.();
    } catch (error) {
      console.error("hook lock cleanup failed:", error);
    }
  }
}

async function applyThroughRunningApp(
  bridge: BridgeConnection,
  options: {
    dictionary?: string[];
    snippets?: SnippetDeclaration[];
    keysSha256: string;
  },
): Promise<RegistrationOutcome> {
  if (options.dictionary === undefined && options.snippets === undefined)
    return {
      status: "skipped",
      code: "LOCKED",
      keysSha256: options.keysSha256,
      detail: profileInUseDetail,
    };
  const reconciled = await reconcileThroughBridge(bridge, {
    dictionary: options.dictionary,
    snippets: options.snippets,
  });
  return {
    status: reconciled.status,
    code: "OK",
    keysSha256: options.keysSha256,
    detail: reconciled.detail,
    warning: storageDeferredWarning,
  };
}

async function main(): Promise<void> {
  const platform: PlatformName | null =
    process.platform === "win32" ? "win32" : process.platform === "linux" ? "linux" : null;
  if (!platform) {
    const unsupported: RegistrationOutcome = {
      status: "error",
      code: "INVALID_INPUT",
      keysSha256: null,
      detail: `unsupported platform: ${process.platform}`,
    };
    console.log(formatStatusLine(unsupported));
    process.exit(exitCodeByError.INVALID_INPUT);
  }
  const outcome = await manageConfig({ platform, env: process.env });
  const isQuietMatch = outcome.status === "unchanged" && !outcome.detail && !outcome.warning;
  if (isQuietMatch && "loadHookContext" in globalThis) return;
  if (outcome.detail && outcome.status !== "error") {
    if (outcome.status === "skipped" && outcome.code === "LOCKED") {
      console.warn(`Warning: ${outcome.detail}`);
    } else {
      console.log(outcome.detail);
    }
  }
  if (outcome.warning) console.warn(`Warning: ${outcome.warning}`);
  console.log(formatStatusLine(outcome));
  if (outcome.detail && outcome.status === "error") console.error(outcome.detail);
  if (outcome.status === "error") process.exit(exitCodeByError[outcome.code as HookErrorCode]);
}

if (import.meta.main) await main();
