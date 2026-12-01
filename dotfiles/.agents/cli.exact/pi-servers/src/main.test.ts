import { afterAll, beforeAll, test } from "bun:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const isWindows = process.platform === "win32";
const posixTest = test.skipIf(isWindows);
const windowsTest = test.skipIf(!isWindows);
const CLEAN_EXIT = { exitCode: 0, stdout: "", stderr: "" };
const UPDATE_TASK_ARG = "update";
const UPDATE_LOCK_PIPE = "\\\\.\\pipe\\pi-update";
const LOG_ARGS = 'printf "%s\\n" "$@" >> "$PROBE_LOG"\n';
const STUB_STDOUT_LINE = "stub-ran";
const STUB_MAX_WAIT_SECONDS = 30;
const PI_SERVERS_PROCESS_TIMEOUT_MS = 5000;
const PI_SERVERS_TEST_TIMEOUT_MS = 10_000;
const WINDOWS_UPDATE_TEST_TIMEOUT_MS = 30_000;

let windowsStubDir: string | undefined;

if (isWindows) {
  beforeAll(async () => {
    windowsStubDir = mkdtempSync(join(tmpdir(), "pi-servers-windows-stubs-"));
    mkdirSync(join(windowsStubDir, "dist"));
    const provided = process.env.PI_SERVERS_ARGV_STUB_BIN;
    if (provided) {
      copyFileSync(provided, windowsStubPath(windowsStubDir));
      return;
    }
    const source = join(windowsStubDir, "log-args.ts");
    writeFileSync(
      source,
      'import { appendFileSync } from "node:fs";\n' +
        'appendFileSync(process.env.PROBE_LOG!, process.argv.slice(2).join("\\n") + "\\n");\n' +
        `process.stdout.write("${STUB_STDOUT_LINE}\\n");\n` +
        'if (process.env.STUB_STDERR) process.stderr.write(process.env.STUB_STDERR + "\\n");\n' +
        'process.exitCode = Number(process.env.STUB_EXIT_CODE ?? "0");\n',
    );
    const build = Bun.spawn(
      [
        process.execPath,
        "build",
        "--compile",
        source,
        "--outfile",
        windowsStubPath(windowsStubDir),
      ],
      { cwd: windowsStubDir, stdout: "ignore", stderr: "pipe", timeout: 20_000 },
    );
    const [exitCode, stderr] = await Promise.all([build.exited, new Response(build.stderr).text()]);
    assert.equal(exitCode, 0, stderr);
  }, 25_000);

  afterAll(() => {
    if (windowsStubDir) removeTestDirectory(windowsStubDir);
  });
}

function getPiServersCommand(args: string[]): string[] {
  if (process.env.PI_SERVERS_BIN) return [process.env.PI_SERVERS_BIN, ...args];
  return [process.execPath, join(import.meta.dir, "main.ts"), ...args];
}

function writeBrowseStub(home: string): void {
  const cliDir = join(home, ".agents", "cli");
  mkdirSync(cliDir, { recursive: true });
  if (isWindows) {
    installArgvStub(join(cliDir, "browse"));
    return;
  }
  writeShStub(join(cliDir, "browse"), `${LOG_ARGS}echo ${STUB_STDOUT_LINE}\n`);
}

function writeBrowseStopStub(home: string): void {
  const cliDir = join(home, ".agents", "cli");
  mkdirSync(cliDir, { recursive: true });
  if (isWindows) {
    installArgvStub(join(cliDir, "browse"));
    return;
  }
  writeShStub(
    join(cliDir, "browse"),
    `${LOG_ARGS}printf "%s\\n" "$STUB_STDERR" >&2\nexit "\${STUB_EXIT_CODE:-0}"\n`,
  );
}

async function runScript(
  env: Record<string, string>,
  args: string[] = [],
): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  const child = Bun.spawn(getPiServersCommand(args), {
    cwd: env.HOME,
    env: {
      ...(isWindows ? { SystemRoot: process.env.SystemRoot, USERPROFILE: env.HOME } : {}),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: PI_SERVERS_PROCESS_TIMEOUT_MS,
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

test(
  "launches browse server start when browse exists",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-servers-browse-"));
    const spawnLog = join(home, "spawn.log");
    writeBrowseStub(home);

    const serverLog = join(home, "pi", "web-search", "camoufox-server.log");
    mkdirSync(dirname(serverLog), { recursive: true });
    writeFileSync(serverLog, "existing\n");

    try {
      const result = await runScript({
        HOME: home,
        PATH: home,
        TMPDIR: home,
        XDG_CACHE_HOME: home,
        PROBE_LOG: spawnLog,
      });
      assert.deepEqual(result, CLEAN_EXIT);
      assert.deepEqual(await waitForLogLines(spawnLog, 2), ["server", "start"]);
      assert.deepEqual(await waitForLogLines(serverLog, 2), ["existing", STUB_STDOUT_LINE]);
    } finally {
      removeTestDirectory(home);
    }
  },
  PI_SERVERS_TEST_TIMEOUT_MS,
);

test(
  "does not launch browse server start when browse is missing",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-servers-browse-"));
    const spawnLog = join(home, "spawn.log");

    try {
      const result = await runScript({
        HOME: home,
        PATH: home,
        TMPDIR: home,
        XDG_CACHE_HOME: home,
        PROBE_LOG: spawnLog,
      });
      assert.deepEqual(result, CLEAN_EXIT);
      await assertNothingLogged(spawnLog);
    } finally {
      removeTestDirectory(home);
    }
  },
  PI_SERVERS_TEST_TIMEOUT_MS,
);

test(
  "launches browse server start when start is explicit",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-servers-browse-"));
    const spawnLog = join(home, "spawn.log");
    writeBrowseStub(home);
    try {
      const result = await runScript(
        {
          HOME: home,
          PATH: home,
          TMPDIR: home,
          XDG_CACHE_HOME: home,
          PROBE_LOG: spawnLog,
        },
        ["start"],
      );
      assert.deepEqual(result, CLEAN_EXIT);
      assert.deepEqual(await waitForLogLines(spawnLog, 2), ["server", "start"]);
    } finally {
      removeTestDirectory(home);
    }
  },
  PI_SERVERS_TEST_TIMEOUT_MS,
);

test("passes browse server stop exit code and waits for completion", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-servers-stop-"));
  const spawnLog = join(home, "spawn.log");
  writeBrowseStopStub(home);
  try {
    const result = await runScript(
      { HOME: home, PATH: home, PROBE_LOG: spawnLog, STUB_EXIT_CODE: "3" },
      ["stop"],
    );
    assert.equal(result.exitCode, 3);
    assert.deepEqual(readLogLines(spawnLog), ["server", "stop"]);
  } finally {
    removeTestDirectory(home);
  }
});

test("does not launch browse server stop when browse is missing", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-servers-stop-"));
  const spawnLog = join(home, "spawn.log");
  try {
    const result = await runScript({ HOME: home, PATH: home, PROBE_LOG: spawnLog }, ["stop"]);
    assert.deepEqual(result, CLEAN_EXIT);
    await assertNothingLogged(spawnLog);
  } finally {
    removeTestDirectory(home);
  }
});

test("passes browse server stop stderr through unchanged", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-servers-stop-"));
  const spawnLog = join(home, "spawn.log");
  writeBrowseStopStub(home);
  try {
    const result = await runScript(
      { HOME: home, PATH: home, PROBE_LOG: spawnLog, STUB_STDERR: "stop-error" },
      ["stop"],
    );
    assert.equal(result.exitCode, 0);
    assert.equal(result.stderr, "stop-error\n");
  } finally {
    removeTestDirectory(home);
  }
});

test("prints usage and exits 1 for an unknown argument", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-servers-invalid-"));
  try {
    const result = await runScript({ HOME: home, PATH: home }, ["invalid"]);
    assert.deepEqual(result, {
      exitCode: 1,
      stdout: "",
      stderr: "usage: pi-servers [start | stop]\n",
    });
  } finally {
    removeTestDirectory(home);
  }
});

posixTest("runs with-lock -n <name> pi update --all when with-lock is installed", async () => {
  const fixture = createShStubHome({ "bin/pi": LOG_ARGS, ".agents/cli/with-lock": LOG_ARGS });
  try {
    assert.deepEqual(await runScript(fixture.env), CLEAN_EXIT);

    const expectedArgs = [
      "-n",
      `${fixture.env.TMPDIR}/pi-update.lock`,
      join(fixture.bin, "pi"),
      "update",
      "--all",
    ];
    assert.deepEqual(await waitForLogLines(fixture.spawnLog, expectedArgs.length), expectedArgs);
  } finally {
    rmSync(fixture.home, { recursive: true, force: true });
  }
});

posixTest("skips pi update when with-lock is not installed", async () => {
  const fixture = createShStubHome({ "bin/pi": LOG_ARGS });
  try {
    assert.deepEqual(await runScript(fixture.env), CLEAN_EXIT);
    await assertNothingLogged(fixture.spawnLog);
  } finally {
    rmSync(fixture.home, { recursive: true, force: true });
  }
});

posixTest("skips pi update when pi is unavailable", async () => {
  const fixture = createShStubHome({ ".agents/cli/with-lock": LOG_ARGS });
  try {
    assert.deepEqual(await runScript(fixture.env), CLEAN_EXIT);
    await assertNothingLogged(fixture.spawnLog);
  } finally {
    rmSync(fixture.home, { recursive: true, force: true });
  }
});

posixTest("does not run pi update for the update argument outside windows", async () => {
  const fixture = createShStubHome({ "bin/pi": LOG_ARGS, ".agents/cli/with-lock": LOG_ARGS });
  try {
    assert.deepEqual(await runScript(fixture.env, [UPDATE_TASK_ARG]), CLEAN_EXIT);
    await assertNothingLogged(fixture.spawnLog);
  } finally {
    rmSync(fixture.home, { recursive: true, force: true });
  }
});

windowsTest(
  "runs only one pi update while the pipe is held even with with-lock.exe installed",
  async () => {
    const fixture = createPiUpdateFixture();
    try {
      installPiLauncher(fixture.bin);
      const cliDir = join(fixture.home, ".agents", "cli");
      mkdirSync(cliDir, { recursive: true });
      installArgvStub(join(cliDir, "with-lock"));
      await waitForUpdateLockReleased();

      assert.deepEqual(await runScript(fixture.env), CLEAN_EXIT);
      assert.deepEqual(await waitForLogLines(fixture.spawnLog, 1), ["update --all"]);

      const contenders = await Promise.all([
        runScript(fixture.env, [UPDATE_TASK_ARG]),
        runScript(fixture.env, [UPDATE_TASK_ARG]),
      ]);
      assert.deepEqual(contenders, [CLEAN_EXIT, CLEAN_EXIT]);
      assert.equal(await tryListen(UPDATE_LOCK_PIPE), false, "the first update is still running");
      assert.deepEqual(readLogLines(fixture.spawnLog), ["update --all"]);
    } finally {
      writeFileSync(fixture.releaseFile, "");
      await waitForUpdateLockReleased();
      removeTestDirectory(fixture.home);
    }
  },
  WINDOWS_UPDATE_TEST_TIMEOUT_MS,
);

windowsTest(
  "runs pi update --all again after the previous update exited",
  async () => {
    const fixture = createPiUpdateFixture();
    try {
      installPiLauncher(fixture.bin);
      await waitForUpdateLockReleased();
      assert.deepEqual(await runScript(fixture.env), CLEAN_EXIT);
      await waitForLogLines(fixture.spawnLog, 1);
      writeFileSync(fixture.releaseFile, "");
      await waitForUpdateLockReleased();

      assert.deepEqual(await runScript(fixture.env), CLEAN_EXIT);
      assert.deepEqual(await waitForLogLines(fixture.spawnLog, 2), [
        "update --all",
        "update --all",
      ]);
    } finally {
      writeFileSync(fixture.releaseFile, "");
      await waitForUpdateLockReleased();
      removeTestDirectory(fixture.home);
    }
  },
  WINDOWS_UPDATE_TEST_TIMEOUT_MS,
);

function createShStubHome(stubs: Record<string, string>): {
  home: string;
  bin: string;
  env: Record<string, string>;
  spawnLog: string;
} {
  const home = mkdtempSync(join(tmpdir(), "pi-servers-update-"));
  const bin = join(home, "bin");
  const spawnLog = join(home, "spawn.log");
  mkdirSync(bin, { recursive: true });
  for (const [relativePath, body] of Object.entries(stubs)) {
    const path = join(home, relativePath);
    mkdirSync(dirname(path), { recursive: true });
    writeShStub(path, body);
  }
  return {
    home,
    bin,
    env: { HOME: home, PATH: bin, TMPDIR: home, PROBE_LOG: spawnLog },
    spawnLog,
  };
}

function writeShStub(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}`);
  chmodSync(path, 0o755);
}

function installArgvStub(path: string): string {
  assert.ok(windowsStubDir);
  const exePath = `${path}.exe`;
  copyFileSync(windowsStubPath(windowsStubDir), exePath);
  return exePath;
}

function windowsStubPath(dir: string): string {
  return join(dir, "dist", "log-args.exe");
}

function removeTestDirectory(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}

function installPiLauncher(bin: string): void {
  assert.ok(windowsStubDir);
  const providedBinary = process.env.WINDOWS_PI_BIN;
  const binary = providedBinary ?? join(windowsStubDir, "pi.exe");
  if (!providedBinary && !existsSync(binary)) {
    const source = join(import.meta.dir, "../../../../../undotfiles/install/windows-pi.ts");
    const result = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--compile",
        "--no-compile-autoload-dotenv",
        "--no-compile-autoload-bunfig",
        source,
        "--outfile",
        binary,
      ],
      {
        stdout: "ignore",
        stderr: "pipe",
        timeout: 20_000,
      },
    );
    assert.equal(result.exitCode, 0, result.stderr.toString());
  }

  copyFileSync(binary, join(bin, "pi.exe"));
}

function createPiUpdateFixture(): {
  home: string;
  bin: string;
  env: { HOME: string; PATH: string; PROBE_LOG: string; PROBE_RELEASE: string };
  spawnLog: string;
  releaseFile: string;
} {
  const node = Bun.which("node.exe");
  assert.ok(node, "Node.js is required for Windows update tests");
  const home = mkdtempSync(join(tmpdir(), "pi-servers-update-"));
  const bin = join(home, "bin");
  const spawnLog = join(home, "spawn.log");
  const releaseFile = join(home, "release");
  const packageDirectory = join(bin, "node_modules", "@earendil-works", "pi-coding-agent");
  mkdirSync(packageDirectory, { recursive: true });
  writeFileSync(
    join(packageDirectory, "package.json"),
    JSON.stringify({
      name: "@earendil-works/pi-coding-agent",
      bin: { pi: "update.js" },
    }),
  );
  writeFileSync(
    join(packageDirectory, "update.js"),
    `const { appendFileSync, existsSync } = require("node:fs");
appendFileSync(process.env.PROBE_LOG, process.argv.slice(2).join(" ") + "\\n");
const deadline = Date.now() + ${STUB_MAX_WAIT_SECONDS} * 1000;
const timer = setInterval(() => {
  if (existsSync(process.env.PROBE_RELEASE) || Date.now() >= deadline) clearInterval(timer);
}, 20);`,
  );
  return {
    home,
    bin,
    env: {
      HOME: home,
      PATH: `${bin};${dirname(node)}`,
      PROBE_LOG: spawnLog,
      PROBE_RELEASE: releaseFile,
    },
    spawnLog,
    releaseFile,
  };
}

async function assertNothingLogged(spawnLog: string): Promise<void> {
  await Bun.sleep(150);
  assert.equal(existsSync(spawnLog), false);
}

function readLogLines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean) : [];
}

async function waitForLogLines(path: string, count: number): Promise<string[]> {
  await waitFor(
    () => readLogLines(path).length >= count,
    5000,
    `expected at least ${count} lines in ${path}`,
  );
  return readLogLines(path);
}

async function waitForUpdateLockReleased(): Promise<void> {
  const deadline = Date.now() + 10000;
  let isReleased = false;
  while (!isReleased && Date.now() < deadline) {
    isReleased = await tryListen(UPDATE_LOCK_PIPE);
    if (!isReleased) await Bun.sleep(50);
  }
  assert.ok(isReleased, "update lock was not released");
}

function tryListen(address: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer((socket) => socket.destroy());
    probe.once("error", () => resolve(false));
    probe.listen(address, () => probe.close(() => resolve(true)));
  });
}

async function waitFor(
  condition: () => boolean,
  timeoutMs: number,
  message: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await Bun.sleep(10);
  }
  assert.ok(condition(), message);
}
