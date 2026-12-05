import assert from "node:assert/strict";
import { it } from "bun:test";
import { prepareEditorPreview } from "./editor-preview.ts";

const source = { resource: { scheme: "file", path: "/source.html" } };
const button = "livePreview.start.preview.atFile";
const start = "_vscodeCustomPatch.livePreview.start";
const openBrowser = "_vscodeCustomPatch.livePreview.openBrowser";
const taggedColumn = 2 ** 32 + 19;
const previewUrl = "http://localhost:3427/source.html?vscode-livepreview=true";
const extension = { id: { value: "ms-vscode.live-server" } };

const rendererSource = `
const ve = value => value;
var es=ve("editorService"),gs=ve("editorGroupsService"),xs=ve("extensionService"),cs=ve("commandService");
var Registry=new class{constructor(){this._commands=new Map;this._onDidRegisterCommand=new Map}
  registerCommand(id, command){this._commands.set(id, command)}
  getCommand(id){return this._commands.get(id)}
};
var Base=class {run(action, context){return this.runAction(action, context)} runAction(action, context){return action.run(context)}},
Runner=class extends Base{constructor(ctx){super();this.context=ctx}run(action,ctx){let context=this.context;return ctx?.preserveFocus&&(context={...context,preserveFocus:true}),super.run(action,context)}},
TitleBar=class extends Base{constructor(a,b,c,d,e){super(a);this.targetWindow=b;this.editorGroupsContainer=c;this.contextMenuService=d;this.configurationService=e;this.actionToolBar={};this.editorActionsEnabled=true}
  createActionToolBarMenus(){this.actionToolBar.actionRunner=this.editorGroupsContainer.activeGroup?.activeEditor?new Runner({groupId:this.editorGroupsContainer.activeGroup.id}):new Base()}
},
Panels=class extends Base{constructor(a,b,c,d,e){super();this._mainThreadWebviews=b;this._configurationService=c;this._editorGroupService=d;this._editorService=e;this._proxy={$onDidDisposeWebviewPanel: handle => calls.push(["dispose", handle])}}
  $createWebviewPanel(extension, handle, viewType, initData, options){calls.push(["create", this.getTargetGroupFromShowOptions(options)])}
  $reveal(handle, options){calls.push(["reveal", this.getTargetGroupFromShowOptions(options)])}
  getTargetGroupFromShowOptions(options) {return ["standard", options?.viewColumn]}
  tryGetWebviewInput(handle) {return inputs.get(handle)}
};
var Browser = {forId: id => ({scheme:"vscode-browser", id})};
var random = () => "test-uuid";
async function browserAnchor(browser, opts, side) {let resource=Browser.forId(random()),group=await browser.getPreferredGroup(opts.openToSide?side:void 0);if(opts.reuseUrlFilter){}}
`;

function loadRenderer() {
  const calls: unknown[][] = [];
  const inputs = new Map<string, unknown>();
  const group = {
    id: 19,
    activeEditor: source,
    editors: [] as unknown[],
    contains: (editor: unknown) => editor === source,
    pinEditor: (editor: unknown) => calls.push(["pin", editor]),
    openEditor: (...args: unknown[]) => calls.push(["reuse", ...args]),
  };
  const otherGroup = { ...group, id: 4 };
  const groups = new Map([
    [4, otherGroup],
    [19, group],
  ]);
  const groupService = { getGroup: (id: number) => groups.get(id) };
  const services: Record<string, unknown> = {
    editorGroupsService: groupService,
    editorService: { openEditor: (...args: unknown[]) => calls.push(["open", ...args]) },
    extensionService: { activateByEvent: (event: string) => calls.push(["activate", event]) },
    commandService: { executeCommand: (...args: unknown[]) => calls.push(args) },
  };
  const accessor = { get: (key: string) => services[key] };
  const patch = prepareEditorPreview(rendererSource);
  assert.ok(patch);
  const { Runner, TitleBar, Registry, Panels } = new Function(
    "accessor",
    "calls",
    "inputs",
    rendererSource + patch + ";return {Runner, TitleBar, Registry, Panels};",
  )(accessor, calls, inputs);
  const fromTitle = "_vscodeCustomPatch.livePreview.fromTitle";
  const panels = new Panels(null, null, null, groupService);
  inputs.set("live", { extension, providerId: "browserPreview" });
  inputs.set("unrelated", { extension, providerId: "otherPanel" });
  const action = (id: string) => ({
    id,
    _options: { arg: source.resource },
    _commandService: {
      executeCommand: (command: string, ...args: unknown[]) => {
        assert.equal(command, fromTitle);
        return Registry.getCommand(command)(accessor, ...args);
      },
    },
    run: (context: unknown) => calls.push([id, context]),
  });
  const click = (
    id: string,
    context: { groupId: number; editorIndex?: number } = { groupId: group.id },
  ) => new Runner(context).run(action(id));
  function createEmptyTitleBar() {
    const container = {
      activeGroup: { id: group.id } as { id: number; activeEditor?: typeof source },
    };
    const titleBar = new TitleBar(null, null, container);
    titleBar.createActionToolBarMenus();
    return {
      showSource: () => {
        container.activeGroup = group;
      },
      click: (id: string) => titleBar.actionToolBar.actionRunner.run(action(id)),
    };
  }
  return {
    calls,
    click,
    createEmptyTitleBar,
    group,
    otherGroup,
    groups,
    panels,
    installCompanion: () => Registry.registerCommand(start, () => {}),
    open: (groupId: number, url: string) =>
      Registry.getCommand(openBrowser)(accessor, groupId, url),
  };
}

it("activates Live Preview and sends the clicked group's ID even when both groups show the same file", async () => {
  const { click, calls, installCompanion } = loadRenderer();
  installCompanion();
  await click(button);
  assert.deepEqual(calls, [
    ["activate", "onCommand:" + button],
    ["pin", source],
    [start, source.resource, 19],
  ]);
});

it("uses the same source group after opening the first HTML in an initially empty title-bar group", async () => {
  const { createEmptyTitleBar, calls, installCompanion } = loadRenderer();
  const titleBar = createEmptyTitleBar();
  installCompanion();
  titleBar.showSource();
  await titleBar.click(button);
  assert.deepEqual(calls, [
    ["activate", "onCommand:" + button],
    ["pin", source],
    [start, source.resource, 19],
  ]);
});

it("never dispatches to the original side-opening command when the companion is unavailable", async () => {
  const { click, calls } = loadRenderer();
  await assert.rejects(click(button), /missing the same-group patch/);
  assert.deepEqual(calls, [["activate", "onCommand:" + button]]);
});

it("does not intercept Markdown, Enhanced, manual splits, or alternate Live Preview actions", async () => {
  const { click, calls } = loadRenderer();
  const otherActions = [
    "markdown.showPreviewToSide",
    "markdown-preview-enhanced.openPreviewToTheSide",
    "workbench.action.splitEditor",
    "livePreview.start.debugPreview.atFile",
  ];
  for (const id of otherActions) await click(id);
  assert.deepEqual(
    calls,
    otherActions.map((id) => [id, { groupId: 19 }]),
  );
});

it("does not intercept an action attached to an individual editor tab", async () => {
  const { click, calls } = loadRenderer();
  const context = { groupId: 19, editorIndex: 1 };
  await click(button, context);
  assert.deepEqual(calls, [[button, context]]);
});

it("opens the integrated browser by group ID after the other group closes", () => {
  const { open, groups, group, calls } = loadRenderer();
  groups.delete(4);
  open(19, previewUrl);
  assert.deepEqual(calls, [
    [
      "open",
      {
        resource: { scheme: "vscode-browser", id: "test-uuid" },
        options: { pinned: true, viewState: { url: previewUrl } },
      },
      group,
    ],
  ]);
});

it("avoids reusing a preview in another group and reuses a matching one in the clicked group", () => {
  const { open, otherGroup, group, calls } = loadRenderer();
  const editor = {
    resource: { scheme: "vscode-browser" },
    url: previewUrl.replace("source.html", "older.html"),
    navigate: (url: string) => calls.push(["navigate", url]),
  };
  otherGroup.editors = [editor];
  open(19, previewUrl);
  assert.equal(calls[0]?.[0], "open");
  group.editors = [editor];
  calls.length = 0;
  open(19, previewUrl);
  assert.deepEqual(calls, [
    ["navigate", previewUrl],
    ["reuse", editor, { pinned: true }],
  ]);
});

it("creates and reveals only the Live Preview Webview in the group identified by the marker", () => {
  const { panels, group, groups, calls } = loadRenderer();
  groups.delete(4);
  const options = { viewColumn: taggedColumn };
  panels.$createWebviewPanel(extension, "live", "browserPreview", {}, options);
  panels.$reveal("live", options);
  panels.$createWebviewPanel(extension, "unrelated", "otherPanel", {}, options);
  panels.$reveal("unrelated", options);
  panels.$reveal("live", { viewColumn: -2 });
  assert.deepEqual(calls, [
    ["create", group],
    ["reveal", group],
    ["create", ["standard", taggedColumn]],
    ["reveal", ["standard", taggedColumn]],
    ["reveal", ["standard", -2]],
  ]);
});

it("does not fall back to the active group or a split if the clicked group closes", async () => {
  const { click, open, panels, groups, installCompanion, calls } = loadRenderer();
  installCompanion();
  const pendingClick = click(button);
  groups.delete(19);
  await pendingClick;
  open(19, previewUrl);
  panels.$createWebviewPanel(extension, "live", "browserPreview", {}, { viewColumn: taggedColumn });
  panels.$reveal("live", { viewColumn: taggedColumn });
  assert.deepEqual(calls, [
    ["activate", "onCommand:" + button],
    ["dispose", "live"],
  ]);
});

it("does not patch missing or ambiguous workbench implementations", () => {
  for (const anchor of ["getPreferredGroup(", "this._mainThreadWebviews=", 've("editorService")']) {
    assert.equal(prepareEditorPreview(rendererSource.replace(anchor, "unknown")), undefined);
  }
  assert.equal(prepareEditorPreview(rendererSource + rendererSource), undefined);
});
