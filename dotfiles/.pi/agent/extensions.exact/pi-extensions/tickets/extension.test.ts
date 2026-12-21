import assert from "node:assert/strict";
import { afterAll, beforeAll, describe, it } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import ticketsExtension, {
  appendJsonFlag,
  buildCreateArgs,
  buildEditArgs,
  buildListArgs,
  buildSetArgs,
  buildShowArgs,
  spawnTicketCli,
  ticketToolDescriptions,
  ticketToolPromptSnippets,
  type TicketsExtensionDeps,
} from "./extension";

// Session cwd passed to execute() in tests; execute must forward it to the runner.
const SESSION_CWD = "/tmp/ticket-session";

interface ToolResult {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
  details: unknown;
}

interface CapturedTool {
  name: string;
  description: string;
  promptSnippet?: string;
  parameters?: unknown;
  executionMode?: string;
  prepareLoadout?: () => { hiddenDeclarations?: string[] };
  execute?: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: Pick<ExtensionToolContext, "cwd">,
  ) => Promise<ToolResult>;
}

function captureTools(deps: TicketsExtensionDeps = {}): CapturedTool[] {
  const tools: CapturedTool[] = [];
  ticketsExtension(
    {
      registerTool: (tool: CapturedTool) => tools.push(tool),
    } as never,
    deps,
  );
  return tools;
}

function findTool(tools: CapturedTool[], name: string): CapturedTool {
  const tool = tools.find((entry) => entry.name === name);
  assert.ok(tool, `${name} is registered`);
  return tool;
}

// Invokes a captured tool's execute with a fixed ctx.cwd.
function exec(tool: CapturedTool, params: Record<string, unknown>): Promise<ToolResult> {
  return tool.execute!("toolCall", params, undefined, undefined, {
    cwd: SESSION_CWD,
    sessionManager: { getSessionId: () => "pi-session" },
  } as never);
}

// Fake CLI runner resolving with `resolved` and recording every call. A
// function form answers per call, keyed by the CLI args — used to branch the
// truncation refetch (--json) from the ordinary text run.
function fakeRunner(resolved: string | ((args: string[]) => string)): TicketsExtensionDeps & {
  calls: Array<{ args: string[]; cwd: string }>;
} {
  const calls: Array<{ args: string[]; cwd: string }> = [];
  return {
    calls,
    runCli: (args, cwd) => {
      calls.push({ args, cwd });
      return Promise.resolve(typeof resolved === "function" ? resolved(args) : resolved);
    },
  };
}

describe("ticket_list args", () => {
  it("builds bare list args without options", () => {
    assert.deepEqual(buildListArgs({}), ["list"]);
  });

  it("appends --all when all is true", () => {
    assert.deepEqual(buildListArgs({ all: true }), ["list", "--all"]);
    assert.deepEqual(buildListArgs({ all: false }), ["list"]);
  });

  it("joins statuses into one --status value", () => {
    assert.deepEqual(buildListArgs({ status: ["open", "blocked"] }), [
      "list",
      "--status",
      "open,blocked",
    ]);
  });

  it("omits --status for an empty status array", () => {
    assert.deepEqual(buildListArgs({ status: [] }), ["list"]);
  });

  it("appends --project when given", () => {
    assert.deepEqual(buildListArgs({ project: "proj" }), ["list", "--project", "proj"]);
  });

  it("combines all options in CLI order", () => {
    assert.deepEqual(buildListArgs({ status: ["open", "closed"], project: "proj", all: true }), [
      "list",
      "--all",
      "--status",
      "open,closed",
      "--project",
      "proj",
    ]);
  });
});

describe("ticket_show args", () => {
  it("omits the selector so the CLI defaults to next", () => {
    assert.deepEqual(buildShowArgs({}), ["show"]);
  });

  it("builds show args with the selector", () => {
    assert.deepEqual(buildShowArgs({ selector: "20260101-000000" }), [
      "show",
      "--",
      "20260101-000000",
    ]);
  });

  it("appends --project when given", () => {
    assert.deepEqual(buildShowArgs({ selector: "abc", project: "proj" }), [
      "show",
      "--project",
      "proj",
      "--",
      "abc",
    ]);
  });
});

describe("ticket_create args", () => {
  it("builds create args with a title-only JSON object", () => {
    assert.deepEqual(buildCreateArgs({ title: "Fix the bug" }), [
      "create",
      '{"title":"Fix the bug"}',
    ]);
  });

  it("serializes every given key into the JSON object", () => {
    const args = buildCreateArgs({
      title: "Fix the bug",
      status: "blocked",
      after: "20260101-000000",
      body: "detail",
      project: "proj",
    });
    assert.deepEqual(args, [
      "create",
      JSON.stringify({
        title: "Fix the bug",
        status: "blocked",
        after: "20260101-000000",
        body: "detail",
      }),
      "--project",
      "proj",
    ]);
  });

  it("omits absent optional keys from the JSON object", () => {
    const args = buildCreateArgs({ title: "t", status: "draft" });
    assert.deepEqual(args, ["create", '{"title":"t","status":"draft"}']);
  });

  it("passes an empty body through as a JSON key", () => {
    const args = buildCreateArgs({ title: "t", body: "" });
    assert.deepEqual(args, ["create", '{"title":"t","body":""}']);
  });
});

describe("ticket_set args", () => {
  it("serializes status into the JSON object without a selector (next)", () => {
    assert.deepEqual(buildSetArgs({ status: "closed" }), ["set", '{"status":"closed"}']);
  });

  it("combines selector, after, and project in CLI order", () => {
    assert.deepEqual(buildSetArgs({ selector: "abc", after: null, project: "proj" }), [
      "set",
      "--project",
      "proj",
      "--",
      "abc",
      '{"after":null}',
    ]);
  });

  it("serializes status and after together with the explicit-status rule left to the CLI", () => {
    assert.deepEqual(buildSetArgs({ selector: "abc", status: "open", after: "20260101-000000" }), [
      "set",
      "--",
      "abc",
      '{"status":"open","after":"20260101-000000"}',
    ]);
  });

  it("throws without running the CLI when status and after are both absent", () => {
    assert.throws(() => buildSetArgs({ selector: "abc" }), /nothing to set/);
  });
});

describe("ticket_edit args", () => {
  it("builds edit args with an option terminator before old and new", () => {
    assert.deepEqual(buildEditArgs({ old: "- old", new: "- new" }), [
      "edit",
      "--",
      "- old",
      "- new",
    ]);
  });

  it("places the project flag before and the selector after the option terminator", () => {
    assert.deepEqual(buildEditArgs({ selector: "abc", old: "a", new: "b", project: "proj" }), [
      "edit",
      "--project",
      "proj",
      "--",
      "abc",
      "a",
      "b",
    ]);
  });

  it("passes an empty new through (deletion)", () => {
    assert.deepEqual(buildEditArgs({ selector: "abc", old: "a", new: "" }), [
      "edit",
      "--",
      "abc",
      "a",
      "",
    ]);
  });

  it("throws without running the CLI when old is empty", () => {
    assert.throws(() => buildEditArgs({ old: "", new: "b" }), /old must be a non-empty string/);
  });
});

describe("CLI invocation (SPEC: tools run the CLI without --json; the details refetch adds it)", () => {
  it("appends --json to ordinary tool args", () => {
    assert.deepEqual(appendJsonFlag(["list"]), ["list", "--json"]);
  });

  it("places --json before an option terminator", () => {
    assert.deepEqual(appendJsonFlag(["edit", "--", "- old", "- new"]), [
      "edit",
      "--json",
      "--",
      "- old",
      "- new",
    ]);
  });
});

describe("tool descriptions", () => {
  it("names the CLI subcommand for each tool", () => {
    assert.match(ticketToolDescriptions.ticket_list, /`ticket list`/);
    assert.match(ticketToolDescriptions.ticket_show, /`ticket show`/);
    assert.match(ticketToolDescriptions.ticket_create, /`ticket create`/);
    assert.match(ticketToolDescriptions.ticket_set, /`ticket set`/);
    assert.match(ticketToolDescriptions.ticket_edit, /`ticket edit`/);
  });

  it("mentions next-default selector resolution in the selector-taking tools", () => {
    for (const description of [
      ticketToolDescriptions.ticket_show,
      ticketToolDescriptions.ticket_set,
      ticketToolDescriptions.ticket_edit,
    ]) {
      assert.match(description, /next/);
      assert.match(description, /一意な接頭辞/);
    }
  });

  it("explains each tool's arguments", () => {
    const list = ticketToolDescriptions.ticket_list;
    assert.match(list, /status/);
    assert.match(list, /all/);
    assert.match(list, /project/);

    const create = ticketToolDescriptions.ticket_create;
    assert.match(create, /title/);
    assert.match(create, /body/);
    assert.match(create, /稼働中の dispatcher が着手する \(`ticket dispatch status` で確認\)/);
    assert.match(create, /after/);
    assert.match(create, /project/);

    const show = ticketToolDescriptions.ticket_show;
    assert.match(show, /project/);

    const set = ticketToolDescriptions.ticket_set;
    assert.match(set, /status/);
    assert.match(set, /after/);
    assert.match(set, /selector/);
    assert.match(set, /project/);

    const edit = ticketToolDescriptions.ticket_edit;
    assert.match(edit, /\bold\b/);
    assert.match(edit, /\bnew\b/);
    assert.match(edit, /selector/);
    assert.match(edit, /ticket_show/);
    assert.match(edit, /改行も含めて/);
  });

  it("describes the cwd-derived project default for every tool", () => {
    for (const description of Object.values(ticketToolDescriptions)) {
      assert.match(
        description,
        /project.*省略時はセッションの作業ディレクトリからプロジェクトを特定/,
      );
    }
  });

  it("describes ticket_set behavior: linkage, explicit status, closed release, and validation", () => {
    const description = ticketToolDescriptions.ticket_set;
    assert.match(description, /status.*明示しない場合.*blocked/);
    assert.match(description, /closed.*blocked.*open/);
    assert.match(description, /循環する依存関係は CLI が拒否/);
  });
});

describe("registration", () => {
  const expectedTools = [
    {
      name: "ticket_list",
      description: ticketToolDescriptions.ticket_list,
      promptSnippet: ticketToolPromptSnippets.ticket_list,
    },
    {
      name: "ticket_show",
      description: ticketToolDescriptions.ticket_show,
      promptSnippet: ticketToolPromptSnippets.ticket_show,
    },
    {
      name: "ticket_create",
      description: ticketToolDescriptions.ticket_create,
      promptSnippet: ticketToolPromptSnippets.ticket_create,
    },
    {
      name: "ticket_set",
      description: ticketToolDescriptions.ticket_set,
      promptSnippet: ticketToolPromptSnippets.ticket_set,
    },
    {
      name: "ticket_edit",
      description: ticketToolDescriptions.ticket_edit,
      promptSnippet: ticketToolPromptSnippets.ticket_edit,
    },
  ];

  it("registers the five ticket tools in order", () => {
    assert.deepEqual(
      captureTools().map((tool) => tool.name),
      expectedTools.map((tool) => tool.name),
    );
  });

  it("gives every tool its description and a single-line Japanese promptSnippet", () => {
    const tools = captureTools();
    assert.deepEqual(
      tools.map(({ name, description, promptSnippet, parameters }) => ({
        name,
        description,
        promptSnippet,
        hasParameters: parameters !== undefined,
      })),
      expectedTools.map((tool) => ({ ...tool, hasParameters: true })),
    );
    for (const tool of tools) {
      assert.ok(!tool.promptSnippet?.includes("\n"));
      assert.match(tool.promptSnippet ?? "", /\p{Script=Hiragana}/u, tool.name);
    }
  });
});

describe("tool parameter schemas (SPEC: ticket/SPEC.md per-tool args)", () => {
  interface SchemaNode {
    type?: string;
    minLength?: number;
    anyOf?: SchemaNode[];
    properties?: Record<string, SchemaNode>;
    items?: SchemaNode;
    required?: string[];
  }

  function schemaOf(name: string): SchemaNode {
    const tool = findTool(captureTools(), name);
    assert.ok(tool.parameters, `${name} has a parameters schema`);
    return tool.parameters as SchemaNode;
  }

  // Asserts each property exists with the given type and is not required.
  function assertOptionalProps(schema: SchemaNode, expected: Record<string, string>): void {
    const required = schema.required ?? [];
    for (const [name, type] of Object.entries(expected)) {
      const property = schema.properties?.[name];
      assert.ok(property, `${name} is defined`);
      assert.equal(property.type, type);
      assert.ok(!required.includes(name), `${name} is optional`);
    }
  }

  it("ticket_list: status (string array), project, all — all optional", () => {
    const schema = schemaOf("ticket_list");
    assert.equal(schema.type, "object");
    assertOptionalProps(schema, { status: "array", project: "string", all: "boolean" });
    assert.equal(schema.properties?.status?.items?.type, "string");
  });

  it("ticket_show: selector and project optional", () => {
    const schema = schemaOf("ticket_show");
    assertOptionalProps(schema, { selector: "string", project: "string" });
    assert.equal(schema.required, undefined);
  });

  it("ticket_create: title required, body/status/after/project optional strings", () => {
    const schema = schemaOf("ticket_create");
    assert.equal(schema.properties?.title?.type, "string");
    assert.deepEqual(schema.required, ["title"]);
    assertOptionalProps(schema, {
      body: "string",
      status: "string",
      after: "string",
      project: "string",
    });
  });

  it("ticket_set: selector, status, after (string or null), project optional", () => {
    const schema = schemaOf("ticket_set");
    assertOptionalProps(schema, { selector: "string", status: "string", project: "string" });
    const after = schema.properties?.after;
    assert.ok(after?.anyOf, "after is a string-or-null union");
    assert.deepEqual(
      after.anyOf.map((variant) => variant.type),
      ["string", "null"],
    );
  });

  it("ticket_edit: selector optional, old and new required strings", () => {
    const schema = schemaOf("ticket_edit");
    assert.deepEqual(schema.required, ["old", "new"]);
    assertOptionalProps(schema, { selector: "string", project: "string" });
    assert.equal(schema.properties?.old?.type, "string");
    assert.equal(schema.properties?.old?.minLength, 1);
    assert.equal(schema.properties?.new?.type, "string");
    assert.equal(schema.properties?.new?.minLength, undefined);
  });
});

const LIST_ENTRY = {
  id: "20260101-000000",
  status: "open",
  title: "A",
  after: null,
  path: "/p/a.md",
};
const LIST_JSON = JSON.stringify([LIST_ENTRY]);
const LIST_TEXT = "20260101-000000\topen\tA\n";
const ALL_LIST_JSON = JSON.stringify([{ ...LIST_ENTRY, project: "proj" }]);
const ALL_LIST_TEXT = `proj\t${LIST_TEXT}`;

describe("ticket tool results", () => {
  const SHOW_TEXT = "id: 20260101-000000\nstatus: open\nafter: -\ntitle: A\n\nbody:\n# A\n";
  const CREATED_TEXT = "created 20260101-000000\nstatus: open\nafter: -\npath: /p/a.md\n";
  const BLOCKED_TEXT = "created 20260101-000000\nstatus: blocked\nafter: a\npath: /p/a.md\n";
  const UPDATED_TEXT = "updated 20260101-000000\nstatus: open\nafter: -\npath: /p/a.md";

  it("ticket_list keeps the CLI text format and order without details", async () => {
    const latest = { ...LIST_ENTRY, id: "20260101-000001", title: "日本語\tTitle" };
    const fake = fakeRunner(JSON.stringify([latest, LIST_ENTRY]));
    const result = await exec(findTool(captureTools(fake), "ticket_list"), {});
    assert.deepEqual(fake.calls, [{ args: ["list", "--json"], cwd: SESSION_CWD }]);
    assert.deepEqual(result.content, [
      { type: "text", text: `20260101-000001\topen\t日本語\tTitle\n${LIST_TEXT}` },
    ]);
    assert.equal(result.details, undefined);
  });

  it("ticket_list keeps the project column when using --all", async () => {
    const fake = fakeRunner(ALL_LIST_JSON);
    const result = await exec(findTool(captureTools(fake), "ticket_list"), { all: true });
    assert.deepEqual(fake.calls[0]?.args, ["list", "--all", "--json"]);
    assert.deepEqual(result.content, [{ type: "text", text: ALL_LIST_TEXT }]);
  });

  it("ticket_list keeps the empty message and trailing newline", async () => {
    const result = await exec(findTool(captureTools(fakeRunner("[]")), "ticket_list"), {});
    assert.deepEqual(result.content, [{ type: "text", text: "no tickets\n" }]);
    assert.equal(result.details, undefined);
  });

  it("ticket_list rejects invalid result shapes without retrying", async () => {
    const cases = [
      { stdout: "{}", params: {} },
      { stdout: '[{"id":"missing fields"}]', params: {} },
      { stdout: LIST_JSON, params: { all: true } },
      { stdout: ALL_LIST_JSON, params: {} },
    ];
    for (const { stdout, params } of cases) {
      const fake = fakeRunner(stdout);
      const tool = findTool(captureTools(fake), "ticket_list");
      await assert.rejects(() => exec(tool, params), /Invalid ticket list JSON/);
      assert.equal(fake.calls.length, 1);
    }
  });

  it("ticket_show returns the CLI stdout as content without details", async () => {
    const fake = fakeRunner(SHOW_TEXT);
    const result = await exec(findTool(captureTools(fake), "ticket_show"), { selector: "a" });
    assert.deepEqual(
      fake.calls.map((call) => call.args),
      [["show", "--", "a"]],
    );
    assert.deepEqual(result.content, [{ type: "text", text: SHOW_TEXT }]);
    assert.equal(result.details, undefined);
  });

  it("truncates oversized ticket_list content and returns the complete JSON from one call", async () => {
    const listJson = Array.from({ length: 2_100 }, (_, index) => ({
      id: `20260101-${String(index).padStart(6, "0")}`,
      status: "open",
      title: "A",
      after: null,
      path: `/p/${index}.md`,
    }));
    const fake = fakeRunner(JSON.stringify(listJson));
    const result = await exec(findTool(captureTools(fake), "ticket_list"), {});
    const text = result.content[0]!.text;
    assert.match(text, /Output truncated/);
    assert.ok(Buffer.byteLength(text, "utf8") <= DEFAULT_MAX_BYTES);
    assert.ok(text.split("\n").length <= DEFAULT_MAX_LINES);
    assert.deepEqual(result.details, listJson);
    assert.deepEqual(fake.calls, [{ args: ["list", "--json"], cwd: SESSION_CWD }]);
  });

  it("truncates oversized ticket_show content and refetches the complete JSON as details", async () => {
    const body = "line\n".repeat(2_100);
    const showJson = {
      id: "20260101-000000",
      status: "open",
      title: "A",
      after: null,
      path: "/p/a.md",
      body,
    };
    const fake = fakeRunner((args) =>
      args.includes("--json")
        ? JSON.stringify(showJson)
        : `id: 20260101-000000\nstatus: open\nafter: -\ntitle: A\n\nbody:\n${body}`,
    );
    const result = await exec(findTool(captureTools(fake), "ticket_show"), {});
    const text = result.content[0]!.text;
    assert.match(text, /Output truncated/);
    assert.ok(Buffer.byteLength(text, "utf8") <= DEFAULT_MAX_BYTES);
    assert.ok(text.split("\n").length <= DEFAULT_MAX_LINES);
    assert.deepEqual(result.details, showJson);
    assert.deepEqual(fake.calls[1]?.args, ["show", "--json"]);
  });

  it("keeps the byte limit when ticket_show truncates a large body", async () => {
    const body = `${"x".repeat(200)}\n`.repeat(400);
    const fake = fakeRunner((args) =>
      args.includes("--json")
        ? JSON.stringify({ body })
        : `id: 20260101-000000\nstatus: open\nafter: -\ntitle: A\n\nbody:\n${body}`,
    );
    const result = await exec(findTool(captureTools(fake), "ticket_show"), {});
    const text = result.content[0]!.text;
    assert.match(text, /Output truncated/);
    assert.ok(Buffer.byteLength(text, "utf8") <= DEFAULT_MAX_BYTES);
    assert.ok(text.split("\n").length <= DEFAULT_MAX_LINES);
  });

  it("ticket_set and ticket_edit return the CLI stdout as content without refetching", async () => {
    const cases: Array<[string, Record<string, unknown>, string[]]> = [
      ["ticket_set", { status: "closed" }, ["set", '{"status":"closed"}']],
      ["ticket_edit", { old: "a", new: "b" }, ["edit", "--", "a", "b"]],
    ];
    for (const [name, params, args] of cases) {
      const fake = fakeRunner(UPDATED_TEXT);
      const result = await exec(findTool(captureTools(fake), name), params);
      assert.deepEqual(
        fake.calls.map((call) => call.args),
        [args],
      );
      assert.deepEqual(result.content, [{ type: "text", text: UPDATED_TEXT }]);
      assert.equal(result.details, undefined);
    }
  });

  it("ticket_create warns when the dispatcher is stopped for an open ticket", async () => {
    const fake = fakeRunner(([command]) =>
      command === "create" ? CREATED_TEXT : '{"running":false,"projects":[]}',
    );
    const result = await exec(findTool(captureTools(fake), "ticket_create"), { title: "A" });
    assert.deepEqual(fake.calls, [
      { args: ["create", '{"title":"A"}'], cwd: SESSION_CWD },
      { args: ["dispatch", "status", "--json"], cwd: SESSION_CWD },
    ]);
    assert.deepEqual(result.content, [
      {
        type: "text",
        text: CREATED_TEXT + "dispatcher 停止中: `open` のチケットは自動では着手されない。\n",
      },
    ]);
    assert.equal(result.details, undefined);
  });

  it("ticket_create keeps the original open ticket text when the dispatcher is running", async () => {
    const fake = fakeRunner(([command]) =>
      command === "create" ? CREATED_TEXT : '{"running":true}',
    );
    const result = await exec(findTool(captureTools(fake), "ticket_create"), { title: "A" });
    assert.deepEqual(fake.calls[1]?.args, ["dispatch", "status", "--json"]);
    assert.deepEqual(result.content, [{ type: "text", text: CREATED_TEXT }]);
  });

  it("ticket_create keeps the successful result when the dispatcher check fails", async () => {
    for (const response of [
      new Error("dispatch status failed"),
      "not JSON",
      '{"running":"false"}',
    ]) {
      const fake = fakeRunner(([command]) => {
        if (command === "create") return CREATED_TEXT;
        if (response instanceof Error) throw response;
        return response;
      });
      const result = await exec(findTool(captureTools(fake), "ticket_create"), { title: "A" });
      assert.notEqual(result.isError, true);
      assert.deepEqual(result.content, [
        { type: "text", text: CREATED_TEXT + "dispatcher の状態を確認できなかった。\n" },
      ]);
      assert.equal(fake.calls.length, 2);
    }
  });

  it("ticket_create skips the dispatcher check when the CLI infers blocked from after", async () => {
    const fake = fakeRunner(BLOCKED_TEXT);
    const result = await exec(findTool(captureTools(fake), "ticket_create"), {
      title: "A",
      after: "a",
    });
    assert.deepEqual(fake.calls, [
      { args: ["create", '{"title":"A","after":"a"}'], cwd: SESSION_CWD },
    ]);
    assert.deepEqual(result.content, [{ type: "text", text: BLOCKED_TEXT }]);
  });

  it("ticket_set rejects without calling the runner when status and after are both absent", async () => {
    const fake = fakeRunner(UPDATED_TEXT);
    const tool = findTool(captureTools(fake), "ticket_set");
    await assert.rejects(() => exec(tool, { selector: "a" }), /nothing to set/);
    assert.equal(fake.calls.length, 0);
  });

  it("ticket_edit rejects without calling the runner when old is empty", async () => {
    const fake = fakeRunner(UPDATED_TEXT);
    const tool = findTool(captureTools(fake), "ticket_edit");
    await assert.rejects(() => exec(tool, { old: "", new: "b" }), /old must be a non-empty string/);
    assert.equal(fake.calls.length, 0);
  });

  it("propagates the runner error text as the tool failure", async () => {
    const tool = findTool(
      captureTools({ runCli: () => Promise.reject(new Error("error: unknown id prefix")) }),
      "ticket_show",
    );
    await assert.rejects(() => exec(tool, { selector: "nope" }), /error: unknown id prefix/);
  });

  it("passes ctx.cwd to the runner", async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["ticket_list", {}, LIST_JSON],
      ["ticket_show", { selector: "a" }, SHOW_TEXT],
      ["ticket_create", { title: "t", after: "a" }, BLOCKED_TEXT],
      ["ticket_set", { status: "closed" }, UPDATED_TEXT],
      ["ticket_edit", { old: "a", new: "b" }, UPDATED_TEXT],
    ];
    for (const [name, params, resolved] of cases) {
      const fake = fakeRunner(resolved);
      const tool = findTool(captureTools(fake), name);
      await exec(tool, params);
      assert.deepEqual(
        fake.calls.map((call) => call.cwd),
        [SESSION_CWD],
      );
    }
  });
});

const toolCases: Array<[string, Record<string, unknown>, string[]]> = [
  [
    "ticket_list",
    { project: "p ' \"\n$HOME", status: ["open", "closed"], all: true },
    ["list", "--all", "--status", "open,closed", "--project", "p ' \"\n$HOME", "--json"],
  ],
  ["ticket_show", { selector: "--json" }, ["show", "--", "--json"]],
  [
    "ticket_create",
    { title: '日本語 "quote"\n$HOME', body: "", after: "a" },
    ["create", JSON.stringify({ title: '日本語 "quote"\n$HOME', after: "a", body: "" })],
  ],
  ["ticket_set", { selector: "--all", after: null }, ["set", "--", "--all", '{"after":null}']],
  [
    "ticket_edit",
    { selector: "--", old: "--project", new: "" },
    ["edit", "--", "--", "--project", ""],
  ],
];

describe("shell-free deployed ticket routing", () => {
  let home: string;
  let executable: string;
  let sessionCwd: string;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "ticket-fixture-"));
    const cliDirectory = join(home, ".agents", "cli");
    sessionCwd = join(home, "session 日本語 space");
    await mkdir(cliDirectory, { recursive: true });
    await mkdir(sessionCwd);
    executable = join(cliDirectory, process.platform === "win32" ? "ticket.exe" : "ticket");
    const script = join(home, "fixture.ts");
    await writeFile(
      script,
      [
        'import { join } from "node:path";',
        'import { homedir } from "node:os";',
        "const args = process.argv.slice(2);",
        "switch (args[0]) {",
        '  case "bytes": process.stdout.write(" \\n日本語  \\n\\n"); break;',
        '  case "failed": process.stderr.write("unsafe ticket store entry  \\n\\n"); process.exit(1); break;',
        '  case "silent": process.exit(2); break;',
        '  case "overflow": process.stdout.write("1234567"); process.stderr.write("1234567");',
        '  case "wait": { for await (const _chunk of process.stdin) {}',
        '    await Bun.write(join(homedir(), args[0] + ".done"), "completed"); break; }',
        '  case "large": process.stdout.write("日本語\\n".repeat(150_000)); break;',
        '  case "env": await Bun.write(join(homedir(), "env.json"), JSON.stringify({ TICKET_HOME: process.env.TICKET_HOME ?? null })); break;',
        '  case "dispatch":',
        '    await Bun.write(join(homedir(), "dispatch.json"), JSON.stringify({ args, path: process.env.PATH }));',
        '    process.stderr.write("status unavailable"); process.exit(1);',
        "  default:",
        '    await Bun.write(join(homedir(), "record.json"), JSON.stringify({ cwd: process.cwd(), args }));',
        '    if (args[0] === "create" && !JSON.parse(args[3]).after) {',
        '      console.log("created 20260101-000000\\nstatus: open\\nafter: -\\npath: /p/a.md"); break;',
        "    }",
        '    console.log(args[0] === "list" ? ' +
          JSON.stringify(ALL_LIST_JSON) +
          ' : "fixture output");',
        "}",
      ].join("\n"),
    );
    const build = Bun.spawnSync(
      [process.execPath, "build", "--compile", script, "--outfile", executable],
      {
        cwd: home,
        env: { ...process.env, HOME: home, USERPROFILE: home },
      },
    );
    assert.equal(build.exitCode, 0, build.stderr.toString());
  }, 30_000);

  afterAll(async () => {
    if (home) await rm(home, { recursive: true, force: true });
  });

  for (const [name, params, expected] of toolCases) {
    it("runs " + name + " with only the fixed command and literal values", async () => {
      const [command, ...args] = expected;
      const result = await findTool(captureTools({ homeDirectory: home }), name).execute!(
        "call",
        { ...params, executable: "other", cwd: "other", env: { PATH: "other" } },
        undefined,
        undefined,
        { cwd: sessionCwd },
      );
      assert.deepEqual(result.content, [
        {
          type: "text",
          text: name === "ticket_list" ? ALL_LIST_TEXT : "fixture output\n",
        },
      ]);
      const record = JSON.parse(await readFile(join(home, "record.json"), "utf8"));
      assert.deepEqual(record, {
        cwd: dirname(executable),
        args: [command, "--session-cwd", sessionCwd, ...args],
      });
    });
  }

  it("runs dispatch status without session flags and keeps creation successful on exit 1", async () => {
    const create = findTool(captureTools({ homeDirectory: home }), "ticket_create");
    const result = await exec(create, { title: "A" });
    assert.deepEqual(JSON.parse(await readFile(join(home, "dispatch.json"), "utf8")), {
      args: ["dispatch", "status", "--json"],
      path: join(home, ".local", "cli"),
    });
    assert.notEqual(result.isError, true);
    assert.match(
      result.content[0]!.text,
      /^created [\s\S]*\ndispatcher の状態を確認できなかった。\n$/,
    );
  });

  it("keeps ticket writes sequential and reads parallel", () => {
    const tools = captureTools();
    for (const name of ["ticket_create", "ticket_set", "ticket_edit"]) {
      assert.equal(findTool(tools, name).executionMode, "sequential");
    }
    for (const name of ["ticket_list", "ticket_show"]) {
      assert.equal(findTool(tools, name).executionMode, undefined);
    }
  });

  it("keeps stdout bytes and trailing whitespace intact across output chunks", async () => {
    assert.equal(await spawnTicketCli(executable, ["bytes"]), " \n日本語  \n\n");
    assert.equal(await spawnTicketCli(executable, ["large"]), "日本語\n".repeat(150_000));
  });

  it.each([undefined, "", "/tmp/ticket-home"])(
    "passes TICKET_HOME to the CLI only when set and non-empty (%j)",
    async (value) => {
      const previous = process.env.TICKET_HOME;
      if (value === undefined) delete process.env.TICKET_HOME;
      else process.env.TICKET_HOME = value;
      try {
        await spawnTicketCli(executable, ["env"], undefined, { home });
        assert.deepEqual(JSON.parse(await readFile(join(home, "env.json"), "utf8")), {
          TICKET_HOME: value || null,
        });
      } finally {
        if (previous === undefined) delete process.env.TICKET_HOME;
        else process.env.TICKET_HOME = previous;
      }
    },
  );

  it("rejects combined output over the cap after the child finishes", async () => {
    const text = " \n日本語  \n\n";
    assert.equal(
      await spawnTicketCli(executable, ["bytes"], undefined, {
        maxOutputBytes: Buffer.byteLength(text),
      }),
      text,
    );
    await assert.rejects(
      spawnTicketCli(executable, ["overflow"], undefined, { home, maxOutputBytes: 10 }),
      /output exceeded the capture limit/,
    );
    assert.equal(await readFile(join(home, "overflow.done"), "utf8"), "completed");
  });

  it("preserves a CLI rejection and only removes one trailing newline", async () => {
    const deps: TicketsExtensionDeps = { runCli: () => spawnTicketCli(executable, ["failed"]) };
    const result = await exec(findTool(captureTools(deps), "ticket_show"), {});
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [{ type: "text", text: "unsafe ticket store entry  \n" }]);
    assert.deepEqual(result.details, { code: 1 });
  });

  it("reports a nonzero exit without stderr and a missing executable", async () => {
    await assert.rejects(spawnTicketCli(executable, ["silent"]), /ticket exited with code 2/);
    await assert.rejects(spawnTicketCli(join(home, "missing"), ["bytes"]), { code: "ENOENT" });
  });

  it("does not create a ticket when the real compiled CLI is cancelled at launch", async () => {
    const isolatedHome = join(home, "real-cli");
    const deployedDirectory = join(isolatedHome, ".agents", "cli");
    const cwd = join(isolatedHome, "projects", "demo");
    await mkdir(deployedDirectory, { recursive: true });
    await mkdir(cwd, { recursive: true });
    const binary = join(deployedDirectory, process.platform === "win32" ? "ticket.exe" : "ticket");
    const source = join(import.meta.dir, "../../../../../.agents/cli.exact/ticket/src/main.ts");
    const build = Bun.spawnSync(
      [process.execPath, "build", "--compile", source, "--outfile", binary],
      {
        cwd: isolatedHome,
        env: { ...process.env, HOME: isolatedHome, USERPROFILE: isolatedHome },
      },
    );
    assert.equal(build.exitCode, 0, build.stderr.toString());
    const create = findTool(captureTools({ homeDirectory: isolatedHome }), "ticket_create");
    const params = { title: "before start", project: "demo" };
    for (let attempt = 0; attempt < 3; attempt++) {
      const controller = new AbortController();
      const pending = create.execute!("call", params, controller.signal, undefined, { cwd });
      controller.abort();
      const result = await pending;
      assert.equal(result.isError, true);
      assert.match(result.content[0]!.text, /aborted/);
      await assert.rejects(readdir(join(isolatedHome, ".agents", "tickets")), { code: "ENOENT" });
    }
    const result = await create.execute!("allowed", params, undefined, undefined, { cwd });
    assert.match(result.content[0]!.text, /^created /);
  }, 30_000);

  it("returns cancellation as an error both before launch and during execution", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const started = spawnTicketCli(executable, ["wait"], controller.signal, { home });
    controller.abort(reason);
    await assert.rejects(started, /aborted/);
    assert.equal(await readFile(join(home, "wait.done"), "utf8"), "completed");
    await assert.rejects(
      spawnTicketCli(join(home, "missing"), ["bytes"], controller.signal),
      /aborted/,
    );
  });
});
