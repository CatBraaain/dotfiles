import { release } from "node:os";
import type { WindowsPath } from "./windows-environment.ts";

export type PathPlatform = NodeJS.Platform | "wsl";

const PREFIX_PLATFORM = { LINUX: "linux", WINDOWS: "win32", MACOS: "darwin" } as const;
const PATH_VARIABLE =
  /\$\{(?:([A-Za-z_][A-Za-z0-9_]*):)?([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

type PathVariableSource = "local" | "windows" | "unsupported";

export type PathVariableReference = {
  text: string;
  index: number;
  name: string;
  prefix: string | undefined;
  source: PathVariableSource;
};

export function detectPathPlatform(): PathPlatform {
  if (
    process.platform === "linux" &&
    (process.env.WSL_INTEROP !== undefined ||
      process.env.WSL_DISTRO_NAME !== undefined ||
      /microsoft|wsl/i.test(release()))
  )
    return "wsl";
  return process.platform;
}

export function pathVariableReferences(
  path: string,
  platform: PathPlatform,
  allowBare = false,
): PathVariableReference[] {
  const references: PathVariableReference[] = [];
  for (const match of path.matchAll(PATH_VARIABLE)) {
    const [text, prefix, braced, bare] = match;
    if (!braced && !allowBare) continue;
    const name = (braced ?? bare)!;
    references.push({
      text,
      index: match.index,
      name,
      prefix,
      source: variableSource(prefix, name, platform),
    });
  }
  return references;
}

function variableSource(
  prefix: string | undefined,
  name: string,
  platform: PathPlatform,
): PathVariableSource {
  if (!prefix) return "local";
  if (!Object.hasOwn(PREFIX_PLATFORM, prefix)) {
    throw new Error(`Unknown OS prefix ${prefix} for environment variable ${name}`);
  }
  if (platform === "wsl" && prefix === "WINDOWS") return "windows";
  const localPlatform = platform === "wsl" ? "linux" : platform;
  return PREFIX_PLATFORM[prefix as keyof typeof PREFIX_PLATFORM] === localPlatform
    ? "local"
    : "unsupported";
}

export function resolvePathVariable(
  reference: PathVariableReference,
  windowsPaths: ReadonlyMap<string, WindowsPath> | undefined,
): string | { reason: string } {
  const { name, prefix, source } = reference;
  if (source === "unsupported") return { reason: `${prefix} is not available on this platform` };
  if (source === "windows") {
    const windows = windowsPaths?.get(name.toUpperCase());
    if (!windows) return { reason: "is not configured for Windows path expansion" };
    if (windows.status === "resolved") return windows.path;
    if (windows.status !== "missing") return { reason: windows.reason };
  } else {
    const local = process.env[name];
    if (typeof local === "string" && local !== "") return local;
  }
  return { reason: "is undefined or empty" };
}

export function expandPathVariables(
  path: string,
  references: readonly PathVariableReference[],
  substitute: (reference: PathVariableReference) => string | undefined,
): string | undefined {
  let expanded = "";
  let start = 0;
  for (const reference of references) {
    const value = substitute(reference);
    if (value === undefined) return undefined;
    expanded += path.slice(start, reference.index) + value;
    start = reference.index + reference.text.length;
  }
  return expanded + path.slice(start);
}
