import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, it } from "bun:test";
import { buildProject } from "../scripts/build.ts";
import { ensureWorkbenchBundle, readInstalledWorkbenchRevision } from "./workbench-bundle.ts";

const integrityService = `
function localize() { return 'integrity warning'; }
var $Integrity=class{constructor(){this.notificationService=notificationService;this.productService=productService;this.isPurePromise=this._isPure(),this._compute()}isPure(){return this.isPurePromise}_isPure(){return Promise.resolve({ proof })}_compute(){}_showNotification(){let o=this.productService.checksumFailMoreInfoUrl,e=localize(1,null,this.productService.nameShort);o?this.notificationService.prompt(2,e,[{label:localize(2,null),run:()=>this.openerService.open(URI.parse(o))},{label:localize(3,null),isSecondary:!0,run:()=>this.storage.set({dontShowPrompt:!0,commit:this.productService.commit})}],{sticky:!0,priority:3}):this.notificationService.notify({severity:2,message:e,sticky:!0,priority:3})}};
`;
const scmSource = `
const $registry = { registerCommand() {}, getCommand() {} };
$registry.registerCommand("_executeCodeActionProvider", () => undefined);
class View {
  selectionModeConfig = createOption("scm.repositories.selectionMode");
  set visibleRepositories(value) { this.selected = value; }
}
function createService(id) { return Object.assign(() => {}, { toString: () => id }); }
const $viewService = createService("scmView");
$registry.registerCommand("scm.setActiveProvider", async accessor => {
  const view = accessor.get($viewService);
});
`;
const source = `${scmSource}${integrityService}// Test non-ASCII bytes: 正常\n`;
const options = { scmSelectionSource: "module.exports.registerScmSelection = () => {};" };
const uri = { path: "/vs/workbench/workbench.desktop.main.js" };
const bundleUrl = `vscode-file://vscode-app${uri.path}`;
let appOut: string;
let bundlePath: string;

beforeEach(() => {
  appOut = mkdtempSync(join(tmpdir(), "integrity-warning-"));
  bundlePath = join(appOut, uri.path.slice(1));
  mkdirSync(dirname(bundlePath), { recursive: true });
  writeFileSync(bundlePath, source);
});

afterEach(() => rmSync(appOut, { recursive: true, force: true }));

it("updates, reports the workbench revision, and restores the original bytes", () => {
  assert.equal(ensureWorkbenchBundle(appOut, options), "patched");
  const installed = readFileSync(bundlePath, "utf8");
  assert.match(installed, /function watchIntegrityWarning\(/);
  assert.ok(readInstalledWorkbenchRevision(appOut));
  assert.equal(ensureWorkbenchBundle(appOut, options), "fresh");
  assert.equal(readFileSync(bundlePath, "utf8"), installed);
  assert.equal(ensureWorkbenchBundle(appOut), "unpatched");
  assert.equal(readFileSync(bundlePath, "utf8"), source);
});

it("does not create a mismatch of its own", () => {
  writeFileSync(bundlePath, integrityService);
  assert.equal(ensureWorkbenchBundle(appOut, options), "fresh");
  assert.equal(readFileSync(bundlePath, "utf8"), integrityService);
});

it.each([
  [
    "unsupported",
    source.replace("this.isPurePromise=this._isPure()", "this.checksum=this._isPure()"),
  ],
  ["ambiguous", source + integrityService.replaceAll("$Integrity", "$OtherIntegrity")],
  [
    "additional warning",
    source.replace(
      "_showNotification(){",
      "_showNotification(){this.notificationService.notify({message:'another warning'});",
    ),
  ],
])("does not hook this integrity service (%s)", (_, original) => {
  writeFileSync(bundlePath, original);
  assert.equal(ensureWorkbenchBundle(appOut, options), "patched");
  assert.doesNotMatch(readFileSync(bundlePath, "utf8"), /function watchIntegrityWarning\(/);
});

it.each([false, true])(
  "only closes the integrity handle when the patch accounts for the mismatch (prompt: %s)",
  async (usePrompt) => {
    const installed = install();
    const notifications = await showWarning(installed, { usePrompt });
    assert.deepEqual(notifications, [
      { method: "notify", message: "restart to apply", closed: false },
      { method: usePrompt ? "prompt" : "notify", message: "integrity warning", closed: true },
    ]);
  },
);

it.skipIf(Bun.which("node") === null)(
  "writes the same bundle when the CLI runs under Bun and Node",
  async () => {
    const workbenchDir = join(appOut, "vs", "code", "electron-browser", "workbench");
    mkdirSync(workbenchDir, { recursive: true });
    writeFileSync(join(workbenchDir, "workbench.html"), "<html></html>");
    const buildDir = mkdtempSync(join(tmpdir(), "integrity-warning-cli-"));
    try {
      await buildProject(join(import.meta.dir, ".."), buildDir, async () => {});
      const cli = join(buildDir, "cli.js");
      const runtimes = [process.execPath, Bun.which("node")!, process.execPath];
      const outputs = [];
      for (const runtime of runtimes) {
        const result = Bun.spawnSync([runtime, cli, "ensure", "--app-out", appOut]);
        assert.equal(result.exitCode, 0, result.stderr.toString());
        outputs.push(result.stdout.toString().trim());
      }
      assert.deepEqual(outputs, [
        "custom scripts patched into workbench",
        "workbench patch already matches",
        "workbench patch already matches",
      ]);
    } finally {
      rmSync(buildDir, { recursive: true, force: true });
    }
  },
);

it.each([
  ["another file is also modified", { otherMismatch: true }],
  [
    "the bundle was already modified before patching",
    { originalExpected: checksum("another base") },
  ],
  ["the checked file is not the workbench bundle", { checkedPath: "/another.js" }],
  ["the bundle differs from what VS Code checked", { checkedChecksum: checksum("changed file") }],
  [
    "an appended patch was changed",
    {
      modifyBundle: (bundle: string) =>
        bundle.replace("function watchIntegrityWarning(", "function  watchIntegrityWarning("),
    },
  ],
  ["the bundle cannot be fetched", { fetchFailure: true }],
] as const)("keeps the warning when %s", async (_, fixture) => {
  const notifications = await showWarning(install(), fixture);
  assert.deepEqual(notifications, [
    { method: "notify", message: "restart to apply", closed: false },
    { method: "notify", message: "integrity warning", closed: false },
  ]);
});

function install(): string {
  assert.equal(ensureWorkbenchBundle(appOut, options), "patched");
  return readFileSync(bundlePath, "utf8");
}

async function showWarning(
  installed: string,
  fixture: {
    usePrompt?: boolean;
    otherMismatch?: boolean;
    originalExpected?: string;
    checkedPath?: string;
    checkedChecksum?: string;
    modifyBundle?: (bundle: string) => string;
    fetchFailure?: boolean;
  },
) {
  const onDisk = fixture.modifyBundle?.(installed) ?? installed;
  const notifications: { method: string; message: string; closed: boolean }[] = [];
  function show(method: string, message: string) {
    const notification = { method, message, closed: false };
    notifications.push(notification);
    return {
      close: () => {
        notification.closed = true;
      },
    };
  }
  const mismatch = {
    isPure: false,
    uri: { path: fixture.checkedPath ?? uri.path },
    expected: fixture.originalExpected ?? checksum(source),
    actual: fixture.checkedChecksum ?? checksum(onDisk),
  };
  const proof = [{ isPure: true }, mismatch];
  if (fixture.otherMismatch) proof.push({ ...mismatch, uri: { path: "/another.js" } });
  const renderer = installed.replace(",import.meta.url,", ",bundleUrl,");
  runInNewContext(
    `${renderer}\nnotificationService.notify({message:'restart to apply'});new $Integrity()._showNotification();`,
    {
      bundleUrl,
      proof,
      productService: {
        checksumFailMoreInfoUrl: fixture.usePrompt ? "https://example.com" : undefined,
      },
      TextEncoder,
      btoa,
      crypto: {
        subtle: {
          digest: (_algorithm: string, bytes: Uint8Array) =>
            createHash("sha256").update(bytes).digest(),
        },
      },
      fetch: async (url: string, init: RequestInit) => {
        assert.equal(url, bundleUrl);
        assert.equal(init.cache, "no-store");
        if (fixture.fetchFailure) throw new Error("Unavailable file");
        return new Response(onDisk);
      },
      notificationService: {
        prompt: (_severity: number, message: string) => show("prompt", message),
        notify: ({ message }: { message: string }) => show("notify", message),
      },
    },
  );
  await setImmediate();
  return notifications;
}

function checksum(content: string): string {
  return createHash("sha256").update(content).digest("base64").replace(/=+$/, "");
}
