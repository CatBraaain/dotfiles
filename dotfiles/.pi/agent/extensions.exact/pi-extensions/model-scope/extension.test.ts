import assert from "node:assert/strict";
import { describe, it, spyOn } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import modelScopeExtension, {
  selectModelPatterns,
  type ModelScopeOptions,
  type SettingsFileSystem,
} from "./extension";

type SessionStartHandler = (
  event: { reason: string },
  ctx: Pick<ExtensionContext, "hasUI" | "modelRegistry">,
) => Promise<void>;

interface Harness {
  readonly sessionStart: SessionStartHandler;
  readonly agentDir: string;
  readonly settingsPath: string;
  readonly pool: readonly Model<Api>[];
}

async function createHarness(
  settingsJson: string | undefined,
  pool: readonly Model<Api>[] = [],
  fs?: SettingsFileSystem,
): Promise<Harness & { cleanup(): Promise<void> }> {
  const agentDir = await mkdtemp(join(tmpdir(), "model-scope-"));
  const settingsPath = join(agentDir, "settings.json");
  if (settingsJson !== undefined) await writeFile(settingsPath, settingsJson);

  let sessionStart: SessionStartHandler | undefined;
  const options: ModelScopeOptions = { getAgentDir: () => agentDir, fs };
  modelScopeExtension(
    {
      on: (name: string, handler: SessionStartHandler) => {
        if (name === "session_start") sessionStart = handler;
      },
    } as never,
    options,
  );
  assert.ok(sessionStart);
  return {
    sessionStart,
    agentDir,
    settingsPath,
    pool,
    cleanup: () => rm(agentDir, { recursive: true, force: true }),
  };
}

function ctx(
  hasUI: boolean,
  pool: readonly Model<Api>[],
): Pick<ExtensionContext, "hasUI" | "modelRegistry"> {
  return { hasUI, modelRegistry: { getAvailable: () => pool } as never };
}

async function withSilencedStderr(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((message: string) => {
    lines.push(message);
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return lines;
}

function model(provider: string, id: string): Model<Api> {
  return { provider, id } as Model<Api>;
}

const CURRENT_POOL: readonly Model<Api>[] = [
  model("zai", "glm-5.3"),
  model("zai", "glm-5.4"),
  model("zai", "glm-5.3-flash"),
  model("openai-codex", "gpt-5.6-luna"),
  model("openai-codex", "gpt-6-luna"),
  model("openai-codex", "gpt-6.1-terra"),
  model("openai-codex", "gpt-6.2-sol"),
  model("openai-codex", "gpt-6-sol"),
  model("openai-codex", "gpt-6.2-astra"),
  model("commandcode", "gpt-6-luna"),
  model("commandcode", "gpt-6-luna-turbo"),
  model("commandcode", "gpt-6-sol-highspeed"),
  model("commandcode", "xiaomi/mimo-v2.6-pro"),
  model("openrouter", "z-ai/glm-5.3"),
  model("openrouter", "openai/gpt-6.2-sol"),
  model("openai", "gpt-6.2-astra"),
];

describe("selectModelPatterns", () => {
  it("picks the latest version per family and provider", () => {
    const expected = [
      "zai/glm-5.4",
      "zai/glm-5.3-flash",
      "openai-codex/gpt-6-luna",
      "openai-codex/gpt-6.1-terra",
      "openai-codex/gpt-6.2-sol",
      "openai-codex/gpt-6.2-astra",
    ];

    assert.deepEqual(selectModelPatterns(CURRENT_POOL), expected);
  });

  it("excludes models of providers other than zai and openai-codex", () => {
    const pool = [
      model("commandcode", "gpt-6-luna"),
      model("openrouter", "z-ai/glm-5.4"),
      model("openrouter", "openai/gpt-6.2-sol"),
      model("openai", "gpt-6.2-astra"),
      model("zai", "glm-5.4"),
    ];

    assert.deepEqual(selectModelPatterns(pool), ["zai/glm-5.4"]);
  });

  it("returns empty when only providers other than zai and openai-codex offer family models", () => {
    const pool = [
      model("commandcode", "gpt-6-luna"),
      model("openrouter", "z-ai/glm-5.4"),
      model("openai", "gpt-6.2-astra"),
    ];

    assert.deepEqual(selectModelPatterns(pool), []);
  });

  it("compares minor versions as numbers (5.10 > 5.9)", () => {
    const pool = [model("zai", "glm-5.9"), model("zai", "glm-5.10")];

    assert.deepEqual(selectModelPatterns(pool), ["zai/glm-5.10"]);
  });

  it("keeps one model per provider when several providers share a family", () => {
    const pool = [model("openai-codex", "glm-5.3"), model("zai", "glm-5.4")];

    assert.deepEqual(selectModelPatterns(pool), ["openai-codex/glm-5.3", "zai/glm-5.4"]);
  });

  it("orders families by definition and providers by name", () => {
    const pool = [
      model("zai", "glm-5.4"),
      model("openai-codex", "gpt-6.2-sol"),
      model("zai", "glm-5.4-flash"),
      model("openai-codex", "gpt-6.2-astra"),
    ];

    assert.deepEqual(selectModelPatterns(pool), [
      "zai/glm-5.4",
      "zai/glm-5.4-flash",
      "openai-codex/gpt-6.2-sol",
      "openai-codex/gpt-6.2-astra",
    ]);
  });

  it("excludes turbo, highspeed and other variants", () => {
    const pool = [
      model("openai-codex", "gpt-6-luna-turbo"),
      model("openai-codex", "gpt-6-sol-highspeed"),
      model("zai", "glm-5.4-flash-turbo"),
    ];

    assert.deepEqual(selectModelPatterns(pool), []);
  });

  it("returns empty for an empty pool", () => {
    assert.deepEqual(selectModelPatterns([]), []);
  });
});

describe("enabledModels sync", () => {
  it("replaces enabledModels in place and keeps the other keys and their order", async () => {
    const expected = selectModelPatterns(CURRENT_POOL);
    const harness = await createHarness(
      JSON.stringify(
        {
          theme: "purple-dark",
          enabledModels: ["zai/**"],
          defaultModel: "gpt-5.6-luna",
          packages: [],
        },
        null,
        2,
      ),
      CURRENT_POOL,
    );
    try {
      await harness.sessionStart({ reason: "startup" }, ctx(true, harness.pool));
      const written = await readFile(harness.settingsPath, "utf8");

      const parsed = JSON.parse(written);
      assert.deepEqual(Object.keys(parsed), ["theme", "enabledModels", "defaultModel", "packages"]);
      assert.deepEqual(parsed.enabledModels, expected);
      assert.equal(written, `${JSON.stringify(parsed, null, 2)}\n`);
    } finally {
      await harness.cleanup();
    }
  });

  it("does not write when enabledModels already matches", async () => {
    const expected = selectModelPatterns(CURRENT_POOL);
    const original = `${JSON.stringify({ enabledModels: expected, theme: "x" }, null, 2)}\n`;
    const harness = await createHarness(original, CURRENT_POOL);
    try {
      const before = await readFile(harness.settingsPath, "utf8");
      await harness.sessionStart({ reason: "startup" }, ctx(true, harness.pool));
      const after = await readFile(harness.settingsPath, "utf8");

      assert.equal(after, before);
    } finally {
      await harness.cleanup();
    }
  });

  it("does not touch the file when the pool is empty", async () => {
    const original = '{\n  "enabledModels": ["zai/**"]\n}\n';
    const harness = await createHarness(original, []);
    try {
      await harness.sessionStart({ reason: "startup" }, ctx(true, []));
      const after = await readFile(harness.settingsPath, "utf8");

      assert.equal(after, original);
    } finally {
      await harness.cleanup();
    }
  });

  it("does not touch the file when no targeted provider offers a family model", async () => {
    const original = '{\n  "enabledModels": ["zai/**"]\n}\n';
    const pool = [model("commandcode", "gpt-6-luna"), model("openrouter", "z-ai/glm-5.4")];
    const harness = await createHarness(original, pool);
    try {
      await harness.sessionStart({ reason: "startup" }, ctx(true, pool));
      const after = await readFile(harness.settingsPath, "utf8");

      assert.equal(after, original);
    } finally {
      await harness.cleanup();
    }
  });

  it("does not write and reports when settings.json is not valid JSON", async () => {
    const original = "{ not json";
    const harness = await createHarness(original, CURRENT_POOL);
    try {
      const stderr = await withSilencedStderr(() =>
        harness.sessionStart({ reason: "startup" }, ctx(true, harness.pool)),
      );
      const after = await readFile(harness.settingsPath, "utf8");

      assert.equal(after, original);
      assert.equal(stderr.length, 1);
      assert.ok(stderr[0]?.startsWith("[model-scope] "), stderr[0]);
    } finally {
      await harness.cleanup();
    }
  });

  it("does not write and reports when enabledModels is not a string array", async () => {
    const original = '{"enabledModels": "**"}';
    const harness = await createHarness(original, CURRENT_POOL);
    try {
      const stderr = await withSilencedStderr(() =>
        harness.sessionStart({ reason: "startup" }, ctx(true, harness.pool)),
      );
      const after = await readFile(harness.settingsPath, "utf8");

      assert.equal(after, original);
      assert.equal(stderr.length, 1);
      assert.ok(stderr[0]?.startsWith("[model-scope] "), stderr[0]);
    } finally {
      await harness.cleanup();
    }
  });

  it("does not write and reports when the root is not a JSON object", async () => {
    const original = "[]";
    const harness = await createHarness(original, CURRENT_POOL);
    try {
      const stderr = await withSilencedStderr(() =>
        harness.sessionStart({ reason: "startup" }, ctx(true, harness.pool)),
      );
      const after = await readFile(harness.settingsPath, "utf8");

      assert.equal(after, original);
      assert.equal(stderr.length, 1);
      assert.ok(stderr[0]?.startsWith("[model-scope] "), stderr[0]);
    } finally {
      await harness.cleanup();
    }
  });

  it("does not write when the UI is unavailable", async () => {
    const original = '{"enabledModels": ["zai/**"]}';
    const harness = await createHarness(original, CURRENT_POOL);
    try {
      await harness.sessionStart({ reason: "startup" }, ctx(false, harness.pool));

      assert.equal(await readFile(harness.settingsPath, "utf8"), original);
    } finally {
      await harness.cleanup();
    }
  });

  it("adds enabledModels when the key is missing", async () => {
    const harness = await createHarness('{"theme":"x"}', CURRENT_POOL);
    try {
      await harness.sessionStart({ reason: "startup" }, ctx(true, harness.pool));
      const parsed = JSON.parse(await readFile(harness.settingsPath, "utf8"));

      assert.deepEqual(parsed, { theme: "x", enabledModels: selectModelPatterns(CURRENT_POOL) });
    } finally {
      await harness.cleanup();
    }
  });

  it("leaves no temporary file behind after writing", async () => {
    const harness = await createHarness("{}", CURRENT_POOL);
    try {
      await harness.sessionStart({ reason: "startup" }, ctx(true, harness.pool));

      assert.deepEqual(await readdir(join(harness.settingsPath, "..")), ["settings.json"]);
    } finally {
      await harness.cleanup();
    }
  });

  it("does not throw, reports once, and leaves no temporary file when rename fails", async () => {
    const original = '{"enabledModels": ["zai/**"]}';
    const harness = await createHarness(original, CURRENT_POOL, {
      readFile: (path, encoding) => readFile(path, encoding),
      writeFile: (path, content) => writeFile(path, content, "utf8"),
      rename: () => Promise.reject(new Error("rename blocked")),
      rm: (path, options) => rm(path, options),
    });
    try {
      const stderr = await withSilencedStderr(() =>
        harness.sessionStart({ reason: "startup" }, ctx(true, harness.pool)),
      );

      assert.equal(stderr.length, 1);
      assert.ok(stderr[0]?.includes("rename blocked"), stderr[0]);
      assert.equal(await readFile(harness.settingsPath, "utf8"), original);
      assert.deepEqual(await readdir(harness.agentDir), ["settings.json"]);
    } finally {
      await harness.cleanup();
    }
  });
});

describe("session_start failure isolation", () => {
  it("does not throw when settings.json is missing", async () => {
    const harness = await createHarness(undefined, CURRENT_POOL);
    try {
      const stderr = await withSilencedStderr(() =>
        harness.sessionStart({ reason: "startup" }, ctx(true, harness.pool)),
      );

      assert.ok(stderr.length >= 1);
    } finally {
      await harness.cleanup();
    }
  });

  it("does not throw when getAvailable throws", async () => {
    const harness = await createHarness("{}", CURRENT_POOL);
    try {
      const stderr = await withSilencedStderr(() =>
        harness.sessionStart({ reason: "startup" }, {
          hasUI: true,
          modelRegistry: {
            getAvailable: () => {
              throw new Error("registry boom");
            },
          },
        } as never),
      );

      assert.equal(stderr.length, 1);
      assert.ok(stderr[0]?.includes("registry boom"));
    } finally {
      await harness.cleanup();
    }
  });

  it("runs for every session_start reason", async () => {
    const original = '{"enabledModels": ["zai/**"]}';
    for (const reason of ["startup", "reload", "new", "resume", "fork"]) {
      const harness = await createHarness(original, CURRENT_POOL);
      try {
        await harness.sessionStart({ reason }, ctx(true, harness.pool));
        const parsed = JSON.parse(await readFile(harness.settingsPath, "utf8"));

        assert.deepEqual(parsed.enabledModels, selectModelPatterns(CURRENT_POOL), reason);
      } finally {
        await harness.cleanup();
      }
    }
  });
});
