import assert from "node:assert/strict";
import { it } from "bun:test";
import { transformLivePreview } from "./live-preview.ts";

const fixture = [
  '(()=>{"use strict";var e={activate(e){',
  "e.subscriptions.push(s.commands.registerCommand(`${u.SETTINGS_SECTION_ID}.start.preview.atFile`,async(e,t)=>{await f.openPreviewAtFileUri(e,t)}))},",
  'async launchFileInEmbeddedPreview(e,t,n){const i=n?await this._fileUriToPath(n,t):"/";',
  "if(await l.SettingUtil.shouldUseIntegratedBrowser()){const e=`http://${t.host}:${t.httpPort}${i}?vscode-livepreview=true`;",
  'return void await c.commands.executeCommand(u.INTEGRATED_BROWSER_COMMAND,{url:e,openToSide:!0,reuseUrlFilter:"**?vscode-livepreview=true"})}',
  "this.currentPanel?await this.currentPanel.reveal(c.ViewColumn.Beside,i,t):(e||(e=c.window.createWebviewPanel(f.BrowserPreview.viewType,d.INIT_PANEL_TITLE,c.ViewColumn.Beside,",
  "{...this.getWebviewOptions(),...this._getWebviewPanelOptions()})),this._startEmbeddedPreview(e,i,t))}};return e})()",
].join("");

const startCommand = "_vscodeCustomPatch.livePreview.start";
const openBrowserCommand = "_vscodeCustomPatch.livePreview.openBrowser";
const publicCommand = "livePreview.start.preview.atFile";
const hasGroupCommand = "_vscodeCustomPatch.livePreview.hasGroup";
const internalPreview = "internalPreview";

it("applies and removes all changes together without changing bytes on repeat calls", () => {
  const patched = transformLivePreview(fixture, "ensure");
  assert.ok(patched && patched !== fixture);
  assert.equal(transformLivePreview(patched, "ensure"), patched);
  assert.equal(transformLivePreview(patched, "remove"), fixture);
  assert.equal(transformLivePreview(fixture, "remove"), fixture);
});

it("leaves missing, changed, ambiguous and partially patched targets alone", () => {
  const patched = transformLivePreview(fixture, "ensure");
  assert.ok(patched);
  for (const text of [
    fixture.replace("start.preview.atFile", "start.preview.atFolder"),
    fixture.replace("openToSide:!0", "openToSide:!1"),
    fixture + "async launchFileInEmbeddedPreview(e){return e}",
    fixture + startCommand,
    patched + startCommand,
    patched.replace(openBrowserCommand, "unexpected.command"),
  ]) {
    assert.equal(transformLivePreview(text, "ensure"), undefined);
    assert.equal(transformLivePreview(text, "remove"), undefined);
  }
});

const connection = { host: "localhost", httpPort: 3427 };
const source = new URL("file:///docs/index%20example.html");
const expectedUrl = "http://localhost:3427/docs/index%20example.html?vscode-livepreview=true";
const beside = -2;

function loadFixture(integrated: boolean, groupExists = true) {
  const patched = transformLivePreview(fixture, "ensure");
  assert.ok(patched);
  const launches: [URL, ...unknown[]][] = [];
  const opens: unknown[][] = [];
  const panels: unknown[][] = [];
  const commands = new Map<string, (uri: URL, arg?: unknown) => Promise<void>>();
  const vscode = {
    Uri: { from: (uri: URL) => new URL(uri.href) },
    commands: {
      registerCommand: (name: string, handler: (uri: URL, arg?: unknown) => Promise<void>) => {
        commands.set(name, handler);
        return name;
      },
      executeCommand: (...args: unknown[]) =>
        args[0] === hasGroupCommand ? groupExists : opens.push(args),
    },
    ViewColumn: { Beside: beside },
    window: { createWebviewPanel: (...args: unknown[]) => panels.push(args) },
  };
  const methods = new Function("s", "c", "f", "u", "l", "d", `return ${patched}`)(
    vscode,
    vscode,
    {
      openPreviewAtFileUri: (...args: [URL, ...unknown[]]) => launches.push(args),
      BrowserPreview: { viewType: "preview" },
    },
    {
      SETTINGS_SECTION_ID: "livePreview",
      PreviewType: { internalPreview },
      INTEGRATED_BROWSER_COMMAND: "workbench.action.browser.open",
    },
    { SettingUtil: { shouldUseIntegratedBrowser: () => integrated } },
    { INIT_PANEL_TITLE: "/" },
  );
  const subscriptions: string[] = [];
  methods.activate({ subscriptions });
  const manager = {
    _fileUriToPath: (uri: URL) => uri.pathname,
    getWebviewOptions: () => ({ localResourceRoots: ["extension/media"] }),
    _getWebviewPanelOptions: () => ({ retainContextWhenHidden: true }),
    _startEmbeddedPreview: () => {},
  };
  async function open(uri: URL, currentPanel?: { reveal: (...args: unknown[]) => void }) {
    await methods.launchFileInEmbeddedPreview.call(
      { ...manager, currentPanel },
      undefined,
      connection,
      uri,
    );
  }
  async function start(groupId: number) {
    await commands.get(startCommand)!(source, groupId);
    return launches.at(-1)![0];
  }
  return { start, open, opens, panels, launches, commands, subscriptions };
}

it("keeps a group per launch when requests for the same file finish out of order", async () => {
  const { start, open, opens, subscriptions, launches } = loadFixture(true);
  assert.deepEqual(subscriptions, [publicCommand, startCommand]);
  const first = await start(2 ** 32 - 1);
  const second = await start(0);
  assert.notEqual(first, source);
  assert.notEqual(second, first);
  assert.equal(first.href, source.href);
  assert.equal(second.href, source.href);
  assert.deepEqual(
    launches.map((args) => args.slice(1)),
    [
      [undefined, internalPreview],
      [undefined, internalPreview],
    ],
  );
  await open(second);
  await open(first);
  assert.deepEqual(opens, [
    [openBrowserCommand, 0, expectedUrl],
    [openBrowserCommand, 2 ** 32 - 1, expectedUrl],
  ]);
});

it("does not start a private preview with an invalid group ID", async () => {
  const { commands, launches } = loadFixture(true);
  for (const invalid of [
    undefined,
    -1,
    1.5,
    "2",
    NaN,
    Infinity,
    2 ** 32,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    await commands.get(startCommand)!(source, invalid);
  }
  assert.deepEqual(launches, []);
});

it("preserves public command arguments and the normal integrated-browser behavior", async () => {
  const { commands, launches, open, opens } = loadFixture(true);
  const options = { port: 3427, vscodeCustomPatchViewColumn: 2 };
  await commands.get(publicCommand)!(source, options);
  assert.equal(launches[0]![0], source);
  assert.equal(launches[0]![1], options);
  await open(source);
  assert.deepEqual(opens, [
    [
      "workbench.action.browser.open",
      { url: expectedUrl, openToSide: true, reuseUrlFilter: "**?vscode-livepreview=true" },
    ],
  ]);
});

it("creates or reveals the webview in the target group and leaves normal launches beside", async () => {
  const { start, open, panels } = loadFixture(false);
  const reveals: unknown[][] = [];
  for (const uri of [await start(4), source]) {
    await open(uri);
    await open(uri, { reveal: (...args) => reveals.push(args) });
  }
  const targetColumn = 2 ** 32 + 4 + 1;
  const options = { localResourceRoots: ["extension/media"], retainContextWhenHidden: true };
  assert.deepEqual(panels, [
    ["preview", "/", targetColumn, options],
    ["preview", "/", beside, options],
  ]);
  assert.deepEqual(reveals, [
    [targetColumn, source.pathname, connection],
    [beside, source.pathname, connection],
  ]);
});

it("does not update an existing Webview or create one if the renderer no longer has the group", async () => {
  const { start, open, panels } = loadFixture(false, false);
  const uri = await start(20);
  const reveals: unknown[][] = [];
  await open(uri);
  await open(uri, { reveal: (...args) => reveals.push(args) });
  assert.deepEqual(panels, []);
  assert.deepEqual(reveals, []);
});
