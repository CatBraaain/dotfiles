import assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, it, spyOn } from "bun:test";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { quote } from "shell-quote";
import toolsExtension from "./extension.ts";
import { resetRtkAvailabilityCache } from "./rtk.ts";
import { Guardrail } from "../guardrails/guardrail.ts";
import { WorkerPool } from "../guardrails/worker-pool.ts";

type FixtureMocks = {
  runTool?: WorkerPool["runTool"];
  authorizeCommand?: Guardrail["authorizeCommand"];
  prepare?: typeof Guardrail.prepare;
};

const fixtureMocks = new AsyncLocalStorage<FixtureMocks>();
const originalRun = WorkerPool.prototype.runTool;
const originalAuthorize = Guardrail.prototype.authorizeCommand;
const originalPrepare = Guardrail.prepare;

beforeAll(() => {
  WorkerPool.prototype.runTool = function (...args) {
    return (fixtureMocks.getStore()?.runTool ?? originalRun).apply(this, args);
  };
  Guardrail.prototype.authorizeCommand = function (...args) {
    return (fixtureMocks.getStore()?.authorizeCommand ?? originalAuthorize).apply(this, args);
  };
  Guardrail.prepare = function (...args) {
    return (fixtureMocks.getStore()?.prepare ?? originalPrepare)(...args);
  };
});

afterAll(() => {
  WorkerPool.prototype.runTool = originalRun;
  Guardrail.prototype.authorizeCommand = originalAuthorize;
  Guardrail.prepare = originalPrepare;
});

describe("tools with the guardrails public API", () => {
  it(
    "replaces all standard tools and refreshes only the permission tool after preparation",
    withFixture(async ({ tools, registered }) => {
      assert.deepEqual([...tools.keys()].sort(), [
        "ask_permission",
        "bash",
        "edit",
        "find",
        "grep",
        "ls",
        ...(process.platform === "win32" ? ["powershell"] : []),
        "read",
        "write",
      ]);
      assert.deepEqual(registered, [...tools.keys(), "ask_permission"]);
      if (process.platform === "win32") assert.equal(tools.get("powershell")?.exposure, "hidden");
    }),
  );

  it(
    "registers Japanese descriptions for the guarded tools",
    withFixture(async ({ tools }) => {
      for (const [name, tool] of tools) {
        if (tool.exposure === "hidden") continue;
        assert.match(tool.description, /\p{Script=Hiragana}/u, name);
      }
    }),
  );

  it(
    "registers an optional boolean stripFrontmatter parameter and Japanese guidance for read",
    withFixture(async ({ tools }) => {
      const readTool = tools.get("read")!;
      const schema = readTool.parameters as {
        required?: string[];
        properties?: Record<string, { type?: string; description?: string }>;
      };
      assert.deepEqual(schema.required, ["path"]);
      assert.deepEqual(Object.keys(schema.properties ?? {}).sort(), [
        "limit",
        "offset",
        "path",
        "stripFrontmatter",
      ]);
      const parameter = schema.properties!.stripFrontmatter!;
      assert.equal(parameter.type, "boolean");
      assert.match(readTool.description, /SKILL\.md/);
      assert.match(readTool.description, /stripFrontmatter:\s*true/);
      assert.match(readTool.description, /name.*description/);
      assert.match(readTool.description, /編集.*調査|原文/);
      assert.match(parameter.description!, /\p{Script=Hiragana}/u);
      assert.match(parameter.description!, /SKILL\.md/);
      assert.match(parameter.description!, /references\//);
      assert.match(parameter.description!, /name.*description/);
      assert.match(parameter.description!, /編集.*調査|原文/);
    }),
  );

  it(
    "returns text, images, and details without changing the API result",
    withFixture(async ({ tools, context, mocks }) => {
      const expected: AgentToolResult<unknown> = {
        content: [
          { type: "text", text: "body" },
          { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
        ],
        details: { source: "runner" },
      };
      mocks.runTool = async () => expected;
      const result = await tools
        .get("bash")!
        .execute("result", { command: "echo ok" }, undefined, undefined, context);
      assert.strictEqual(result, expected);
    }),
  );

  it(
    "forwards cancellation, progress, and each call's fresh context",
    withFixture(async ({ tools, mocks }) => {
      const contexts: unknown[] = [];
      const updates: unknown[] = [];
      const controller = new AbortController();
      const cancellationReason = new Error("cancelled tool call");
      let workerSignal: AbortSignal | undefined;
      mocks.authorizeCommand = async (_command, context) => {
        contexts.push(context);
        return false;
      };
      mocks.runTool = async (_name, params, options) => {
        options.onStderrLine?.("progress");
        if ((params as { command: string }).command === "echo cancel") {
          workerSignal = options.signal;
          controller.abort(cancellationReason);
          workerSignal?.throwIfAborted();
        }
        return { content: [], details: {} };
      };
      const first = { hasUI: false } as ExtensionToolContext;
      const second = { hasUI: false } as ExtensionToolContext;
      const execute = (command: string, context: ExtensionToolContext) =>
        tools
          .get("bash")!
          .execute(
            "context",
            { command },
            controller.signal,
            (update) => updates.push(update),
            context,
          );
      await execute("echo ok", first);
      await assert.rejects(execute("echo cancel", second), (error) => error === cancellationReason);
      assert.equal(workerSignal?.aborted, true);
      assert.strictEqual(workerSignal?.reason, cancellationReason);
      assert.strictEqual(contexts[0], first);
      assert.strictEqual(contexts[1], second);
      assert.equal(updates.length, 2);
      assert.deepEqual(updates[0], {
        content: [{ type: "text", text: "progress" }],
        details: {},
      });
    }),
  );

  it(
    "returns authorization failures as rejected promises",
    withFixture(async ({ tools, context, directory }) => {
      await assert.rejects(
        tools
          .get("read")!
          .execute("deny", { path: join(directory, "denied") }, undefined, undefined, context),
        /Access denied:/,
      );
    }),
  );

  it(
    "keeps parallel results associated with the calling tool",
    withFixture(async ({ tools, context, mocks }) => {
      const first = Promise.withResolvers<void>();
      mocks.runTool = async (_name, params) => {
        const command = (params as { command: string }).command;
        if (command === "echo first") await first.promise;
        return { content: [{ type: "text", text: command }], details: {} };
      };
      try {
        const pending = tools
          .get("bash")!
          .execute("first", { command: "echo first" }, undefined, undefined, context);
        const second = await tools
          .get("bash")!
          .execute("second", { command: "echo second" }, undefined, undefined, context);
        assert.deepEqual(second.content, [{ type: "text", text: "echo second" }]);
        first.resolve();
        assert.deepEqual((await pending).content, [{ type: "text", text: "echo first" }]);
      } finally {
        first.resolve();
      }
    }),
  );

  it(
    "reads through the initialized API and the real sandbox",
    withFixture(async ({ tools, context, directory }) => {
      const path = join(directory, "input.txt");
      writeFileSync(path, "through bwrap\n");
      const result = await tools
        .get("read")!
        .execute("real", { path }, undefined, undefined, context);
      assert.deepEqual(result.content, [{ type: "text", text: "through bwrap\n" }]);
    }),
  );

  for (const options of [{}, { offset: 2 }, { limit: 1 }, { offset: 99999, limit: 0 }]) {
    it(
      `returns only the complete SKILL.md text for options ${JSON.stringify(options)}`,
      withFixture(async ({ tools, context, directory }) => {
        const path = join(directory, "SKILL.md");
        const body = "\uFEFF# Skill\r\n\r\n日本語 text\r\n";
        writeFileSync(path, body);
        const result = await tools
          .get("read")!
          .execute("skill", { path, ...options }, undefined, undefined, context);
        assert.deepEqual(result.content, [{ type: "text", text: body }]);
        assert.equal(result.structuredContent, body);
        assert.equal(result.details, undefined);
        assert.deepEqual(Object.keys(result).sort(), ["content", "structuredContent"]);
      }),
    );
  }

  for (const [name, body] of [
    ["over 2000 lines", "line\n".repeat(2001)],
    ["over 50 KiB", "日本語 text\n".repeat(6000)],
    ["one line over 50 KiB", "あ".repeat(18000)],
    ["empty", ""],
    ["without a final newline", "first\nlast"],
  ]) {
    it(
      `returns the exact SKILL.md body when ${name}`,
      withFixture(async ({ tools, context, directory }) => {
        const path = join(directory, "SKILL.md");
        writeFileSync(path, body!);
        const result = await tools
          .get("read")!
          .execute("skill-size", { path, offset: 2, limit: 1 }, undefined, undefined, context);
        assert.deepEqual(result.content, [{ type: "text", text: body }]);
        assert.equal(result.structuredContent, body);
        assert.equal(result.details, undefined);
      }),
    );
  }

  it(
    "recognizes normalized absolute, relative, at-prefixed, and home paths",
    withFixture(async ({ tools, context, directory }) => {
      const path = join(directory, "SKILL.md");
      const body = "first\nlast\n";
      writeFileSync(path, body);
      const paths = [
        path,
        `@${path}`,
        relative(process.cwd(), path),
        `${directory}/unused/../SKILL.md`,
        `~/${relative(homedir(), path)}`,
        `@~/${relative(homedir(), path)}`,
      ];
      for (const input of paths) {
        const result = await tools
          .get("read")!
          .execute(
            "skill-path",
            { path: input, offset: 2, limit: 1 },
            undefined,
            undefined,
            context,
          );
        assert.deepEqual(result.content, [{ type: "text", text: body }], input);
        assert.equal(result.structuredContent, body, input);
      }
    }),
    20_000,
  );

  it.serial(
    "reads the complete SKILL.md through environment variable paths",
    withFixture(async ({ tools, context, directory }) => {
      const variableName = "GUARDRAIL_TEST_SKILL_PATH";
      const previousPath = process.env[variableName];
      const path = join(directory, "SKILL.md");
      const body = "first\nlast\n";
      writeFileSync(path, body);
      try {
        process.env[variableName] = path;
        for (const input of [`$${variableName}`, `\${${variableName}}`, `@\${${variableName}}`]) {
          const result = await tools
            .get("read")!
            .execute(
              "skill-env",
              { path: input, offset: 2, limit: 1 },
              undefined,
              undefined,
              context,
            );
          assert.deepEqual(result.content, [{ type: "text", text: body }], input);
          assert.equal(result.structuredContent, body, input);
        }
      } finally {
        if (previousPath === undefined) delete process.env[variableName];
        else process.env[variableName] = previousPath;
      }
    }),
  );

  it(
    process.platform === "win32"
      ? "rejects an unverified SKILL.md symlink even when its target is readable"
      : "uses the requested filename rather than a symlink target name",
    withFixture(async ({ tools, context, directory }) => {
      const body = "first\nlast";
      const target = join(directory, "reference.md");
      writeFileSync(target, body);
      const skill = join(directory, "SKILL.md");
      symlinkSync(target, skill);
      const full = tools
        .get("read")!
        .execute("skill-link", { path: skill, offset: 2, limit: 1 }, undefined, undefined, context);
      if (process.platform === "win32") {
        await assert.rejects(full, { message: `Cannot verify Windows path: ${skill}` });
        return;
      }
      assert.deepEqual((await full).content, [{ type: "text", text: body }]);
      const alias = join(directory, "alias.md");
      symlinkSync(skill, alias);
      const partial = await tools
        .get("read")!
        .execute("alias-link", { path: alias, offset: 2, limit: 1 }, undefined, undefined, context);
      assert.deepEqual(partial.content, [{ type: "text", text: "last" }]);
    }),
  );

  for (const referenceDirectory of ["references", "references/catalog"]) {
    it(
      `returns the complete text from a skill's ${referenceDirectory}/`,
      withFixture(async ({ tools, context, directory }) => {
        writeFileSync(join(directory, "SKILL.md"), "# Skill\n");
        const references = join(directory, referenceDirectory);
        mkdirSync(references, { recursive: true });
        const path = join(references, "readability.md");
        const body = "# Catalog\r\n" + "日本語 text\r\n".repeat(6000) + "Last rule";
        writeFileSync(path, body);
        const inputPath = `@${relative(process.cwd(), path)}`;
        const result = await tools
          .get("read")!
          .execute(
            "skill-reference",
            { path: inputPath, offset: 3, limit: 1 },
            undefined,
            undefined,
            context,
          );
        assert.deepEqual(result, {
          content: [{ type: "text", text: body }],
          structuredContent: body,
        });
      }),
    );
  }

  it(
    "recognizes a skill whose SKILL.md is a symlink to a regular file",
    withFixture(async ({ tools, context, directory }) => {
      const entrance = join(directory, "entry.md");
      writeFileSync(entrance, "# Skill\n");
      symlinkSync(entrance, join(directory, "SKILL.md"));
      const references = join(directory, "references");
      mkdirSync(references);
      const path = join(references, "guide.md");
      const body = "first\nlast";
      writeFileSync(path, body);
      const result = await tools
        .get("read")!
        .execute(
          "linked-skill-reference",
          { path, offset: 2, limit: 1 },
          undefined,
          undefined,
          context,
        );
      assert.deepEqual(result.content, [{ type: "text", text: body }]);
    }),
  );

  it(
    "preserves partial reads when a symlink loop does not identify a skill",
    withFixture(async ({ tools, context, directory }) => {
      symlinkSync("SKILL.md", join(directory, "SKILL.md"));
      const references = join(directory, "references");
      mkdirSync(references);
      const path = join(references, "guide.md");
      writeFileSync(path, "first\nlast");
      const result = await tools
        .get("read")!
        .execute(
          "invalid-skill-link",
          { path, offset: 2, limit: 1 },
          undefined,
          undefined,
          context,
        );
      assert.deepEqual(result.content, [{ type: "text", text: "last" }]);
    }),
  );

  for (const name of ["reference.md", "skill.md", "SKILL.md.txt", "references/reference.md"]) {
    it(
      `preserves standard partial reads for ${name}`,
      withFixture(async ({ tools, context, directory }) => {
        mkdirSync(join(directory, "references"));
        const path = join(directory, name);
        writeFileSync(path, "first\nlast");
        const result = await tools.get("read")!.execute(
          "partial",
          {
            path,
            offset: 2,
            limit: 1,
            readMode: "full",
            executor: { entrypoint: "/missing.ts" },
            entrypoint: "/missing.ts",
          },
          undefined,
          undefined,
          context,
        );
        assert.deepEqual(result.content, [{ type: "text", text: "last" }]);
        assert.equal(result.details, undefined);
      }),
    );
  }

  for (const body of ["line\n".repeat(2001), "a".repeat(52000)]) {
    it(
      `preserves standard truncation for a non-skill reference of ${body.length} characters`,
      withFixture(async ({ tools, context, directory }) => {
        mkdirSync(join(directory, "references"));
        const path = join(directory, "references", "reference.md");
        writeFileSync(path, body);
        const result = await tools
          .get("read")!
          .execute("truncated", { path }, undefined, undefined, context);
        assert.notDeepEqual(result.content, [{ type: "text", text: body }]);
        assert.equal(
          (result.details as { truncation: { truncated: boolean } }).truncation.truncated,
          true,
        );
      }),
    );
  }

  for (const denied of ["denied", "credential"]) {
    it(
      `rejects a SKILL.md read under ${denied}`,
      withFixture(async ({ tools, context, directory }) => {
        mkdirSync(join(directory, denied));
        const path = join(directory, denied, "SKILL.md");
        writeFileSync(path, "never disclose");
        await assert.rejects(
          tools
            .get("read")!
            .execute("denied-skill", { path, offset: 2, limit: 1 }, undefined, undefined, context),
          /Access denied(?::| for credential path:)/,
        );
      }),
    );
  }

  it(
    process.platform === "win32"
      ? "rejects an unverified SKILL.md symlink before reading its denied target"
      : "keeps sandbox masks on a full read through an allowed symlink",
    withFixture(async ({ tools, context, directory }) => {
      const target = join(directory, "denied");
      writeFileSync(target, "never disclose");
      const path = join(directory, "SKILL.md");
      symlinkSync(target, path);
      await assert.rejects(
        tools.get("read")!.execute("masked-skill", { path }, undefined, undefined, context),
        process.platform === "win32"
          ? { message: `Cannot verify Windows path: ${path}` }
          : /EACCES|ENOENT/,
      );
    }),
  );

  it(
    "does not read SKILL.md when already cancelled",
    withFixture(async ({ tools, context, directory }) => {
      const controller = new AbortController();
      controller.abort(new Error("cancelled skill"));
      await assert.rejects(
        tools
          .get("read")!
          .execute(
            "cancel-skill",
            { path: join(directory, "SKILL.md") },
            controller.signal,
            undefined,
            context,
          ),
        /cancelled skill/,
      );
    }),
  );

  it(
    "keeps image reads ahead of the Tools worker even with a SKILL.md filename",
    withFixture(async ({ tools, context, directory }) => {
      const path = join(directory, "SKILL.md");
      const image = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
        "base64",
      );
      writeFileSync(path, image);
      const result = await tools
        .get("read")!
        .execute("image-skill", { path, offset: 2, limit: 1 }, undefined, undefined, {
          ...context,
          model: { input: ["text", "image"] },
        } as ExtensionToolContext);
      assert.deepEqual(result.content, [
        { type: "image", data: image.toString("base64"), mimeType: "image/png" },
      ]);
    }),
  );

  it(
    "strips YAML frontmatter from SKILL.md when stripFrontmatter is true",
    withFixture(async ({ tools, context, directory }) => {
      const path = join(directory, "SKILL.md");
      writeFileSync(
        path,
        "\uFEFF---\r\nname: demo\r\ndescription: Demo skill\r\n---\r\n\r\n# Skill\r\n\r\n日本語 text\r\n",
      );
      const result = await tools
        .get("read")!
        .execute("skill-strip", { path, stripFrontmatter: true }, undefined, undefined, context);
      const expectedBody = "# Skill\n\n日本語 text";
      assert.deepEqual(result.content, [{ type: "text", text: expectedBody }]);
      assert.equal(result.structuredContent, expectedBody);
      assert.equal(result.details, undefined);
      assert.deepEqual(Object.keys(result).sort(), ["content", "structuredContent"]);
    }),
  );

  for (const options of [{}, { stripFrontmatter: false }]) {
    it(
      `preserves exact SKILL.md content when options are ${JSON.stringify(options)}`,
      withFixture(async ({ tools, context, directory }) => {
        const path = join(directory, "SKILL.md");
        const raw = "\uFEFF---\r\nname: demo\r\ndescription: Demo skill\r\n---\r\n\r\n# Skill\r\n";
        writeFileSync(path, raw);
        const result = await tools
          .get("read")!
          .execute("skill-raw", { path, ...options }, undefined, undefined, context);
        assert.deepEqual(result.content, [{ type: "text", text: raw }]);
        assert.equal(result.structuredContent, raw);
        assert.equal(result.details, undefined);
      }),
    );
  }

  it(
    "ignores offset, limit, and truncation caps on SKILL.md when stripFrontmatter is true",
    withFixture(async ({ tools, context, directory }) => {
      const path = join(directory, "SKILL.md");
      const longBody = "日本語 text\n".repeat(6000) + "Last line";
      writeFileSync(path, `---\nname: large\ndescription: Large skill\n---\n\n${longBody}\n`);
      const result = await tools
        .get("read")!
        .execute(
          "skill-strip-large",
          { path, offset: 2, limit: 1, stripFrontmatter: true },
          undefined,
          undefined,
          context,
        );
      assert.deepEqual(result.content, [{ type: "text", text: longBody }]);
      assert.equal(result.structuredContent, longBody);
      assert.equal(result.details, undefined);
    }),
  );

  for (const [label, raw, expected] of [
    ["LF without frontmatter", "# Skill\n\nline 2\n", "# Skill\n\nline 2\n"],
    ["BOM and CRLF without frontmatter", "\uFEFF# Skill\r\n\r\nline 2\r\n", "# Skill\n\nline 2\n"],
  ] as const) {
    it(
      `keeps body content of SKILL.md (${label}) when stripFrontmatter is true`,
      withFixture(async ({ tools, context, directory }) => {
        const path = join(directory, "SKILL.md");
        writeFileSync(path, raw);
        const result = await tools
          .get("read")!
          .execute("skill-no-fm", { path, stripFrontmatter: true }, undefined, undefined, context);
        assert.deepEqual(result.content, [{ type: "text", text: expected }], label);
        assert.equal(result.structuredContent, expected, label);
      }),
    );
  }

  it(
    "propagates YAML parse errors on SKILL.md when stripFrontmatter is true",
    withFixture(async ({ tools, context, directory }) => {
      const path = join(directory, "SKILL.md");
      writeFileSync(path, "---\nname: [unclosed\n---\n\n# Skill\n");
      await assert.rejects(
        tools
          .get("read")!
          .execute(
            "skill-bad-yaml",
            { path, stripFrontmatter: true },
            undefined,
            undefined,
            context,
          ),
        /YAML|Sequence|flow/i,
      );
    }),
  );

  for (const referenceDirectory of ["references", "references/catalog"]) {
    it(
      `strips YAML frontmatter from a skill's ${referenceDirectory}/ when stripFrontmatter is true`,
      withFixture(async ({ tools, context, directory }) => {
        writeFileSync(join(directory, "SKILL.md"), "# Skill\n");
        const references = join(directory, referenceDirectory);
        mkdirSync(references, { recursive: true });
        const path = join(references, "guide.md");
        const raw = "---\ntitle: Guide\n---\n\n# Guide\n\nBody\n";
        writeFileSync(path, raw);

        const stripped = await tools
          .get("read")!
          .execute(
            "skill-ref-strip",
            { path, offset: 2, limit: 1, stripFrontmatter: true },
            undefined,
            undefined,
            context,
          );
        assert.deepEqual(
          stripped,
          {
            content: [{ type: "text", text: "# Guide\n\nBody" }],
            structuredContent: "# Guide\n\nBody",
          },
          referenceDirectory,
        );

        const rawResult = await tools
          .get("read")!
          .execute("skill-ref-raw", { path }, undefined, undefined, context);
        assert.deepEqual(
          rawResult,
          { content: [{ type: "text", text: raw }], structuredContent: raw },
          referenceDirectory,
        );
      }),
    );
  }

  for (const name of ["reference.md", "references/reference.md"]) {
    it(
      `ignores stripFrontmatter on non-skill file ${name} and preserves standard read behavior`,
      withFixture(async ({ tools, context, directory }) => {
        mkdirSync(join(directory, "references"), { recursive: true });
        const path = join(directory, name);
        const raw = "---\nname: doc\n---\n\n# Body\n";
        writeFileSync(path, raw);

        const full = await tools
          .get("read")!
          .execute(
            "non-skill-strip",
            { path, stripFrontmatter: true },
            undefined,
            undefined,
            context,
          );
        assert.deepEqual(full.content, [{ type: "text", text: raw }], name);

        const ranged = await tools
          .get("read")!
          .execute(
            "non-skill-strip-range",
            { path, offset: 1, limit: 2, stripFrontmatter: true },
            undefined,
            undefined,
            context,
          );
        assert.match((ranged.content[0] as { text: string }).text, /^---\nname: doc\n/, name);
      }),
    );
  }

  it(
    "keeps image reads ahead of frontmatter stripping even when SKILL.md is an image",
    withFixture(async ({ tools, context, directory }) => {
      const path = join(directory, "SKILL.md");
      const image = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
        "base64",
      );
      writeFileSync(path, image);
      const result = await tools
        .get("read")!
        .execute("image-skill-strip", { path, stripFrontmatter: true }, undefined, undefined, {
          ...context,
          model: { input: ["text", "image"] },
        } as ExtensionToolContext);
      assert.deepEqual(result.content, [
        { type: "image", data: image.toString("base64"), mimeType: "image/png" },
      ]);
    }),
  );

  it.serial(
    "refuses tools before preparation and updates permissions after non-warm startup",
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "guardrails-pending-"));
      const rtkDisabled = process.env.RTK_DISABLED;
      const startupMode = process.env.PI_TMUX_STARTUP_MODE;
      delete process.env.RTK_DISABLED;
      delete process.env.PI_TMUX_STARTUP_MODE;
      const started = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const mocks: FixtureMocks = {
        async prepare(...args) {
          started.resolve();
          await resume.promise;
          return originalPrepare(...args);
        },
      };
      try {
        let rtkCalls = 0;
        const config = join(directory, "guardrails.yaml");
        const { api, tools, emit } = createToolRegistry();
        const context = {
          mode: "tui",
          sessionManager: { getSessionId: () => "fixture" },
          executeTool() {
            rtkCalls++;
            throw new Error("Unexpected RTK call");
          },
          ui: {
            setWidget(_key: string, factory?: (tui: unknown) => unknown) {
              factory?.({
                renderNow() {
                  writeFileSync(config, `write:\n  - allow: ${JSON.stringify(directory)}\n`);
                },
              });
            },
          },
        } as unknown as ExtensionToolContext;
        toolsExtension(api, config);

        async function assertPendingToolsRefuse(): Promise<void> {
          for (const toolName of [...guardedToolNames, "ask_permission"]) {
            const input = toolName === "bash" ? { command: "echo hello" } : {};
            await assert.rejects(
              tools.get(toolName)!.execute("pending", input, undefined, undefined, context),
              /Guardrails is still initializing/,
            );
          }
          assert.equal(rtkCalls, 0);
        }

        await assertPendingToolsRefuse();
        const sessionStart = fixtureMocks.run(mocks, emit, "session_start", context);
        try {
          await started.promise;
          await assertPendingToolsRefuse();
        } finally {
          resume.resolve();
          await sessionStart;
        }
        assert.ok(
          tools
            .get("ask_permission")!
            .promptGuidelines?.some((line) => line.includes(JSON.stringify(directory))),
        );
        await emit("session_shutdown", context);
      } finally {
        if (rtkDisabled === undefined) delete process.env.RTK_DISABLED;
        else process.env.RTK_DISABLED = rtkDisabled;
        if (startupMode === undefined) delete process.env.PI_TMUX_STARTUP_MODE;
        else process.env.PI_TMUX_STARTUP_MODE = startupMode;
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("does not pass input through a Guardrails generation stopped during preparation", async () => {
    const { api, emit, handlers } = createToolRegistry();
    const started = Promise.withResolvers<void>();
    const mocks: FixtureMocks = {
      async prepare(_cwd, _config, options) {
        const signal = options!.signal!;
        const stopped = new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        started.resolve();
        await stopped;
        signal.throwIfAborted();
        throw new Error("The fixture must stop during preparation");
      },
    };
    const context = { mode: "tui" } as ExtensionToolContext;
    toolsExtension(api, "not-read-by-fixture");
    const [handleInput] = handlers.get("input")!;
    const input = fixtureMocks.run(
      mocks,
      handleInput!,
      { type: "input", text: "Local fixture message" },
      context,
    );
    await started.promise;
    await emit("session_shutdown", context);
    assert.deepEqual(await input, { action: "handled" });
  });

  it("keeps every overridden tool unavailable when configuration initialization fails", async () => {
    const directory = mkdtempSync(join(tmpdir(), "guardrails-invalid-"));
    try {
      const config = join(directory, "invalid.yaml");
      writeFileSync(config, "read: invalid\n");
      const { api, tools, emit } = createToolRegistry();
      const notifications: string[] = [];
      const context = {
        mode: "print",
        sessionManager: { getSessionId: () => "fixture" },
        ui: {
          notify(message: string) {
            notifications.push(message);
          },
        },
      } as unknown as ExtensionToolContext;
      toolsExtension(api, config);
      await emit("session_start", context);
      assert.equal(notifications.length, 1);
      assert.match(notifications[0]!, /guardrails.yaml.*schema violation/);
      for (const toolName of [...guardedToolNames, "ask_permission"]) {
        await assert.rejects(
          tools.get(toolName)!.execute("invalid", {}, undefined, undefined, context),
          { message: notifications[0] },
        );
      }
      assert.equal(tools.get("ask_permission")?.exposure, "hidden");
      await emit("session_shutdown", context);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it(
    "does not adopt model executor fields for SKILL.md",
    withFixture(async ({ tools, context, directory }) => {
      const path = join(directory, "SKILL.md");
      const body = "first\nlast";
      writeFileSync(path, body);
      const result = await tools.get("read")!.execute(
        "injection",
        {
          path,
          offset: 2,
          limit: 1,
          executor: { entrypoint: "/missing.ts" },
          entrypoint: "/missing.ts",
          readMode: "standard",
        },
        undefined,
        undefined,
        context,
      );
      assert.deepEqual(result.content, [{ type: "text", text: body }]);
      assert.equal(result.structuredContent, body);
    }),
  );

  it("keeps Guardrails independent of Tools workers and read policy", () => {
    const directory = new URL("../guardrails/", import.meta.url);
    const implementations = readdirSync(directory).filter(
      (name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
    );
    for (const name of implementations) {
      const source = readFileSync(new URL(name, directory), "utf8");
      assert.doesNotMatch(
        source,
        /readMode|SKILL\.md|full-read|wasmagic|imageMimeType|supportsImages|vision agent|from ["']\.\.\/tools\//,
        name,
      );
    }
  });

  it("uses the direct Guardrails API without a background boundary", () => {
    const source = readFileSync(new URL("./extension.ts", import.meta.url), "utf8");
    assert.match(source, /from "\.\.\/guardrails\/api\.ts"/);
    assert.doesNotMatch(source, /guardrails\/(?:guardrail|execute|sandbox|config)\./);
    assert.doesNotMatch(source, /background-bash|registerBackgroundBash/);
    assert.doesNotMatch(source, /guardrails:execute|shared\/execution-events/);
  });
});

describe("registered Bash RTK authorization", () => {
  it(
    "rewrites directly without shell evaluation and authorizes only the rewritten command",
    withFixture(async ({ tools, context, directory }) => {
      const marker = join(directory, "must-not-exist");
      const command = `git log --format='日本語'; $(touch ${quote([marker])})\nprintf '$HOME'`;
      const rewritten = "printf rewritten";
      const input = { command, timeout: 10 };
      const stubScript = join(directory, "rtk-rewrite.mjs");
      writeFileSync(
        stubScript,
        [
          `const expected = ${JSON.stringify(command)};`,
          `const rewritten = ${JSON.stringify(rewritten)};`,
          "const args = process.argv.slice(2);",
          'if (args.length !== 2 || args[0] !== "rewrite" || args[1] !== expected) process.exit(2);',
          'process.stdout.write(rewritten + "\\n");',
          'process.stderr.write("diagnostic");',
          "process.exit(3);",
        ].join("\n"),
      );
      const rtkStub = stubRtkSpawn((args, options, spawnOriginal) =>
        spawnOriginal(process.execPath, [stubScript, ...args], options),
      );
      const originalRun = WorkerPool.prototype.runTool;
      const originalAuthorize = Guardrail.prototype.authorizeCommand;
      const authorized: string[] = [];
      const executed: string[] = [];
      Guardrail.prototype.authorizeCommand = async function (command, context) {
        authorized.push(command);
        return originalAuthorize.call(this, command, context);
      };
      WorkerPool.prototype.runTool = async function (name, params, options) {
        executed.push((params as { command: string }).command);
        return originalRun.call(this, name, params, options);
      };
      try {
        const result = await tools
          .get("bash")!
          .execute("rtk", input, undefined, undefined, context);
        assert.equal(rtkStub.calls.length, 1);
        assert.deepEqual(rtkStub.calls[0]!.args, ["rewrite", command]);
        assert.equal(rtkStub.calls[0]!.options.shell, false);
        assert.equal(rtkStub.calls[0]!.options.windowsHide, true);
        assert.deepEqual(rtkStub.calls[0]!.options.stdio, ["ignore", "pipe", "ignore"]);
        assert.deepEqual(authorized, [rewritten]);
        assert.deepEqual(executed, [rewritten]);
        assert.deepEqual(result.content, [{ type: "text", text: "rewritten" }]);
        assert.deepEqual(input, { command, timeout: 10 });
        assert.equal(existsSync(marker), false);
      } finally {
        rtkStub.restore();
        WorkerPool.prototype.runTool = originalRun;
        Guardrail.prototype.authorizeCommand = originalAuthorize;
      }
    }, "direct"),
  );

  it(
    "bypasses command authorization for rewriting and authorizes the original command when rewriting declines",
    withFixture(async ({ tools, context }) => {
      const rtkStub = stubRtkSpawn(() => {
        const child = createFakeRtkChild();
        queueMicrotask(() => child.emit("close", 1, null));
        return child;
      });
      const originalRun = WorkerPool.prototype.runTool;
      const originalAuthorize = Guardrail.prototype.authorizeCommand;
      const authorized: string[] = [];
      const executed: string[] = [];
      Guardrail.prototype.authorizeCommand = async function (command, context) {
        authorized.push(command);
        if (command.startsWith("rtk ")) throw new Error("Access denied: rewrite");
        return originalAuthorize.call(this, command, context);
      };
      WorkerPool.prototype.runTool = async (_name, params) => {
        executed.push((params as { command: string }).command);
        return { content: [{ type: "text", text: "original" }], details: {} };
      };
      try {
        const result = await tools
          .get("bash")!
          .execute(
            "rewrite-declined",
            { command: "printf original" },
            undefined,
            undefined,
            context,
          );
        assert.equal(rtkStub.calls.length, 1);
        assert.deepEqual(rtkStub.calls[0]!.args, ["rewrite", "printf original"]);
        assert.deepEqual(authorized, ["printf original"]);
        assert.deepEqual(executed, ["printf original"]);
        assert.deepEqual(result.content, [{ type: "text", text: "original" }]);
      } finally {
        rtkStub.restore();
        WorkerPool.prototype.runTool = originalRun;
        Guardrail.prototype.authorizeCommand = originalAuthorize;
      }
    }, "direct"),
  );

  it(
    "does not fall back to the original command when main authorization rejects the rewrite",
    withFixture(async ({ tools, context }) => {
      const rtkStub = stubRtkSpawn(() => {
        const child = createFakeRtkChild();
        queueMicrotask(() => {
          child.stdout.end("printf rewritten\n");
          child.emit("close", 0, null);
        });
        return child;
      });
      const originalRun = WorkerPool.prototype.runTool;
      const originalAuthorize = Guardrail.prototype.authorizeCommand;
      const authorized: string[] = [];
      const executed: string[] = [];
      Guardrail.prototype.authorizeCommand = async function (command, context) {
        authorized.push(command);
        if (command === "printf rewritten") throw new Error("Access denied: rewritten main");
        return originalAuthorize.call(this, command, context);
      };
      WorkerPool.prototype.runTool = async (_name, params) => {
        executed.push((params as { command: string }).command);
        return { content: [{ type: "text", text: "unexpected" }], details: {} };
      };
      try {
        await assert.rejects(
          tools
            .get("bash")!
            .execute("main-denied", { command: "printf original" }, undefined, undefined, context),
          /Access denied: rewritten main/,
        );
        assert.equal(rtkStub.calls.length, 1);
        assert.deepEqual(authorized, ["printf rewritten"]);
        assert.deepEqual(executed, []);
      } finally {
        rtkStub.restore();
        WorkerPool.prototype.runTool = originalRun;
        Guardrail.prototype.authorizeCommand = originalAuthorize;
      }
    }, "direct"),
  );

  it(
    "discards partial rewrite stdout on the real two-second timeout",
    withFixture(async ({ tools, context, directory }) => {
      const slowStub = join(directory, "rtk-slow.mjs");
      writeFileSync(
        slowStub,
        'process.stdout.write("printf partial"); setTimeout(() => {}, 10000);\n',
      );
      const rtkStub = stubRtkSpawn((args, options, spawnOriginal) =>
        spawnOriginal(process.execPath, [slowStub, ...args], options),
      );
      const originalRun = WorkerPool.prototype.runTool;
      const executed: Record<string, unknown>[] = [];
      WorkerPool.prototype.runTool = async function (name, params, options) {
        executed.push(params as Record<string, unknown>);
        return originalRun.call(this, name, params, options);
      };
      try {
        const result = await tools
          .get("bash")!
          .execute("timeout", { command: "printf original" }, undefined, undefined, context);
        assert.deepEqual(result.content, [{ type: "text", text: "original" }]);
        assert.equal(rtkStub.calls.length, 1);
        assert.equal(executed.length, 1);
        assert.equal(executed[0]!.command, "printf original");
      } finally {
        rtkStub.restore();
        WorkerPool.prototype.runTool = originalRun;
      }
    }, "direct"),
  );

  it(
    "does not execute either main command after cancellation during rewriting",
    withFixture(async ({ tools, context }) => {
      const originalRun = WorkerPool.prototype.runTool;
      const originalAuthorize = Guardrail.prototype.authorizeCommand;
      const authorized: string[] = [];
      const executed: string[] = [];
      const controller = new AbortController();
      const cancellationReason = new Error("cancelled rewrite");
      let rtkChild: FakeRtkChild | undefined;
      const rtkStub = stubRtkSpawn(() => {
        const child = createFakeRtkChild();
        rtkChild = child;
        queueMicrotask(() => {
          child.stdout.write("printf rewritten\n");
          controller.abort(cancellationReason);
          child.emit("close", 0, null);
        });
        return child;
      });
      Guardrail.prototype.authorizeCommand = async function (command, context) {
        authorized.push(command);
        return originalAuthorize.call(this, command, context);
      };
      WorkerPool.prototype.runTool = async (_name, params) => {
        executed.push((params as { command: string }).command);
        return { content: [{ type: "text", text: "unexpected" }], details: {} };
      };
      try {
        await assert.rejects(
          tools
            .get("bash")!
            .execute(
              "cancel-rewrite",
              { command: "printf original" },
              controller.signal,
              undefined,
              context,
            ),
          (error) => error === cancellationReason,
        );
        assert.equal(rtkStub.calls.length, 1);
        assert.equal(rtkChild?.killed, true);
        assert.deepEqual(authorized, []);
        assert.deepEqual(executed, []);
      } finally {
        rtkStub.restore();
        WorkerPool.prototype.runTool = originalRun;
        Guardrail.prototype.authorizeCommand = originalAuthorize;
      }
    }, "direct"),
  );
});

const guardedToolNames = ["read", "write", "edit", "grep", "find", "ls", "bash"];

function createToolRegistry() {
  const tools = new Map<string, ToolDefinition>();
  const registered: string[] = [];
  const handlers = new Map<string, ((event: unknown, context: unknown) => unknown)[]>();
  const api = {
    events: createEventBus(),
    getThinkingLevel() {
      return "off";
    },
    registerTool(tool: ToolDefinition) {
      registered.push(tool.name);
      tools.set(tool.name, tool);
    },
    on(event: string, handler: (event: unknown, context: unknown) => unknown) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
  } as unknown as ExtensionAPI;
  return {
    api,
    tools,
    registered,
    handlers,
    async emit(type: "session_start" | "session_shutdown", context: ExtensionToolContext) {
      for (const handler of handlers.get(type) ?? [])
        await handler({ type, reason: "startup" }, context);
    },
  };
}

function withFixture(
  test: (fixture: Fixture) => Promise<void>,
  rtkMode: "stub" | "registered" | "direct" = "stub",
): () => Promise<void> {
  return async () => {
    const directory = mkdtempSync(join(tmpdir(), "guardrails-direct-"));
    try {
      const config = join(directory, "config.yaml");
      writeFileSync(
        config,
        `read:\n  - allow: "*"\n  - deny: ${JSON.stringify(join(directory, "denied"))}\ncredentials:\n  - ${JSON.stringify(join(directory, "credential"))}\ncommands:\n  - .*:\n      - allow: []\n`,
      );
      const { api, tools, registered, emit } = createToolRegistry();
      const context = {
        mode: "print",
        hasUI: false,
        sessionManager: { getSessionId: () => "fixture" },
        async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }) {
          assert.equal(name, "bash");
          const toolCall = {
            type: "toolCall" as const,
            id: "fixture-bash",
            name,
            arguments: args,
          };
          if (
            rtkMode === "stub" &&
            (args as { command: string }).command.startsWith("rtk rewrite ")
          )
            return {
              toolCall,
              result: {
                content: [],
                details: {},
                structuredContent: { output: "", exit_code: 1, truncated: false },
                isError: true,
              },
              isError: true,
            };
          try {
            const result = await tools
              .get("bash")!
              .execute(
                toolCall.id,
                args as never,
                options?.signal,
                undefined,
                context as ExtensionToolContext,
              );
            return { toolCall, result, isError: result.isError === true };
          } catch (error) {
            return {
              toolCall,
              result: {
                content: [{ type: "text" as const, text: String(error) }],
                details: {},
                isError: true,
              },
              isError: true,
            };
          }
        },
      } as ExtensionToolContext;
      toolsExtension(api, config);
      await emit("session_start", context);
      try {
        const mocks: FixtureMocks = {};
        await fixtureMocks.run(mocks, test, { tools, registered, directory, context, mocks });
      } finally {
        await emit("session_shutdown", context);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

type RtkSpawnCall = {
  args: readonly string[];
  options: SpawnOptions;
};

type FakeRtkChild = ChildProcess & {
  stdout: PassThrough;
};

function stubRtkSpawn(
  handleRtk: (
    args: readonly string[],
    options: SpawnOptions,
    spawnOriginal: typeof childProcess.spawn,
  ) => ChildProcess,
): { calls: RtkSpawnCall[]; restore(): void } {
  const calls: RtkSpawnCall[] = [];
  const originalSpawn = childProcess.spawn;
  let windowsPathKey: string | undefined;
  let previousWindowsPath: string | undefined;
  let temporaryRtkDirectory: string | undefined;
  if (process.platform === "win32") {
    windowsPathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
    previousWindowsPath = process.env[windowsPathKey];
    temporaryRtkDirectory = mkdtempSync(join(tmpdir(), "rtk-extension-test-"));
    writeFileSync(join(temporaryRtkDirectory, "rtk.exe"), "");
    process.env[windowsPathKey] = `${temporaryRtkDirectory};${previousWindowsPath ?? ""}`;
  }
  const spawnSpy = spyOn(childProcess, "spawn").mockImplementation(((
    file: string,
    ...rest: unknown[]
  ) => {
    if (file === "rtk" || file.toLowerCase() === "rtk.exe" || /[\\/]rtk\.exe$/i.test(file)) {
      const args = (rest[0] as readonly string[]) ?? [];
      const options = (rest[1] as SpawnOptions) ?? {};
      calls.push({ args, options });
      return handleRtk(args, options, originalSpawn);
    }
    return (originalSpawn as (...callArgs: unknown[]) => ChildProcess)(file, ...rest);
  }) as typeof childProcess.spawn);
  return {
    calls,
    restore() {
      spawnSpy.mockRestore();
      if (windowsPathKey !== undefined) {
        if (previousWindowsPath === undefined) delete process.env[windowsPathKey];
        else process.env[windowsPathKey] = previousWindowsPath;
      }
      if (temporaryRtkDirectory !== undefined)
        rmSync(temporaryRtkDirectory, { recursive: true, force: true });
    },
  };
}

function createFakeRtkChild(): FakeRtkChild {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const child = Object.assign(emitter, {
    stdout,
    stderr: null,
    stdin: null,
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill() {
      child.killed = true;
      return true;
    },
  });
  return child as unknown as FakeRtkChild;
}

type Fixture = {
  mocks: FixtureMocks;
  tools: Map<string, ToolDefinition>;
  registered: string[];
  directory: string;
  context: ExtensionToolContext;
};
