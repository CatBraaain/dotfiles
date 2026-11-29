import { closeSync, openSync, readSync, writeSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  readRegistrationPlan,
  type RegistrationPlan,
  validateRegistrationPlan,
  webStoreUpdateUrl,
} from "./registration";

const installedChrome = "/opt/google/chrome";
const sharedExtensions = "/usr/share/google-chrome/extensions";
const registration = JSON.stringify({
  external_update_url: webStoreUpdateUrl,
  dotfiles_managed: true,
});

type Change = { id: string; destination: string } & (
  | { operation: "register" }
  | { operation: "unregister"; identity: string }
);

type Installation = {
  packageInstalled: boolean;
  chromeDirectory: string;
  sharedExtensionsDirectory: string;
  directoryOwner: number;
  confirm: (changes: readonly Change[]) => boolean;
  run: (command: string[]) => void;
};

export async function applyLinuxChromeExtensions(
  plan: RegistrationPlan,
  {
    packageInstalled,
    chromeDirectory,
    sharedExtensionsDirectory,
    directoryOwner,
    confirm,
    run,
  }: Installation,
): Promise<void> {
  validateRegistrationPlan(plan);
  if (!packageInstalled || !(await entryAt(join(chromeDirectory, "chrome")))?.isFile()) return;

  const directory = join(chromeDirectory, "extensions");
  await requireTrustedDirectory(chromeDirectory, directoryOwner);
  if (await entryAt(directory)) await requireTrustedDirectory(directory, directoryOwner);

  const requests = [
    ...plan.register.map((id) => ({ operation: "register", id }) as const),
    ...plan.unregister.map((id) => ({ operation: "unregister", id }) as const),
  ];
  const changes: Change[] = [];
  let failures = 0;
  for (const { operation, id } of requests) {
    try {
      const destination = join(directory, `${id}.json`);
      if (operation === "register") {
        if (await hasRegistration(destination, sharedExtensionsDirectory, id)) continue;
        changes.push({ operation, id, destination });
        continue;
      }
      const existing = await entryAt(destination);
      if (!existing?.isFile() || existing.uid !== BigInt(directoryOwner)) continue;
      if ((await readFile(destination, "utf8")) !== `${registration}\n`) continue;
      changes.push({
        operation,
        id,
        destination,
        identity: `${existing.dev}:${existing.ino}:${existing.uid}`,
      });
    } catch (error) {
      console.error(`Failed to check Chrome extension ${id}:`, error);
      failures++;
    }
  }

  if (changes.length > 0 && confirm(changes)) {
    await requireTrustedDirectory(chromeDirectory, directoryOwner);
    let hasDirectory = (await entryAt(directory)) !== undefined;
    if (hasDirectory) await requireTrustedDirectory(directory, directoryOwner);
    for (const change of changes) {
      try {
        if (change.operation === "register") {
          if (await hasRegistration(change.destination, sharedExtensionsDirectory, change.id))
            continue;
          if (!hasDirectory) {
            run(["/usr/bin/mkdir", "-m", "0755", "--", directory]);
            hasDirectory = true;
          }
          runShell(run, createRegistration, change.destination);
          console.log(`registered ${change.id}`);
        } else {
          runShell(run, removeRegistration, change.destination, change.identity);
          console.log(`unregistered ${change.id}`);
        }
      } catch (error) {
        console.error(`Failed to ${change.operation} Chrome extension ${change.id}:`, error);
        failures++;
      }
    }
  }

  if (failures > 0)
    throw new Error(`${failures} Chrome extension registration operation(s) failed`);
}

async function hasRegistration(
  destination: string,
  sharedExtensionsDirectory: string,
  id: string,
): Promise<boolean> {
  return Boolean(
    (await entryAt(destination)) ?? (await entryAt(join(sharedExtensionsDirectory, `${id}.json`))),
  );
}

async function entryAt(path: string) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function requireTrustedDirectory(path: string, owner: number): Promise<void> {
  const directory = await lstat(path);
  if (!directory.isDirectory() || directory.uid !== owner || (directory.mode & 0o022) !== 0) {
    throw new Error(
      `Chrome registration directory must be owned by its installer and not writable by others: ${path}`,
    );
  }
}

function runShell(
  run: Installation["run"],
  script: string,
  destination: string,
  ...args: string[]
): void {
  run(["/bin/sh", "-c", script, "chrome-extensions", destination, registration, ...args]);
}

const createRegistration = String.raw`
set -eu
destination=$1
temporary=$(/usr/bin/mktemp -- "$destination.dotfiles.XXXXXXXX")
trap '/usr/bin/rm -- "$temporary"' EXIT
printf '%s\n' "$2" > "$temporary"
/usr/bin/chmod 0644 "$temporary"
/usr/bin/ln -T -- "$temporary" "$destination"
`;

const removeRegistration = String.raw`
set -eu
destination=$1
test ! -L "$destination"
test -f "$destination"
quarantine=$(/usr/bin/mktemp -d -- "$destination.dotfiles.XXXXXXXX")
saved="$quarantine/registration"

cleanup() {
    if [ -e "$saved" ] || [ -L "$saved" ]; then
        printf 'Conflicting registration preserved at %s\n' "$saved" >&2
    else
        /usr/bin/rmdir -- "$quarantine"
    fi
}
trap cleanup EXIT

/usr/bin/mv -T -- "$destination" "$saved"
if [ ! -L "$saved" ] && [ -f "$saved" ] &&
    [ "$(/usr/bin/stat -c '%d:%i:%u' -- "$saved")" = "$3" ] &&
    printf '%s\n' "$2" | /usr/bin/cmp -s - "$saved"; then
    /usr/bin/rm -- "$saved"
else
    /usr/bin/mv -nT -- "$saved" "$destination"
    printf 'Registration changed before removal: %s\n' "$destination" >&2
    exit 1
fi
`;

function isChromePackageInstalled(): boolean {
  const { exitCode, stdout } = Bun.spawnSync(
    [
      "/usr/bin/dpkg-query",
      "--admindir=/var/lib/dpkg",
      "-W",
      "--showformat=${db:Status-Status}",
      "google-chrome-stable",
    ],
    { stderr: "ignore" },
  );
  return exitCode === 0 && stdout.toString().trim() === "installed";
}

function runWithSudo(command: string[]): void {
  const { exitCode } = Bun.spawnSync(["sudo", "--", ...command], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (exitCode !== 0) throw new Error(`${command[0]} exited with code ${exitCode}`);
}

export function confirmLinuxChromeChanges(
  changes: readonly Pick<Change, "operation" | "id">[],
): boolean {
  let terminal: number;
  try {
    terminal = openSync("/dev/tty", "r+");
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      !["ENXIO", "ENODEV", "ENOENT", "ENOTTY", "EACCES"].includes(String(error.code))
    ) {
      throw error;
    }
    console.log("Skipping system-wide Chrome extension changes: no interactive terminal");
    return false;
  }

  try {
    const operations = changes.map(({ operation, id }) => `  ${operation} ${id}`).join("\n");
    writeSync(
      terminal,
      `\nChrome extension changes for all users of this Chrome:\n${operations}\nApply these changes? [y/N] `,
    );
    const answer = Buffer.alloc(16);
    let length = 0;
    while (length < answer.length) {
      if (readSync(terminal, answer, length, 1, null) === 0) return false;
      if (answer[length] === 10)
        return answer.toString("utf8", 0, length).trim().toLowerCase() === "y";
      length++;
    }
    return false;
  } finally {
    closeSync(terminal);
  }
}

async function applyConfiguredChromeExtensions(projectRoot: string): Promise<void> {
  const markingUrl = pathToFileURL(join(projectRoot, "undotfiles", "install", "marking.ts"));
  const { readInstallProfile }: typeof import("../../undotfiles/install/marking") = await import(
    markingUrl.href
  );
  const profile = await readInstallProfile(() => Bun.file(join(projectRoot, ".env")).text()).catch(
    () => undefined,
  );
  if (profile !== "personal" || !isChromePackageInstalled()) return;
  if (!(await entryAt(join(installedChrome, "chrome")))?.isFile()) return;

  const vendorDirectory = dirname(installedChrome);
  await requireTrustedDirectory(dirname(vendorDirectory), 0);
  await requireTrustedDirectory(vendorDirectory, 0);
  await applyLinuxChromeExtensions(await readRegistrationPlan(), {
    packageInstalled: true,
    chromeDirectory: installedChrome,
    sharedExtensionsDirectory: sharedExtensions,
    directoryOwner: 0,
    confirm: confirmLinuxChromeChanges,
    run: runWithSudo,
  });
}

if (import.meta.main && process.platform === "linux") {
  const dist = process.env.DOTFILES_DIST_DIR;
  if (!dist) throw new Error("Chrome extensions must run as a dotfiles apply hook");
  await applyConfiguredChromeExtensions(dirname(dist));
}
