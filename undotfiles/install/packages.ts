import { posix, win32 } from "node:path";

const nodeName = /^(?:@[a-zA-Z0-9][\w.-]*\/)?[a-zA-Z0-9][\w.-]*$/;
const crateName = /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/;
const pythonName = /^[a-zA-Z0-9](?:[\w.-]*[a-zA-Z0-9])?$/;

function isGoPath(name: string): boolean {
  const parts = name.split("/");
  if (!/^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+$/.test(parts[0]!)) return false;
  return parts.every((part) => {
    const short = part.split(".")[0]!;
    return (
      /^[\w+~-][\w.+~-]*$/.test(part) &&
      !part.endsWith(".") &&
      !part.includes("...") &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(short) &&
      !/~\d+$/.test(short)
    );
  });
}

export function packageName(key: "bun" | "npm" | "cargo" | "uv" | "go", spec: string): string {
  if (key === "uv") {
    const match = /^([\w.-]+)(?:\[[\w., -]+\])?(?:\s*(?:@\s*\S+|[<>=!~]=?\s*\S+))?$/.exec(spec);
    if (match && pythonName.test(match[1]!)) return match[1]!.toLowerCase().replace(/[._-]+/g, "-");
  } else {
    const separator = spec.indexOf("@", 1);
    const name = separator === -1 ? spec : spec.slice(0, separator);
    const version = separator === -1 ? undefined : spec.slice(separator + 1);
    if (version !== undefined && !/^[^\s@]+$/.test(version))
      throw new Error(`invalid ${key} version: ${spec}`);
    if (key === "cargo" && crateName.test(name)) return name;
    if (
      (key === "bun" || key === "npm") &&
      nodeName.test(name) &&
      !/^[^/]+\.(?:tgz|tar|tar.gz)$/.test(name)
    )
      return name;
    if (key === "go" && isGoPath(name)) return name;
  }
  throw new Error(`invalid ${key} package: ${spec}`);
}

export function bunPackages(output: string): string[] {
  const [header, ...rows] = output.trim().split(/\r?\n/);
  const match = header?.match(/^(.+) node_modules \((\d+) installed\)$/);
  if (
    !match ||
    !win32.isAbsolute(match[1]!) ||
    Number(match[2]) < rows.length ||
    (rows.length === 0 && match[2] !== "0")
  )
    throw new Error(`invalid bun listing: ${header}`);
  return rows.map((row) => {
    const match = /^[├└]── (\S+)@\S+$/.exec(row);
    if (!match || !nodeName.test(match[1]!)) throw new Error(`invalid bun package: ${row}`);
    return packageName("bun", match[1]!);
  });
}

export function npmPackages(output: string): string[] {
  const listing = JSON.parse(output);
  if (!isRecord(listing) || listing.error || listing.problems)
    throw new Error("invalid npm listing");
  const packages = listing.dependencies;
  if (
    packages === undefined &&
    Object.keys(listing).every((key) => key === "name" && typeof listing.name === "string")
  )
    return [];
  if (!isRecord(packages)) throw new Error("invalid npm dependencies");
  return Object.entries(packages).map(([name, dependency]) => {
    if (
      !nodeName.test(name) ||
      !isRecord(dependency) ||
      typeof dependency.version !== "string" ||
      !dependency.version
    )
      throw new Error(`invalid npm package: ${name}`);
    return packageName("npm", name);
  });
}

export function isRecord(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

export const bundledNodePackages = new Set(["npm", "corepack", "npx"]);

export function toolPackages(key: "cargo" | "uv", output: string): Map<string, string[]> {
  const tools = new Map<string, string[]>();
  if (key === "uv" && output.trim() === "No tools installed") return tools;
  let binaries: string[] | undefined;
  for (const line of output.trimEnd().split(/\r?\n/)) {
    if (!line) continue;
    const binary = key === "uv" ? /^- (\S+)$/.exec(line) : /^    (\S+)$/.exec(line);
    if (binary && binaries && !/[\\/]/.test(binary[1]!)) {
      binaries.push(binary[1]!);
      continue;
    }
    const header =
      key === "uv"
        ? /^([\w.-]+) v\d[^\s]*(?: \(.*\))?$/.exec(line)
        : /^([\w-]+) v\d[^\s:]*(?: \(.*\))?:$/.exec(line);
    if (!header) throw new Error(`invalid ${key} listing: ${line}`);
    const name = packageName(key, header[1]!);
    binaries = [];
    if (tools.has(name)) throw new Error(`duplicate ${key} tool: ${name}`);
    tools.set(name, binaries);
  }
  return tools;
}

export function goInstallArg(spec: string): string {
  return packageName("go", spec) === spec ? `${spec}@latest` : spec;
}

type Platform = "win32" | "linux";

export function goDirectory(output: string, platform: Platform) {
  const env = JSON.parse(output);
  const paths = platform === "win32" ? win32 : posix;
  if (!isRecord(env) || typeof env.GOPATH !== "string" || typeof env.GOBIN !== "string")
    throw new Error("invalid go env");
  const root = env.GOPATH.split(paths.delimiter)[0]!;
  const standard = paths.join(root, "bin");
  for (const path of [root, env.GOBIN || standard]) {
    const absolute =
      platform === "win32"
        ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(path)
        : posix.isAbsolute(path);
    if (!absolute || /[\r\n\0]/.test(path) || path.split(/[\\/]/).includes(".."))
      throw new Error(`invalid Go directory: ${path}`);
  }
  const directory = paths.resolve(env.GOBIN || standard);
  return { directory, isDefault: paths.relative(standard, directory) === "" };
}

export function goExecutable(spec: string, platform: Platform): string {
  const path = packageName("go", spec);
  const name = posix.basename(path.replace(/\/v(?:[2-9]|[1-9]\d+)$/, ""));
  return platform === "win32" ? `${name}.exe`.toLowerCase() : name;
}

export function goToolPath(
  output: string,
  filename: string,
  platform: Platform,
): string | undefined {
  const [header, ...lines] = output.split(/\r?\n/);
  if (!header || !/^.+: (?:go\d+\.\d+\S*|devel .+)(?: .*)?$/.test(header))
    throw new Error(`invalid Go build header: ${filename}`);
  const rows = lines.filter((line) => /^\s*path\b/.test(line));
  if (!rows.length) return;
  if (rows.length !== 1 || !/^\tpath\t\S+$/.test(rows[0]!))
    throw new Error(`invalid Go build path: ${filename}`);
  const path = rows[0]!.slice("\tpath\t".length);
  if (!isGoPath(path)) return;
  const expected = platform === "win32" ? filename.toLowerCase() : filename;
  if (goExecutable(path, platform) === expected) return path;
}

export function goConflicts(
  specs: readonly string[],
  unmanagedFiles: readonly string[],
  platform: Platform,
): Set<string> {
  const occupied = new Set(
    unmanagedFiles.map((file) => (platform === "win32" ? file.toLowerCase() : file)),
  );
  const owners = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const spec of specs) {
    const executable = goExecutable(spec, platform);
    const path = packageName("go", spec);
    const previous = owners.get(executable);
    if (occupied.has(executable) || (previous && previous !== path)) conflicts.add(executable);
    owners.set(executable, path);
  }
  return conflicts;
}
