import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { addAbortListener } from "node:events";
import { basename, dirname, join, win32 } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

export type WebToolDetails = {
  engine?: string;
  backend?: string;
  title?: string;
  tookMs?: number;
  fallback?: string;
  error?: string;
};

const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));

// --- CLI path resolution ---

// Four levels up reaches .agents in both layouts. The source tree uses
// cli.exact, while the deployed tree uses cli. BROWSE_CLI_DIR overrides both.
export function browseCliDir(
  env: Record<string, string | undefined> = process.env,
  extensionDir = EXTENSION_DIR,
): string {
  const cliName = basename(dirname(extensionDir)) === "extensions.exact" ? "cli.exact" : "cli";
  return env.BROWSE_CLI_DIR ?? join(extensionDir, "..", "..", "..", "..", ".agents", cliName);
}

export function browseScript(env: Record<string, string | undefined> = process.env): string {
  const executable = process.platform === "win32" ? "browse.exe" : "browse";
  return join(browseCliDir(env), executable);
}

const WEB_CLI_TIMEOUT_MS = 300_000;
const WEB_CLI_MAX_STREAM_BYTES = 64 * 1024 * 1024;
const TASKKILL_TIMEOUT_MS = 5_000;

type BrowseOperation = "search" | "fetch";

async function stopBrowseProcessTree(child: ChildProcess): Promise<boolean> {
  const pid = child.pid;
  if (pid === undefined) return false;

  if (process.platform !== "win32") {
    try {
      return process.kill(-pid, "SIGKILL");
    } catch {
      return child.kill("SIGKILL");
    }
  }

  if (child.exitCode !== null || child.signalCode !== null) return false;
  const systemRoot = process.env.SystemRoot ?? "";
  const windowsDir = /^[A-Za-z]:[\\/]/.test(systemRoot) ? systemRoot : "C:\\Windows";
  const taskkill = win32.join(windowsDir, "System32", "taskkill.exe");
  return new Promise((resolve) => {
    execFile(
      taskkill,
      ["/F", "/T", "/PID", String(pid)],
      {
        timeout: TASKKILL_TIMEOUT_MS,
        killSignal: "SIGKILL",
        windowsHide: true,
      },
      (error) => resolve(!error || child.kill("SIGKILL")),
    );
  });
}

function captureOutput(stream: Readable, onOverflow: () => void): () => string {
  const chunks: Buffer[] = [];
  let bytes = 0;
  stream.on("data", (chunk: Buffer) => {
    if (bytes + chunk.length > WEB_CLI_MAX_STREAM_BYTES) {
      onOverflow();
      return;
    }
    chunks.push(chunk);
    bytes += chunk.length;
  });
  return () => Buffer.concat(chunks, bytes).toString("utf8");
}

async function readBrowseStdout(
  operation: BrowseOperation,
  args: string[],
  cwd: string,
  deps: WebCliDeps,
  signal: AbortSignal | undefined,
): Promise<string> {
  const label = `web-${operation}`;
  if (signal?.aborted) throw new Error(`${label}: CLI aborted`);
  if (args.some((arg) => arg.includes("\0"))) {
    throw new Error(`${label}: CLI argument contains a NUL byte`);
  }

  const deadline = AbortSignal.timeout(WEB_CLI_TIMEOUT_MS);
  const executionSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const abortError = () => new Error(`${label}: CLI ${signal?.aborted ? "aborted" : "timed out"}`);
  const startError = (cause: unknown) =>
    new Error(`${label}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  let child;
  try {
    child = spawn(browseScript(deps.env), [operation, ...args, "--json"], {
      cwd,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (cause) {
    throw startError(cause);
  }

  let abortListener: Disposable | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      const closed = Promise.withResolvers<void>();
      let stopping = false;
      const stop = (failure: Error) => {
        if (stopping) return;
        stopping = true;
        void stopBrowseProcessTree(child)
          .finally(() => {
            child.stdout.destroy();
            child.stderr.destroy();
          })
          .then((signalled) => (signalled ? closed.promise : undefined))
          .then(() => reject(failure), reject);
      };
      const onOverflow = () => stop(new Error(`${label}: CLI output exceeded the size limit`));
      const readStdout = captureOutput(child.stdout, onOverflow);
      const readStderr = captureOutput(child.stderr, onOverflow);

      child.on("error", (cause) => {
        if (!stopping) reject(startError(cause));
      });
      child.once("close", (code, exitSignal) => {
        closed.resolve();
        if (stopping) return;
        if (executionSignal.aborted) return stop(abortError());
        if (exitSignal) reject(new Error(`${label} terminated by signal ${exitSignal}`));
        else if (code !== 0)
          reject(new Error(readStderr().trim() || `${label} exited with code ${code}`));
        else resolve(readStdout());
      });
      abortListener = addAbortListener(executionSignal, () => stop(abortError()));
    });
  } finally {
    abortListener?.[Symbol.dispose]();
  }
}

export type WebCliDeps = {
  env?: Record<string, string | undefined>;
};

// Spec (browse/SPEC.md "--json のフィールド"): search returns query, engine,
// tookMs and results; fetch returns url, backend, title (optional), body,
// tookMs and fallbacks (optional). Fields absent from the CLI output stay
// undefined.
interface SearchCliJson {
  readonly query: string;
  readonly engine: string;
  readonly tookMs: number;
  readonly results: ReadonlyArray<{
    readonly title?: string;
    readonly url?: string;
    readonly display_url?: string;
    readonly type?: string;
    readonly snippet?: string;
  }>;
}

interface FetchCliJson {
  readonly backend: string;
  readonly title?: string;
  readonly body: string;
  readonly tookMs: number;
  readonly fallbacks?: ReadonlyArray<{
    readonly backend: string;
    readonly error: string;
  }>;
}

function parseCliJson<T>(operation: BrowseOperation, stdout: string): T {
  try {
    return JSON.parse(stdout) as T;
  } catch {
    throw new Error(`web-${operation}: CLI stdout is not JSON`);
  }
}

// --- tool output shaping ---

// Spec (browse/SPEC.md "markdown 出力の構造"): a meta line, then one block per
// result. Missing fields drop their line; a missing title falls back to the
// URL, then "(no title)". The CLI already ranks and limits results to 10.
export function formatSearchText(json: SearchCliJson): string {
  const tookSeconds = (json.tookMs / 1000).toFixed(1);
  const metaLine = `**Query:** ${JSON.stringify(json.query)} - **Engines:** ${json.engine} - **Took:** ${tookSeconds}s`;
  const blocks = json.results.map((entry, index) => {
    const title = entry.title?.trim() || entry.url?.trim() || "(no title)";
    const source = entry.display_url?.trim();
    const type = entry.type?.trim() || "organic";
    const url = entry.url?.trim();
    return [
      `### ${index + 1}. ${title}`,
      source ? `**${source}** - ${type}` : undefined,
      entry.snippet?.trim() || undefined,
      url ? `-> ${url}` : undefined,
    ]
      .filter(Boolean)
      .join("\n\n");
  });
  return [metaLine, ...blocks].join("\n\n");
}

function webToolFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text" as const, text: message }],
    details: { error: message } satisfies WebToolDetails,
    isError: true,
  };
}

const searchParameters = Type.Object({
  query: Type.String({ description: "Single search query" }),
  lang: Type.Optional(
    Type.String({
      description: "Language hint reflected in the search engine locale (e.g. EN, DE, JA).",
    }),
  ),
});
const fetchParameters = Type.Object({ url: Type.String({ description: "Absolute URL to fetch" }) });

export default function (pi: ExtensionAPI, deps: WebCliDeps = {}) {
  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description: "1つの検索クエリでウェブを検索する。",
    parameters: searchParameters,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const args = [params.query, ...(params.lang ? ["--lang", params.lang] : [])];
      try {
        const stdout = await readBrowseStdout("search", args, ctx.cwd, deps, signal);
        const json = parseCliJson<SearchCliJson>("search", stdout);
        const text = formatSearchText(json);
        return {
          content: [{ type: "text", text }],
          details: { engine: json.engine, tookMs: json.tookMs } satisfies WebToolDetails,
        };
      } catch (error) {
        const failure = webToolFailure(error);
        onUpdate?.(failure);
        return failure;
      }
    },
  });

  pi.registerTool({
    name: "web_fetch",
    label: "Web Fetch",
    description: "1つの URL の内容を Markdown 形式で取得する。",
    parameters: fetchParameters,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      try {
        const stdout = await readBrowseStdout("fetch", [params.url], ctx.cwd, deps, signal);
        const json = parseCliJson<FetchCliJson>("fetch", stdout);
        const details: WebToolDetails = { backend: json.backend, tookMs: json.tookMs };
        if (json.title) details.title = json.title;
        if (json.fallbacks?.length) {
          details.fallback = json.fallbacks
            .map((attempt) => `${attempt.backend}: ${attempt.error}`.replace(/\s+/g, " "))
            .join("; ");
        }
        return { content: [{ type: "text", text: json.body }], details };
      } catch (error) {
        const failure = webToolFailure(error);
        onUpdate?.(failure);
        return failure;
      }
    },
  });
}
