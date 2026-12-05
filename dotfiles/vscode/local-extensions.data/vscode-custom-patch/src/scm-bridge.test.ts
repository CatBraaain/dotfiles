import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeAll, beforeEach, it } from "bun:test";
import { buildProject, buildScmSelection } from "../scripts/build.ts";
import { SCM_BRIDGE_REVISION_COMMAND } from "./scm-bridge.ts";
import { ensureWorkbenchBundle, readInstalledScmBridgeRevision } from "./workbench-bundle.ts";

const command = "agentKit.scm.selectRepositories";
const source = `
const $registry = {
  handlers: new Map(),
  getCommand(id) { return this.handlers.get(id); },
  registerCommand(id, handler) { this.handlers.set(id, handler); },
};
class View {
  selectionModeConfig = createOption("scm.repositories.selectionMode");
  get visibleRepositories() { return this.selected; }
  set visibleRepositories(repositories) { this.selected = repositories; this.writes++; }
  constructor(repositories, selected) {
    this.repositories = repositories;
    this.selected = selected;
    this.writes = 0;
  }
}
function createOption() { return { get: () => mode }; }
function createService(id) { return Object.assign(() => {}, { toString: () => id }); }
const $viewService = createService("scmView");
$registry.registerCommand("scm.setActiveProvider", async accessor => {
  const view = accessor.get($viewService);
});
globalThis.fixture = { registry: $registry, View, viewService: $viewService };
//# sourceMappingURL=workbench.js.map`;
const project = join(import.meta.dir, "..");
const htmlRelativePath = join("vs", "code", "electron-browser", "workbench.html");
let scmSelectionSource: string;
let root: string;
let appOut: string;
let bundle: string;

beforeAll(async () => {
  scmSelectionSource = await buildScmSelection(project);
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scm-bridge-"));
  appOut = join(root, "out");
  bundle = join(appOut, "vs", "workbench", "workbench.desktop.main.js");
  mkdirSync(dirname(bundle), { recursive: true });
  writeFileSync(bundle, source);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it("installs once and restores the original bytes without a backup", () => {
  const original = readFileSync(bundle);
  assert.equal(ensureWorkbenchBundle(appOut, { scmSelectionSource }), "patched");
  const patched = readFileSync(bundle);
  assert.ok(patched.subarray(0, original.length).equals(original));
  assert.equal(ensureWorkbenchBundle(appOut, { scmSelectionSource }), "fresh");
  assert.deepEqual(readFileSync(bundle), patched);
  assert.equal(ensureWorkbenchBundle(appOut), "unpatched");
  assert.deepEqual(readFileSync(bundle), original);
});

const reopenNotice =
  "Could not confirm that this window is using the installed Agent Kit SCM patch. Close and reopen this VS Code window.";

it("asks to reopen when the renderer has the selection command but cannot report a revision", async () => {
  const artifacts = await buildActivationFixture();
  const applied = execFileSync(
    process.execPath,
    [join(artifacts, "cli.js"), "ensure", "--app-out", appOut],
    { encoding: "utf8" },
  );
  assert.equal(applied.trim(), "custom scripts patched into workbench");
  const patched = readFileSync(bundle);
  const legacyRenderer = `${source}\n$registry.registerCommand(${JSON.stringify(command)}, () => "applied");`;

  assert.deepEqual(activationMessages(artifacts, legacyRenderer), [[reopenNotice]]);
  assert.deepEqual(readFileSync(bundle), patched);
});

it("asks to reopen when startup installs the bridge and the running renderer has none", async () => {
  const artifacts = await buildActivationFixture();

  assert.deepEqual(activationMessages(artifacts), [[reopenNotice]]);
  assert.match(readInstalledScmBridgeRevision(appOut) ?? "", /^[a-f0-9]{64}$/);
});

it("asks to reopen when the running bridge reports a different revision", async () => {
  const artifacts = await buildActivationFixture();
  const olderSelection = `${scmSelectionSource}\nvoid 0;`;
  assert.equal(ensureWorkbenchBundle(appOut, { scmSelectionSource: olderSelection }), "patched");
  const runningBundle = readFileSync(bundle, "utf8");
  assert.equal(ensureWorkbenchBundle(appOut, { scmSelectionSource }), "patched");
  const installedBundle = readFileSync(bundle, "utf8");

  assert.deepEqual(activationMessages(artifacts, runningBundle), [[reopenNotice]]);
  assert.equal(readFileSync(bundle, "utf8"), installedBundle);
});

it("does not ask to reopen when the running bridge reports the installed revision", async () => {
  const artifacts = await buildActivationFixture();
  assert.equal(ensureWorkbenchBundle(appOut, { scmSelectionSource }), "patched");
  const runningBundle = readFileSync(bundle, "utf8");

  assert.deepEqual(activationMessages(artifacts, runningBundle), []);
});

it("reports the installed bridge revision even when the SCM view service is unavailable", () => {
  const noScmView = source.replace("toString: () => id", 'toString: () => "unavailable"');
  writeFileSync(bundle, noScmView);
  assert.equal(ensureWorkbenchBundle(appOut, { scmSelectionSource }), "patched");
  const registry = loadRenderer().registry;
  const readRevision = registry.getCommand(SCM_BRIDGE_REVISION_COMMAND);
  assert.ok(readRevision);
  assert.equal(readRevision(), readInstalledScmBridgeRevision(appOut));
  assert.equal(registry.getCommand(command), undefined);
});

it("does not trust a revision whose bridge payload no longer matches it", () => {
  assert.equal(ensureWorkbenchBundle(appOut, { scmSelectionSource }), "patched");
  const patched = readFileSync(bundle, "utf8");
  writeFileSync(bundle, patched.replace("could not report its revision", "status error"));

  assert.equal(readInstalledScmBridgeRevision(appOut), undefined);
});

it("does not show a reopen notice when the bundle does not support the bridge", async () => {
  const artifacts = await buildActivationFixture();
  const unsupported = source.replace("scm.setActiveProvider", "scm.notTheActiveProvider");
  writeFileSync(bundle, unsupported);

  assert.deepEqual(activationMessages(artifacts), []);
  assert.equal(readFileSync(bundle, "utf8"), unsupported);
});

it("still checks the running bridge revision when applying the patch throws", async () => {
  const artifacts = await buildActivationFixture();
  assert.equal(ensureWorkbenchBundle(appOut, { scmSelectionSource }), "patched");
  const html = join(appOut, htmlRelativePath);
  rmSync(html);
  mkdirSync(html);

  assert.deepEqual(activationMessages(artifacts), [[reopenNotice]]);
});

it("keeps the patch warning and asks to reopen if the running bridge never replies", async () => {
  const artifacts = await buildActivationFixture();
  assert.equal(ensureWorkbenchBundle(appOut, { scmSelectionSource }), "patched");
  writeFileSync(
    join(appOut, htmlRelativePath),
    "<html><!-- !! VSCODE-CUSTOM-CSS-SESSION-ID aa-bb !! --></html>",
  );
  const stalledRenderer = `${source}\n$registry.registerCommand(${JSON.stringify(SCM_BRIDGE_REVISION_COMMAND)}, () => new Promise(() => {}));`;

  assert.deepEqual(activationMessages(artifacts, stalledRenderer), [
    ["Custom scripts: patch backup is missing; leaving the patch in place."],
    [reopenNotice],
  ]);
});

async function buildActivationFixture(): Promise<string> {
  const artifacts = join(root, "dist");
  const html = join(appOut, htmlRelativePath);
  mkdirSync(dirname(html), { recursive: true });
  writeFileSync(html, "<html><head></head><body></body></html>");
  await buildProject(project, artifacts, async (packageDir) => {
    copyFileSync(join(packageDir, "extension.js"), join(artifacts, "extension.js"));
  });
  return artifacts;
}

function activationMessages(artifacts: string, runningBundle = source): string[][] {
  const extension = join(artifacts, "extension.js");
  const rendererPath = join(root, "running-workbench.js");
  writeFileSync(rendererPath, runningBundle);
  return JSON.parse(
    execFileSync(
      "node",
      ["-e", activateExtension, extension, root, rendererPath, SCM_BRIDGE_REVISION_COMMAND],
      { encoding: "utf8" },
    ),
  );
}

const activateExtension = `
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const [path, root, rendererPath, revisionCommand] = process.argv.slice(1);
const renderer = { mode: "multiple" };
runInNewContext(readFileSync(rendererPath, "utf8"), renderer);
const module = { exports: {} };
const messages = [];
const vscode = {
  commands: {
    async executeCommand(id, ...args) {
      if (id !== revisionCommand || args.length !== 0) messages.push(["unexpected command", id]);
      const handler = renderer.fixture.registry.getCommand(id);
      if (!handler) throw new Error("Command not found: " + id);
      return handler();
    },
  },
  env: { appRoot: root },
  window: {
    showInformationMessage(...args) { messages.push(args); return Promise.resolve(); },
    showWarningMessage(message) { messages.push([message]); },
  },
};
runInNewContext(readFileSync(path, "utf8"), {
  module, exports: module.exports, AbortController, Buffer, console,
  process: { ...process, execPath: join(root, "Code.exe") },
  require: (id) => id === "vscode" ? vscode : require(id),
});
module.exports.activate().then(() => console.log(JSON.stringify(messages)));
`;

it.each([
  [
    "missing view service",
    source.replace('createService("scmView")', 'createService("oldScmView")'),
  ],
  ["missing setter", source.replace("set visibleRepositories", "set unsupported")],
  ["missing command", source.replace("scm.setActiveProvider", "scm.notTheActiveProvider")],
  ["unlinked command", source.replace("accessor.get($viewService)", "accessor.get(otherService)")],
  [
    "ambiguous command",
    source + '\nother.registerCommand("scm.setActiveProvider", x => { x.get($viewService); });',
  ],
])("leaves the source intact for %s", (_, unsupported) => {
  writeFileSync(bundle, unsupported);
  assert.equal(ensureWorkbenchBundle(appOut, { scmSelectionSource }), "fresh");
  assert.equal(readFileSync(bundle, "utf8"), unsupported);
});

it("does not truncate unrelated bytes after a damaged patch boundary", () => {
  ensureWorkbenchBundle(appOut, { scmSelectionSource });
  const damaged = `${readFileSync(bundle, "utf8")}stockCode();\n`;
  writeFileSync(bundle, damaged);
  assert.equal(ensureWorkbenchBundle(appOut), "bundle-invalid");
  assert.equal(readFileSync(bundle, "utf8"), damaged);
});

type Root = { fsPath: string; scheme?: string; authority?: string; path?: string };
type Repository = { provider: { rootUri: Root } };
type View = { repositories: Repository[]; selected: Repository[]; writes: number };
const alpha = repository({ fsPath: "/alpha" });
const beta = repository({ fsPath: "/beta" });
const gamma = repository({ fsPath: "/gamma" });

it("selects exactly the requested repositories via the same view instance", () => {
  const { run, view } = loadSelection();
  assert.equal(run(["/gamma", "/alpha"]), "applied");
  assert.deepEqual([...view.selected], [gamma, alpha]);
  assert.equal(view.writes, 1);
  assert.deepEqual(view.repositories, [alpha, beta, gamma]);
  assert.equal(run(["/alpha", "/gamma"]), "applied");
  assert.equal(view.writes, 1);
  assert.equal(run(["/beta"]), "applied");
  assert.deepEqual([...view.selected], [beta]);
});

it("defers without writing until all exact paths are discovered", () => {
  const { run, view } = loadSelection();
  assert.equal(run(["/alpha", "/new"]), "pending");
  assert.equal(run(["/alpha", "/Beta"]), "pending");
  assert.equal(view.writes, 0);
  const newRepo = repository({ fsPath: "/new" });
  view.repositories.push(newRepo);
  assert.equal(run(["/alpha", "/new"]), "applied");
  assert.deepEqual([...view.selected], [alpha, newRepo]);
});

it("uses the WSL provider path even when the renderer's fsPath uses backslashes", () => {
  const remote = repository({
    scheme: "vscode-remote",
    authority: "wsl+Ubuntu",
    path: "/home/code #1",
    fsPath: "\\home\\code #1",
  });
  const local = repository({ scheme: "file", path: "/c:/code", fsPath: "c:\\code" });
  const { run, view } = loadSelection("multiple", [remote, local, alpha]);
  assert.equal(run(["/home/code #1", "c:\\code"]), "applied");
  assert.deepEqual([...view.selected], [remote, local]);
});

it("matches Git's Windows paths against fsPath regardless of separators and case", () => {
  const main = repository({
    scheme: "file",
    path: "/c:/Users/USERNAME/Documents/oya",
    fsPath: "c:\\Users\\USERNAME\\Documents\\oya",
  });
  const linked = repository({
    scheme: "file",
    path: "/c:/Users/USERNAME/Documents/oya-wt",
    fsPath: "c:\\Users\\USERNAME\\Documents\\oya-wt",
  });
  const { run, view } = loadSelection("multiple", [alpha, main, linked]);
  assert.equal(run(["C:/Users/USERNAME/Documents/oya"]), "applied");
  assert.deepEqual([...view.selected], [main]);
  assert.equal(
    run(["C:/Users/USERNAME/Documents/oya", "C:/Users/username/documents/OYA-WT"]),
    "applied",
  );
  assert.deepEqual([...view.selected], [main, linked]);
  assert.equal(run(["C:/Users/USERNAME/Documents/other"]), "pending");
  assert.deepEqual([...view.selected], [main, linked]);
});

it("does not select in single-selection mode", () => {
  const { run, view } = loadSelection("single");
  assert.equal(run(["/alpha"]), "unavailable");
  assert.equal(view.writes, 0);
});

it("does not choose between providers with the same root", () => {
  const { run, view } = loadSelection("multiple", [alpha, beta, repository({ fsPath: "/alpha" })]);
  assert.equal(run(["/alpha", "/beta"]), "unavailable");
  assert.equal(view.writes, 0);
});

it.each([
  ["missing argument", []],
  ["variadic arguments", [["/alpha"], ["/beta"]]],
  ["empty array", [[]]],
  ["not an array", ["/alpha"]],
  ["non-string", [["/alpha", { fsPath: "/beta" }]]],
  ["duplicate path", [["/alpha", "/alpha"]]],
  ["duplicate Windows path", [["C:/alpha", "c:\\alpha"]]],
  ["relative path", [["alpha"]]],
  ["URI", [["file:///alpha"]]],
  ["null byte", [["/alpha\0"]]],
  ["sparse array", [Array(1)]],
])("rejects %s without resolving the service", (_, args) => {
  const { run, getViews } = loadSelection();
  assert.equal(run(...args), "unavailable");
  assert.equal(getViews(), 0);
});

function loadRenderer(mode = "multiple") {
  const globals = {
    mode,
    fixture: undefined as unknown as {
      registry: {
        getCommand(
          id: string,
        ): ((accessor?: { get(service: unknown): View }, ...args: unknown[]) => string) | undefined;
      };
      View: new (repositories: Repository[], selected: Repository[]) => View;
      viewService: unknown;
    },
  };
  runInNewContext(readFileSync(bundle, "utf8"), globals);
  return globals.fixture;
}

function loadSelection(mode = "multiple", repositories = [alpha, beta, gamma]) {
  assert.equal(ensureWorkbenchBundle(appOut, { scmSelectionSource }), "patched");
  const { registry, View, viewService } = loadRenderer(mode);
  const view = new View(repositories, [...repositories]);
  const execute = registry.getCommand(command);
  assert.ok(execute);
  let viewReads = 0;
  const accessor = {
    get(service: unknown) {
      assert.equal(service, viewService);
      viewReads++;
      return view;
    },
  };
  return {
    view,
    run: (...args: unknown[]) => execute(accessor, ...args),
    getViews: () => viewReads,
  };
}

function repository(rootUri: Root): Repository {
  return { provider: { rootUri } };
}
