import { statSync } from "node:fs";
import { win32 } from "node:path";

export function resolvePiMuxExecutable(
  platform = process.platform,
  path = process.env.PATH ?? "",
  isFile = isExistingFile,
): string {
  if (platform !== "win32") return "pi-mux";

  for (const entry of path.split(";")) {
    const directory = entry.replace(/^"(.*)"$/, "$1");
    if (!win32.isAbsolute(directory) || win32.parse(directory).root.length === 1) continue;
    const candidate = win32.join(directory, "pi-mux.exe");
    try {
      if (isFile(candidate)) return candidate;
    } catch {
      continue;
    }
  }
  throw new Error("pi-mux.exe not found on fully qualified Windows PATH directories");
}

function isExistingFile(candidate: string): boolean {
  return statSync(candidate, { throwIfNoEntry: false })?.isFile() ?? false;
}
