import { afterAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHash, createDecipheriv, randomBytes } from "node:crypto";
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
import { createConnection, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ADAPTERS } from "./adapters";
import { connectToPeer, LOOPBACK, serveLocalQuery } from "./local-channel";
import { QueryCache, queryRequestedProvider, type ProviderRequest } from "./query-cache";
import {
  openQueryDirectory,
  posixQueryStatePath,
  publishPeer,
  readPeer,
  removePeer,
  tryAcquireLock,
  waitFor,
} from "./query-rendezvous";
import { runtimeContext } from "./runtime-context";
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

function subscribe(stdout: string) {
  const connection = JSON.parse(stdout);
  const key = Buffer.from(connection.key, "hex");
  const socket = createConnection({ host: LOOPBACK, port: connection.port });
  socket.write(createHash("sha256").update(key).digest());
  const chunks = socket[Symbol.asyncIterator]();
  let sequence = 0n;
  let buffered = Buffer.alloc(0);

  async function take(length: number) {
    while (buffered.length < length) {
      const chunk = await chunks.next();
      if (chunk.done) throw new Error("Stream disconnected");
      buffered = Buffer.concat([buffered, chunk.value]);
    }
    const packet = buffered.subarray(0, length);
    buffered = buffered.subarray(length);
    return packet;
  }

  return {
    socket,
    async read() {
      const size = (await take(4)).readUInt32BE();
      if (size <= 16 || size > 524_304) throw new Error("Invalid frame size");
      const packet = await take(size);
      const iv = Buffer.alloc(12);
      iv.writeBigUInt64BE(sequence++, 4);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(packet.subarray(-16));
      const plaintext = Buffer.concat([decipher.update(packet.subarray(0, -16)), decipher.final()]);
      return JSON.parse(plaintext.toString("utf8"));
    },
  };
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
  await Promise.all(
    fixtureRoots.map(async (root) => {
      const directory = join(root, "private");
      const files = await readdir(directory).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      });
      for (const name of files.filter((name) => name.endsWith(".lifetime"))) {
        const lock = await waitFor(
          () => tryAcquireLock(join(directory, name)),
          performance.now() + 5_000,
        );
        lock.close();
      }
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }),
  );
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

describe("shared usage server processes", () => {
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
    "refreshes a single expired provider without discarding a slower result",
    async () => {
      const { home, call, calls } = await setup();
      const path = await home({
        commandcode: authKey("slow-fixture-command"),
        zai: authKey("reset-fixture-zai"),
      });
      const first = await call(path, ["--json"]);
      assert.equal(first.code, 0, first.stderr);
      assert.equal(await calls("zai"), 1);
      const second = await call(path, ["--json"]);
      assert.equal(second.code, 0, second.stderr);
      assert.equal(await calls("zai"), 2);
      assert.equal(await calls("commandcode"), 1);
    },
    processTimeoutMs,
  );

  it(
    "shares both partial failures and successful results with later callers",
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
      assert.equal(await calls("commandcode"), 1);
      assert.equal(await calls("zai"), 1);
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
    "shares in-flight providers across different provider sets",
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
      assert.equal(await calls("commandcode"), 1);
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
        call(path, ["--usage-query-worker-v4"]),
      ]);
      assert.equal(list.code, 0, list.stderr);
      assert.deepEqual(empty, { code: 0, stdout: "[]\n", stderr: "" });
      assert.equal(invalid.code, 2);
      assert.match(invalid.stderr, /unknown option: --usage-query-worker-v4/);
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

describe("direct usage subscriptions", () => {
  it(
    "queries monthly credits alone and honors the preferred provider",
    async () => {
      const { home, call, calls } = await setup();
      const path = await home(
        {
          "openai-codex": {
            type: "oauth",
            access: "valid",
            refresh: "unused",
            expires: Date.now() + 60_000,
            accountId: "credits-only",
          },
        },
        "openai",
      );
      assert.equal((await call(path, ["login", "openai"])).code, 0);
      const single = await call(path, ["openai", "openai", "--json"]);
      assert.equal(single.code, 0, single.stderr);
      const rows = JSON.parse(single.stdout);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].provider, "openai");
      assert.equal(rows[0].long, 63);
      assert.equal(await calls("openai-codex"), 0);
      const combined = await call(path, ["--json"]);
      const [credits, codex] = JSON.parse(combined.stdout);
      assert.deepEqual(credits, rows[0]);
      assert.equal(codex.provider, "openai-codex");
      assert.equal(codex.long, 75);
      assert.equal(await calls("credits"), 2);
      const combinedText = await call(path, ["openai-codex", "openai"]);
      assert.match(combinedText.stdout, /OpenAI.+63%.+07\/01 09:00\n/);
      assert.equal(await calls("credits"), 3);
      const singleText = await call(path, ["openai"]);
      assert.equal(singleText.code, 0, singleText.stderr);
      assert.match(singleText.stdout, /OpenAI.+63%.+07\/01 09:00\n$/);
      assert.doesNotMatch(singleText.stdout, /Codex/);
      assert.equal(await calls("credits"), 4);
      assert.equal(await calls("openai-codex"), 1);
    },
    processTimeoutMs,
  );
  it(
    "refreshes subscribed credits at expiry even when Codex limits remain cached",
    async () => {
      const { home, call, calls } = await setup();
      const path = await home({
        "openai-codex": {
          type: "oauth",
          access: "valid",
          refresh: "unused",
          expires: Date.now() + 60_000,
          accountId: "expiring-credits",
        },
      });
      const login = await call(path, ["login", "openai"]);
      assert.equal(login.code, 0, login.stderr);
      const ticket = await call(path, ["subscribe", "--json"], { USAGE_TEST_CREDIT_TTL_MS: "500" });
      const stream = subscribe(ticket.stdout);
      try {
        const [row, credits] = await stream.read();
        assert.equal(row.long, 75);
        assert.equal(credits.provider, "openai");
        assert.equal(credits.short, null);
        assert.equal(credits.long, 63);
        const next = await stream.read();
        assert.equal(next[0].long, 75);
        assert.deepEqual(next[1], {
          provider: "openai",
          short: null,
          shortResetsAt: null,
          long: null,
          longResetsAt: null,
          longWindowMinutes: null,
        });
        assert.equal(await calls("openai-codex"), 1);
        assert.equal(await calls("credits"), 2);
      } finally {
        stream.socket.destroy();
      }
    },
    processTimeoutMs,
  );

  it(
    "keeps renewing Codex limits while the first credit request is pending",
    async () => {
      const { home, call, directory, calls } = await setup();
      const path = await home({
        "openai-codex": {
          type: "oauth",
          access: "reset-codex",
          refresh: "unused",
          expires: Date.now() + 60_000,
          accountId: "pending-credits",
        },
      });
      assert.equal((await call(path, ["login", "openai"])).code, 0);
      const gate = join(directory, "delay-credits");
      await writeFile(gate, "");
      const ticket = await call(path, ["subscribe", "--json"]);
      const stream = subscribe(ticket.stdout);
      try {
        const deadline = performance.now() + 4_000;
        while ((await calls("openai-codex")) < 2 && performance.now() < deadline)
          await Bun.sleep(15);
        assert.ok((await calls("openai-codex")) >= 2);
        assert.equal(await calls("credits"), 1);
        await rm(gate);
        const [row, credits] = await stream.read();
        assert.equal(row.long, 75);
        assert.equal(credits.provider, "openai");
        assert.equal(credits.short, null);
        assert.equal(credits.long, 63);
      } finally {
        stream.socket.destroy();
      }
    },
    processTimeoutMs,
  );

  it(
    "never sends a pending credit response to a subscriber after a Codex account change",
    async () => {
      const { home, directory, call, audit, calls } = await setup();
      const oauth = {
        type: "oauth",
        access: "valid",
        refresh: "unused",
        expires: Date.now() + 60_000,
        accountId: "original",
      };
      const path = await home({ "openai-codex": oauth });
      assert.equal((await call(path, ["login", "openai"])).code, 0);
      const gate = join(directory, "delay-credits");
      await writeFile(gate, "");
      const ticket = await call(path, ["subscribe", "--json"]);
      const stream = subscribe(ticket.stdout);
      try {
        await waitForAudit(audit, /^credits started$/m);
        await saveAuth(path, { "openai-codex": { ...oauth, accountId: "different" } });
        await rm(gate);
        const [codex, credits] = await stream.read();
        assert.equal(codex.long, 75);
        assert.equal(credits.provider, "openai");
        assert.equal(credits.long, null);
        assert.equal(credits.longResetsAt, null);
        assert.equal(await calls("credits"), 1);
      } finally {
        stream.socket.destroy();
      }
    },
    processTimeoutMs,
  );

  it(
    "shares in-flight credits even when Codex fails and rejects an unrelated account",
    async () => {
      const { home, call, calls, audit, directory } = await setup();
      const oauth = {
        type: "oauth",
        access: "failed-codex",
        refresh: "unused",
        expires: Date.now() + 60_000,
        accountId: "credit-account",
      };
      const path = await home({ "openai-codex": oauth, openai: authKey("not-a-session") });
      const before = await call(path, ["--json"]);
      assert.equal(before.code, 1);
      const unavailable = {
        provider: "openai",
        short: null,
        shortResetsAt: null,
        long: null,
        longResetsAt: null,
        longWindowMinutes: null,
      };
      assert.deepEqual(JSON.parse(before.stdout), [{ ...unavailable, provider: "openai-codex" }]);
      const explicit = await call(path, ["openai", "--json"]);
      assert.equal(explicit.code, 1);
      assert.deepEqual(JSON.parse(explicit.stdout), [unavailable]);
      assert.equal(await calls("credits"), 0);

      const login = await call(path, ["login", "openai"]);
      assert.equal(login.code, 0, login.stderr);
      const list = await call(path, ["list", "--json"]);
      assert.deepEqual(JSON.parse(list.stdout)[1], {
        id: "openai",
        displayName: "OpenAI",
        semantics: "consumer-subscription",
        authenticated: true,
        authType: "session",
      });
      assert.deepEqual(await call(path, ["openai-codex", "--json"]), before);
      assert.equal(await calls("credits"), 0);
      const gate = join(directory, "delay-credits");
      await writeFile(gate, "");
      const ticket = await call(path, ["subscribe", "--json"]);
      assert.doesNotMatch(ticket.stdout, /sess-fixture|org-test/);
      const stream = subscribe(ticket.stdout);
      try {
        await waitForAudit(audit, /^credits started$/m);
        const pending = call(path, ["--json"], { ZAI_API_KEY: "fixture-admission" });
        await waitForAudit(audit, /^zai started$/m);
        await rm(gate);
        const cli = await pending;
        assert.equal(cli.code, 0, cli.stderr);
        const results = JSON.parse(cli.stdout).slice(0, 2);
        assert.deepEqual(await stream.read(), results);
        assert.deepEqual(results, [
          { ...unavailable, provider: "openai-codex" },
          {
            ...unavailable,
            long: 63,
            longResetsAt: results[1].longResetsAt,
            longWindowMinutes: ((Date.parse(results[1].longResetsAt) + 456) / 1000 - 1) / 60,
          },
        ]);
        assert.match(results[1]!.longResetsAt, /^2099-07-01T09:00:15[+-]\d{2}:\d{2}$/);
        assert.equal(await calls("credits"), 1);
        const table = await call(path, []);
        assert.equal(table.code, 0);
        assert.equal(
          table.stdout,
          [
            "         short  shortResetsAt   long  longResetsAt",
            "Codex        —              —      —             —",
            "OpenAI       —              —    63%   07/01 09:00",
            "",
          ].join("\n"),
        );
        assert.equal(await calls("credits"), 2);
        assert.equal((await call(path, ["login", "openai"])).code, 0);
        assert.deepEqual(JSON.parse((await call(path, ["--json"])).stdout), results);
        assert.equal(await calls("credits"), 3);

        await saveAuth(path, {
          "openai-codex": { ...oauth, access: "valid", accountId: "unrelated" },
        });
        const changed = await call(path, ["--json"]);
        assert.equal(changed.code, 0);
        assert.equal(JSON.parse(changed.stdout)[0].long, 75);
        assert.deepEqual(JSON.parse(changed.stdout)[1], unavailable);
        assert.equal(await calls("credits"), 3);
      } finally {
        stream.socket.destroy();
      }
    },
    processTimeoutMs,
  );

  it(
    "shares one live server and in-flight results with CLI callers without exposing credentials",
    async () => {
      const { home, call, calls, audit, directory } = await setup();
      const path = await home({ commandcode: authKey("pending-fixture-command") }, "zai");
      const env = { ZAI_API_KEY: "alternate-fixture-env" };
      const bootstrap = await call(path, ["--json", "subscribe"], env);
      assert.equal(bootstrap.code, 0, bootstrap.stderr);
      assert.doesNotMatch(bootstrap.stdout, /alternate-fixture-env|pending-fixture-command/);
      const ticket = JSON.parse(bootstrap.stdout);
      assert.match(ticket.key, /^[0-9a-f]{64}$/);
      assert.ok(ticket.expiresAtMs > Date.now() && ticket.expiresAtMs <= Date.now() + 10_000);
      assert.equal(await calls("commandcode"), 0);
      const first = subscribe(bootstrap.stdout);
      try {
        await waitForAudit(audit, /^commandcode started$/m);
        const [cli, another] = await Promise.all([
          call(path, ["--json"], env),
          call(path, ["subscribe", "--json"], env),
        ]);
        assert.equal(cli.code, 0, cli.stderr);
        assert.equal(another.code, 0, another.stderr);
        assert.equal(JSON.parse(another.stdout).port, ticket.port);
        const second = subscribe(another.stdout);
        try {
          const expected = JSON.parse(cli.stdout);
          assert.equal(expected[0].provider, "zai");
          assert.equal(expected[0].long, 25);
          assert.deepEqual(await first.read(), expected);
          assert.deepEqual(await second.read(), expected);
          assert.equal(await calls("commandcode"), 1);
          assert.equal(await calls("zai"), 1);
          assert.equal(
            (await readdir(directory)).filter((name) => name.endsWith(".peer")).length,
            1,
          );
        } finally {
          second.socket.destroy();
        }
        const replay = subscribe(bootstrap.stdout);
        try {
          await assert.rejects(replay.read());
        } finally {
          replay.socket.destroy();
        }
      } finally {
        first.socket.destroy();
      }
    },
    processTimeoutMs,
  );

  it(
    "drops an obsolete in-flight result after account rotation",
    async () => {
      const { home, call, calls, audit } = await setup();
      const oauth = {
        type: "oauth",
        access: "fixture-access",
        refresh: "refresh",
        expires: Date.now() + 60_000,
      };
      const path = await home({ "openai-codex": { ...oauth, accountId: "first" } });
      const initial = await call(path, ["--json"]);
      assert.equal(initial.code, 0, initial.stderr);
      await saveAuth(path, {
        "openai-codex": { ...oauth, accountId: "second" },
        zai: authKey("slow-fixture-zai"),
      });
      const bootstrap = await call(path, ["subscribe", "--json"]);
      assert.equal(bootstrap.code, 0, bootstrap.stderr);
      const stream = subscribe(bootstrap.stdout);
      try {
        await waitForAudit(audit, /^zai started$/m);
        await saveAuth(path, { zai: authKey("alternate-fixture-zai") });
        const rows = await stream.read();
        assert.equal(rows.length, 1);
        assert.equal(rows[0].long, 25);
        assert.equal(await calls("openai-codex"), 2);
        assert.equal(await calls("zai"), 2);
      } finally {
        stream.socket.destroy();
      }
    },
    processTimeoutMs,
  );

  it(
    "renews on reset, rechecks saved auth and publishes an empty list after removal",
    async () => {
      const { home, call, calls } = await setup();
      const path = await home({ zai: authKey("reset-fixture-zai") });
      const bootstrap = await call(path, ["subscribe", "--json"]);
      assert.equal(bootstrap.code, 0, bootstrap.stderr);
      const stream = subscribe(bootstrap.stdout);
      try {
        assert.equal((await stream.read())[0].long, 75);
        assert.equal((await stream.read())[0].long, 75);
        assert.equal(await calls("zai"), 2);
        await saveAuth(path, {});
        assert.deepEqual(await stream.read(), []);
        assert.equal(await calls("zai"), 2);
      } finally {
        stream.socket.destroy();
      }
    },
    processTimeoutMs,
  );

  it(
    "stops periodic queries after disconnect and retires the idle server",
    async () => {
      const { home, call, calls, directory } = await setup();
      const path = await home({ zai: authKey("reset-fixture-zai") });
      const bootstrap = await call(path, ["subscribe", "--json"]);
      assert.equal(bootstrap.code, 0, bootstrap.stderr);
      const stream = subscribe(bootstrap.stdout);
      try {
        assert.equal((await stream.read())[0].long, 75);
      } finally {
        stream.socket.destroy();
      }
      const peer = (await readdir(directory)).find((name) => name.endsWith(".peer"));
      assert.ok(peer);
      await waitFor(
        () => (readPeer(join(directory, peer)) ? undefined : true),
        performance.now() + 6_000,
      );
      assert.equal(await calls("zai"), 1);
      assert.equal((await call(path, ["--json"])).code, 0);
      assert.equal(await calls("zai"), 2);
    },
    processTimeoutMs,
  );
});

describe("shared provider deadlines", () => {
  const sample: UsageResult = {
    provider: "zai",
    status: "ready",
    short: null,
    shortResetsAt: null,
    long: 75,
    longResetsAt: null,
    longWindowMinutes: 10_080,
  };

  for (const { name, overrides, ttlMs } of [
    { name: "normal", overrides: { short: 3 }, ttlMs: 60_000 },
    { name: "unknown", overrides: { long: null }, ttlMs: 60_000 },
    { name: "low short", overrides: { short: 2 }, ttlMs: 10_000 },
    { name: "empty long", overrides: { long: 0 }, ttlMs: 10_000 },
    { name: "first future reset", overrides: { shortResetsAt: 8, longResetsAt: 5 }, ttlMs: 3_000 },
    { name: "reset before low deadline", overrides: { short: 1, shortResetsAt: 3 }, ttlMs: 1_000 },
    {
      name: "past and current resets",
      overrides: { shortResetsAt: 1, longResetsAt: 2 },
      ttlMs: 60_000,
    },
    { name: "failure", overrides: { status: "query-failed" as const, long: null }, ttlMs: 60_000 },
    {
      name: "unavailable",
      overrides: { status: "auth-unavailable" as const, long: null },
      ttlMs: 60_000,
    },
  ]) {
    it(`shares ${name} outcomes from completion up to but not including the deadline`, async () => {
      let nowMs = 0;
      const pending = Promise.withResolvers<UsageResult>();
      let calls = 0;
      const cache = new QueryCache(
        async () => {
          calls++;
          if (calls > 1) return sample;
          return pending.promise;
        },
        () => nowMs,
      );
      const request = zaiRequest("fixture-key");
      const first = cache.lookup(request);
      nowMs = 2_000;
      const joined = cache.lookup(request);
      assert.equal(calls, 1);
      const result = { ...sample, ...overrides };
      pending.resolve(result);
      assert.deepEqual(await first.outcome, result);
      assert.deepEqual(await joined.outcome, result);
      nowMs += ttlMs - 1;
      assert.deepEqual(await cache.lookup(request).outcome, result);
      assert.equal(calls, 1);
      nowMs++;
      assert.deepEqual(await cache.lookup(request).outcome, sample);
      assert.equal(calls, 2);
    });
  }

  it("skips a provider whose supplied OAuth snapshot has expired at dispatch", async () => {
    const nowMs = 10;
    const requests = ADAPTERS.map(({ id }): ProviderRequest => ({
      providerId: id,
      resolution: {
        status: "resolved",
        type: "oauth",
        expiresAtMs: id === "zai" ? nowMs : nowMs + 1,
        auth: { headers: { Authorization: "Bearer fixture" }, secrets: [] },
      },
    }));
    const started = new Set<string>();
    const adapters = ADAPTERS.map((adapter) => ({
      ...adapter,
      async query() {
        started.add(adapter.id);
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
    const results = await Promise.all(
      requests.map((request) => queryRequestedProvider(request, adapters, () => nowMs)),
    );
    assert.deepEqual(
      results.map(({ status }) => status),
      ["ready", "ready", "ready", "auth-unavailable"],
    );
    assert.deepEqual(started, new Set(["openai-codex", "openai", "commandcode"]));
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
