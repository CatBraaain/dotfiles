import assert from "node:assert/strict";
import { afterAll, beforeAll, describe, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { renderersOf } from "../chat-renderer/extension.ts";
import webSearchExtension, { browseCliDir, browseScript, formatSearchText } from "./extension";

type Tool = {
  name: string;
  parameters: { properties: Record<string, unknown>; required: string[] };
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((result: ToolResult) => void) | undefined,
    context: { cwd: string },
  ) => Promise<ToolResult>;
  renderCall: (...args: any[]) => { render(width: number): string[] };
  renderResult: (...args: any[]) => { render(width: number): string[] };
};

type ToolResult = {
  content: { type: string; text: string }[];
  details: Record<string, unknown>;
  isError?: boolean;
};

function captureTools(cliDir = "cli 日本語 bin"): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  webSearchExtension(
    {
      registerTool(tool: Tool) {
        tools.set(tool.name, tool);
      },
    } as never,
    { env: { BROWSE_CLI_DIR: cliDir } },
  );
  return tools;
}

const fixtureHome = mkdtempSync(join(tmpdir(), "web-tools-fixture-"));
const cliDir = join(fixtureHome, "cli 日本語 bin");
const executableName = process.platform === "win32" ? "browse.exe" : "browse";
const executionContext = { cwd: fixtureHome };
const fixtureLifetimeMs = 12_000;
const searchJson = {
  query: "pi coding agent",
  engine: "google",
  tookMs: 2100,
  results: [
    {
      title: "Pi",
      url: "https://example.com/1",
      display_url: "example.com",
      type: "organic",
      snippet: "snip",
    },
  ],
};
const fetchJson = {
  backend: "camoufox+trafilatura",
  title: "Example",
  body: "# Example\n\nbody",
  tookMs: 1200,
  fallbacks: [{ backend: "RSS", error: "did not find\n any feed" }],
};

beforeAll(() => {
  mkdirSync(cliDir);
  const source = join(fixtureHome, "fixture.ts");
  writeFileSync(
    source,
    [
      'import { spawn } from "node:child_process";',
      'import { writeFileSync } from "node:fs";',
      "const [operation, input] = process.argv.slice(2);",
      'if (operation === "fixture-leaf") {',
      '  writeFileSync("leaf-ready", String(process.pid));',
      `  await new Promise((resolve) => setTimeout(resolve, ${fixtureLifetimeMs}));`,
      "  process.exit(0);",
      "}",
      "const search = " + JSON.stringify(searchJson) + ";",
      "const fetch = " + JSON.stringify(fetchJson) + ";",
      'const output = operation === "search" ? search : fetch;',
      "switch (input) {",
      '  case "fixture-error":',
      '    console.error("No backend available\\nHint: try again");',
      "    process.exit(3);",
      '  case "fixture-quiet-error": process.exit(42);',
      '  case "fixture-no-json": console.log("not JSON"); process.exit(0);',
      '  case "fixture-live-parent":',
      '  case "fixture-exited-parent": {',
      "    console.log(JSON.stringify(output));",
      '    const child = spawn(process.execPath, ["fixture-leaf"], { stdio: "inherit" });',
      '    writeFileSync("parent-pid", String(process.pid));',
      '    if (input === "fixture-exited-parent") child.unref();',
      '    else await new Promise((resolve) => child.once("close", resolve));',
      "    process.exit(0);",
      "  }",
      '  case "fixture-wait":',
      "    console.log(JSON.stringify(output));",
      '    writeFileSync("waiting", String(process.pid));',
      "    await new Promise((resolve) => setTimeout(resolve, 20_000));",
      "    process.exit(0);",
      '  case "fixture-overflow":',
      "    console.log(JSON.stringify(output));",
      '    process.stdout.write(" ".repeat(64 * 1024 * 1024));',
      "    break;",
      '  case "fixture-stderr-overflow":',
      '    process.stderr.write(" ".repeat(64 * 1024 * 1024 + 1));',
      "    break;",
      '  case "fixture-invocation":',
      "    console.log(JSON.stringify({ ...search, query: JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), inheritedPath: process.env.PATH === argsPath() }) }));",
      "    process.exit(0);",
      "}",
      'if (operation === "search") search.query = input;',
      'console.error("fixture startup diagnostic");',
      'if (input === "https://example.test/argv?q=%22;%24") fetch.body = JSON.stringify(process.argv.slice(2));',
      'if (input === "https://example.test/large") fetch.body = "a".repeat(600_000) + "末尾";',
      'if (input === "https://example.test/no-title") delete fetch.title;',
      'if (input === "file:///fixture") fetch.body = input;',
      "console.log(JSON.stringify(output));",
      "function argsPath() { return " + JSON.stringify(process.env.PATH) + "; }",
    ].join("\n"),
  );
  const build = Bun.spawnSync(
    [process.execPath, "build", "--compile", source, "--outfile", join(cliDir, executableName)],
    { cwd: fixtureHome },
  );
  assert.equal(build.exitCode, 0, build.stderr.toString());
}, 15_000);

afterAll(() => {
  rmSync(fixtureHome, { recursive: true, force: true });
});

function textOf(result: ToolResult): string {
  return result.content[0]!.text;
}

function readFixturePid(cwd: string, name: string): number {
  const file = join(cwd, name);
  return existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
}

function isRunning(pid: number): boolean {
  if (!pid) return false;
  try {
    if (process.platform === "linux") {
      const state = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)?.[0];
      return state !== "Z" && state !== "X";
    }
    return process.kill(pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return false;
    throw error;
  }
}

async function waitForFixture(condition: () => boolean, timeoutMs = 2_000): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() >= deadline) return false;
    await delay(20);
  }
  return true;
}

function renderedLines(component: { render(width: number): string[] }, width = 80): string[] {
  return component.render(width).map((line) => line.trim());
}

const identityTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

describe("direct browse execution", () => {
  it("uses a literal query and lang, the tool context cwd and the inherited environment without Bash", async () => {
    const search = captureTools().get("web_search")!;
    const lang = '--"日本語" $HOME; \\ \x60echo fixture\x60';
    const result = await search.execute(
      "call",
      { query: "fixture-invocation", lang },
      undefined,
      undefined,
      executionContext,
    );

    assert.notEqual(result.isError, true, textOf(result));
    const reportedQuery = JSON.parse(textOf(result).split(" - **Engines:** ")[0]!.slice(11));
    const invocation = JSON.parse(reportedQuery);
    assert.deepEqual(invocation.argv, ["search", "fixture-invocation", "--lang", lang, "--json"]);
    assert.equal(resolve(invocation.cwd), resolve(fixtureHome));
    assert.equal(invocation.inheritedPath, true);
  });

  it("passes a search query containing spaces and shell syntax as a single argv element", async () => {
    const search = captureTools().get("web_search")!;
    const query = '日本語 "quotes"; $HOME $(echo fixture)';
    const result = await search.execute(
      "call",
      { query, env: { BROWSE_CLI_DIR: "ignored" }, operation: "ignored", cwd: "ignored" },
      undefined,
      undefined,
      executionContext,
    );
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(textOf(result), formatSearchText({ ...searchJson, query }));
  });

  it("passes one literal URL to the fixed fetch operation without Bash", async () => {
    const fetch = captureTools().get("web_fetch")!;
    const url = "https://example.test/argv?q=%22;%24";
    const result = await fetch.execute("call", { url }, undefined, undefined, executionContext);

    assert.equal(result.isError, undefined);
    assert.deepEqual(JSON.parse(textOf(result)), ["fetch", url, "--json"]);
  });

  it("retains the CLI's URL handling rather than adding a scheme policy", async () => {
    const fetch = captureTools().get("web_fetch")!;
    const url = "file:///fixture";
    const result = await fetch.execute("call", { url }, undefined, undefined, executionContext);

    assert.equal(result.isError, undefined);
    assert.equal(textOf(result), url);
  });

  it("retains only the previous model-visible inputs", () => {
    const tools = captureTools();
    const search = tools.get("web_search")!.parameters;
    const fetch = tools.get("web_fetch")!.parameters;

    assert.deepEqual(Object.keys(search.properties), ["query", "lang"]);
    assert.deepEqual(search.required, ["query"]);
    assert.deepEqual(Object.keys(fetch.properties), ["url"]);
    assert.deepEqual(fetch.required, ["url"]);
  });
});

describe("stdout to tool result", () => {
  it("returns search Markdown and details even when the CLI emits a diagnostic on stderr", async () => {
    const search = captureTools().get("web_search")!;
    const result = await search.execute(
      "call",
      { query: "pi coding agent" },
      undefined,
      undefined,
      executionContext,
    );

    assert.equal(textOf(result), formatSearchText(searchJson));
    assert.deepEqual(result.details, { engine: "google", tookMs: 2100 });
  });

  it("returns the fetch body and rendering details", async () => {
    const fetch = captureTools().get("web_fetch")!;
    const result = await fetch.execute(
      "call",
      { url: "https://example.test/" },
      undefined,
      undefined,
      executionContext,
    );

    assert.equal(textOf(result), fetchJson.body);
    assert.deepEqual(result.details, {
      backend: "camoufox+trafilatura",
      title: "Example",
      tookMs: 1200,
      fallback: "RSS: did not find any feed",
    });
  });

  it("omits the title detail when the fetch JSON has no title", async () => {
    const fetch = captureTools().get("web_fetch")!;
    const result = await fetch.execute(
      "call",
      { url: "https://example.test/no-title" },
      undefined,
      undefined,
      executionContext,
    );

    assert.equal(textOf(result), fetchJson.body);
    assert.equal(Object.hasOwn(result.details, "title"), false);
  });

  it("returns complete text larger than the old Bash display limit", async () => {
    const fetch = captureTools().get("web_fetch")!;
    const result = await fetch.execute(
      "call",
      { url: "https://example.test/large" },
      undefined,
      undefined,
      executionContext,
    );

    assert.equal(textOf(result), "a".repeat(600_000) + "末尾");
  });
});

describe("direct CLI errors", () => {
  it("returns CLI stderr and notifies the TUI with error details", async () => {
    const search = captureTools().get("web_search")!;
    const updates: ToolResult[] = [];
    const result = await search.execute(
      "call",
      { query: "fixture-error" },
      undefined,
      (update) => updates.push(update),
      executionContext,
    );

    assert.equal(result.isError, true);
    assert.equal(textOf(result), "No backend available\nHint: try again");
    assert.deepEqual(result.details, { error: textOf(result) });
    assert.deepEqual(updates, [result]);
  });

  it.each([
    ["fixture-quiet-error", "web-search exited with code 42"],
    ["fixture-no-json", "web-search: CLI stdout is not JSON"],
    ["arg\0suffix", "web-search: CLI argument contains a NUL byte"],
    ["fixture-overflow", "web-search: CLI output exceeded the size limit"],
    ["fixture-stderr-overflow", "web-search: CLI output exceeded the size limit"],
  ])("rejects %s without returning partial success", async (query, message) => {
    const search = captureTools().get("web_search")!;
    const result = await search.execute("call", { query }, undefined, undefined, executionContext);

    assert.equal(result.isError, true);
    assert.equal(textOf(result), message);
  });

  it("returns a tool error if the configured browse executable does not exist", async () => {
    const search = captureTools(join(fixtureHome, "missing")).get("web_search")!;
    const result = await search.execute(
      "call",
      { query: "fixture-no-json" },
      undefined,
      undefined,
      executionContext,
    );

    assert.equal(result.isError, true);
    assert.match(textOf(result), /^web-search: .*ENOENT/);
  });

  it("does not start browse with an already aborted signal", async () => {
    const search = captureTools(join(fixtureHome, "missing")).get("web_search")!;
    const result = await search.execute(
      "call",
      { query: "fixture-wait" },
      AbortSignal.abort(),
      undefined,
      executionContext,
    );

    assert.equal(result.isError, true);
    assert.equal(textOf(result), "web-search: CLI aborted");
  });

  it("discards complete-looking JSON when the running child is cancelled", async () => {
    const search = captureTools().get("web_search")!;
    const abort = new AbortController();
    const startedFile = join(fixtureHome, "waiting");
    const pending = search.execute(
      "call",
      { query: "fixture-wait" },
      abort.signal,
      undefined,
      executionContext,
    );
    for (let elapsedMs = 0; elapsedMs < 2_000 && !existsSync(startedFile); elapsedMs += 20) {
      await delay(20);
    }
    abort.abort();

    const result = await pending;
    assert.equal(existsSync(startedFile), true);
    assert.equal(result.isError, true);
    assert.equal(textOf(result), "web-search: CLI aborted");
  });

  it("uses a 300-second deadline and rejects after it expires", async () => {
    const makeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation((timeoutMs) => {
      assert.equal(timeoutMs, 300_000);
      return makeTimeout(100);
    });
    try {
      const search = captureTools().get("web_search")!;
      const result = await search.execute(
        "call",
        { query: "fixture-wait" },
        undefined,
        undefined,
        executionContext,
      );

      assert.equal(result.isError, true);
      assert.equal(textOf(result), "web-search: CLI timed out");
    } finally {
      timeout.mockRestore();
    }
  });

  it.each([
    ["user abort", false, false],
    ["deadline with live browse", true, false],
    ["deadline with inherited pipes after browse exits", true, true],
  ] as const)(
    "finishes with an error on %s without killing an independent process",
    async (name, expires, parentExits) => {
      const cwd = mkdtempSync(join(fixtureHome, "call-"));
      const independentCwd = mkdtempSync(join(fixtureHome, "independent-"));
      const independent = Bun.spawn([join(cliDir, executableName), "fixture-leaf"], {
        cwd: independentCwd,
        stdio: ["ignore", "ignore", "ignore"],
      });
      const controller = new AbortController();
      const timeout = expires
        ? spyOn(AbortSignal, "timeout").mockImplementation(() => controller.signal)
        : undefined;
      const search = captureTools(cliDir).get("web_search")!;
      const pending = search.execute(
        "call",
        { query: parentExits ? "fixture-exited-parent" : "fixture-live-parent" },
        expires ? undefined : controller.signal,
        undefined,
        { cwd },
      );
      timeout?.mockRestore();

      const leafPid = () => readFixturePid(cwd, "leaf-ready");
      try {
        const ready = await waitForFixture(() =>
          Boolean(
            readFixturePid(cwd, "parent-pid") &&
            leafPid() &&
            readFixturePid(independentCwd, "leaf-ready"),
          ),
        );
        assert.equal(ready, true, `${name}: fixture processes did not start`);
        const parentPid = readFixturePid(cwd, "parent-pid");
        if (parentExits) assert.equal(await waitForFixture(() => !isRunning(parentPid)), true);
        else assert.equal(isRunning(parentPid), true);
        assert.equal(isRunning(leafPid()), true);

        const started = performance.now();
        controller.abort();
        const result = await pending;
        assert.equal(result.isError, true);
        assert.equal(
          textOf(result),
          expires ? "web-search: CLI timed out" : "web-search: CLI aborted",
        );
        assert.ok(performance.now() - started < 2_000, "open stdio delayed cancellation");
        assert.equal(isRunning(parentPid), false, "browse was not stopped");
        if (!parentExits || process.platform !== "win32") {
          assert.equal(
            await waitForFixture(() => !isRunning(leafPid())),
            true,
            "browse descendant was not stopped",
          );
        }
        assert.equal(independent.exitCode, null, "independent process was stopped");
      } finally {
        controller.abort();
        await pending;
        const pid = leafPid();
        if (isRunning(pid)) process.kill(pid, "SIGKILL");
        independent.kill();
        await independent.exited;
      }
    },
    fixtureLifetimeMs + 3_000,
  );
});

describe("CLI path resolution", () => {
  it("honors the operator's BROWSE_CLI_DIR override", () => {
    assert.equal(browseCliDir({ BROWSE_CLI_DIR: cliDir }), cliDir);
    assert.equal(browseScript({ BROWSE_CLI_DIR: cliDir }), join(cliDir, executableName));
  });

  it("defaults to source-tree .agents/cli.exact", () => {
    const extensionDir = dirname(fileURLToPath(import.meta.url));
    const expected = join(extensionDir, "..", "..", "..", "..", "..", ".agents", "cli.exact");

    assert.equal(browseCliDir({}), expected);
    assert.equal(browseScript({}), join(expected, executableName));
  });

  it("defaults to deployed .agents/cli", () => {
    const extensionDir = join(
      fixtureHome,
      ".pi",
      "agent",
      "extensions",
      "pi-extensions",
      "web-search",
    );
    assert.equal(browseCliDir({}, extensionDir), join(fixtureHome, ".agents", "cli"));
  });
});

describe("formatSearchText", () => {
  const json = (overrides: Partial<Parameters<typeof formatSearchText>[0]> = {}) => ({
    query: "q",
    engine: "google",
    tookMs: 2100,
    results: [
      {
        title: "Pi",
        url: "https://example.com/1",
        display_url: "example.com",
        type: "organic",
        snippet: "snip",
      },
    ],
    ...overrides,
  });

  it("starts with the meta line quoting the query, engine and seconds", () => {
    assert.ok(
      formatSearchText(json()).startsWith('**Query:** "q" - **Engines:** google - **Took:** 2.1s'),
    );
  });

  it("renders each result as a numbered block with source, snippet and url lines", () => {
    const text = formatSearchText(json());
    assert.equal(
      text,
      '**Query:** "q" - **Engines:** google - **Took:** 2.1s\n\n' +
        "### 1. Pi\n\n**example.com** - organic\n\nsnip\n\n-> https://example.com/1",
    );
  });

  it("numbers result blocks sequentially", () => {
    const text = formatSearchText(
      json({
        results: [
          { title: "A", url: "https://a" },
          { title: "B", url: "https://b" },
        ],
      }),
    );
    assert.ok(text.includes("### 1. A"));
    assert.ok(text.includes("### 2. B"));
  });

  it("drops lines for missing fields and falls back title-first to the url, then (no title)", () => {
    const text = formatSearchText(json({ results: [{}, { url: "https://only-url" }] }));
    assert.equal(
      text,
      '**Query:** "q" - **Engines:** google - **Took:** 2.1s\n\n' +
        "### 1. (no title)\n\n" +
        "### 2. https://only-url\n\n-> https://only-url",
    );
  });

  it("outputs only the meta line when the CLI returned no results", () => {
    assert.equal(
      formatSearchText(json({ results: [] })),
      '**Query:** "q" - **Engines:** google - **Took:** 2.1s',
    );
  });
});

describe("web_search rendering", () => {
  it("renders the call line with the query and optional lang suffix", () => {
    const search = renderersOf("web_search") as unknown as Tool;
    assert.equal(
      renderedLines(search.renderCall({ query: "pi coding agent" }, identityTheme))[0],
      'web_search - "pi coding agent"',
    );
    assert.equal(
      renderedLines(search.renderCall({ query: "pi", lang: "JA" }, identityTheme))[0],
      'web_search - "pi" [lang=JA]',
    );
  });

  it("renders a success line with the engine and took seconds", () => {
    const search = renderersOf("web_search") as unknown as Tool;
    const result = {
      content: [{ type: "text", text: "body" }],
      details: { engine: "google", tookMs: 2100 },
    };
    assert.deepEqual(renderedLines(search.renderResult(result, {}, identityTheme)), [
      "✓ google (2.1s)",
    ]);
  });

  it("renders the stderr message when pi replaces the final details with an empty object", () => {
    const search = renderersOf("web_search") as unknown as Tool;
    const state = { details: { error: "All web search backends failed: boom" } };
    const result = { content: [{ type: "text", text: "boom" }], details: {} };

    assert.deepEqual(renderedLines(search.renderResult(result, {}, identityTheme, { state })), [
      '✗ web-search - "All web search backends failed: boom"',
    ]);
  });

  it("renders the error content when the render state is unavailable", () => {
    const search = renderersOf("web_search") as unknown as Tool;
    const result = {
      content: [{ type: "text", text: "web-search: spawn bun ENOENT" }],
      details: {},
    };

    assert.deepEqual(
      renderedLines(search.renderResult(result, {}, identityTheme, { isError: true })),
      ['✗ web-search - "web-search: spawn bun ENOENT"'],
    );
  });
});

describe("web_fetch rendering", () => {
  it("renders the call line with the url", () => {
    const fetchTool = renderersOf("web_fetch") as unknown as Tool;
    assert.equal(
      renderedLines(fetchTool.renderCall({ url: "https://example.com/" }, identityTheme))[0],
      'web_fetch - "https://example.com/"',
    );
  });

  it("renders a success line with backend, quoted title and took seconds", () => {
    const fetchTool = renderersOf("web_fetch") as unknown as Tool;
    const result = {
      content: [{ type: "text", text: "body" }],
      details: { backend: "Reddit", title: "A post", tookMs: 1200 },
    };
    assert.deepEqual(renderedLines(fetchTool.renderResult(result, {}, identityTheme)), [
      '✓ Reddit - "A post" (1.2s)',
    ]);
  });

  it("renders fallback failures in the successful line", () => {
    const fetchTool = renderersOf("web_fetch") as unknown as Tool;
    const result = {
      content: [{ type: "text", text: "body" }],
      details: {
        backend: "camoufox+trafilatura",
        title: "Example",
        fallback: "camoufox+trafilatura: render: challenge detected",
        tookMs: 1200,
      },
    };
    assert.deepEqual(renderedLines(fetchTool.renderResult(result, {}, identityTheme), 200), [
      '✓ camoufox+trafilatura - "Example" (fallback: camoufox+trafilatura: render: challenge detected) (1.2s)',
    ]);
  });

  it("omits the title part when the fetch has no title", () => {
    const fetchTool = renderersOf("web_fetch") as unknown as Tool;
    const result = {
      content: [{ type: "text", text: "body" }],
      details: { backend: "camoufox+trafilatura", tookMs: 1200 },
    };
    assert.deepEqual(renderedLines(fetchTool.renderResult(result, {}, identityTheme)), [
      "✓ camoufox+trafilatura (1.2s)",
    ]);
  });

  it("renders fallback details without a title", () => {
    const fetchTool = renderersOf("web_fetch") as unknown as Tool;
    const result = {
      content: [{ type: "text", text: "body" }],
      details: {
        backend: "camoufox+trafilatura",
        fallback: "camoufox+trafilatura: render: challenge detected",
        tookMs: 1200,
      },
    };
    assert.deepEqual(renderedLines(fetchTool.renderResult(result, {}, identityTheme), 200), [
      "✓ camoufox+trafilatura (fallback: camoufox+trafilatura: render: challenge detected) (1.2s)",
    ]);
  });

  it("renders the stderr message when pi replaces the final details with an empty object", () => {
    const fetchTool = renderersOf("web_fetch") as unknown as Tool;
    const state = { details: { error: "Unable to fetch Reddit post abc123" } };
    const result = { content: [{ type: "text", text: "request failed" }], details: {} };

    assert.deepEqual(renderedLines(fetchTool.renderResult(result, {}, identityTheme, { state })), [
      '✗ web-fetch - "Unable to fetch Reddit post abc123"',
    ]);
  });

  it("renders the error content when the render state is unavailable", () => {
    const fetchTool = renderersOf("web_fetch") as unknown as Tool;
    const result = {
      content: [{ type: "text", text: "web-fetch exited with code 1" }],
      details: {},
    };

    assert.deepEqual(
      renderedLines(fetchTool.renderResult(result, {}, identityTheme, { isError: true })),
      ['✗ web-fetch - "web-fetch exited with code 1"'],
    );
  });
});
