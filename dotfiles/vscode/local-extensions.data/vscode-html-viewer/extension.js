const vscode = require("vscode");

const HTML_FILE_EXTENSION = /\.html?$/i;
const REOPEN_EDITOR_COMMAND = "reopenActiveEditorWith";
const BROWSER_EDITOR_ID = "workbench.editor.browser";
const TEXT_EDITOR_ID = "default";

function activate(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand("htmlViewer.reopenAsPreview", reopenAsPreview),
    vscode.commands.registerCommand("htmlViewer.reopenAsSource", reopenAsSource),
  );
}

async function reopenAsPreview(resource, ...editorContext) {
  if (!isHtmlResource(resource)) return;

  const document = await vscode.workspace.openTextDocument(resource);
  if (document.isDirty) {
    void vscode.window.showInformationMessage("Save the HTML file before opening its preview.");
    return;
  }

  await vscode.commands.executeCommand(
    REOPEN_EDITOR_COMMAND,
    BROWSER_EDITOR_ID,
    resource,
    ...editorContext,
  );
}

async function reopenAsSource(resource, ...editorContext) {
  if (!isHtmlResource(resource)) return;

  await vscode.commands.executeCommand(
    REOPEN_EDITOR_COMMAND,
    TEXT_EDITOR_ID,
    resource,
    ...editorContext,
  );
}

function isHtmlResource(resource) {
  return resource instanceof vscode.Uri && HTML_FILE_EXTENSION.test(resource.path);
}

module.exports = { activate };
