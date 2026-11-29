import assert from "node:assert/strict";
import { renameSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "bun:test";
import { applyLinuxChromeExtensions } from "../extensions.linux-apply";
import { webStoreUpdateUrl } from "../registration";

const managedId = "a".repeat(32);
const externalId = "b".repeat(32);
const userUrlJson = JSON.stringify({ external_update_url: webStoreUpdateUrl });
const terminalProgram = process.platform === "linux" ? Bun.which("script") : null;
const sessionProgram = process.platform === "linux" ? Bun.which("setsid") : null;
const approvalProbe = `
import { confirmLinuxChromeChanges } from ${JSON.stringify(new URL("../extensions.linux-apply.ts", import.meta.url).href)};
const accepted = confirmLinuxChromeChanges([{ operation: "register", id: ${JSON.stringify(managedId)} }]);
console.log("accepted:" + accepted);
`;

test.skipIf(sessionProgram === null)(
  "declines confirmation when there is no controlling terminal",
  () => {
    assert.ok(sessionProgram);
    const result = Bun.spawnSync(
      [sessionProgram, "--wait", process.execPath, "--eval", approvalProbe],
      {
        stdin: new Blob(["y\n"]),
        timeout: 5_000,
      },
    );
    const output = result.stdout.toString();
    assert.equal(result.exitCode, 0, output + result.stderr.toString());
    assert.match(output, /no interactive terminal/);
    assert.match(output, /accepted:false/);
  },
);

describe.skipIf(terminalProgram === null)("Linux Chrome approval with a real terminal", () => {
  test.each([
    { mode: "declined", input: "n", accepted: false },
    { mode: "approved", input: "y", accepted: true },
  ])("handles $mode approval with the hook's stdin redirected", ({ input, accepted }) => {
    assert.ok(terminalProgram);
    const result = Bun.spawnSync(
      [
        terminalProgram,
        "-qec",
        'exec "$CHROME_TEST_BUN" --eval "$CHROME_TEST_SOURCE" </dev/null',
        "/dev/null",
      ],
      {
        env: {
          ...process.env,
          CHROME_TEST_BUN: process.execPath,
          CHROME_TEST_SOURCE: approvalProbe,
        },
        stdin: new Blob([`${input}\n`]),
        timeout: 5_000,
      },
    );
    const output = result.stdout.toString();
    assert.equal(result.exitCode, 0, output + result.stderr.toString());
    assert.match(output, new RegExp(`register ${managedId}`));
    assert.match(output, new RegExp(`accepted:${accepted}`));
  });
});

describe.skipIf(process.platform !== "linux")("isolated Linux Chrome registration", () => {
  let root: string;
  let chromeDirectory: string;
  let directory: string;
  let sharedExtensionsDirectory: string;
  let directoryOwner: number;
  let packageInstalled: boolean;

  beforeEach(async () => {
    packageInstalled = true;
    const fixtures = join(tmpdir(), "work", "dotfiles");
    await mkdir(fixtures, { recursive: true });
    root = await mkdtemp(join(fixtures, "chrome-registration-"));
    chromeDirectory = join(root, "chrome");
    directory = join(chromeDirectory, "extensions");
    sharedExtensionsDirectory = join(root, "shared");
    await mkdir(chromeDirectory);
    await mkdir(sharedExtensionsDirectory);
    await writeFile(join(chromeDirectory, "chrome"), "fixture");
    directoryOwner = (await lstat(chromeDirectory)).uid;
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function apply(
    register: string[],
    unregister: string[],
    run = runUnprivileged,
    confirm: Parameters<typeof applyLinuxChromeExtensions>[1]["confirm"] = () => true,
  ) {
    return applyLinuxChromeExtensions(
      { register, unregister },
      {
        packageInstalled,
        chromeDirectory,
        sharedExtensionsDirectory,
        directoryOwner,
        run,
        confirm,
      },
    );
  }

  test("does not invoke privileged commands when Chrome is absent", async () => {
    await rm(join(chromeDirectory, "chrome"));
    const commands: string[][] = [];
    await apply([managedId], [], (command) => commands.push(command));
    assert.deepEqual(commands, []);
  });

  test("skips a stale Chrome binary when the package is not installed", async () => {
    packageInstalled = false;
    const commands: string[][] = [];
    await apply([managedId], [], (command) => commands.push(command));
    assert.deepEqual(commands, []);
  });

  test("creates a world-readable registration for a missing extension", async () => {
    await apply([managedId], []);
    const filename = join(directory, `${managedId}.json`);
    assert.deepEqual(await readdir(directory), [`${managedId}.json`]);
    assert.equal((await lstat(filename)).mode & 0o777, 0o644);
    assert.deepEqual(JSON.parse(await readFile(filename, "utf8")), {
      dotfiles_managed: true,
      external_update_url: webStoreUpdateUrl,
    });
  });

  test("does not ask for confirmation or invoke privileged commands when there are no changes", async () => {
    await apply([managedId], []);
    const commands: string[][] = [];
    await apply(
      [managedId],
      [],
      (command) => commands.push(command),
      () => {
        assert.fail("a matching registration does not require confirmation");
      },
    );
    assert.deepEqual(commands, []);
  });

  test("presents only pending changes and does not write when approval is declined", async () => {
    await apply([managedId], []);
    await writeFile(join(sharedExtensionsDirectory, `${externalId}.json`), userUrlJson);
    const missingId = "c".repeat(32);
    const commands: string[][] = [];
    const confirmations: unknown[] = [];
    await apply(
      [externalId, missingId],
      [managedId],
      (command) => commands.push(command),
      (changes) => {
        confirmations.push(changes.map(({ operation, id }) => ({ operation, id })));
        return false;
      },
    );
    assert.deepEqual(confirmations, [
      [
        { operation: "register", id: missingId },
        { operation: "unregister", id: managedId },
      ],
    ]);
    assert.deepEqual(commands, []);
    assert.deepEqual(await readdir(directory), [`${managedId}.json`]);
  });

  test("keeps an unmarked registration even when explicitly requested for removal", async () => {
    await mkdir(directory);
    const filename = join(directory, `${externalId}.json`);
    await writeFile(filename, userUrlJson);
    const commands: string[][] = [];
    await apply([externalId], [], (command) => commands.push(command));
    await apply([], [externalId], (command) => commands.push(command));
    assert.deepEqual(commands, []);
    assert.equal(await readFile(filename, "utf8"), userUrlJson);
  });

  test("does not add a second registration for an ID in the alternate system directory", async () => {
    await mkdir(directory);
    const existing = join(sharedExtensionsDirectory, `${externalId}.json`);
    await writeFile(existing, userUrlJson);
    await apply([externalId], []);
    assert.deepEqual(await readdir(directory), []);
    assert.equal(await readFile(existing, "utf8"), userUrlJson);
  });

  test("does not duplicate a shared registration added while confirmation is pending", async () => {
    const filename = join(sharedExtensionsDirectory, `${externalId}.json`);
    const commands: string[][] = [];
    await apply(
      [externalId],
      [],
      (command) => commands.push(command),
      () => {
        writeFileSync(filename, userUrlJson);
        return true;
      },
    );
    assert.deepEqual(commands, []);
    assert.equal(await readFile(filename, "utf8"), userUrlJson);
  });

  test("removes only the requested owned registration", async () => {
    await apply([managedId, externalId], []);
    await apply([], [managedId]);
    assert.deepEqual(await readdir(directory), [`${externalId}.json`]);
  });

  test.each(["different", "identical"] as const)(
    "restores a replacement registration with %s content instead of deleting it",
    async (contents) => {
      await apply([managedId], []);
      const filename = join(directory, `${managedId}.json`);
      const replacement = contents === "identical" ? await readFile(filename, "utf8") : userUrlJson;

      await assert.rejects(
        apply([], [managedId], (command) => {
          renameSync(filename, join(root, "previous-registration.json"));
          writeFileSync(filename, replacement);
          runUnprivileged(command);
        }),
        /1 Chrome extension registration operation/,
      );

      assert.equal(await readFile(filename, "utf8"), replacement);
      assert.deepEqual(await readdir(directory), [`${managedId}.json`]);
    },
  );

  test("does not follow a symlink to the registration directory", async () => {
    await symlink(sharedExtensionsDirectory, directory);
    const commands: string[][] = [];
    await assert.rejects(
      apply([managedId], [], (command) => commands.push(command)),
      /Chrome registration directory must be owned/,
    );
    assert.deepEqual(commands, []);
    assert.deepEqual(await readdir(sharedExtensionsDirectory), []);
  });

  test("does not replace a registration created after the existence check", async () => {
    await mkdir(directory);
    const filename = join(directory, `${externalId}.json`);
    await assert.rejects(
      apply([externalId, managedId], [], (command) => {
        if (command[4] === filename) writeFileSync(filename, userUrlJson);
        runUnprivileged(command);
      }),
      /1 Chrome extension registration operation/,
    );
    assert.equal(await readFile(filename, "utf8"), userUrlJson);
    assert.deepEqual((await readdir(directory)).sort(), [
      `${managedId}.json`,
      `${externalId}.json`,
    ]);
  });
});

function runUnprivileged(command: string[]): void {
  const result = Bun.spawnSync(command);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}
