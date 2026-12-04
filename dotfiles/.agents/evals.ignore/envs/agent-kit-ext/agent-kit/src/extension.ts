import * as vscode from "vscode";
import { ARCHIVE_COMMAND, unarchive } from "./unarchive";

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(ARCHIVE_COMMAND, () => unarchive()),
  );
}
