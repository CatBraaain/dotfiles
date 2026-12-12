import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const LOG_PREFIX = "[model-scope]";
const SETTINGS_FILE = "settings.json";
const PROVIDERS: readonly string[] = ["zai", "openai-codex"];

const VERSIONED_NUMBER = String.raw`\d+(?:\.\d+)?`;
const FAMILY_PATTERNS: readonly (readonly [family: string, pattern: RegExp])[] = [
  ["glm", new RegExp(`^glm-${VERSIONED_NUMBER}$`)],
  ["glm-flash", new RegExp(`^glm-${VERSIONED_NUMBER}-flash$`)],
  ["gpt-luna", new RegExp(`^gpt-${VERSIONED_NUMBER}-luna$`)],
  ["gpt-terra", new RegExp(`^gpt-${VERSIONED_NUMBER}-terra$`)],
  ["gpt-sol", new RegExp(`^gpt-${VERSIONED_NUMBER}-sol$`)],
  ["gpt-astra", new RegExp(`^gpt-${VERSIONED_NUMBER}-astra$`)],
];
const VERSION_PREFIX = /^(?:glm|gpt)-(\d+)(?:\.(\d+))?/;

type Version = readonly [major: number, minor: number];

interface ScopedModel {
  readonly provider: string;
  readonly id: string;
}

interface LatestModel extends ScopedModel {
  readonly version: Version;
}

type Settings = Record<string, unknown>;

interface ParsedSettings {
  readonly values: Settings;
  readonly enabledModels: readonly string[] | undefined;
}

export interface SettingsFileSystem {
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  rm(path: string, options: { force: true }): Promise<void>;
}

export interface ModelScopeOptions {
  readonly fs?: SettingsFileSystem;
  readonly getAgentDir?: () => string;
}

export default function modelScopeExtension(
  pi: ExtensionAPI,
  options: ModelScopeOptions = {},
): void {
  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    try {
      await syncEnabledModels(ctx, options);
    } catch (error) {
      report(`failed to update enabledModels: ${errorMessage(error)}`);
    }
  });
}

async function syncEnabledModels(ctx: ExtensionContext, options: ModelScopeOptions): Promise<void> {
  const nextPatterns = selectModelPatterns(ctx.modelRegistry.getAvailable());
  if (nextPatterns.length === 0) return;

  const fs = options.fs ?? nodeFs;
  const settingsPath = join((options.getAgentDir ?? getAgentDir)(), SETTINGS_FILE);
  const rawSettings = await readSettings(fs, settingsPath);
  if (rawSettings === undefined) return;

  const settings = parseSettings(rawSettings);
  if (settings === undefined) return;

  if (settings.enabledModels !== undefined && deepEqual(settings.enabledModels, nextPatterns))
    return;

  await writeSettings(fs, settingsPath, settings.values, nextPatterns);
}

export function selectModelPatterns(models: readonly Model<Api>[]): string[] {
  const candidates = models.filter((model) => PROVIDERS.includes(model.provider));
  return FAMILY_PATTERNS.flatMap(([_family, pattern]) =>
    latestPerProvider(candidates, pattern),
  ).map(modelReference);
}

function latestPerProvider(models: readonly Model<Api>[], pattern: RegExp): ScopedModel[] {
  const latestByProvider = new Map<string, LatestModel>();
  for (const model of models) {
    const name = basename(model.id);
    if (!pattern.test(name)) continue;
    const version = parseVersion(name);
    const latest = latestByProvider.get(model.provider);
    if (latest && compareVersions(version, latest.version) <= 0) continue;
    latestByProvider.set(model.provider, { provider: model.provider, id: model.id, version });
  }
  return [...latestByProvider.values()]
    .sort((left, right) => left.provider.localeCompare(right.provider))
    .map(({ provider, id }) => ({ provider, id }));
}

function compareVersions(left: Version, right: Version): number {
  return left[0] - right[0] || left[1] - right[1];
}

function parseVersion(modelBasename: string): Version {
  const match = VERSION_PREFIX.exec(modelBasename);
  return [Number(match?.[1]), Number(match?.[2] ?? 0)];
}

function modelReference({ provider, id }: ScopedModel): string {
  return `${provider}/${id}`;
}

function basename(modelId: string): string {
  return modelId.slice(modelId.lastIndexOf("/") + 1);
}

async function readSettings(
  fs: SettingsFileSystem,
  settingsPath: string,
): Promise<string | undefined> {
  try {
    return await fs.readFile(settingsPath, "utf8");
  } catch (error) {
    report(`${SETTINGS_FILE} not readable: ${errorMessage(error)}`);
    return undefined;
  }
}

function parseSettings(rawSettings: string): ParsedSettings | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawSettings);
  } catch (error) {
    report(`${SETTINGS_FILE} is not valid JSON: ${errorMessage(error)}`);
    return undefined;
  }
  const values = asRecord(parsed);
  if (!values) {
    report(`${SETTINGS_FILE} is not a JSON object`);
    return undefined;
  }
  const enabledModels = values.enabledModels;
  if (enabledModels !== undefined && !isStringArray(enabledModels)) {
    report(`${SETTINGS_FILE} has an unexpected enabledModels value`);
    return undefined;
  }
  return { values, enabledModels };
}

function deepEqual(current: readonly string[], next: readonly string[]): boolean {
  return (
    current.length === next.length && current.every((pattern, index) => pattern === next[index])
  );
}

async function writeSettings(
  fs: SettingsFileSystem,
  settingsPath: string,
  settings: Settings,
  nextPatterns: readonly string[],
): Promise<void> {
  const nextSettings = { ...settings, enabledModels: nextPatterns };
  const temporaryPath = `${settingsPath}.${process.pid}.tmp`;
  try {
    await fs.writeFile(temporaryPath, `${JSON.stringify(nextSettings, null, 2)}\n`);
    await fs.rename(temporaryPath, settingsPath);
  } catch (error) {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    report(`${SETTINGS_FILE} write failed: ${errorMessage(error)}`);
  }
}

function report(message: string): void {
  console.error(`${LOG_PREFIX} ${message}`);
}

function asRecord(value: unknown): Settings | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Settings)
    : undefined;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((pattern) => typeof pattern === "string");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const nodeFs: SettingsFileSystem = {
  readFile: (path, encoding) => readFile(path, encoding),
  writeFile: (path, content) => writeFile(path, content, "utf8"),
  rename: (from, to) => rename(from, to),
  rm: (path, options) => rm(path, options),
};
