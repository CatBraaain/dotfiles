import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, describe, it } from "bun:test";
import { fileURLToPath } from "node:url";

const AGENT_SOURCE_DIR = dirname(fileURLToPath(import.meta.url));
const MCP_SOURCE_PATH = join(AGENT_SOURCE_DIR, "mcp.merge.json");
const USER_AGENT_DIR = join(homedir(), ".pi", "agent");

const PI_RUN_TIMEOUT_MS = 360_000;

const SEARCH_TOOL = "mcp__stealthweb__search";
const FETCH_TOOL = "mcp__stealthweb__fetch";

const SEARCH_QUERY = "Model Context Protocol official documentation";
const SEARCH_RESULT_HOST = "modelcontextprotocol.io";
const FETCH_URL = "https://github.com/CatBraaain/stealthweb";
const FETCH_README_LINE = "Combine results from Google";

describe.skipIf(process.env.PI_E2E_MCP !== "1")(
  "stealthweb MCP tools through a real pi session",
  () => {
    let workRoot = "";
    let agentDir = "";
    let model = "";

    beforeAll(() => {
      model = requireE2EModel();
      workRoot = mkdtempSync(join(tmpdir(), "pi-mcp-e2e-"));
      agentDir = createAgentDir(workRoot);
    });

    afterAll(() => {
      if (workRoot) rmSync(workRoot, { recursive: true, force: true });
    });

    it(
      "answers a search request from the search tool's results",
      async () => {
        const run = await runPi({
          agentDir,
          workRoot,
          model,
          tools: `read,${SEARCH_TOOL}`,
          prompt:
            `Call the ${SEARCH_TOOL} tool with the query "${SEARCH_QUERY}". Reply with only the URLs ` +
            `of the results on the ${SEARCH_RESULT_HOST} site, one per line.`,
        });

        assert.equal(run.exitCode, 0, `pi exited with ${run.exitCode}\nstderr:\n${run.stderr}`);
        assertToolCall(run, SEARCH_TOOL, { query: SEARCH_QUERY });
        assertToolResult(run, SEARCH_TOOL, new RegExp(escapeRegExp(SEARCH_RESULT_HOST)));
        assert.match(run.finalText, new RegExp(escapeRegExp(SEARCH_RESULT_HOST)));
      },
      PI_RUN_TIMEOUT_MS,
    );

    it(
      "answers a fetch request from the fetched page",
      async () => {
        const run = await runPi({
          agentDir,
          workRoot,
          model,
          tools: `read,${FETCH_TOOL}`,
          prompt:
            `Call the ${FETCH_TOOL} tool with the URL ${FETCH_URL}. ` +
            "Reply with only the first sentence of the README's `search` bullet.",
        });

        assert.equal(run.exitCode, 0, `pi exited with ${run.exitCode}\nstderr:\n${run.stderr}`);
        assertToolCall(run, FETCH_TOOL, { url: FETCH_URL });
        assertToolResult(run, FETCH_TOOL, new RegExp(escapeRegExp(FETCH_README_LINE)));
        assert.match(run.finalText, /Google|DuckDuckGo|Startpage|Brave/i);
      },
      PI_RUN_TIMEOUT_MS,
    );
  },
);

function requireE2EModel(): string {
  const e2eModel = process.env.PI_E2E_MODEL;
  assert.ok(
    e2eModel,
    "Set PI_E2E_MODEL to a model of a built-in provider, for example zai/glm-5.4.",
  );
  return e2eModel;
}

function createAgentDir(workRoot: string): string {
  const agentDir = join(workRoot, "agent");
  mkdirSync(agentDir);
  copyFileSync(MCP_SOURCE_PATH, join(agentDir, "mcp.json"));
  const userAuthPath = join(USER_AGENT_DIR, "auth.json");
  if (existsSync(userAuthPath)) symlinkSync(userAuthPath, join(agentDir, "auth.json"), "file");
  return agentDir;
}

type PiRun = {
  exitCode: number | null;
  stderr: string;
  toolCalls: { name: string; arguments: Record<string, unknown> }[];
  toolResults: { toolName: string; isError: boolean; text: string }[];
  finalText: string;
};

async function runPi(options: {
  agentDir: string;
  workRoot: string;
  model: string;
  tools: string;
  prompt: string;
}): Promise<PiRun> {
  const sessionDir = mkdtempSync(join(options.workRoot, "session-"));
  const cwd = mkdtempSync(join(options.workRoot, "cwd-"));
  const args = [
    "--print",
    "--agent-dir",
    options.agentDir,
    "--session-dir",
    sessionDir,
    "--model",
    options.model,
    "--tools",
    options.tools,
    options.prompt,
  ];
  const child = spawn("pi", args, {
    cwd,
    env: envWithoutPiVariables(),
    stdio: ["ignore", "pipe", "pipe"],
    timeout: PI_RUN_TIMEOUT_MS,
    windowsHide: true,
  });
  const [exitCode, stderr] = await waitForExit(child);
  const [sessionFile] = readdirSync(sessionDir, { recursive: true, encoding: "utf8" }).filter(
    (entry) => entry.endsWith(".jsonl"),
  );
  assert.ok(sessionFile, `pi wrote no session file\nstderr:\n${stderr}`);
  const transcript = readFileSync(join(sessionDir, sessionFile), "utf8");
  return { exitCode, stderr, ...readTranscript(transcript) };
}

function waitForExit(child: ChildProcess): Promise<[exitCode: number | null, stderr: string]> {
  return new Promise((resolve, reject) => {
    let stderr = "";
    child.stdout?.resume();
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (exitCode) => resolve([exitCode, stderr]));
  });
}

function envWithoutPiVariables(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PI_")));
}

type TextPart = { type: "text"; text: string };
type ToolCallPart = { type: "toolCall"; name: string; arguments: Record<string, unknown> };
type MessagePart = TextPart | ToolCallPart | { type: "other" };
type SessionEntry = {
  type: string;
  message?: {
    role: string;
    content: MessagePart[];
    isError?: boolean;
    toolName?: string;
  };
};

function readTranscript(jsonl: string): Omit<PiRun, "exitCode" | "stderr"> {
  const toolCalls: PiRun["toolCalls"] = [];
  const toolResults: PiRun["toolResults"] = [];
  let finalText = "";
  for (const line of jsonl.split("\n")) {
    if (!line) continue;
    const entry = JSON.parse(line) as SessionEntry;
    if (entry.type !== "message" || !entry.message) continue;
    const { role, content } = entry.message;
    if (role === "assistant") {
      const text = textOf(content);
      if (text) finalText = text;
      toolCalls.push(
        ...content
          .filter(isToolCallPart)
          .map(({ name, arguments: args }) => ({ name, arguments: args })),
      );
    } else if (role === "toolResult") {
      toolResults.push({
        toolName: entry.message.toolName ?? "",
        isError: entry.message.isError === true,
        text: textOf(content),
      });
    }
  }
  return { toolCalls, toolResults, finalText };
}

function isToolCallPart(part: MessagePart): part is ToolCallPart {
  return part.type === "toolCall";
}

function textOf(content: MessagePart[]): string {
  return content
    .filter((part): part is TextPart => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function assertToolCall(run: PiRun, toolName: string, expectedArguments: Record<string, unknown>) {
  const hasExpectedArguments = (call: PiRun["toolCalls"][number]) =>
    Object.entries(expectedArguments).every(([key, value]) =>
      isDeepStrictEqual(call.arguments[key], value),
    );
  const matchingCalls = run.toolCalls.filter(
    (call) => call.name === toolName && hasExpectedArguments(call),
  );
  assert.ok(
    matchingCalls.length > 0,
    `no ${toolName} call with ${JSON.stringify(expectedArguments)}; calls: ${JSON.stringify(run.toolCalls)}`,
  );
}

function assertToolResult(run: PiRun, toolName: string, expectedPattern: RegExp) {
  const lastResult = run.toolResults.findLast((result) => result.toolName === toolName);
  assert.ok(lastResult, `no ${toolName} result; results: ${JSON.stringify(run.toolResults)}`);
  assert.equal(
    lastResult.isError,
    false,
    `last ${toolName} result is an error:\n${lastResult.text}`,
  );
  assert.match(lastResult.text, expectedPattern);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
