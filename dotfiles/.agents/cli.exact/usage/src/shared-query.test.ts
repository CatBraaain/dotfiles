import { afterAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ADAPTERS } from "./adapters";
import { connectToPeer, LOOPBACK, serveLocalQuery } from "./local-channel";
import { queryBatch } from "./query-batch";
import {
  openQueryDirectory,
  posixQueryStatePath,
  publishPeer,
  readPeer,
  removePeer,
} from "./query-rendezvous";
import { runtimeContext } from "./runtime-context";
import { queryRequestedProviders, type ProviderRequest } from "./shared-query";
import type { UsageResult } from "./summary";
import { isPhysicalWindowsDriveRoot } from "./windows-query-directory";

const fixture = fileURLToPath(new URL("./shared-query-fixture.ts", import.meta.url));
const fixtureRoots: string[] = [];
const processTimeoutMs = 15_000;
const authKey = (key: string) => ({ type: "api_key", key });

async function setup() {
  const base = process.env.USAGE_TEST_ROOT ?? tmpdir();
  const root = await mkdtemp(join(base, "usage-ipc-test-"));
  fixtureRoots.push(root);
  const directory = join(root, "private");
  const audit = join(directory, "test-audit");
  let homes = 0;

  async function home(credentials: Record<string, unknown>, defaultProvider?: string) {
    const path = join(root, `home-${homes++}`);
    await mkdir(join(path, ".pi", "agent"), { recursive: true });
    await saveAuth(path, credentials);
    if (defaultProvider) {
      await writeFile(
        join(path, ".pi", "agent", "settings.json"),
        JSON.stringify({ defaultProvider }),
      );
    }
    return path;
  }

  async function call(
    homeDir: string,
    args: string[],
    variables: NodeJS.ProcessEnv = {},
    runtimeFlags: string[] = [],
    compiledEntry?: string,
  ) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...variables,
      HOME: homeDir,
      USAGE_TEST_DIRECTORY: directory,
    };
    if (variables.ZAI_API_KEY === undefined) delete env.ZAI_API_KEY;
    const launcher = compiledEntry
      ? [compiledEntry]
      : [process.execPath, "--no-env-file", ...runtimeFlags, fixture];
    const child = Bun.spawn([...launcher, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  }

  async function calls(providerId: string) {
    try {
      const log = await readFile(audit, "utf8");
      return log.split("\n").filter((line) => line === `${providerId} started`).length;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return 0;
    }
  }

  return { root, directory, home, call, calls, audit };
}

async function waitForAudit(audit: string, pattern: RegExp): Promise<void> {
  const deadlineMs = performance.now() + 5_000;
  while (performance.now() < deadlineMs) {
    const log = await Bun.file(audit)
      .text()
      .catch(() => "");
    if (pattern.test(log)) return;
    await Bun.sleep(15);
  }
  assert.fail(`Missing fixture event: ${pattern}`);
}

function zaiRequest(key: string): ProviderRequest {
  const authorization = `Bearer ${key}`;
  return {
    providerId: "zai",
    resolution: {
      status: "resolved",
      type: "api_key",
      auth: {
        apiKey: key,
        headers: { Authorization: authorization },
        secrets: [key, authorization],
      },
    },
  };
}

async function saveAuth(home: string, credentials: Record<string, unknown>) {
  await writeFile(join(home, ".pi", "agent", "auth.json"), JSON.stringify(credentials));
}

afterAll(async () => {
  await Bun.sleep(1_100);
  await Promise.all(fixtureRoots.map((root) => rm(root, { recursive: true, force: true })));
});

describe("query rendezvous location", () => {
  it.skipIf(process.platform !== "linux")(
    "scopes Linux loopback rendezvous to the kernel boot and network namespace",
    async () => {
      const [bootId, networkNamespace] = await Promise.all([
        readFile("/proc/sys/kernel/random/boot_id", "utf8"),
        readlink("/proc/self/ns/net"),
      ]);
      assert.ok(runtimeContext().includes(JSON.stringify([bootId.trim(), networkNamespace])));
    },
  );

  it.skipIf(process.platform === "win32")(
    "chooses a stable directory under the system account home",
    async () => {
      const { directory } = await setup();
      assert.equal(posixQueryStatePath("/home/account"), "/home/account/.usage-ipc-v2");
      assert.throws(() => posixQueryStatePath("/"));
      assert.throws(() => posixQueryStatePath("relative-home"));
      assert.throws(() => posixQueryStatePath("/tmp/account"));
      assert.equal(openQueryDirectory(directory), directory);
      assert.equal((await stat(directory)).mode & 0o777, 0o700);
    },
  );

  it("does not replace or remove unknown files at a rendezvous location", async () => {
    const { directory } = await setup();
    openQueryDirectory(directory);
    const path = join(directory, "test.peer");
    await writeFile(path, "not-a-peer", { mode: 0o600 });
    assert.throws(() => publishPeer(path, { port: 1024, key: randomBytes(32) }), {
      code: "EEXIST",
    });
    assert.throws(() => removePeer(path));
    assert.equal(await readFile(path, "utf8"), "not-a-peer");
  });

  it("requires the drive mount point and the drive letter to resolve to the same physical volume root", () => {
    const volume = "Volume{01234567-89ab-cdef-0123-456789abcdef}";
    const volumePath = "\\\\?\\" + volume + "\\";
    const device = "\\Device\\HarddiskVolume4";
    const lookup = (
      target: string | undefined,
      resolvedDevice: string | undefined,
      driveType = 3,
    ) => ({
      driveType: () => driveType,
      volumeName: () => volumePath,
      deviceTarget: (name: string) => (name === volume ? resolvedDevice : target),
    });
    assert.equal(isPhysicalWindowsDriveRoot("C:\\", lookup(device, device)), true);
    assert.equal(
      isPhysicalWindowsDriveRoot("X:\\", lookup("\\??\\C:\\unverified\\alias", device)),
      false,
    );
    assert.equal(isPhysicalWindowsDriveRoot("X:\\", lookup("\\??\\C:\\", device)), false);
    assert.equal(
      isPhysicalWindowsDriveRoot("X:\\", lookup(device, "\\Device\\HarddiskVolume8")),
      false,
    );
    assert.equal(isPhysicalWindowsDriveRoot("X:\\", lookup(device, undefined)), false);
    assert.equal(isPhysicalWindowsDriveRoot("X:\\", lookup(undefined, device)), false);
    assert.equal(isPhysicalWindowsDriveRoot("X:\\", lookup(device, device, 4)), false);
    assert.equal(isPhysicalWindowsDriveRoot("\\\\host\\share\\", lookup(device, device)), false);
  });
});

describe("short-lived usage helper processes", () => {
  it(
    "shares canonical aliases, provider order and output formats across simultaneous callers",
    async () => {
      const { home, call, calls } = await setup();
      const auth = { commandcode: authKey("slow-fixture-command"), zai: authKey("fixture-zai") };
      const zaiFirst = await home(auth, "zai");
      const commandFirst = await home(auth, "command-code");
      const [human, json, reordered] = await Promise.all([
        call(zaiFirst, ["zai", "command-code"], { UNRELATED_TEST_VALUE: "one" }),
        call(commandFirst, ["commandcode", "zai", "--json"], { UNRELATED_TEST_VALUE: "two" }),
        call(zaiFirst, ["--json", "commandcode", "command-code", "zai"]),
      ]);
      assert.equal(human.code, 0, human.stderr);
      assert.equal(json.code, 0, json.stderr);
      assert.equal(reordered.code, 0, reordered.stderr);
      assert.match(human.stdout, /^\s+short[^\n]*\nZ\.AI[^\n]*\nCommand/m);
      const ids = ({ stdout }: { stdout: string }) =>
        JSON.parse(stdout).map((row: { provider: string }) => row.provider);
      assert.deepEqual(ids(json), ["commandcode", "zai"]);
      assert.deepEqual(ids(reordered), ["zai", "commandcode"]);
      assert.equal(await calls("commandcode"), 1);
      assert.equal(await calls("zai"), 1);
    },
    processTimeoutMs,
  );

  it(
    "reuses an all-success result from final settlement without extending its lifetime",
    async () => {
      const { home, call, calls, audit } = await setup();
      const path = await home({
        commandcode: authKey("slow-fixture-command"),
        zai: authKey("empty-fixture-zai"),
      });
      const first = await call(path, ["--json"]);
      assert.equal(first.code, 0, first.stderr);
      const firstExitAtMs = Date.now();
      await Bun.sleep(150);
      const hitLaunchAtMs = Date.now();
      const reused = await call(path, ["--json"]);
      const hitTrace = await readFile(audit, "utf8");
      const settledAtMs = Number(/^settled (\d+)$/m.exec(hitTrace)?.[1]);
      const acceptTimes = Array.from(hitTrace.matchAll(/^accepted (\d+)$/gm), (entry) =>
        Number(entry[1]),
      );
      const hitAtMs = acceptTimes[1] ?? NaN;
      const ageMs = hitAtMs - settledAtMs;
      const trace = `settled=${settledAtMs} first-exit=+${firstExitAtMs - settledAtMs}ms hit-launch=+${hitLaunchAtMs - settledAtMs}ms hit-accepted=+${ageMs}ms`;
      if (process.env.USAGE_TEST_TIMING === "1") console.log(trace);
      assert.deepEqual(reused, first);
      assert.equal(await calls("zai"), 1, trace);
      assert.ok(ageMs >= 0 && ageMs < 1_000, trace);
      await Bun.sleep(Math.max(0, settledAtMs + 1_050 - Date.now()));
      const fresh = await call(path, ["--json"]);
      assert.deepEqual(fresh, first);
      assert.equal(await calls("zai"), 2);
      assert.equal(await calls("commandcode"), 2);
    },
    processTimeoutMs,
  );

  it(
    "gives all waiters a partial failure but never reuses it for a new caller",
    async () => {
      const { home, call, calls } = await setup();
      const path = await home({
        commandcode: authKey("slow-fail-fixture-command"),
        zai: authKey("fixture-zai"),
      });
      const [first, joined] = await Promise.all([call(path, ["--json"]), call(path, ["--json"])]);
      assert.equal(first.code, 0, first.stderr);
      assert.deepEqual(joined, first);
      assert.match(first.stdout, /"long": null/);
      assert.match(first.stdout, /"long": 75/);
      assert.equal(await calls("commandcode"), 1);
      const fresh = await call(path, ["--json"]);
      assert.deepEqual(fresh, first);
      assert.equal(await calls("commandcode"), 2);
      assert.equal(await calls("zai"), 2);
    },
    processTimeoutMs,
  );

  it(
    "resolves alias-specific credentials before consulting an existing result",
    async () => {
      const { home, call, calls } = await setup();
      const path = await home({
        commandcode: authKey("fixture-command"),
        "command-code": authKey("alternate-fixture-command"),
      });
      const canonical = await call(path, ["command-code", "commandcode", "--json"]);
      const alias = await call(path, ["command-code", "--json"]);
      assert.equal(canonical.code, 0, canonical.stderr);
      assert.equal(alias.code, 0, alias.stderr);
      assert.match(canonical.stdout, /"long": 75/);
      assert.match(alias.stdout, /"long": 25/);
      assert.equal(await calls("commandcode"), 2);
    },
    processTimeoutMs,
  );

  it(
    "resolves an environment credential in the caller and sends it over the channel",
    async () => {
      const { home, call, calls } = await setup();
      const path = await home({});
      const response = await call(path, ["--json"], { ZAI_API_KEY: "alternate-fixture-env" });
      assert.equal(response.code, 0, response.stderr);
      assert.match(response.stdout, /"long": 25/);
      assert.equal(await calls("zai"), 1);
    },
    processTimeoutMs,
  );

  it(
    "omits a huge unused OAuth refresh without losing either provider result",
    async () => {
      const { home, call, calls } = await setup();
      const path = await home({
        commandcode: authKey("fixture-command"),
        zai: {
          type: "oauth",
          access: "oversized-refresh",
          refresh: "refresh-must-stay-local".repeat(50_000),
          expires: Date.now() + 60_000,
        },
      });
      const response = await call(path, ["--json"]);
      assert.equal(response.code, 0, response.stderr);
      assert.deepEqual(
        JSON.parse(response.stdout).map(({ long }: { long: number }) => long),
        [75, 75],
      );
      assert.equal(await calls("zai"), 1);
      assert.equal(await calls("commandcode"), 1);
    },
    processTimeoutMs,
  );

  it(
    "preserves near-limit redaction secrets without exceeding the authenticated frame cap",
    async () => {
      const { home, call } = await setup();
      const oauth = {
        type: "oauth",
        access: "carry-redaction",
        refresh: "\ufffd".repeat(65_500),
        expires: Date.now() + 60_000,
      };
      const path = await home({
        "openai-codex": { ...oauth, accountId: "fixture-account" },
        commandcode: oauth,
        zai: oauth,
      });
      const response = await call(path, ["--json"]);
      assert.equal(response.code, 0, response.stderr);
      assert.deepEqual(
        JSON.parse(response.stdout).map(({ long }: { long: number }) => long),
        [75, 75, 75],
      );
    },
    processTimeoutMs,
  );

  it(
    "does not reuse an authorized result after the caller resolves an expired credential",
    async () => {
      const { home, call, calls } = await setup();
      const oauth = {
        type: "oauth",
        access: "fixture-access",
        refresh: "fixture-refresh",
        expires: Date.now() + 60_000,
      };
      const path = await home({ zai: oauth });
      const authorized = await call(path, ["zai", "--json"]);
      assert.equal(authorized.code, 0, authorized.stderr);
      await saveAuth(path, { zai: { ...oauth, expires: 0 } });
      const expired = await call(path, ["zai", "--json"]);
      assert.equal(expired.code, 1);
      assert.equal(expired.stderr, "");
      assert.match(expired.stdout, /"long": null/);
      assert.equal(await calls("zai"), 1);
    },
    processTimeoutMs,
  );

  it(
    "keeps different provider sets independent",
    async () => {
      const { home, call, calls } = await setup();
      const path = await home({
        commandcode: authKey("pending-fixture-command"),
        zai: authKey("fixture-zai"),
      });
      const [one, both] = await Promise.all([
        call(path, ["commandcode", "--json"]),
        call(path, ["--json"]),
      ]);
      assert.equal(one.code, 0, one.stderr);
      assert.equal(both.code, 0, both.stderr);
      assert.equal(JSON.parse(one.stdout).length, 1);
      assert.equal(JSON.parse(both.stdout).length, 2);
      assert.equal(await calls("commandcode"), 2);
      assert.equal(await calls("zai"), 1);
    },
    processTimeoutMs,
  );

  it(
    "keeps different worker time zones independent",
    async () => {
      const { home, call, calls } = await setup();
      const path = await home({ zai: authKey("pending-fixture-zai") });
      const [utc, pacific] = await Promise.all([
        call(path, ["zai", "--json"], { TZ: "UTC" }),
        call(path, ["zai", "--json"], { TZ: "America/Los_Angeles" }),
      ]);
      assert.equal(utc.code, 0, utc.stderr);
      assert.equal(pacific.code, 0, pacific.stderr);
      assert.match(utc.stdout, /T00:00:00\+00:00/);
      assert.match(pacific.stdout, /T00:00:00-07:00/);
      assert.equal(await calls("zai"), 2);
    },
    processTimeoutMs,
  );

  it(
    "keeps different implicit proxy settings independent",
    async () => {
      const { home, call, calls } = await setup();
      const path = await home({ zai: authKey("pending-fixture-zai") });
      const results = await Promise.all([
        call(path, ["zai", "--json"], { https_proxy: "http://first.invalid" }),
        call(path, ["zai", "--json"], { https_proxy: "http://second.invalid" }),
      ]);
      for (const result of results) assert.equal(result.code, 0, result.stderr);
      assert.equal(await calls("zai"), 2);
    },
    processTimeoutMs,
  );

  it(
    "inherits and separates Bun HTTP concurrency settings from each caller",
    async () => {
      const { home, call, calls } = await setup();
      const path = await home({ zai: authKey("pending-fixture-zai") });
      const results = await Promise.all([
        call(path, ["--json"], { BUN_CONFIG_MAX_HTTP_REQUESTS: "1" }),
        call(path, ["--json"], { BUN_CONFIG_MAX_HTTP_REQUESTS: "256" }),
      ]);
      for (const result of results) assert.equal(result.code, 0, result.stderr);
      assert.equal(await calls("zai"), 2);
    },
    processTimeoutMs,
  );

  it(
    "separates changes to CA file contents without requiring a directory timestamp change",
    async () => {
      const { home, call, calls, audit } = await setup();
      const path = await home({ zai: authKey("pending-fixture-zai") });
      const caDir = join(path, "certificates");
      const caPath = join(caDir, "fixture.pem");
      await mkdir(caDir);
      await writeFile(caPath, "first");
      const before = await stat(caPath);
      const environment = { SSL_CERT_DIR: caDir };
      const first = call(path, ["--json"], environment, ["--use-system-ca"]);
      await waitForAudit(audit, /^zai started$/m);
      await writeFile(caPath, "other");
      await utimes(caPath, before.atime, before.mtime);
      const results = await Promise.all([
        first,
        call(path, ["--json"], environment, ["--use-system-ca"]),
      ]);
      for (const result of results) assert.equal(result.code, 0, result.stderr);
      assert.equal(await calls("zai"), 2);
    },
    processTimeoutMs,
  );

  it(
    "starts an independent worker with the caller's explicit Bun TLS flags",
    async () => {
      const { home, call, calls } = await setup();
      const path = await home({ zai: authKey("pending-fixture-zai") });
      const results = await Promise.all([
        call(path, ["zai", "--json"], { BUN_OPTIONS: "--tls-min-v1.2" }),
        call(path, ["zai", "--json"], {}, ["--tls-min-v1.3"]),
      ]);
      for (const result of results) assert.equal(result.code, 0, result.stderr);
      assert.equal(await calls("zai"), 2);
    },
    processTimeoutMs,
  );

  it(
    "compiled workers inherit and separate BUN_OPTIONS HTTP/2 settings",
    async () => {
      const { root, home, call, calls, audit } = await setup();
      const executable = join(
        root,
        process.platform === "win32" ? "usage-fixture.exe" : "usage-fixture",
      );
      const build = Bun.spawn(
        [
          process.execPath,
          "build",
          "--compile",
          "--compile-autoload-package-json",
          fixture,
          "--outfile",
          executable,
        ],
        {
          cwd: root,
          env: { ...process.env, BUN_OPTIONS: "" },
          stdout: "ignore",
          stderr: "pipe",
        },
      );
      const [buildCode, error] = await Promise.all([
        build.exited,
        new Response(build.stderr).text(),
      ]);
      assert.equal(buildCode, 0, error);
      const path = await home({ zai: authKey("slow-fixture-zai") });
      const results = await Promise.all([
        call(path, ["--json"], { BUN_OPTIONS: "--experimental-http2-fetch" }, [], executable),
        call(path, ["--json"], { BUN_OPTIONS: "" }, [], executable),
      ]);
      for (const result of results) assert.equal(result.code, 0, result.stderr);
      assert.equal(await calls("zai"), 2);
      const settings = (await readFile(audit, "utf8"))
        .split("\n")
        .filter((line) => line.startsWith("http2 "))
        .sort();
      assert.deepEqual(settings, ["http2 false", "http2 true"]);
    },
    processTimeoutMs,
  );

  it(
    "fails closed when the local rendezvous directory lacks private access controls",
    async () => {
      const { directory, home, call, calls } = await setup();
      const path = await home({ zai: authKey("fixture-zai") });
      await mkdir(directory);
      if (process.platform !== "win32") await chmod(directory, 0o755);
      const failed = await call(path, ["zai", "--json"]);
      assert.deepEqual(failed, {
        code: 1,
        stdout: "",
        stderr: "usage: Unable to receive a result from the usage query helper.\n",
      });
      assert.equal(await calls("zai"), 0);
      assert.deepEqual(await readdir(directory), []);
    },
    processTimeoutMs,
  );

  for (const target of ["identity.key", ".peer"]) {
    it.skipIf(process.platform !== "win32")(
      `rejects an existing ${target} with an extra readable Windows DACL entry`,
      async () => {
        const { directory, home, call, calls, audit } = await setup();
        const path = await home({ zai: authKey("capacity-fixture-zai") });
        const first = call(path, ["--json"]);
        try {
          await waitForAudit(audit, /^zai started$/m);
          const key = (await readdir(directory)).find((name) => name.endsWith(target));
          assert.ok(key);
          const icacls = join(process.env.SystemRoot!, "System32", "icacls.exe");
          const changed = Bun.spawnSync([icacls, join(directory, key), "/grant", "*S-1-1-0:(R)"], {
            stdout: "ignore",
            stderr: "ignore",
            windowsHide: true,
          });
          assert.equal(changed.exitCode, 0);
          const denied = await call(path, ["--json"]);
          assert.deepEqual(denied, {
            code: 1,
            stdout: "",
            stderr: "usage: Unable to receive a result from the usage query helper.\n",
          });
          assert.equal(await calls("zai"), 1);
        } finally {
          await writeFile(join(directory, "test-release"), "");
          await first;
        }
      },
      processTimeoutMs,
    );
  }

  it(
    "waits past 64 admitted callers without failing a healthy caller or duplicating the query",
    async () => {
      const { directory, home, call, calls, audit } = await setup();
      const key = "capacity-fixture-zai";
      const path = await home({ zai: authKey(key) });
      const first = call(path, ["zai", "--json"]);
      await waitForAudit(audit, /^zai started$/m);
      const peerName = (await readdir(directory)).find((name) => name.endsWith(".peer"));
      assert.ok(peerName);
      const peer = readPeer(join(directory, peerName));
      assert.ok(peer);
      const admissions = await Promise.all(
        Array.from({ length: 63 }, async () => {
          const deadlineMs = performance.now() + 3_000;
          return (await connectToPeer(peer, deadlineMs)).submit([zaiRequest(key)], deadlineMs);
        }),
      );
      const results = admissions.map((admission) => {
        if (admission.status !== "accepted")
          assert.fail(`Unexpected admission: ${admission.status}`);
        return admission.result(performance.now() + 7_500);
      });
      const last = call(path, ["zai", "--json"]);
      try {
        await waitForAudit(audit, /^busy /m);
      } finally {
        await writeFile(join(directory, "test-release"), "");
      }
      const [before, after] = await Promise.all([first, last, ...results]);
      assert.equal(before.code, 0, before.stderr);
      assert.deepEqual(after, before);
      assert.equal(await calls("zai"), 1);
    },
    processTimeoutMs,
  );

  it(
    "shares the visible windows even when a normalized report exceeds the IPC cap",
    async () => {
      const { home, call, calls } = await setup();
      const path = await home({ zai: authKey("large-fixture-zai") });
      const result = await call(path, ["--json"]);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /"long": 75/);
      assert.doesNotMatch(result.stdout, /Not shared|metrics/);
      assert.equal(await calls("zai"), 1);
    },
    processTimeoutMs,
  );

  it(
    "does not repeat a provider request after its helper disconnects",
    async () => {
      const { home, call, calls } = await setup();
      const path = await home({ zai: authKey("crash-fixture-zai") });
      const failed = await call(path, ["zai", "--json"]);
      assert.deepEqual(failed, {
        code: 1,
        stdout: "",
        stderr: "usage: Unable to receive a result from the usage query helper.\n",
      });
      assert.equal(await calls("zai"), 1);
      assert.deepEqual(await call(path, ["zai", "--json"]), failed);
      assert.equal(await calls("zai"), 2);
    },
    processTimeoutMs,
  );

  it(
    "does not create a local helper rendezvous for list, empty input or invalid arguments",
    async () => {
      const { directory, home, call } = await setup();
      const path = await home({});
      const [list, empty, invalid] = await Promise.all([
        call(path, ["list", "--json"]),
        call(path, ["--json"]),
        call(path, ["--usage-query-worker-v3"]),
      ]);
      assert.equal(list.code, 0, list.stderr);
      assert.deepEqual(empty, { code: 0, stdout: "[]\n", stderr: "" });
      assert.equal(invalid.code, 2);
      assert.match(invalid.stderr, /unknown option: --usage-query-worker-v3/);
      await assert.rejects(readdir(directory), { code: "ENOENT" });
    },
    processTimeoutMs,
  );

  it(
    "writes no authentication or result payload to rendezvous files",
    async () => {
      const { directory, home, call } = await setup();
      const key = "fixture-key-not-in-rendezvous";
      const path = await home({ zai: authKey(key) });
      const response = await call(path, ["--json"]);
      assert.equal(response.code, 0, response.stderr);
      const filenames = (await readdir(directory)).filter((name) => name !== "test-audit");
      assert.ok(filenames.some((name) => name.endsWith(".peer")));
      for (const filename of filenames) {
        assert.doesNotMatch(filename, new RegExp(key));
        const contents = await readFile(join(directory, filename));
        assert.equal(contents.includes(key), false);
        assert.equal(contents.includes("longWindowMinutes"), false);
        assert.equal(contents.includes("buckets"), false);
      }
    },
    processTimeoutMs,
  );
});

describe("shared batch admission", () => {
  const sample: UsageResult = {
    provider: "zai",
    status: "ready",
    short: null,
    shortResetsAt: null,
    long: 75,
    longResetsAt: null,
    longWindowMinutes: 10_080,
  };

  for (const status of ["ready", "query-failed"] as const) {
    it(`decides ${status} eligibility when the complete authenticated request arrives`, async () => {
      let nowMs = 0;
      const key = randomBytes(32);
      const query = Promise.withResolvers<UsageResult[]>();
      const settled = Promise.withResolvers<void>();
      const batch = queryBatch(
        () => query.promise,
        () => settled.resolve(),
        () => nowMs,
      );
      const first = batch.accept({});
      const server = createServer((socket) => {
        void serveLocalQuery(socket, key, performance.now() + 2_500, batch.accept);
      });
      try {
        server.listen(0, LOOPBACK);
        await once(server, "listening");
        const { port } = server.address() as AddressInfo;
        const deadlineMs = performance.now() + 2_500;
        const joined = await (
          await connectToPeer({ port, key }, deadlineMs)
        ).submit({}, deadlineMs);
        if (joined.status !== "accepted") assert.fail("Request did not join the in-flight batch");
        if (status === "query-failed") {
          const delayed = await connectToPeer({ port, key }, deadlineMs);
          query.resolve([{ ...sample, status }]);
          await settled.promise;
          assert.deepEqual(await delayed.submit({}, deadlineMs), { status: "retired" });
        } else {
          query.resolve([sample]);
          await settled.promise;
          nowMs = 999;
          const fresh = await (
            await connectToPeer({ port, key }, deadlineMs)
          ).submit({}, deadlineMs);
          if (fresh.status !== "accepted") assert.fail("Fresh result was not reusable at 999ms");
          assert.deepEqual(await fresh.result(deadlineMs), [sample]);
          const delayed = await connectToPeer({ port, key }, deadlineMs);
          nowMs = 1_000;
          assert.deepEqual(await delayed.submit({}, deadlineMs), { status: "retired" });
        }
        const expected = [{ ...sample, status }];
        assert.deepEqual(await first, expected);
        assert.deepEqual(await joined.result(deadlineMs), expected);
      } finally {
        server.close();
      }
    });
  }

  it("revalidates the supplied OAuth snapshot when the third provider is scheduled", async () => {
    const resolution = (expiresAtMs: number): ProviderRequest["resolution"] => ({
      status: "resolved",
      type: "oauth",
      expiresAtMs,
      auth: { headers: { Authorization: "Bearer fixture" }, secrets: [] },
    });
    const requests = ADAPTERS.map(({ id }) => ({ providerId: id, resolution: resolution(10) }));
    const haveTwo = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const started: string[] = [];
    const adapters = ADAPTERS.map((adapter) => ({
      ...adapter,
      async query() {
        started.push(adapter.id);
        if (started.length === 2) haveTwo.resolve();
        await release.promise;
        return {
          providerId: adapter.id,
          providerName: adapter.displayName,
          capturedAt: 0,
          source: "fixture",
          semantics: adapter.semantics,
          buckets: [],
          metrics: [],
        };
      },
    }));
    let nowMs = 9;
    const query = queryRequestedProviders(requests, adapters, () => nowMs);
    await haveTwo.promise;
    nowMs = 10;
    release.resolve();
    assert.deepEqual(
      (await query).map(({ status }) => status),
      ["ready", "ready", "auth-unavailable"],
    );
    assert.deepEqual(started, ["openai-codex", "commandcode"]);
  });
});

describe("authenticated local query channel", () => {
  it("does not send a request to a peer that cannot authenticate", async () => {
    let receivedQuery = false;
    const foreignKey = randomBytes(32);
    const server = createServer((socket) => {
      void serveLocalQuery(socket, foreignKey, performance.now() + 1_000, async () => {
        receivedQuery = true;
        return null;
      });
    });
    try {
      server.listen(0, LOOPBACK);
      await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      await assert.rejects(
        connectToPeer({ port, key: randomBytes(32) }, performance.now() + 1_000),
      );
      assert.equal(receivedQuery, false);
    } finally {
      server.close();
    }
  });

  it("closes a connection when an authenticated peer misses the exchange deadline", async () => {
    const key = randomBytes(32);
    const server = createServer((socket) => {
      void serveLocalQuery(socket, key, performance.now() + 1_000, async () => {
        await Bun.sleep(150);
        return null;
      });
    });
    try {
      server.listen(0, LOOPBACK);
      await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      const channel = await connectToPeer({ port, key }, performance.now() + 1_000);
      const admission = await channel.submit({}, performance.now() + 1_000);
      assert.equal(admission.status, "accepted");
      if (admission.status !== "accepted") assert.fail("Expected a result channel");
      await assert.rejects(admission.result(performance.now() + 35));
      await assert.rejects(channel.submit({}, performance.now() + 1_000), /single-use/);
    } finally {
      server.close();
    }
  });
});
