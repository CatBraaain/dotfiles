const { Buffer } = require("node:buffer");
const { randomBytes } = require("node:crypto");
const vscode = require("vscode");

const VIEW_TYPE = "catbraaain.vscode-svg-fit-preview";

function activate(context) {
  const provider = { openCustomDocument, resolveCustomEditor };
  context.subscriptions.push(vscode.window.registerCustomEditorProvider(VIEW_TYPE, provider));
}

async function openCustomDocument(uri, _openContext, token) {
  throwIfCancelled(token);
  if (!uri.path.toLowerCase().endsWith(".svg")) {
    throw new Error("SVG Fit Preview only opens .svg files.");
  }

  const svgBytes = await vscode.workspace.fs.readFile(uri);
  throwIfCancelled(token);

  return { uri, svgBytes, dispose() {} };
}

function resolveCustomEditor(document, panel, token) {
  if (token.isCancellationRequested) return;

  const webview = panel.webview;
  webview.options = { enableScripts: false, localResourceRoots: [] };
  webview.html = renderPreview(document.svgBytes);
}

function throwIfCancelled(token) {
  if (token.isCancellationRequested) throw new vscode.CancellationError();
}

function renderPreview(svgBytes) {
  const nonce = randomBytes(16).toString("base64");
  const svgBase64 = Buffer.from(svgBytes).toString("base64");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
  <title>SVG Fit Preview</title>
  <style nonce="${nonce}">
    html, body, img {
      width: 100%;
      height: 100%;
    }

    body {
      margin: 0;
      padding: 0;
    }

    img {
      display: block;
      object-fit: contain;
      object-position: center;
    }
  </style>
</head>
<body>
  <img src="data:image/svg+xml;base64,${svgBase64}" alt="SVG preview">
</body>
</html>`;
}

module.exports = { activate };
