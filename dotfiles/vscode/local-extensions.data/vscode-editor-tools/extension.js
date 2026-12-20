const vscode = require("vscode");

const formatOnSave = "editor.formatOnSave";
const toggleFormat = "editorTools.toggleFormatOnSave";
const selectionPriority = 10000;
const formattingPriority = -2;

function activate({ subscriptions }) {
  const { window, workspace, commands, StatusBarAlignment } = vscode;
  const selection = window.createStatusBarItem(StatusBarAlignment.Right, selectionPriority);
  const formatting = window.createStatusBarItem(StatusBarAlignment.Right, formattingPriority);
  formatting.command = toggleFormat;
  formatting.tooltip = "Toggle Format on Save";

  function updateSelection() {
    const editor = window.activeTextEditor;
    const lines = editor?.selections.reduce(
      (count, range) => count + range.end.line - range.start.line,
      1,
    );
    if (!lines || lines < 2) {
      selection.hide();
      return;
    }
    selection.text = `$(list-selection) ${lines} lines`;
    selection.tooltip = `${lines} lines selected`;
    selection.show();
  }

  function updateFormatting() {
    const enabled = workspace.getConfiguration().get(formatOnSave);
    formatting.text = enabled ? "Formatting: $(check)" : "Formatting: $(x)";
  }

  subscriptions.push(
    selection,
    formatting,
    window.onDidChangeActiveTextEditor(updateSelection),
    window.onDidChangeTextEditorSelection(updateSelection),
    workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(formatOnSave)) updateFormatting();
    }),
    commands.registerCommand(toggleFormat, () => {
      const config = workspace.getConfiguration();
      return config.update(
        formatOnSave,
        !config.get(formatOnSave),
        vscode.ConfigurationTarget.Global,
      );
    }),
    commands.registerCommand("editorTools.compareWithActiveFile", compareWithActiveFile),
  );
  updateSelection();
  updateFormatting();
  formatting.show();
}

function compareWithActiveFile(target) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return vscode.window.showErrorMessage("Open a text file to compare first.");
  if (!(target instanceof vscode.Uri))
    return vscode.window.showErrorMessage("Select a file to compare.");
  return vscode.commands.executeCommand("vscode.diff", editor.document.uri, target);
}

module.exports = { activate };
