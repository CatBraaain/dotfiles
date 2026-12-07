import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { homedir } from "node:os";
import type * as vscode from "vscode";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionLauncher } from "../../src/launcher";
import { TerminalRegistry } from "../../src/terminal-registry";
import { editorTerminals } from "../../src/terminals";
import { fakeRuntimes } from "./runtime-fixtures";
import { cleanup, tempDir } from "./fixtures";

const api = vi.hoisted(() => ({
  terminals: [] as vscode.Terminal[],
  state: { focused: false },
  createTerminal: vi.fn(),
}));
vi.mock("vscode", () => ({
  Uri: { file: (fsPath: string) => ({ fsPath }) },
  TerminalLocation: { Editor: 1 },
  window: api,
}));

let root: string;
let launcher: SessionLauncher;
let registry: TerminalRegistry;
let runtimes: ReturnType<typeof fakeRuntimes>;
let onSessionStarted: ReturnType<typeof vi.fn<(sessionId: string) => void>>;
let processId: Promise<number | undefined>;

beforeEach(async () => {
  vi.clearAllMocks();
  root = await tempDir("pi-launcher-test-");
  processId = Promise.resolve(123);
  runtimes = fakeRuntimes();
  registry = new TerminalRegistry(editorTerminals(), runtimes.mux);
  api.createTerminal.mockImplementation((creationOptions: vscode.TerminalOptions) => {
    const terminal = {
      creationOptions,
      processId,
      show: vi.fn(),
      dispose: vi.fn(() => registry.onTerminalClosed(terminal as unknown as vscode.Terminal)),
    };
    const args = creationOptions.shellArgs as string[];
    if (args[0] === "new") {
      void runtimes.mocks.newSession(args[2]).then((sessionId) => {
        runtimes.client.attachedId = sessionId;
      });
      return terminal;
    }
    runtimes.mocks.open({
      sessionId: args[1],
      cwd: runtimes.live.get(args[1])?.cwd ?? root,
    });
    return terminal;
  });
  onSessionStarted = vi.fn();
  launcher = new SessionLauncher({
    registry,
    onSessionStarted,
  });
});

afterEach(async () => {
  launcher.dispose();
  await cleanup(root);
});

function startedIds(): Set<string> {
  return new Set(onSessionStarted.mock.calls.map(([id]) => id));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, resolve, reject };
}

type MockDisplay = Omit<vscode.Terminal, "show" | "dispose"> & {
  show: ReturnType<typeof vi.fn<(preserveFocus?: boolean) => void>>;
  dispose: ReturnType<typeof vi.fn<() => void>>;
};

async function existingDisplay(): Promise<MockDisplay> {
  runtimes.mocks.open({ sessionId: "old", cwd: root });
  return (await registry.open({ sessionId: "old", cwd: root })).terminal as MockDisplay;
}

describe("SessionLauncher", () => {
  it("normalizes cwd before reserving the empty session", async () => {
    await launcher.start(`${root}/.`);
    expect(runtimes.mocks.newSession).toHaveBeenCalledExactlyOnceWith(root);
    expect(startedIds()).toEqual(new Set(["new-1"]));
  });

  it("connects a logical symlink cwd without changing registration keys", async () => {
    const alias = join(root, "alias");
    await symlink(root, alias);
    await launcher.start(alias);
    expect(api.createTerminal.mock.results[0].value.dispose).not.toHaveBeenCalled();
    expect(registry.displayedSessionId).toBe("new-1");
    expect(startedIds()).toEqual(new Set(["new-1"]));
    expect(runtimes.mocks.newSession).toHaveBeenCalledExactlyOnceWith(alias);
  });

  it.each(["relative/path", "/definitely-missing-pi-launcher-directory"])(
    "rejects invalid cwd without changing Terminal, state or Pi: %s",
    async (cwd) => {
      await expect(launcher.start(cwd)).rejects.toThrow();
      expect(api.createTerminal).not.toHaveBeenCalled();
      expect(runtimes.mocks.newSession).not.toHaveBeenCalled();
      expect(startedIds()).toEqual(new Set());
    },
  );

  it("rejects a file as cwd", async () => {
    const file = join(root, "file");
    await writeFile(file, "fixture");
    await expect(launcher.start(file)).rejects.toThrow();
    expect(api.createTerminal).not.toHaveBeenCalled();
  });

  it("shows and focuses the new-session display before its process starts and adopts the captured session", async () => {
    const pid = deferred<number>();
    processId = pid.promise;
    const launching = launcher.start(root);
    await vi.waitFor(() => expect(api.createTerminal).toHaveBeenCalledOnce());
    const terminal = api.createTerminal.mock.results[0].value;
    expect(terminal.show).toHaveBeenCalledExactlyOnceWith(false);
    expect(runtimes.mocks.current).not.toHaveBeenCalled();
    expect(runtimes.mocks.list).not.toHaveBeenCalled();
    pid.resolve(123);
    await launching;
    expect(api.createTerminal).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: { fsPath: homedir() },
        location: 1,
        shellPath: "pi-mux",
        shellArgs: ["new", "--cwd", root],
      }),
    );
    expect(runtimes.mocks.list).not.toHaveBeenCalled();
    expect(runtimes.mocks.switch).not.toHaveBeenCalled();
    expect(startedIds()).toEqual(new Set(["new-1"]));
    expect(onSessionStarted).toHaveBeenCalledExactlyOnceWith("new-1");
    expect(registry.displayedSessionId).toBe("new-1");
  });

  it.each(["newSession", "list", "current"] as const)(
    "shows an existing Terminal without focusing before unresolved %s",
    async (method) => {
      const terminal = await existingDisplay();
      const gate = deferred<never>();
      void gate.promise.catch(() => {});
      runtimes.mocks[method].mockReturnValueOnce(gate.promise);
      const launching = launcher.start(root).catch((error: Error) => error);
      await vi.waitFor(() => expect(terminal.show).toHaveBeenCalledExactlyOnceWith(true));
      expect(registry.displayedSessionId).toBe("old");
      expect(startedIds()).toEqual(new Set());
      gate.reject(new Error("gate released"));
      expect(await launching).toBeInstanceOf(Error);
      expect(registry.displayedSessionId).toBe("old");
      expect(terminal.dispose).not.toHaveBeenCalled();
      expect(onSessionStarted).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "shows a second click while the previous attach is pending (other cwd=%s)",
    async (otherCwd) => {
      const nextCwd = otherCwd ? join(root, "other") : root;
      if (otherCwd) await mkdir(nextCwd);
      const terminal = await existingDisplay();
      const gate = deferred<Awaited<ReturnType<typeof runtimes.mux.current>>>();
      runtimes.mocks.current.mockReturnValueOnce(gate.promise);
      const first = launcher.start(root);
      await vi.waitFor(() => expect(runtimes.mocks.current).toHaveBeenCalledOnce());
      const second = launcher.start(nextCwd);
      await vi.waitFor(() => expect(terminal.show).toHaveBeenCalledTimes(2));
      expect(api.createTerminal).toHaveBeenCalledOnce();
      expect(startedIds()).toEqual(new Set());
      expect(registry.displayedSessionId).toBe("old");
      gate.resolve(undefined);
      await Promise.all([first, second]);
      expect(onSessionStarted.mock.calls.map(([id]) => id)).toEqual(["new-1", "new-2"]);
      expect(registry.displayedSessionId).toBe("new-2");
      expect(api.createTerminal).toHaveBeenCalledOnce();
      expect(terminal.show).toHaveBeenCalledTimes(4);
    },
  );

  it("reveals each click immediately and focuses only after the latest switch", async () => {
    const terminal = await existingDisplay();
    const switching = deferred<void>();
    const switchImplementation = runtimes.mocks.switch.getMockImplementation()!;
    runtimes.mocks.switch.mockImplementationOnce(async (...args) => {
      await switching.promise;
      return switchImplementation(...args);
    });
    const first = launcher.start(root);
    await vi.waitFor(() => expect(runtimes.mocks.switch).toHaveBeenCalledOnce());
    const second = launcher.start(root);
    await vi.waitFor(() => expect(terminal.show.mock.calls).toEqual([[true], [true]]));
    expect(registry.displayedSessionId).toBe("old");
    expect(startedIds()).toEqual(new Set());
    switching.resolve();
    await Promise.all([first, second]);
    expect(terminal.show.mock.calls).toEqual([[true], [true], [true], [false]]);
    expect(onSessionStarted.mock.calls.map(([id]) => id)).toEqual(["new-1", "new-2"]);
  });

  it("returns the actual previous display after earlier queued selections finish", async () => {
    await existingDisplay();
    runtimes.mocks.open({ sessionId: "queued", cwd: root });
    const selected = registry.run(() => registry.open({ sessionId: "queued", cwd: root }));
    const launched = launcher.start(root);
    await selected;
    expect(await launched).toBe("queued");
    expect(registry.displayedSessionId).not.toBe("queued");
  });

  it("creates a second click's Terminal without waiting for a closed display's process ID", async () => {
    const pid = deferred<number>();
    processId = pid.promise;
    const first = launcher.start(root).catch((error: Error) => error);
    await vi.waitFor(() => expect(api.createTerminal).toHaveBeenCalledOnce());
    const old = api.createTerminal.mock.results[0].value;
    registry.onTerminalClosed(old);
    const secondPid = deferred<number>();
    processId = secondPid.promise;
    const second = launcher.start(root);
    await vi.waitFor(() => expect(api.createTerminal).toHaveBeenCalledTimes(2));
    secondPid.resolve(123);
    await second;
    expect(api.createTerminal.mock.results[1].value.show).toHaveBeenCalledOnce();
    expect(await first).toBeUndefined();
    expect(registry.displayedSessionId).toBe("new-2");
    pid.resolve(123);
  });

  it("focuses a fresh New Session terminal while the stopped display is still closing", async () => {
    const old = await existingDisplay();
    old.dispose.mockImplementation(() => {});
    api.terminals.push(old);
    const stopping = registry.run(() => registry.stop("old"));
    const pid = deferred<number>();
    const onPresented = vi.fn();
    let launching: Promise<string | undefined> | undefined;
    try {
      await vi.waitFor(() => expect(old.dispose).toHaveBeenCalledOnce());
      processId = pid.promise;
      launching = launcher.start(root, onPresented);
      await vi.waitFor(() => expect(onPresented).toHaveBeenCalledOnce());
      const next = api.createTerminal.mock.results[1].value;
      expect(old.show).not.toHaveBeenCalled();
      expect(next.show).toHaveBeenCalledExactlyOnceWith(false);
      expect(onSessionStarted).not.toHaveBeenCalled();
    } finally {
      registry.onTerminalClosed(old);
      pid.resolve(123);
      api.terminals.length = 0;
      await Promise.all([stopping, launching]);
    }
    expect(registry.displayedSessionId).toBe("new-1");
    expect(onSessionStarted).toHaveBeenCalledExactlyOnceWith("new-1");
  });

  it("does not close a pending New Session display when deactivating the previously selected Pi", async () => {
    const old = await existingDisplay();
    registry.onTerminalClosed(old);
    const priorOperation = deferred<void>();
    const earlier = registry.run(() => priorOperation.promise);
    const stopped = vi.fn();
    const stopping = registry.run(() => registry.stop("old")).then(stopped);
    const pid = deferred<number>();
    processId = pid.promise;
    const onPresented = vi.fn();
    const launching = launcher.start(root, onPresented);
    try {
      await vi.waitFor(() => expect(onPresented).toHaveBeenCalledOnce());
      const next = api.createTerminal.mock.results[1].value;
      expect(registry.displayedSessionId).toBe("old");
      priorOperation.resolve();
      await vi.waitFor(() => expect(stopped).toHaveBeenCalledOnce());

      expect(runtimes.mocks.closeSession).toHaveBeenCalledExactlyOnceWith("old");
      expect(registry.displayedSessionId).toBeUndefined();
      expect(next.dispose).not.toHaveBeenCalled();
      expect(onSessionStarted).not.toHaveBeenCalled();
    } finally {
      priorOperation.resolve();
      pid.resolve(123);
      await Promise.all([earlier, stopping, launching]);
    }
    expect(registry.displayedSessionId).toBe("new-1");
    expect(onSessionStarted).toHaveBeenCalledExactlyOnceWith("new-1");
  });

  it("reuses the shared display across cwds without creating extra display tabs", async () => {
    const terminal = await existingDisplay();
    const other = join(root, "other");
    await mkdir(other);
    await launcher.start(other);
    await launcher.start(root);
    expect(api.createTerminal).toHaveBeenCalledOnce();
    expect(runtimes.mocks.switch.mock.calls.map(([sessionId]) => sessionId)).toEqual([
      "new-1",
      "new-2",
    ]);
    expect(terminal.dispose).not.toHaveBeenCalled();
    expect(onSessionStarted.mock.calls.map(([id]) => id)).toEqual(["new-1", "new-2"]);
  });

  it("starts the empty Pi once from the display Terminal's new command", async () => {
    await launcher.start(root);
    expect(runtimes.mocks.newSession).toHaveBeenCalledExactlyOnceWith(root);
    expect(api.createTerminal).toHaveBeenCalledOnce();
    expect(api.createTerminal.mock.calls[0][0].shellArgs).toEqual(["new", "--cwd", root]);
    expect(startedIds()).toEqual(new Set(["new-1"]));
  });

  it("uses the CLI's same-cwd empty session on repeated clicks", async () => {
    await launcher.start(root);
    runtimes.mocks.newSession.mockResolvedValue("new-1");
    await launcher.start(root);
    await launcher.start(root);
    expect(api.createTerminal).toHaveBeenCalledOnce();
    expect(runtimes.live.size).toBe(1);
    expect(startedIds()).toEqual(new Set(["new-1"]));
    expect(runtimes.mocks.switch).not.toHaveBeenCalled();
  });

  it("preserves the old display and membership when switch fails", async () => {
    const terminal = await existingDisplay();
    runtimes.mocks.switch.mockRejectedValueOnce(new Error("switch failed"));
    await expect(launcher.start(root)).rejects.toThrow("switch failed");
    expect(registry.displayedSessionId).toBe("old");
    expect(runtimes.client.attachedId).toBe("old");
    expect(startedIds()).toEqual(new Set());
    expect(terminal.dispose).not.toHaveBeenCalled();
    expect(runtimes.mocks.closeSession).not.toHaveBeenCalled();
  });

  it("reports Terminal creation failure without starting a Pi", async () => {
    api.createTerminal.mockImplementationOnce(() => {
      throw new Error("Terminal creation failed");
    });
    await expect(launcher.start(root)).rejects.toThrow("Terminal creation failed");
    expect(startedIds()).toEqual(new Set());
    expect(onSessionStarted).not.toHaveBeenCalled();
    expect(runtimes.mocks.closeSession).not.toHaveBeenCalled();
    expect(runtimes.live.size).toBe(0);
  });

  it("signals presentation at the first show without waiting for the session ID", async () => {
    const pid = deferred<number>();
    const refreshed = deferred<void>();
    processId = pid.promise;
    onSessionStarted.mockImplementationOnce(() => refreshed.promise);
    const onPresented = vi.fn();
    const launching = launcher.start(root, onPresented);
    await vi.waitFor(() => expect(api.createTerminal).toHaveBeenCalledOnce());
    const terminal = api.createTerminal.mock.results[0].value;
    await vi.waitFor(() => expect(onPresented).toHaveBeenCalledOnce());
    expect(terminal.show.mock.invocationCallOrder[0]).toBeLessThan(
      onPresented.mock.invocationCallOrder[0],
    );
    expect(onSessionStarted).not.toHaveBeenCalled();
    expect(startedIds()).toEqual(new Set());
    pid.resolve(123);
    await vi.waitFor(() => expect(onSessionStarted).toHaveBeenCalledExactlyOnceWith("new-1"));
    refreshed.resolve();
    await launching;
    expect(onPresented).toHaveBeenCalledOnce();
  });

  it.each(["newSession", "list"] as const)(
    "does not signal presentation when %s fails",
    async (method) => {
      const terminal = await existingDisplay();
      runtimes.mocks[method].mockRejectedValueOnce(new Error("launch failed"));
      const onPresented = vi.fn();
      await expect(launcher.start(root, onPresented)).rejects.toThrow("launch failed");
      expect(onPresented).not.toHaveBeenCalled();
      expect(terminal.dispose).not.toHaveBeenCalled();
    },
  );

  it("starts and refreshes without reading or writing invalid legacy JSON", async () => {
    const path = join(root, "session-state.json");
    await writeFile(path, "{ invalid");
    await launcher.start(root);
    expect(await readFile(path, "utf8")).toBe("{ invalid");
    expect(onSessionStarted).toHaveBeenCalledExactlyOnceWith("new-1");
    expect(runtimes.live.size).toBe(1);
  });

  it("does not create a Terminal after disposal", async () => {
    launcher.dispose();
    await launcher.start(root);
    expect(api.createTerminal).not.toHaveBeenCalled();
  });

  it("shows the early display to a second request while its session is still captured", async () => {
    const gate = deferred<Awaited<ReturnType<typeof runtimes.mux.current>>>();
    runtimes.mocks.current.mockReturnValueOnce(gate.promise);
    const first = launcher.start(root);
    await vi.waitFor(() => expect(api.createTerminal).toHaveBeenCalledOnce());
    const terminal = api.createTerminal.mock.results[0].value;
    const second = launcher.start(root);
    await vi.waitFor(() => expect(terminal.show).toHaveBeenCalledTimes(2));
    expect(api.createTerminal).toHaveBeenCalledOnce();
    expect(startedIds()).toEqual(new Set());
    gate.resolve(undefined);
    await Promise.all([first, second]);
    expect(onSessionStarted.mock.calls.map(([id]) => id)).toEqual(["new-1", "new-2"]);
    expect(registry.displayedSessionId).toBe("new-2");
    expect(api.createTerminal).toHaveBeenCalledOnce();
  });

  it("presents the early display while an earlier selection waits on list and converges in order", async () => {
    runtimes.live.set("prior", { sessionId: "prior", cwd: root, target: "pi-prior" });
    const listImplementation = runtimes.mocks.list.getMockImplementation()!;
    const listGate = deferred<Awaited<ReturnType<typeof runtimes.mux.list>>>();
    runtimes.mocks.list.mockReturnValueOnce(listGate.promise);
    const selection = registry.run(() => registry.open({ sessionId: "prior", cwd: root }));
    const launching = launcher.start(root);
    await vi.waitFor(() => expect(api.createTerminal).toHaveBeenCalledOnce());
    const terminal = api.createTerminal.mock.results[0].value;
    expect(terminal.show).toHaveBeenCalledOnce();
    listGate.resolve(await listImplementation());
    await Promise.all([selection, launching]);
    expect(runtimes.mocks.switch.mock.calls.map(([sessionId]) => sessionId)).toEqual([
      "prior",
      "new-1",
    ]);
    expect(api.createTerminal).toHaveBeenCalledOnce();
    expect(registry.displayedSessionId).toBe("new-1");
    expect(startedIds()).toEqual(new Set(["new-1"]));
  });

  it.each(["close", "dispose"] as const)(
    "cancels the pending session capture on %s and ignores its late result",
    async (cancel) => {
      const pid = deferred<number>();
      processId = pid.promise;
      const gate = deferred<Awaited<ReturnType<typeof runtimes.mux.current>>>();
      runtimes.mocks.current.mockReturnValueOnce(gate.promise);
      const launching = launcher.start(root);
      await vi.waitFor(() => expect(api.createTerminal).toHaveBeenCalledOnce());
      const terminal = api.createTerminal.mock.results[0].value;
      pid.resolve(123);
      await vi.waitFor(() => expect(runtimes.mocks.current).toHaveBeenCalledOnce());
      if (cancel === "close") registry.onTerminalClosed(terminal);
      else registry.dispose();
      gate.resolve({ id: "late", cwd: root, file: "/late.jsonl", target: "pi-late" });
      expect(await launching).toBeUndefined();
      expect(registry.displayedSessionId).toBeUndefined();
      expect(onSessionStarted).not.toHaveBeenCalled();
    },
  );

  it("captures a session in a different cwd as a failure and closes the display", async () => {
    runtimes.mocks.current.mockResolvedValueOnce({
      id: "elsewhere",
      cwd: "/elsewhere",
      file: "/elsewhere.jsonl",
      target: "pi-elsewhere",
    });
    await expect(launcher.start(root)).rejects.toThrow(
      `Pi new session in ${root}: Pi display attached to /elsewhere instead of ${root}`,
    );
    expect(api.createTerminal.mock.results[0].value.dispose).toHaveBeenCalledOnce();
    expect(startedIds()).toEqual(new Set());
    expect(registry.displayedSessionId).toBeUndefined();
  });
});
