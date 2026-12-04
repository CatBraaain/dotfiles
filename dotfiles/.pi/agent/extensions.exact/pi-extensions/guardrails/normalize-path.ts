import { homedir } from "node:os";
import { join } from "node:path";
import {
  detectPathPlatform,
  expandPathVariables,
  pathVariableReferences,
  resolvePathVariable,
} from "./path-variables.ts";
import type { WindowsPath } from "./windows-environment.ts";

export function normalizeToolPath(
  path: string,
  windowsPaths?: ReadonlyMap<string, WindowsPath>,
  platform = detectPathPlatform(),
): string {
  const withoutAtPrefix = path.startsWith("@") ? path.slice(1) : path;
  const references = pathVariableReferences(withoutAtPrefix, platform, true);
  const expanded = expandPathVariables(withoutAtPrefix, references, (reference) => {
    const value = resolvePathVariable(reference, windowsPaths);
    if (typeof value === "string") return value;
    throw new Error(`Cannot expand path: environment variable ${reference.name} ${value.reason}`);
  })!;
  if (expanded === "~") return homedir();
  if (expanded.startsWith("~/")) return join(homedir(), expanded.slice(2));
  return expanded;
}
