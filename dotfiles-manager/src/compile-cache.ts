import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const COMPILE_FLAGS = ["--compile", "--compile-autoload-package-json", "--aot"];
const CLI_ENTRY = join("src", "main.ts");

export async function compileClis(distDir: string): Promise<void> {
  const distCliDir = process.cwd();
  const entries = await readdir(distCliDir, { withFileTypes: true });
  const exeSuffix = process.platform === "win32" ? ".exe" : "";
  await Promise.all(
    entries.map(async (entry) => {
      const cliDir = join(distCliDir, entry.name);
      if (!entry.isDirectory() || !existsSync(join(cliDir, CLI_ENTRY))) return;
      const buildPath = `${cliDir}.compile${exeSuffix}`;
      const cacheDir = join(
        dirname(distDir),
        ".cache",
        "compile-cache",
        entry.name,
        process.platform,
      );
      await compileWithCache(cliDir, buildPath, cacheDir);
      await rm(cliDir, { recursive: true });
      await rename(buildPath, `${cliDir}${exeSuffix}.executable`);
    }),
  );
}

async function compileWithCache(
  cliDir: string,
  buildPath: string,
  cacheDir: string,
): Promise<void> {
  const cachePath = join(cacheDir, await hashSource(cliDir));
  try {
    await copyFile(cachePath, buildPath);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await installDependencies(cliDir);
  await compile(cliDir, buildPath);
  try {
    await mkdir(cacheDir, { recursive: true });
    await copyFile(buildPath, cachePath);
    await pruneOldEntries(cacheDir, cachePath);
  } catch {
    // A cache write failure must not fail the build.
  }
}

async function installDependencies(cliDir: string): Promise<void> {
  const manifest = Bun.file(join(cliDir, "package.json"));
  if (!(await manifest.exists())) return;
  const { dependencies, optionalDependencies, peerDependencies } = await manifest.json();
  const hasRuntimeDependencies = [dependencies, optionalDependencies, peerDependencies].some(
    (group) => Object.keys(group ?? {}).length > 0,
  );
  if (!hasRuntimeDependencies) return;

  const installArgs = ["install", "--frozen-lockfile", "--production"];
  const isWindowsUnc = process.platform === "win32" && pathToFileURL(cliDir).hostname !== "";
  if (isWindowsUnc) installArgs.push("--backend=copyfile");
  const installer = Bun.spawn([process.execPath, ...installArgs], {
    cwd: cliDir,
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await installer.exited;
  if (exitCode !== 0)
    throw new Error(`Dependency installation failed for ${cliDir}: exit code ${exitCode}`);
}

async function compile(cliDir: string, buildPath: string): Promise<void> {
  const compiled = Bun.spawn(
    [process.execPath, "build", ...COMPILE_FLAGS, join(cliDir, CLI_ENTRY), "--outfile", buildPath],
    { stdout: "inherit", stderr: "inherit" },
  );
  const exitCode = await compiled.exited;
  if (exitCode !== 0) {
    await rm(buildPath, { force: true });
    throw new Error(`bun build --compile failed for ${basename(cliDir)} (exit code ${exitCode})`);
  }
}

async function hashSource(cliDir: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`bun=${process.versions.bun}\n`);
  hasher.update(`flags=${COMPILE_FLAGS.join(" ")}\n`);
  const files: string[] = [];
  async function walk(directory: string, relative: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const childRelative = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) await walk(join(directory, entry.name), childRelative);
      else files.push(childRelative);
    }
  }
  await walk(cliDir, "");
  for (const file of files.sort()) {
    hasher.update(`${file}\n`);
    hasher.update(await readFile(join(cliDir, file)));
  }
  return hasher.digest("hex");
}

// Keeps only the newest binary per CLI name so repeated builds cannot grow
// the cache without bound.
async function pruneOldEntries(cacheDir: string, keepPath: string): Promise<void> {
  for (const entry of await readdir(cacheDir, { withFileTypes: true })) {
    const entryPath = join(cacheDir, entry.name);
    if (entry.isFile() && entryPath !== keepPath) await rm(entryPath, { force: true });
  }
}
