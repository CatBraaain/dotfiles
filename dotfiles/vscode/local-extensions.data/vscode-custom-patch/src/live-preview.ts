const groupMap = "vscodeCustomPatchPreviewGroups";
export const livePreviewProtocol = {
  extensionId: "ms-vscode.live-server",
  buttonCommand: "livePreview.start.preview.atFile",
  startCommand: "_vscodeCustomPatch.livePreview.start",
  openBrowserCommand: "_vscodeCustomPatch.livePreview.openBrowser",
  hasGroupCommand: "_vscodeCustomPatch.livePreview.hasGroup",
  groupColumnOffset: 2 ** 32,
} as const;
const { startCommand, openBrowserCommand, hasGroupCommand, groupColumnOffset } =
  livePreviewProtocol;
const bundleStart = '(()=>{"use strict";';
const registerCommand =
  "e.subscriptions.push(s.commands.registerCommand(`${u.SETTINGS_SECTION_ID}.start.preview.atFile`,";
const launchEmbedded = "async launchFileInEmbeddedPreview(";

export function transformLivePreview(text: string, mode: "ensure" | "remove"): string | undefined {
  const installed = text.includes(groupMap);
  for (const command of [startCommand, openBrowserCommand, hasGroupCommand]) {
    const first = text.indexOf(command);
    if (first >= 0 !== installed || first !== text.lastIndexOf(command)) return undefined;
  }
  const desired = mode === "ensure";
  const current = livePreviewSections(installed);
  const replacement = livePreviewSections(desired);
  let result = text;
  for (const anchor of [bundleStart, registerCommand, launchEmbedded] as const) {
    const start = text.indexOf(anchor);
    if (
      start < 0 ||
      text.lastIndexOf(anchor) !== start ||
      !text.startsWith(current[anchor], start)
    ) {
      return undefined;
    }
    if (installed !== desired) result = result.replace(current[anchor], () => replacement[anchor]);
  }
  return result;
}

function livePreviewSections(patched: boolean) {
  const registerGroup = patched
    ? [
        `,e.subscriptions.push(s.commands.registerCommand("${startCommand}",async(uri,groupId)=>{`,
        `if(!uri||!Number.isSafeInteger(groupId)||groupId<0||groupId>=${groupColumnOffset})return;`,
        `const source=s.Uri.from(uri);${groupMap}.set(source,groupId);await f.openPreviewAtFileUri(source,undefined,u.PreviewType.internalPreview)}))`,
      ].join("")
    : "";
  const readGroup = patched ? `const groupId=${groupMap}.get(n);` : "";
  const openInGroup = patched
    ? `if(groupId!==undefined)return void await c.commands.executeCommand("${openBrowserCommand}",groupId,e);`
    : "";
  const webviewColumn = patched ? "column" : "c.ViewColumn.Beside";
  return {
    [bundleStart]: `${bundleStart}${patched ? `const ${groupMap}=new WeakMap();` : ""}var e={`,
    [registerCommand]: `${registerCommand}async(e,t)=>{await f.openPreviewAtFileUri(e,t)}))${registerGroup}`,
    [launchEmbedded]: [
      `${launchEmbedded}e,t,n){${readGroup}`,
      'const i=n?await this._fileUriToPath(n,t):"/";if(await l.SettingUtil.shouldUseIntegratedBrowser()){',
      "const e=`http://${t.host}:${t.httpPort}${i}?vscode-livepreview=true`;",
      openInGroup,
      'return void await c.commands.executeCommand(u.INTEGRATED_BROWSER_COMMAND,{url:e,openToSide:!0,reuseUrlFilter:"**?vscode-livepreview=true"})}',
      patched
        ? `if(groupId!==undefined&&!await c.commands.executeCommand("${hasGroupCommand}",groupId))return;const column=groupId===undefined?c.ViewColumn.Beside:${groupColumnOffset}+groupId+1;`
        : "",
      `this.currentPanel?await this.currentPanel.reveal(${webviewColumn},i,t):(e||(e=c.window.createWebviewPanel(f.BrowserPreview.viewType,d.INIT_PANEL_TITLE,${webviewColumn},`,
      "{...this.getWebviewOptions(),...this._getWebviewPanelOptions()})),this._startEmbeddedPreview(e,i,t))}",
    ].join(""),
  };
}
