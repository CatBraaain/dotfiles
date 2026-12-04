import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { quote } from "shell-quote";
import { parseCommandSegments, type CommandSegment } from "./command-parser.ts";

export type WorktreeAction = "add" | "move" | "remove";
export type WorktreeMutation<Path> =
  | { action: "add" | "remove"; path: Path }
  | { action: "move"; from: Path | undefined; to: Path | undefined };
export interface WorktreeSnapshotRequest {
  shellDirectories: string[];
  gitDirectories: string[];
  paths: string[];
}
export interface WorktreeScope extends WorktreeSnapshotRequest {
  mutations: WorktreeMutation<number>[];
}

type ShellWord = { token: string } | { source: string };
interface WorktreeScan {
  scopes: WorktreeScope[];
  untrackableAction: WorktreeAction | undefined;
}

export function findWorktreeScopes(
  command: string,
  shell: "bash" | "powershell" = "bash",
  platform = process.platform,
): WorktreeScope[] {
  return scanWorktreeCommands(command, shell, platform, parseCommandSegments).scopes;
}

export function findUntrackableWorktreeMutation(
  command: string,
  platform = process.platform,
): WorktreeAction | undefined {
  return scanWorktreeCommands(command, "bash", platform, (text) =>
    parseCommandSegments(text, { includeHeredocSubstitutions: false }),
  ).untrackableAction;
}

function scanWorktreeCommands(
  command: string,
  shell: "bash" | "powershell",
  platform: NodeJS.Platform,
  parse: (text: string) => CommandSegment[],
): WorktreeScan {
  const home = process.env.HOME || homedir();
  const commands =
    shell === "bash"
      ? parse(expandBashHome(command, home)).map(segmentWords)
      : platform === "win32"
        ? powerShellGitCommands(command)
        : [];
  const scopes: WorktreeScope[] = [];
  let untrackableAction: WorktreeAction | undefined;
  let shellDirectories: string[] = [];
  let lastKey: string | undefined;
  for (const words of commands) {
    if (shell === "bash" && tokenOf(words[0]) === "cd") {
      const path = tokenOf(words[1]) === "--" ? words[2] : words[1];
      if (path !== undefined && tokenOf(path) === "-") continue;
      const directory = path === undefined ? home : tokenOf(path);
      if (directory !== undefined && isPathWord(directory))
        shellDirectories = [...shellDirectories, directory];
      continue;
    }
    const git = unwrapCommand(words);
    if (!isGitExecutable(tokenOf(git[0]) ?? "", platform)) continue;

    const gitDirectories: string[] = [];
    let expandedLocation = false;
    let unusable = false;
    let cursor = 1;
    while (isOption(git[cursor])) {
      const word = git[cursor++]!;
      if (isExpanded(word)) {
        if (word.source.startsWith("-C")) expandedLocation = true;
        if (expandedLocation || shell === "powershell") {
          unusable = true;
          break;
        }
        continue;
      }
      const option = word.token;
      if (option === "-C" || (shell === "bash" && option.startsWith("-C"))) {
        const directory = option === "-C" ? tokenOf(git[cursor++]) : option.slice(2);
        if (directory === undefined) expandedLocation = true;
        if (directory === undefined || !isCommandPath(directory, shell)) {
          unusable = true;
          break;
        }
        gitDirectories.push(directory);
      } else if (shell === "powershell") {
        unusable = true;
        break;
      } else if (option === "-c" || option === "--git-dir" || option === "--work-tree") {
        cursor++;
      }
    }
    if (tokenOf(git[cursor]) !== "worktree") continue;
    const action = tokenOf(git[cursor + 1]);
    if (action !== "add" && action !== "move" && action !== "remove") continue;
    const operands = mutationOperands(git.slice(cursor + 2));
    const pathCount = action === "move" ? 2 : 1;
    if (expandedLocation || operands.slice(0, pathCount).some(isExpanded)) {
      untrackableAction = action;
      continue;
    }
    if (unusable) continue;
    const targets = operands.slice(0, pathCount).map((word) => {
      const path = tokenOf(word);
      return path !== undefined && isCommandPath(path, shell) ? path : undefined;
    });
    if (targets.every((path) => path === undefined)) continue;
    if (shell === "powershell" && (targets.length < pathCount || targets.includes(undefined)))
      continue;

    const key = JSON.stringify([shellDirectories, gitDirectories]);
    const previous = lastKey === key ? scopes.at(-1) : undefined;
    const scope: WorktreeScope = previous ?? {
      shellDirectories,
      gitDirectories,
      paths: [],
      mutations: [],
    };
    const [first, second] = targets.map((path) =>
      path === undefined ? undefined : scope.paths.push(path) - 1,
    );
    if (action === "move") scope.mutations.push({ action, from: first, to: second });
    else if (first !== undefined) scope.mutations.push({ action, path: first });
    if (!previous) scopes.push(scope);
    lastKey = key;
  }
  return { scopes, untrackableAction };
}

export function isPathWord(path: unknown): path is string {
  return typeof path === "string" && path.length > 0 && !path.includes("\0");
}

function isGitExecutable(executable: string, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") return posix.basename(executable) === "git";
  const name = win32.basename(executable).toLowerCase();
  return name === "git" || name === "git.exe";
}

function isCommandPath(path: unknown, shell: "bash" | "powershell"): path is string {
  if (!isPathWord(path)) return false;
  if (shell === "bash") return true;
  return !/^(?:\/[a-z](?:\/|$)|[a-z]:(?![\\/]))/i.test(path);
}

function powerShellGitCommands(command: string): ShellWord[][] {
  if (command.includes("\0")) return [];
  const statementStart = /(?:[ \t;\r\n]|#[^\r\n]*)*/y;
  const gitInvocation = /(?:&[ \t]*(["']?)git(?:\.exe)?\1|git(?:\.exe)?)(?=[ \t;\r\n]|$)/iy;
  const literalArgument =
    /[ \t]+(?:'((?:[^'\r\n\u2018-\u201b]|'')*)'|"([^"$`\r\n\u201c-\u201f]*)"|([^\s'"`$;&|()[\]{},<>@#\u2018-\u201f]+))(?=[ \t;\r\n]|$)/y;
  const expandedArgument = /[ \t]+([^\s;|&#\r\n][^\s;|&\r\n]*)/y;
  const statementEnd = /[ \t]*(?:#[^\r\n]*)?(?:[;\r\n]|$)/y;
  const commands: ShellWord[][] = [];
  let offset = 0;
  while (offset < command.length) {
    statementStart.lastIndex = offset;
    statementStart.exec(command);
    gitInvocation.lastIndex = statementStart.lastIndex;
    if (!gitInvocation.exec(command)) break;

    const words: ShellWord[] = [{ token: "git" }];
    let index = gitInvocation.lastIndex;
    for (;;) {
      literalArgument.lastIndex = index;
      expandedArgument.lastIndex = index;
      const literal = literalArgument.exec(command);
      if (literal === null) {
        const expanded = expandedArgument.exec(command);
        if (expanded === null) break;
        words.push({ source: expanded[1]! });
        index = expandedArgument.lastIndex;
        continue;
      }
      const [, singleQuoted, doubleQuoted, bare] = literal;
      const word = singleQuoted?.replaceAll("''", "'") ?? doubleQuoted ?? bare!;
      if (word === "" || word === "--%" || word.includes('"')) return commands;
      words.push({ token: word });
      index = literalArgument.lastIndex;
    }
    statementEnd.lastIndex = index;
    if (!statementEnd.exec(command)) break;
    commands.push(words);
    offset = statementEnd.lastIndex;
  }
  return commands;
}

function expandBashHome(command: string, home: string): string {
  let result = "";
  let activeQuote: string | undefined;
  let wordStart = true;
  for (let index = 0; index < command.length; index++) {
    const character = command[index]!;
    if (character === "\\" && activeQuote !== "'") {
      result += command.slice(index, index + 2);
      if (command[index + 1] !== "\n") wordStart = false;
      index++;
      continue;
    }
    if (activeQuote !== undefined) {
      if (character === activeQuote) activeQuote = undefined;
    } else if (character === "'" || character === '"') {
      activeQuote = character;
    } else if (wordStart && character === "#") {
      const newline = command.indexOf("\n", index);
      if (newline === -1) return result + command.slice(index);
      result += command.slice(index, newline + 1);
      index = newline;
      wordStart = true;
      continue;
    } else if (/\s|[;&|()<>]/.test(character)) {
      result += character;
      wordStart = true;
      continue;
    } else if (
      wordStart &&
      character === "~" &&
      (command[index + 1] === "/" || /\s|[;&|()<>]|^$/.test(command[index + 1] ?? ""))
    ) {
      result += quote([home]);
      wordStart = false;
      continue;
    }
    result += character;
    wordStart = false;
  }
  return result;
}

function mutationOperands(words: ShellWord[]): ShellWord[] {
  const operands: ShellWord[] = [];
  let literal = false;
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    const token = tokenOf(word);
    if (!literal && token === "--") literal = true;
    else if (!literal && token !== undefined && ["-b", "-B", "--reason"].includes(token)) index++;
    else if (literal || token === undefined || !token.startsWith("-")) operands.push(word);
  }
  return operands;
}

function unwrapCommand(words: ShellWord[]): ShellWord[] {
  const [wrapper, ...rest] = words;
  if (tokenOf(wrapper) === "command") return rest;
  if (tokenOf(wrapper) !== "rtk") return words;
  return tokenOf(rest[0]) === "proxy" ? rest.slice(1) : rest;
}

function segmentWords(segment: CommandSegment): ShellWord[] {
  const name: ShellWord = { token: segment.tokens[0]! };
  if (segment.orderedArguments === undefined)
    return [name, ...segment.tokens.slice(1).map((token) => ({ token }))];
  return [
    name,
    ...segment.orderedArguments.map((argument) =>
      "token" in argument ? { token: argument.token } : { source: argument.source },
    ),
  ];
}

function tokenOf(word: ShellWord | undefined): string | undefined {
  return word !== undefined && "token" in word ? word.token : undefined;
}

function isExpanded(word: ShellWord): word is { source: string } {
  return "source" in word;
}

function isOption(word: ShellWord | undefined): boolean {
  if (word === undefined) return false;
  const token = tokenOf(word);
  return token === undefined || token.startsWith("-");
}
