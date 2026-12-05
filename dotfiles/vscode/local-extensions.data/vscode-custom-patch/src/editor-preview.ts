import { livePreviewProtocol } from "./live-preview.ts";

const editorActionRunner =
  /(?:^|[,;\s])([$\w]+)=class extends [$\w]+\{constructor\(([$\w]+)\)\{super\(\);this\.context=\2\}run\([^{}]*\)\{let [$\w]+=this\.context;return [$\w]+\?\.preserveFocus&&/g;
const titleBarPart =
  /(?:^|[,;\s])([$\w]+)=class extends [$\w]+\{constructor\([^{}]*\)\{super\([^;]*\);this\.targetWindow=[$\w]+;this\.editorGroupsContainer=[$\w]+;this\.contextMenuService=[$\w]+;this\.configurationService=/g;
const webviewPanels =
  /(?:^|[,;\s])([$\w]+)=class extends [$\w]+\{constructor\([^{}]*\)\{super\(\);this\._mainThreadWebviews=[$\w]+;this\._configurationService=[$\w]+;this\._editorGroupService=[$\w]+;this\._editorService=/g;
const commandRegistry =
  /(?:^|[,; ])([$\w]+)=new class\{constructor\(\)\{this\._commands=new Map;this\._onDidRegisterCommand=new /g;
const browserResource =
  /([$\w]+)\.forId\(([$\w]+)\(\)\),[$\w]+=await [$\w]+\.getPreferredGroup\([$\w]+\.openToSide\?[$\w]+:void 0\);if\([$\w]+\.reuseUrlFilter\)/g;

function uniqueMatch(bundle: string, pattern: RegExp): RegExpMatchArray | undefined {
  const matches = [...bundle.matchAll(pattern)];
  return matches.length === 1 ? matches[0] : undefined;
}

function service(bundle: string, name: string): string | undefined {
  return uniqueMatch(bundle, new RegExp(`([$\\w]+)=[$\\w]+\\("${name}"\\)`, "g"))?.[1];
}

export function prepareEditorPreview(bundle: string): string | undefined {
  const editorActions = uniqueMatch(bundle, editorActionRunner)?.[1];
  const titleBar = uniqueMatch(bundle, titleBarPart)?.[1];
  const panels = uniqueMatch(bundle, webviewPanels)?.[1];
  const commands = uniqueMatch(bundle, commandRegistry)?.[1];
  const browser = uniqueMatch(bundle, browserResource);
  const groupService = service(bundle, "editorGroupsService");
  const editorService = service(bundle, "editorService");
  const extensionService = service(bundle, "extensionService");
  const commandService = service(bundle, "commandService");
  if (
    !editorActions ||
    !titleBar ||
    !panels ||
    !commands ||
    !browser ||
    !groupService ||
    !editorService ||
    !extensionService ||
    !commandService
  )
    return;
  const protocol = JSON.stringify(livePreviewProtocol);
  return `;(() => {
  const { extensionId, buttonCommand, startCommand, openBrowserCommand, hasGroupCommand, groupColumnOffset } = ${protocol};
  const runner = ${editorActions}.prototype;
  const titleBar = ${titleBar}.prototype;
  const panels = ${panels}.prototype;
  const runAction = runner.runAction;
  const createTitleMenus = titleBar.createActionToolBarMenus;
  const createPanel = panels.$createWebviewPanel;
  const revealPanel = panels.$reveal;
  const targetGroup = panels.getTargetGroupFromShowOptions;
  if (typeof runAction !== "function" ||
      typeof createTitleMenus !== "function" || !createTitleMenus.toString().includes("this.actionToolBar.actionRunner=") ||
      typeof createPanel !== "function" || !createPanel.toString().includes("this.getTargetGroupFromShowOptions(") ||
      typeof revealPanel !== "function" || !revealPanel.toString().includes("this.getTargetGroupFromShowOptions(") ||
      typeof targetGroup !== "function") return;

  const fromTitle = "_vscodeCustomPatch.livePreview.fromTitle";
  function startFromTitle(action, groupId) {
    const resource = action._options?.arg;
    if (!resource?.scheme || !Number.isSafeInteger(groupId)) return;
    return action._commandService.executeCommand(fromTitle, groupId, resource);
  }
  runner.runAction = function (action, context) {
    if (action.id !== buttonCommand || !context || "editorIndex" in context) return runAction.call(this, action, context);
    return startFromTitle(action, context.groupId);
  };
  const fallbackRunners = new WeakSet();
  titleBar.createActionToolBarMenus = function (...args) {
    const result = createTitleMenus.apply(this, args);
    const fallback = this.actionToolBar.actionRunner;
    if (this.editorActionsEnabled && fallback && !(fallback instanceof ${editorActions}) && !fallbackRunners.has(fallback)) {
      fallbackRunners.add(fallback);
      const run = fallback.runAction.bind(fallback);
      fallback.runAction = (action, context) => action.id === buttonCommand
        ? startFromTitle(action, this.editorGroupsContainer.activeGroup?.id)
        : run(action, context);
    }
    return result;
  };
  ${commands}.registerCommand(fromTitle, async (accessor, groupId, resource) => {
    const groups = accessor.get(${groupService});
    const group = groups.getGroup(groupId);
    const source = group?.activeEditor;
    if (!source || !resource?.scheme || source.resource?.toString() !== resource.toString()) return;
    const extensions = accessor.get(${extensionService});
    const commands = accessor.get(${commandService});
    await extensions.activateByEvent("onCommand:" + buttonCommand);
    if (groups.getGroup(groupId) !== group || !group.contains(source)) return;
    if (!${commands}.getCommand(startCommand)) {
      throw new Error("Live Preview is missing the same-group patch. No preview was opened.");
    }
    group.pinEditor(source);
    return commands.executeCommand(startCommand, resource, groupId);
  });
  ${commands}.registerCommand(hasGroupCommand, (accessor, groupId) =>
    Boolean(accessor.get(${groupService}).getGroup(groupId)));

  function readPreviewUrl(value) {
    if (typeof value !== "string") return;
    const url = URL.parse(value);
    if ((url?.protocol === "http:" || url?.protocol === "https:") &&
        url.searchParams.get("vscode-livepreview") === "true") return url;
  }

  ${commands}.registerCommand(openBrowserCommand, (accessor, groupId, url) => {
    const targetUrl = readPreviewUrl(url);
    if (!targetUrl || !Number.isSafeInteger(groupId) || groupId < 0 || groupId >= groupColumnOffset) return;
    const group = accessor.get(${groupService}).getGroup(groupId);
    if (!group) return;
    const existing = group.editors.find(editor =>
      editor.resource?.scheme === "vscode-browser" && typeof editor.navigate === "function" &&
      readPreviewUrl(editor.url)?.origin === targetUrl.origin);
    if (existing) {
      existing.navigate(url);
      return group.openEditor(existing, { pinned: true });
    }
    return accessor.get(${editorService}).openEditor({
      resource: ${browser[1]}.forId(${browser[2]}()),
      options: { pinned: true, viewState: { url } }
    }, group);
  });

  const explicitGroups = new WeakMap();
  function decodeGroupId(options) {
    const groupId = options?.viewColumn - groupColumnOffset;
    if (Number.isSafeInteger(groupId) && groupId >= 0 && groupId < groupColumnOffset) return groupId;
  }
  function inGroup(options, group, show) {
    explicitGroups.set(options, group);
    try {
      return show();
    } finally {
      explicitGroups.delete(options);
    }
  }
  panels.getTargetGroupFromShowOptions = function (options) {
    return explicitGroups.get(options) ?? targetGroup.call(this, options);
  };
  panels.$createWebviewPanel = function (extension, handle, viewType, initData, options) {
    const show = () => createPanel.call(this, extension, handle, viewType, initData, options);
    const groupId = decodeGroupId(options);
    if (groupId === undefined || extension?.id?.value?.toLowerCase() !== extensionId || viewType !== "browserPreview") return show();
    const group = this._editorGroupService.getGroup(groupId);
    if (!group) return void this._proxy.$onDidDisposeWebviewPanel(handle);
    return inGroup(options, group, show);
  };
  panels.$reveal = function (handle, options) {
    const show = () => revealPanel.call(this, handle, options);
    const groupId = decodeGroupId(options);
    if (groupId === undefined) return show();
    const panel = this.tryGetWebviewInput(handle);
    if (panel?.extension?.id?.value?.toLowerCase() !== extensionId || panel.providerId !== "browserPreview") return show();
    const group = this._editorGroupService.getGroup(groupId);
    if (group) return inGroup(options, group, show);
  };
})();`;
}
