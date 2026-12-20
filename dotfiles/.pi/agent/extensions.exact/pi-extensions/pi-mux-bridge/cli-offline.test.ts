import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "bun:test";
import { createTemporaryRoot } from "./test-server.ts";

const cli = process.env.PI_MUX_TEST_CLI ?? fileURLToPath(import.meta.resolve("pi-mux-cli"));
const command = cli.endsWith(".ts") ? [process.execPath, cli] : [cli];

function fixture(test: (f: ReturnType<typeof setup>) => void) {
  const root = createTemporaryRoot();
  try {
    const f = setup(root);
    test(f);
    assert.equal(existsSync(f.socket), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function setup(root: string) {
  const cwd = join(root, "workspace");
  mkdirSync(cwd);
  const agent = join(root, "agent");
  const socket = join(root, "runtime", "server.sock");
  const store = join(agent, "pi-tmux", "pi-mux-restore.json");
  const list = ["list", "--active", "--json"];
  function run(args: string[], directory = root) {
    const result = Bun.spawnSync([...command, ...args], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        HOME: root,
        USERPROFILE: root,
        PI_CODING_AGENT_DIR: agent,
        PI_TMUX_SOCKET: socket,
      },
      windowsHide: true,
      timeout: 5_000,
    });
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
  }
  function seed(contents: string) {
    mkdirSync(dirname(store), { recursive: true, mode: 0o700 });
    writeFileSync(store, contents);
  }
  function saved(id: string) {
    const group = "--" + cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--";
    const file = join(agent, "sessions", group, `fixture_${id}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        timestamp: new Date().toISOString(),
        cwd,
      }) + "\n",
    );
    return file;
  }
  return { root, cwd, socket, store, list, run, seed, saved };
}

describe("pi-mux CLI without a running server or installed extensions", () => {
  it(
    "rejects malformed public commands before starting a server",
    () =>
      fixture((f) => {
        for (const args of [
          ["create"],
          ["create", "name", "--", "request"],
          ["new", ""],
          ["new", " \n"],
          ["new", "request", "--detached"],
          ["new", "first", "second"],
          ["new", "--", "request"],
          ["new", "--detached", "--", "request"],
          ["restore", "extra"],
          ["list", "extra"],
          ["list", "--json", "--json"],
          ["snapshot", "one", "two"],
          ["open", "-partial"],
        ]) {
          const result = f.run(args);
          assert.equal(result.code, 1, JSON.stringify(args));
          assert.match(result.err, /usage: pi-mux/);
        }
      }),
    15_000,
  );

  it("lists no workspaces without creating any directories", () =>
    fixture((f) => {
      const entries = () => readdirSync(f.root, { recursive: true });
      const before = entries();
      assert.deepEqual(f.run(f.list), { code: 0, out: "[]\n", err: "" });
      assert.deepEqual(entries(), before);
    }));

  it("registers and lists an empty workspace without launching a server", () =>
    fixture((f) => {
      assert.equal(f.run(["workspace", "register", "."], f.cwd).code, 0);
      assert.deepEqual(JSON.parse(f.run(f.list).out), [{ cwd: f.cwd, sessions: [], empty: [] }]);
      assert.deepEqual(JSON.parse(readFileSync(f.store, "utf8")), {
        version: 1,
        generation: "",
        workspaces: [{ cwd: f.cwd, sessions: [] }],
      });
    }));

  it("rejects a missing workspace before writing the restore record", () =>
    fixture((f) => {
      assert.equal(f.run(["workspace", "register", join(f.root, "missing")]).code, 1);
      assert.equal(existsSync(f.store), false);
    }));

  it("preserves saved candidates and generation through listing and registration, and removes only the unregistered workspace", () =>
    fixture((f) => {
      const file = f.saved("stopped-target");
      const other = { cwd: f.root, sessions: ["other-retry"] };
      const original = JSON.stringify({
        version: 1,
        generation: "saved-generation",
        other: { value: 3 },
        workspaces: [{ cwd: f.cwd, sessions: ["stopped-target"] }, other],
      });
      f.seed(original);
      assert.equal(f.run(["workspace", "register", f.cwd]).code, 0);
      const result = f.run(f.list);
      assert.equal(result.code, 0, result.err);
      assert.deepEqual(
        JSON.parse(result.out),
        [f.cwd, f.root].map((cwd) => ({ cwd, sessions: [], empty: [] })),
      );
      assert.equal(readFileSync(f.store, "utf8"), original);
      assert.equal(existsSync(dirname(f.socket)), false);
      rmSync(f.cwd, { recursive: true });
      assert.equal(f.run(["workspace", "unregister", f.cwd]).code, 0);
      assert.deepEqual(JSON.parse(readFileSync(f.store, "utf8")).workspaces, [other]);
      assert.ok(existsSync(file));
      assert.equal(f.run(["workspace", "unregister", f.cwd]).code, 0);
    }));

  for (const original of [
    "{invalid",
    "[]",
    JSON.stringify({ version: 1, generation: "saved", workspaces: {} }),
    JSON.stringify({
      version: 1,
      generation: "saved",
      workspaces: [{ cwd: "/workspace", sessions: {} }],
    }),
  ]) {
    it(`preserves an invalid restore record: ${original}`, () =>
      fixture((f) => {
        f.seed(original);
        for (const args of [
          f.list,
          ["workspace", "register", f.cwd],
          ["workspace", "unregister", f.cwd],
        ]) {
          assert.equal(f.run(args).code, 1, JSON.stringify(args));
          assert.equal(readFileSync(f.store, "utf8"), original);
        }
      }));
  }

  for (const invalid of [true, false]) {
    it(`keeps a stopped target untouched on conditional close, invalid restore record=${invalid}`, () =>
      fixture((f) => {
        const file = f.saved("absent-id");
        const original = invalid
          ? "{broken"
          : JSON.stringify({
              version: 1,
              generation: "saved",
              workspaces: [{ cwd: f.cwd, sessions: ["absent-id"] }],
            });
        f.seed(original);
        assert.deepEqual(f.run(["close", "--if-temporary", "absent-id"]), {
          code: 0,
          out: "",
          err: "",
        });
        assert.equal(readFileSync(f.store, "utf8"), original);
        assert.ok(existsSync(file));
      }));
  }

  it("rejects send without starting the dedicated server", () =>
    fixture((f) => {
      const result = f.run(["send", "missing-id", "anyone there"]);
      assert.equal(result.code, 1);
      assert.match(result.err, /pi-mux: send missing-id: Dedicated server is not running/);
    }));
});
