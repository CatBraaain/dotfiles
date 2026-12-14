import { spawn } from "node:child_process";

const defaultWslTimeoutMs = 5_000;
const wslListCommand: Command = { executable: "wsl.exe", arguments: ["--list", "--quiet"] };
// wsl.exe lists Docker Desktop internal distros even without user distros (https://github.com/microsoft/vscode/issues/276253).
const dockerDesktopDistroPattern = /^docker-desktop(?:-|$)/i;

type Command = { executable: string; arguments: string[] };
type WslListOptions = { timeoutMs?: number; command?: Command };
type WslListResult = { available: true; stdout: Uint8Array } | { available: false };
type Transform = (
  path: string,
  edit: (content: string) => string | Promise<string>,
) => Promise<void>;

async function main(): Promise<void> {
  const hasWsl = await hasWslDistro();
  await applyStandaloneWindowsSettings({
    hasWsl,
    loadTransform: async () => (await loadHookContext()).transform,
  });
}

export async function applyStandaloneWindowsSettings(options: {
  hasWsl: boolean;
  loadTransform: () => Promise<Transform>;
}): Promise<void> {
  if (options.hasWsl) return;
  const transform = await options.loadTransform();
  await transform("settings.json", transformStandaloneWindowsSettings);
}

export async function hasWslDistro({
  timeoutMs = defaultWslTimeoutMs,
  command = wslListCommand,
}: WslListOptions = {}): Promise<boolean> {
  const result = await runWslList(command, timeoutMs);
  if (!result.available) return false;
  return listDistroNames(result.stdout).length > 0;
}

function runWslList(command: Command, timeoutMs: number): Promise<WslListResult> {
  const { executable, arguments: args } = command;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, WSL_UTF8: "1" },
    });
    const stdoutChunks: Uint8Array[] = [];
    child.stdout.on("data", (chunk: Uint8Array) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.resume();

    const timer = setTimeout(() => {
      child.kill();
      reject(
        new Error(`Timed out after ${timeoutMs}ms while running "${executable} ${args.join(" ")}"`),
      );
    }, timeoutMs);

    child.on("error", (error) => {
      clearTimeout(timer);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") resolve({ available: false });
      else reject(error);
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      if (exitCode === 0) resolve({ available: true, stdout: Buffer.concat(stdoutChunks) });
      else resolve({ available: false });
    });
  });
}

function listDistroNames(stdout: Uint8Array): string[] {
  const isUtf16 = stdout.includes(0);
  const text = Buffer.from(stdout).toString(isUtf16 ? "utf16le" : "utf8");
  return text
    .replace(/[\uFEFF\0]/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !dockerDesktopDistroPattern.test(line));
}

// --- JSONC rewriting ---

const defaultProfileKey = "terminal.integrated.defaultProfile.windows";
const profilesKey = "terminal.integrated.profiles.windows";
const windowsProfile = "pwsh";
const profilesPropertyText = [
  `  "${profilesKey}": {`,
  `    "${windowsProfile}": {`,
  `      "path": "pwsh.exe",`,
  `      "icon": "terminal-powershell"`,
  `    }`,
  `  }`,
].join("\n");
const wslOnlyKeys = [
  "powershell.powerShellAdditionalExePaths",
  "powershell.powerShellDefaultVersion",
  "vscode-just.lspPath",
];
const formattersKey = "customLocalFormatters.formatters";
const linuxMarkdownPluginPath =
  "$HOME/.bun/install/global/node_modules/prettier-markdown-table/index.js";
const windowsMarkdownFormatterCommand = String.raw`prettier --parser markdown --plugin="%APPDATA%\npm\node_modules\prettier-markdown-table\index.js"`;
const markdownFormatterDescription = `${formattersKey} entry for "markdown" using ${linuxMarkdownPluginPath}`;

type Edit = { start: number; end: number; text: string };
type Token = { kind: "string" | "symbol" | "literal"; text: string; start: number; end: number };
type JsoncMember = { key: string; keyToken: Token; value: JsoncNode; comma?: Token };
type JsonObjectNode = { kind: "object"; members: JsoncMember[]; start: number; end: number };
type JsonArrayNode = { kind: "array"; elements: JsoncNode[]; start: number; end: number };
type JsonScalarNode = { kind: "string" | "literal"; token: Token; start: number; end: number };
type JsoncNode = JsonObjectNode | JsonArrayNode | JsonScalarNode;

export function transformStandaloneWindowsSettings(content: string): string {
  const root = parseJsonc(content);
  if (root.kind !== "object") throw new Error("settings.json must have a top-level object");

  const edits: Edit[] = [];
  const missing: string[] = [];

  const defaultProfile = root.members.find((member) => member.key === defaultProfileKey);
  if (defaultProfile === undefined) missing.push(defaultProfileKey);
  else edits.push(...defaultProfileEdits(defaultProfile, root));

  for (const key of wslOnlyKeys) {
    const memberIndex = root.members.findIndex((member) => member.key === key);
    if (memberIndex === -1) {
      missing.push(key);
      continue;
    }
    edits.push(...propertyRemovalEdits(content, root, memberIndex));
  }

  const markdownCommand = findMarkdownFormatterCommand(root);
  if (markdownCommand === undefined) missing.push(markdownFormatterDescription);
  else {
    edits.push({
      start: markdownCommand.start,
      end: markdownCommand.end,
      text: JSON.stringify(windowsMarkdownFormatterCommand),
    });
  }

  if (missing.length > 0) {
    throw new Error(
      `settings.json lacks the entries to rewrite for standalone Windows: ${missing.join(", ")}`,
    );
  }
  return applyEdits(content, edits);
}

function defaultProfileEdits(defaultProfile: JsoncMember, root: JsonObjectNode): Edit[] {
  if (defaultProfile.value.kind !== "string") {
    throw new Error(`${defaultProfileKey} must be a string`);
  }
  if (root.members.some((member) => member.key === profilesKey)) {
    throw new Error(`${profilesKey} already exists; this hook only adds it when it is absent`);
  }

  const isLastMember = defaultProfile.comma === undefined;
  const insertAt = defaultProfile.comma?.end ?? defaultProfile.value.end;
  const leadingComma = isLastMember ? "," : "";
  const trailingComma = isLastMember ? "" : ",";
  const profilesProperty = `${leadingComma}\n${profilesPropertyText}${trailingComma}`;
  return [
    {
      start: defaultProfile.value.start,
      end: defaultProfile.value.end,
      text: JSON.stringify(windowsProfile),
    },
    { start: insertAt, end: insertAt, text: profilesProperty },
  ];
}

function propertyRemovalEdits(
  content: string,
  object: JsonObjectNode,
  memberIndex: number,
): Edit[] {
  const member = object.members[memberIndex]!;
  const previousComma = object.members[memberIndex - 1]?.comma;
  const previousTokenEnd = previousComma?.end ?? object.start + 1;
  const lineStart = Math.max(
    content.lastIndexOf("\n", member.keyToken.start - 1) + 1,
    previousTokenEnd,
  );

  if (member.comma !== undefined) {
    return [{ start: lineStart, end: lineEndAfter(content, member.comma.end), text: "" }];
  }
  const removeMember: Edit = {
    start: lineStart,
    end: lineEndAfter(content, member.value.end),
    text: "",
  };
  if (previousComma === undefined) return [removeMember];
  return [removeMember, { start: previousComma.start, end: previousComma.end, text: "" }];
}

function lineEndAfter(content: string, position: number): number {
  const lineEnd = content.indexOf("\n", position);
  if (lineEnd === -1 || content.slice(position, lineEnd).trim() !== "") return position;
  return lineEnd + 1;
}

function findMarkdownFormatterCommand(root: JsonObjectNode): JsoncNode | undefined {
  const formatters = memberValue(root, formattersKey);
  if (formatters?.kind !== "array") return undefined;

  for (const element of formatters.elements) {
    if (element.kind !== "object") continue;
    const command = memberValue(element, "command");
    if (
      command?.kind === "string" &&
      isLinuxMarkdownFormatter(command, memberValue(element, "languages"))
    ) {
      return command;
    }
  }
  return undefined;
}

function isLinuxMarkdownFormatter(
  command: JsonScalarNode,
  languages: JsoncNode | undefined,
): boolean {
  if (languages?.kind !== "array") return false;
  return (
    listsLanguage(languages, "markdown") &&
    decodeString(command.token).includes(linuxMarkdownPluginPath)
  );
}

function listsLanguage(languages: JsonArrayNode, language: string): boolean {
  return languages.elements.some(
    (element) => element.kind === "string" && decodeString(element.token) === language,
  );
}

function memberValue(object: JsonObjectNode, key: string): JsoncNode | undefined {
  return object.members.find((member) => member.key === key)?.value;
}

function decodeString(token: Token): string {
  return JSON.parse(token.text);
}

function applyEdits(content: string, edits: Edit[]): string {
  return [...edits]
    .sort((a, b) => b.start - a.start)
    .reduce(
      (result, edit) => result.slice(0, edit.start) + edit.text + result.slice(edit.end),
      content,
    );
}

function parseJsonc(content: string): JsoncNode {
  const parser: Parser = { tokens: tokenize(content), index: 0 };
  const root = parseValue(parser);
  const trailing = parser.tokens[parser.index];
  if (trailing !== undefined) throw new Error(`unexpected token at offset ${trailing.start}`);
  return root;
}

type Parser = { tokens: Token[]; index: number };

function parseValue(parser: Parser): JsoncNode {
  const token = parser.tokens[parser.index];
  if (token === undefined) throw new Error(`unexpected end of input`);
  if (token.kind === "symbol" && token.text === "{") return parseObject(parser);
  if (token.kind === "symbol" && token.text === "[") return parseArray(parser);
  if (token.kind === "symbol")
    throw new Error(`unexpected "${token.text}" at offset ${token.start}`);
  parser.index += 1;
  return { kind: token.kind, token, start: token.start, end: token.end };
}

function parseObject(parser: Parser): JsonObjectNode {
  const open = consumeSymbol(parser, "{");
  const members: JsoncMember[] = [];
  while (!nextIs(parser, "}")) {
    const keyToken = parser.tokens[parser.index];
    if (keyToken?.kind !== "string")
      throw new Error(`expected a property name at ${describePosition(parser)}`);
    parser.index += 1;
    consumeSymbol(parser, ":");
    const value = parseValue(parser);
    const comma = nextIs(parser, ",") ? consumeSymbol(parser, ",") : undefined;
    members.push({ key: decodeString(keyToken), keyToken, value, comma });
    if (comma === undefined) break;
  }
  const close = consumeSymbol(parser, "}");
  return { kind: "object", members, start: open.start, end: close.end };
}

function parseArray(parser: Parser): JsonArrayNode {
  const open = consumeSymbol(parser, "[");
  const elements: JsoncNode[] = [];
  while (!nextIs(parser, "]")) {
    elements.push(parseValue(parser));
    if (!nextIs(parser, ",")) break;
    parser.index += 1;
  }
  const close = consumeSymbol(parser, "]");
  return { kind: "array", elements, start: open.start, end: close.end };
}

function nextIs(parser: Parser, text: string): boolean {
  const token = parser.tokens[parser.index];
  return token?.kind === "symbol" && token.text === text;
}

function consumeSymbol(parser: Parser, text: string): Token {
  if (!nextIs(parser, text)) throw new Error(`expected "${text}" at ${describePosition(parser)}`);
  const token = parser.tokens[parser.index]!;
  parser.index += 1;
  return token;
}

function describePosition(parser: Parser): string {
  const token = parser.tokens[parser.index];
  return token === undefined ? "the end of input" : `offset ${token.start}`;
}

const symbols = new Set(["{", "}", "[", "]", ":", ","]);
const literalPattern = /[^\s{}[\]:,"/]+/y;

function tokenize(content: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < content.length) {
    const char = content.charAt(index);
    if (isWhitespace(char)) {
      index += 1;
    } else if (content.startsWith("//", index)) {
      index = lineCommentEnd(content, index);
    } else if (content.startsWith("/*", index)) {
      index = blockCommentEnd(content, index);
    } else if (char === '"') {
      const end = stringEnd(content, index);
      tokens.push({ kind: "string", text: content.slice(index, end), start: index, end });
      index = end;
    } else if (symbols.has(char)) {
      tokens.push({ kind: "symbol", text: char, start: index, end: index + 1 });
      index += 1;
    } else {
      literalPattern.lastIndex = index;
      const text = literalPattern.exec(content)?.[0];
      if (text === undefined) throw new Error(`unexpected character at offset ${index}`);
      tokens.push({ kind: "literal", text, start: index, end: index + text.length });
      index += text.length;
    }
  }
  return tokens;
}

function isWhitespace(char: string): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r";
}

function lineCommentEnd(content: string, start: number): number {
  const lineEnd = content.indexOf("\n", start);
  return lineEnd === -1 ? content.length : lineEnd;
}

function blockCommentEnd(content: string, start: number): number {
  const commentEnd = content.indexOf("*/", start + 2);
  if (commentEnd === -1) throw new Error(`unterminated block comment at offset ${start}`);
  return commentEnd + 2;
}

function stringEnd(content: string, start: number): number {
  let index = start + 1;
  while (index < content.length) {
    const char = content.charAt(index);
    if (char === "\\") {
      index += 2;
    } else if (char === '"') {
      return index + 1;
    } else {
      index += 1;
    }
  }
  throw new Error(`unterminated string at offset ${start}`);
}

if (import.meta.main) await main();
