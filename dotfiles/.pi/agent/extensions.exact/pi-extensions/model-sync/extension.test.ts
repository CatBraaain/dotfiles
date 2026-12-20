import assert from "node:assert/strict";
import { describe, it, jest, spyOn } from "bun:test";
import {
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type Api,
  type Model,
} from "@earendil-works/pi-ai";
import {
  ModelRegistry,
  ModelRuntime,
  createEventBus,
  type ExtensionAPI,
  type ExtensionContext,
  type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectModelPatterns } from "../model-scope/extension.ts";
import {
  CACHE_TTL_MS,
  SYNC_PROVIDERS,
  authHeaders,
  compareModelVersions,
  composeProviderModels,
  composeTemplateModels,
  endpointUrl,
  extractRemoteModels,
  isCacheStale,
  isCachedProviderUsable,
  parseCache,
  parseModelIdPattern,
  type EndpointSyncProvider,
  type ModelDefinition,
  type ModelsDevProvider,
  type TemplateSyncProvider,
} from "./core.ts";
import modelSyncExtension from "./extension.ts";

const openRouter = endpointProvider("openrouter");
const openai = endpointProvider("openai");
const anthropic = endpointProvider("anthropic");
const google = endpointProvider("google");
const openaiCodex = templateProvider("openai-codex");

function endpointProvider(id: string): EndpointSyncProvider {
  const foundProvider = SYNC_PROVIDERS.find(
    (candidate): candidate is EndpointSyncProvider =>
      candidate.kind === "endpoint" && candidate.id === id,
  );
  assert.ok(foundProvider, `Missing test endpoint provider: ${id}`);
  return foundProvider;
}

function templateProvider(id: string): TemplateSyncProvider {
  const foundProvider = SYNC_PROVIDERS.find(
    (candidate): candidate is TemplateSyncProvider =>
      candidate.kind === "template" && candidate.id === id,
  );
  assert.ok(foundProvider, `Missing test template provider: ${id}`);
  return foundProvider;
}

function model(overrides: Partial<ModelDefinition> = {}): ModelDefinition {
  return {
    id: "existing-model",
    name: "Existing model",
    api: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
    contextWindow: 8192,
    maxTokens: 1024,
    compat: { supportsStrictMode: true },
    ...overrides,
  };
}

describe("provider catalog", () => {
  it("contains all 27 providers from the spec including openai-codex", () => {
    assert.equal(SYNC_PROVIDERS.length, 27);
    assert.deepEqual(openaiCodex, {
      kind: "template",
      id: "openai-codex",
      modelsDevId: "openai",
    });
  });

  it("baseUrl のパスを保って endpoint URL を組み立てる", () => {
    assert.equal(
      endpointUrl(openai, "https://api.openai.com/v1"),
      "https://api.openai.com/v1/models",
    );
    assert.equal(
      endpointUrl(google, "https://generativelanguage.googleapis.com/v1beta/"),
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
    );
  });
});

describe("authHeaders", () => {
  it("Bearer Provider は Authorization header を使う", () => {
    assert.equal(authHeaders(openai, "test-key").get("Authorization"), "Bearer test-key");
  });

  it("Anthropic API key は x-api-key と version を使う", () => {
    const headers = authHeaders(anthropic, "sk-ant-api-key");
    assert.equal(headers.get("x-api-key"), "sk-ant-api-key");
    assert.equal(headers.get("anthropic-version"), "2023-06-01");
  });

  it("Anthropic OAuth token は Bearer と OAuth beta を使う", () => {
    const headers = authHeaders(anthropic, "sk-ant-oat-token");
    assert.equal(headers.get("Authorization"), "Bearer sk-ant-oat-token");
    assert.equal(headers.get("anthropic-beta"), "oauth-2025-04-20");
  });

  it("Anthropic API key の途中一致では OAuth header を使わない", () => {
    const headers = authHeaders(anthropic, "sk-ant-api-sk-ant-oat-token");
    assert.equal(headers.get("x-api-key"), "sk-ant-api-sk-ant-oat-token");
    assert.equal(headers.get("Authorization"), null);
  });

  it("Google は x-goog-api-key を使う", () => {
    assert.equal(authHeaders(google, "gemini-key").get("x-goog-api-key"), "gemini-key");
  });
});

describe("extractRemoteModels", () => {
  it("OpenAI 形式から chat model だけを取り出す", () => {
    const extractedModels = extractRemoteModels(openai, {
      data: [{ id: "gpt-5", name: "GPT 5" }, { id: "text-embedding-3-large" }, { id: "whisper-1" }],
    });

    assert.deepEqual(extractedModels, [{ id: "gpt-5", name: "GPT 5" }]);
  });

  it("Anthropic 形式では display_name を表示名に使う", () => {
    const extractedModels = extractRemoteModels(anthropic, {
      data: [{ id: "claude-sonnet", display_name: "Claude Sonnet" }],
    });

    assert.deepEqual(extractedModels, [{ id: "claude-sonnet", name: "Claude Sonnet" }]);
  });

  it("Google は generateContent 対応モデルだけを残し models/ 接頭辞を除く", () => {
    const extractedModels = extractRemoteModels(google, {
      models: [
        {
          name: "models/gemini-3-pro",
          displayName: "Gemini 3 Pro",
          supportedGenerationMethods: ["generateContent"],
        },
        {
          name: "models/text-embedding-004",
          supportedGenerationMethods: ["embedContent"],
        },
      ],
    });

    assert.deepEqual(extractedModels, [{ id: "gemini-3-pro", name: "Gemini 3 Pro" }]);
  });

  it("OpenRouter の context・modalities・pricing・reasoning を取り出す", () => {
    const extractedModels = extractRemoteModels(openRouter, {
      data: [
        {
          id: "anthropic/claude-opus",
          name: "Claude Opus",
          context_length: 1_000_000,
          architecture: { input_modalities: ["text", "image"] },
          top_provider: { max_completion_tokens: 128_000 },
          supported_parameters: ["reasoning", "tools"],
          pricing: {
            prompt: "0.00001",
            completion: "0.00005",
            input_cache_read: "0.000001",
            input_cache_write: "0.0000125",
          },
        },
      ],
    });

    assert.deepEqual(extractedModels, [
      {
        id: "anthropic/claude-opus",
        name: "Claude Opus",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 1_000_000,
        maxTokens: 128_000,
        cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
      },
    ]);
  });

  it("OpenRouter の空 capability は models.dev の肯定値より優先する", () => {
    const remoteModels = extractRemoteModels(openRouter, {
      data: [
        {
          id: "provider-text-only",
          architecture: { input_modalities: [] },
          supported_parameters: [],
        },
      ],
    });
    const composedModels = composeProviderModels({
      provider: openRouter,
      remoteModels,
      existingModels: [model({ id: "provider-text-only" })],
      customModelIds: new Set(),
      modelsDevProvider: {
        models: {
          "provider-text-only": {
            reasoning: true,
            modalities: { input: ["text", "image"] },
          },
        },
      },
      baseUrl: "https://openrouter.ai/api/v1",
    });

    assert.equal(composedModels[0]?.reasoning, false);
    assert.deepEqual(composedModels[0]?.input, ["text"]);
  });
});

describe("composeProviderModels", () => {
  it("Provider endpoint、models.dev、既存定義の順で metadata を選び compat を保持する", () => {
    const existingModel = model();
    const composedModels = composeProviderModels({
      provider: openai,
      remoteModels: [
        {
          id: "existing-model",
          contextWindow: 32_000,
          cost: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0 },
        },
      ],
      existingModels: [existingModel],
      customModelIds: new Set(),
      modelsDevProvider: {
        models: {
          "existing-model": {
            name: "models.dev name",
            reasoning: true,
            modalities: { input: ["text", "image"] },
            limit: { context: 16_000, output: 8_000 },
            cost: { input: 2, output: 3 },
          },
        },
      },
      baseUrl: "https://api.openai.com/v1",
    });

    assert.deepEqual(composedModels, [
      {
        ...existingModel,
        name: "models.dev name",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 32_000,
        maxTokens: 8_000,
        cost: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0 },
      },
    ]);
  });

  it("models.json custom model は definition があっても remote にあっても現在の定義をそのまま使う", () => {
    const customModel = model({
      id: "custom-model",
      name: "Custom",
      contextWindow: 4_096,
      customProperty: "preserved",
    });
    const composedModels = composeProviderModels({
      provider: openai,
      remoteModels: [{ id: "custom-model", name: "Remote", contextWindow: 128_000 }],
      existingModels: [customModel],
      customModelIds: new Set(["custom-model"]),
      customModelDefinitions: new Map([["custom-model", { name: "Changed in models.json" }]]),
      baseUrl: "https://api.openai.com/v1",
    });

    assert.deepEqual(composedModels, [customModel]);
  });

  it("models.json の新規 custom model は remote に無くても設定値を反映する", () => {
    const composedModels = composeProviderModels({
      provider: openai,
      remoteModels: [{ id: "remote-model" }],
      existingModels: [model({ id: "remote-model" })],
      customModelIds: new Set(["local-model"]),
      customModelDefinitions: new Map([
        ["local-model", { name: "Local model", contextWindow: 32_000, reasoning: true }],
      ]),
      baseUrl: "https://api.openai.com/v1",
    });

    assert.deepEqual(
      composedModels.map((entry) => [entry.id, entry.name, entry.contextWindow, entry.reasoning]),
      [
        ["remote-model", "Existing model", 8192, false],
        ["local-model", "Local model", 32_000, true],
      ],
    );
  });

  it("remote に無い models.json custom model は追加し、組み込みモデルは落とす", () => {
    const staticModel = model({ id: "static-model" });
    const customModel = model({ id: "custom-model" });
    const composedModels = composeProviderModels({
      provider: openai,
      remoteModels: [{ id: "remote-model" }],
      existingModels: [staticModel, customModel],
      customModelIds: new Set(["custom-model"]),
      baseUrl: "https://api.openai.com/v1",
    });

    assert.deepEqual(
      composedModels.map((entry) => entry.id),
      ["remote-model", "custom-model"],
    );
    assert.equal(composedModels[0]?.api, "openai-completions");
    assert.equal(composedModels[0]?.contextWindow, 128_000);
  });
});

describe("cache", () => {
  it("有効な cache を復元し、baseUrl 一致時だけ使う", () => {
    const cachedModels = parseCache({
      version: 1,
      providers: {
        openai: {
          baseUrl: "https://api.openai.com/v1",
          fetchedAt: 1_000,
          models: [{ id: "gpt-5" }],
        },
      },
      modelsDev: { fetchedAt: 1_000, providers: {} },
    });

    assert.ok(cachedModels);
    assert.ok(isCachedProviderUsable(cachedModels.providers.openai, "https://api.openai.com/v1"));
    assert.ok(
      !isCachedProviderUsable(cachedModels.providers.openai, "https://proxy.example.com/v1"),
    );
  });

  it("12時間以上経過した cache を stale と判定する", () => {
    const now = 100 * CACHE_TTL_MS;
    assert.ok(!isCacheStale(now - CACHE_TTL_MS + 1, now));
    assert.ok(isCacheStale(now - CACHE_TTL_MS, now));
  });

  it("壊れた cache を無効として扱う", () => {
    assert.equal(parseCache({ version: 2, providers: {} }), undefined);
    assert.equal(parseCache({ version: 1, providers: "invalid" }), undefined);
  });

  it("models がオブジェクトでない models.dev エントリを捨てる", () => {
    const cachedModels = parseCache({
      version: 1,
      providers: {},
      modelsDev: {
        fetchedAt: 1_000,
        providers: {
          openai: { models: null },
          anthropic: {},
          google: { models: { "gemini-test": { id: "gemini-test" } } },
        },
      },
    });

    assert.deepEqual(Object.keys(cachedModels?.modelsDev?.providers ?? {}), ["google"]);
  });
});

describe("parseModelIdPattern and compareModelVersions", () => {
  it("extracts shape and numeric version segments for versioned model IDs", () => {
    const astra62 = parseModelIdPattern("gpt-6.2-astra");
    const astra63 = parseModelIdPattern("gpt-6.3-astra");
    const luna6 = parseModelIdPattern("gpt-6-luna");
    const luna56 = parseModelIdPattern("gpt-5.6-luna");
    const codexMini = parseModelIdPattern("gpt-5.1-codex-mini");
    const bareGpt = parseModelIdPattern("gpt-5.4");
    const patchAstra = parseModelIdPattern("gpt-6.2.1-astra");
    const healthcare = parseModelIdPattern("gpt-6.2-astra-healthcare");

    assert.ok(astra62 && astra63 && luna6 && luna56 && codexMini && bareGpt && patchAstra);
    assert.equal(astra62.shape, astra63.shape);
    assert.deepEqual(astra62.version, [6, 2]);
    assert.deepEqual(astra63.version, [6, 3]);
    assert.equal(luna6.shape, luna56.shape);
    assert.deepEqual(luna6.version, [6]);
    assert.deepEqual(codexMini.version, [5, 1]);
    assert.deepEqual(bareGpt.version, [5, 4]);
    assert.equal(patchAstra.shape, astra62.shape);
    assert.deepEqual(patchAstra.version, [6, 2, 1]);
    assert.ok(healthcare);
    assert.notEqual(healthcare.shape, astra62.shape);
  });

  it("returns undefined for IDs without a numeric version segment after the prefix", () => {
    for (const id of ["gpt-4o", "o3", "o3-pro", "gpt-daybreak-red-latest", "6-astra", "-6-astra"]) {
      assert.equal(parseModelIdPattern(id), undefined, `input: ${id}`);
    }
  });

  it("compares numeric versions with missing trailing components treated as zero", () => {
    assert.ok(compareModelVersions([6, 10], [6, 2]) > 0);
    assert.ok(compareModelVersions([6, 2], [6]) > 0);
    assert.ok(compareModelVersions([6, 2, 1], [6, 2]) > 0);
    assert.equal(compareModelVersions([6, 0], [6]), 0);
  });
});

describe("composeTemplateModels", () => {
  function codexModel(id: string, overrides: Partial<ModelDefinition> = {}): ModelDefinition {
    return {
      id,
      name: id,
      api: "openai-codex-responses",
      provider: "openai-codex",
      baseUrl: "https://chatgpt.com/backend-api",
      reasoning: true,
      input: ["text", "image"],
      cost: {
        input: 8,
        output: 40,
        cacheRead: 0.4,
        cacheWrite: 10,
        tiers: [
          { inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 },
        ],
      },
      contextWindow: 272_000,
      maxTokens: 128_000,
      thinkingLevelMap: { off: null, high: "high", xhigh: "xhigh", max: "max" },
      compat: {
        supportsOpenAIGrammarTools: true,
        supportsAdditionalTools: true,
        supportsToolSearch: true,
        supportsMidConvoSystemMessages: true,
        supportsMidConvoEffort: true,
      },
      inputLimits: {
        images: {
          resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592, jpegQuality: 80 },
        },
      },
      type: "chat",
      ...overrides,
    };
  }

  it("copies the highest-version matching template and replaces only id and name", () => {
    const astra6 = codexModel("gpt-6-astra", {
      name: "GPT-6 Astra",
      contextWindow: 200_000,
      cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
    });
    const astra62 = codexModel("gpt-6.2-astra", { name: "GPT-6.2 Astra" });
    const astra610 = codexModel("gpt-6.10-astra", {
      name: "GPT-6.10 Astra",
      contextWindow: 500_000,
    });
    const existingModels = [astra6, astra610, astra62];
    const modelsDevProvider: ModelsDevProvider = {
      models: {
        "gpt-6.2-astra": { id: "gpt-6.2-astra", name: "Overridden Name", limit: { context: 999 } },
        "gpt-6.11-astra": {
          id: "gpt-6.11-astra",
          name: "GPT-6.11 Astra",
          reasoning: false,
          modalities: { input: ["text"] },
          limit: { context: 1_050_000, output: 16_384 },
          cost: { input: 99, output: 199, cache_read: 9, cache_write: 19 },
        },
      },
    };

    const composed = composeTemplateModels({ existingModels, modelsDevProvider });

    assert.equal(composed.addedModels.length, 1);
    const added = composed.addedModels[0]!;
    assert.equal(added.id, "gpt-6.11-astra");
    assert.equal(added.name, "GPT-6.11 Astra");
    assert.equal(added.contextWindow, 500_000);
    assert.equal(added.maxTokens, astra610.maxTokens);
    assert.equal(added.api, "openai-codex-responses");
    assert.equal(added.baseUrl, "https://chatgpt.com/backend-api");
    assert.equal(added.reasoning, true);
    assert.deepEqual(added.input, ["text", "image"]);
    assert.deepEqual(added.cost, astra610.cost);
    assert.deepEqual(added.compat, astra610.compat);
    assert.deepEqual(added.thinkingLevelMap, astra610.thinkingLevelMap);
    assert.deepEqual(added.inputLimits, astra610.inputLimits);
    assert.deepEqual(composed.models.slice(0, 3), existingModels);
    assert.equal(composed.models[2]?.name, "GPT-6.2 Astra");
  });

  it("prefers the first existing model in catalog order when equal versions tie", () => {
    const first = codexModel("gpt-6-astra", { name: "GPT-6 Astra", contextWindow: 111_000 });
    const second = codexModel("gpt-6.0-astra", { name: "GPT-6.0 Astra", contextWindow: 222_000 });
    const composed = composeTemplateModels({
      existingModels: [first, second],
      modelsDevProvider: {
        models: { "gpt-6.1-astra": { id: "gpt-6.1-astra", name: "GPT-6.1 Astra" } },
      },
    });

    assert.equal(composed.addedModels.length, 1);
    assert.equal(composed.addedModels[0]?.contextWindow, 111_000);
  });

  it("deep-clones nested template objects so mutating the copy never mutates the template", () => {
    const template = codexModel("gpt-6.2-astra", { name: "GPT-6.2 Astra" });
    const composed = composeTemplateModels({
      existingModels: [template],
      modelsDevProvider: {
        models: { "gpt-6.3-astra": { id: "gpt-6.3-astra", name: "GPT-6.3 Astra" } },
      },
    });
    const added = composed.addedModels[0]!;

    added.input.push("image");
    added.cost.input = 999;
    (added.cost.tiers as Array<{ input: number }>)[0]!.input = 999;
    (added.compat as Record<string, unknown>).supportsToolSearch = false;
    (added.thinkingLevelMap as Record<string, unknown>).max = "none";
    (added.inputLimits as { images: { resize: { maxWidth: number } } }).images.resize.maxWidth =
      100;

    assert.equal(template.input.length, 2);
    assert.equal(template.cost.input, 8);
    assert.equal((template.cost.tiers as Array<{ input: number }>)[0]!.input, 16);
    assert.equal((template.compat as Record<string, unknown>).supportsToolSearch, true);
    assert.equal((template.thinkingLevelMap as Record<string, unknown>).max, "max");
    assert.equal(
      (template.inputLimits as { images: { resize: { maxWidth: number } } }).images.resize.maxWidth,
      2000,
    );
  });

  it("falls back to id when models.dev name is missing or blank", () => {
    const template = codexModel("gpt-6.2-astra", { name: "GPT-6.2 Astra" });
    const composed = composeTemplateModels({
      existingModels: [template],
      modelsDevProvider: {
        models: {
          "gpt-6.3-astra": { id: "gpt-6.3-astra" },
          "gpt-6.4-astra": { id: "gpt-6.4-astra", name: "   " },
        },
      },
    });

    assert.deepEqual(
      composed.addedModels.map((entry) => [entry.id, entry.name]),
      [
        ["gpt-6.3-astra", "gpt-6.3-astra"],
        ["gpt-6.4-astra", "gpt-6.4-astra"],
      ],
    );
  });

  it("ignores non-object models map in models.dev provider", () => {
    const template = codexModel("gpt-6.2-astra", { name: "GPT-6.2 Astra" });

    for (const badModels of [null, "invalid", ["gpt-6.3-astra"], 42]) {
      const composed = composeTemplateModels({
        existingModels: [template],
        modelsDevProvider: { models: badModels as unknown as ModelsDevProvider["models"] },
      });
      assert.deepEqual(composed.addedModels, [], `input: ${JSON.stringify(badModels)}`);
    }
  });

  it("skips non-object model entries while keeping valid siblings", () => {
    const template = codexModel("gpt-6.2-astra", { name: "GPT-6.2 Astra" });
    const composed = composeTemplateModels({
      existingModels: [template],
      modelsDevProvider: {
        models: {
          "gpt-6.3-astra": null,
          "gpt-6.4-astra": "not-an-object",
          "gpt-6.5-astra": ["not-an-object"],
          "gpt-6.6-astra": { id: "gpt-6.6-astra", name: "GPT-6.6 Astra" },
        } as unknown as ModelsDevProvider["models"],
      },
    });

    assert.deepEqual(
      composed.addedModels.map((entry) => [entry.id, entry.name]),
      [["gpt-6.6-astra", "GPT-6.6 Astra"]],
    );
  });

  it("excludes unmatched shapes and supports codex and codex-mini shapes when present", () => {
    const existingModels = [
      codexModel("gpt-6.2-astra"),
      codexModel("gpt-5.2-codex"),
      codexModel("gpt-5.1-codex-mini"),
    ];
    const composed = composeTemplateModels({
      existingModels,
      modelsDevProvider: {
        models: {
          "gpt-6.3-astra": { id: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
          "gpt-5.3-codex": { id: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
          "gpt-5.2-codex-mini": { id: "gpt-5.2-codex-mini", name: "GPT-5.2 Codex Mini" },
          "gpt-6.2-astra-healthcare": { id: "gpt-6.2-astra-healthcare", name: "Healthcare" },
          o3: { id: "o3", name: "o3" },
          "gpt-4o": { id: "gpt-4o", name: "GPT-4o" },
          "text-embedding-3-large": { id: "text-embedding-3-large" },
          "gpt-image-2": { id: "gpt-image-2" },
          "gpt-daybreak-red-latest": { id: "gpt-daybreak-red-latest" },
        },
      },
    });

    assert.deepEqual(
      composed.addedModels.map((entry) => entry.id),
      ["gpt-6.3-astra", "gpt-5.3-codex", "gpt-5.2-codex-mini"],
    );
  });
});

const TEMPLATE_COPY_MARKER = Symbol.for("dotfiles.model-sync.template-copy.v1");

interface SyntheticAstraFixture {
  readonly template: Model<Api>;
  readonly firstId: string;
  readonly firstName: string;
  readonly secondId: string;
  readonly secondName: string;
  readonly unmatchedSiblingId: string;
}

function syntheticAstraFixtureFromModels(models: readonly Model<Api>[]): SyntheticAstraFixture {
  const astraShape = parseModelIdPattern("gpt-0-astra")!.shape;
  const codexModels = models.filter((entry) => entry.provider === "openai-codex");
  const existingIds = new Set(codexModels.map((entry) => entry.id));

  let template: Model<Api> | undefined;
  let highestVersion: number[] | undefined;
  for (const entry of codexModels) {
    const pattern = parseModelIdPattern(entry.id);
    if (!pattern || pattern.shape !== astraShape) continue;
    if (!highestVersion || compareModelVersions(pattern.version, highestVersion) > 0) {
      template = entry;
      highestVersion = pattern.version;
    }
  }
  assert.ok(
    template && highestVersion,
    "Expected at least one versioned astra model in openai-codex",
  );

  const nextMajor = Math.max(99, highestVersion[0]! + 10);
  const firstId = `gpt-${nextMajor}.1-astra`;
  const secondId = `gpt-${nextMajor}.2-astra`;
  const unmatchedSiblingId = `gpt-${nextMajor}.1-astra-healthcare`;
  assert.ok(!existingIds.has(firstId), `Synthetic model already exists: ${firstId}`);
  assert.ok(!existingIds.has(secondId), `Synthetic model already exists: ${secondId}`);
  assert.ok(
    !existingIds.has(unmatchedSiblingId),
    `Synthetic model already exists: ${unmatchedSiblingId}`,
  );

  return {
    template,
    firstId,
    firstName: `Synthetic GPT-${nextMajor}.1 Astra`,
    secondId,
    secondName: `Synthetic GPT-${nextMajor}.2 Astra`,
    unmatchedSiblingId,
  };
}

async function probeSyntheticAstraFixture(): Promise<SyntheticAstraFixture> {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStore: new InMemoryModelsStore(),
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  return syntheticAstraFixtureFromModels(new ModelRegistry(runtime).getAll());
}

function isMarkedTemplateCopy(model: Model<Api>): boolean {
  return (model as unknown as Record<symbol, unknown>)[TEMPLATE_COPY_MARKER] === true;
}

interface ExtensionHarness {
  readonly agentDir: string;
  readonly runtime: ModelRuntime;
  readonly registry: ModelRegistry;
  readonly registerCalls: Array<{ providerId: string; config: ProviderConfig }>;
  readonly notifications: Array<{ message: string; level: string }>;
  readonly statusUpdates: Array<string | undefined>;
  setFetch(fetchImpl: typeof fetch): void;
  emitSessionStart(reason: "startup" | "reload" | "new"): Promise<void>;
  runModelSyncCommand(): Promise<void>;
  reloadExtension(): Promise<void>;
  restartSession(): Promise<void>;
  cleanup(): Promise<void>;
}

async function createCodexHarness(options: {
  codexAuthenticated: boolean;
  codexOAuthExpiresAt?: number;
  openaiApiKey?: string;
  cacheContent?: unknown;
  modelsJsonContent?: unknown;
  modelsStoreContent?: unknown;
  onRegisterProvider?: (providerId: string, config: ProviderConfig) => void;
  onGetAll?: () => void;
  fetchImpl?: typeof fetch;
}): Promise<ExtensionHarness> {
  const agentDir = await mkdtemp(join(tmpdir(), "model-sync-codex-"));
  if (options.cacheContent !== undefined) {
    await writeFile(
      join(agentDir, "model-sync-cache.json"),
      JSON.stringify(options.cacheContent),
      "utf8",
    );
  }
  if (options.modelsJsonContent !== undefined) {
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify(options.modelsJsonContent),
      "utf8",
    );
  }
  if (options.modelsStoreContent !== undefined) {
    await writeFile(
      join(agentDir, "models-store.json"),
      JSON.stringify(options.modelsStoreContent),
      "utf8",
    );
  }

  const credentials = new InMemoryCredentialStore();
  if (options.codexAuthenticated) {
    await credentials.modify("openai-codex", async () => ({
      type: "oauth",
      access: "test-access-token",
      refresh: "test-refresh-token",
      expires: options.codexOAuthExpiresAt ?? Date.now() + 3_600_000,
    }));
  }
  if (options.openaiApiKey) {
    await credentials.modify("openai", async () => ({
      type: "api_key",
      key: options.openaiApiKey!,
    }));
  }

  const usesDiskModels =
    options.modelsJsonContent !== undefined || options.modelsStoreContent !== undefined;
  async function createRuntime(): Promise<ModelRuntime> {
    return ModelRuntime.create({
      credentials,
      modelsPath: usesDiskModels ? join(agentDir, "models.json") : null,
      ...(usesDiskModels ? {} : { modelsStore: new InMemoryModelsStore() }),
      allowModelNetwork: false,
    });
  }

  let runtime = await createRuntime();
  let registry = new ModelRegistry(runtime);

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  if (options.fetchImpl) globalThis.fetch = options.fetchImpl;

  const registerCalls: Array<{ providerId: string; config: ProviderConfig }> = [];
  const notifications: Array<{ message: string; level: string }> = [];
  const statusUpdates: Array<string | undefined> = [];

  let sessionStartHandler:
    | ((event: { reason: string }, ctx: ExtensionContext) => Promise<void>)
    | undefined;
  let commandHandler: ((args: string, ctx: ExtensionContext) => Promise<void>) | undefined;

  const enabledProviders = new Set<string>(["openai-codex"]);
  if (options.openaiApiKey) enabledProviders.add("openai");

  function isolatedRegistry(realRegistry: ModelRegistry): ModelRegistry {
    return new Proxy(realRegistry, {
      get(target, property, receiver) {
        if (property === "getAll") {
          return () => {
            options.onGetAll?.();
            return target.getAll();
          };
        }
        if (property === "getProviderAuthStatus") {
          return (providerId: string) =>
            enabledProviders.has(providerId)
              ? target.getProviderAuthStatus(providerId)
              : { configured: false };
        }
        if (property === "getProviderAuth") {
          return async (providerId: string) => {
            if (providerId === "openai-codex") {
              throw new Error("openai-codex should not call getProviderAuth");
            }
            return enabledProviders.has(providerId)
              ? target.getProviderAuth(providerId)
              : undefined;
          };
        }
        const member = Reflect.get(target, property, receiver);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
  }

  function createContext(): ExtensionContext {
    return {
      hasUI: true,
      modelRegistry: isolatedRegistry(registry),
      ui: {
        notify(message: string, level = "info") {
          notifications.push({ message, level });
        },
        setStatus(_key: string, text: string | undefined) {
          statusUpdates.push(text);
        },
      },
    } as unknown as ExtensionContext;
  }

  function bindExtension(): void {
    sessionStartHandler = undefined;
    commandHandler = undefined;
    const events = createEventBus();
    const pi = {
      events,
      on(
        name: string,
        handler: (event: { reason: string }, ctx: ExtensionContext) => Promise<void>,
      ) {
        if (name === "session_start") sessionStartHandler = handler;
      },
      registerCommand(
        name: string,
        command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> },
      ) {
        if (name === "model-sync") commandHandler = command.handler;
      },
      registerProvider(providerId: string, config: ProviderConfig) {
        registerCalls.push({ providerId, config });
        options.onRegisterProvider?.(providerId, config);
        registry.registerProvider(providerId, config);
      },
    } as unknown as ExtensionAPI;
    modelSyncExtension(pi);
  }

  bindExtension();

  return {
    agentDir,
    get runtime() {
      return runtime;
    },
    get registry() {
      return registry;
    },
    registerCalls,
    notifications,
    statusUpdates,
    setFetch(fetchImpl) {
      globalThis.fetch = fetchImpl;
    },
    async emitSessionStart(reason) {
      assert.ok(sessionStartHandler);
      await sessionStartHandler({ reason }, createContext());
    },
    async runModelSyncCommand() {
      assert.ok(commandHandler);
      await commandHandler("", createContext());
    },
    async reloadExtension() {
      registry = new ModelRegistry(runtime);
      bindExtension();
      await sessionStartHandler!({ reason: "reload" }, createContext());
    },
    async restartSession() {
      runtime = await createRuntime();
      registry = new ModelRegistry(runtime);
      bindExtension();
    },
    async cleanup() {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      globalThis.fetch = previousFetch;
      await rm(agentDir, { recursive: true, force: true });
    },
  };
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function trackUnhandledRejections(run: () => Promise<void>): Promise<unknown[]> {
  const rejections: unknown[] = [];
  function onUnhandledRejection(reason: unknown): void {
    rejections.push(reason);
  }
  process.on("unhandledRejection", onUnhandledRejection);
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 25));
    return rejections;
  } finally {
    process.off("unhandledRejection", onUnhandledRejection);
  }
}

describe("openai-codex template sync integration", () => {
  it("applies fresh cached models.dev entries on startup and exposes them immediately to model-scope", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    let fetchCount = 0;
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      cacheContent: {
        version: 1,
        providers: {},
        modelsDev: {
          fetchedAt: Date.now(),
          providers: {
            openai: {
              models: {
                [synthetic.firstId]: {
                  id: synthetic.firstId,
                  name: synthetic.firstName,
                  limit: { context: 1_050_000, output: 128_000 },
                },
                [synthetic.unmatchedSiblingId]: {
                  id: synthetic.unmatchedSiblingId,
                  name: "Synthetic Astra Healthcare",
                },
                o3: { id: "o3", name: "o3" },
                "gpt-image-2": { id: "gpt-image-2", name: "gpt-image-2" },
              },
            },
          },
        },
      },
      fetchImpl: (async () => {
        fetchCount++;
        return jsonResponse({});
      }) as unknown as typeof fetch,
    });

    try {
      await harness.emitSessionStart("startup");

      assert.equal(fetchCount, 0);
      const available = harness.registry.getAvailable();
      const added = available.find(
        (entry) => entry.provider === "openai-codex" && entry.id === synthetic.firstId,
      );
      assert.ok(added);
      assert.ok(isMarkedTemplateCopy(added));
      assert.equal(added.name, synthetic.firstName);
      assert.equal(added.contextWindow, synthetic.template.contextWindow);
      assert.equal(added.maxTokens, synthetic.template.maxTokens);
      assert.equal(added.api, synthetic.template.api);
      assert.equal(added.baseUrl, synthetic.template.baseUrl);
      assert.deepEqual(added.cost, synthetic.template.cost);
      assert.deepEqual(added.compat, synthetic.template.compat);
      assert.deepEqual(added.thinkingLevelMap, synthetic.template.thinkingLevelMap);
      assert.deepEqual(added.inputLimits, synthetic.template.inputLimits);
      assert.equal(harness.registry.find("openai-codex", synthetic.unmatchedSiblingId), undefined);
      assert.equal(harness.registry.find("openai-codex", "o3"), undefined);
      assert.equal(harness.registry.find("openai-codex", "gpt-image-2"), undefined);

      const scopedPatterns = selectModelPatterns(available);
      assert.ok(scopedPatterns.includes(`openai-codex/${synthetic.firstId}`));
    } finally {
      await harness.cleanup();
    }
  });

  it("syncs openai-codex via models.dev and updates cache even when no API-key provider is configured", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    const requestedUrls: string[] = [];
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      fetchImpl: (async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        requestedUrls.push(url);
        return jsonResponse({
          openai: {
            models: {
              [synthetic.firstId]: { id: synthetic.firstId, name: synthetic.firstName },
            },
          },
        });
      }) as unknown as typeof fetch,
    });

    try {
      const initialCount = harness.registry
        .getAll()
        .filter((entry) => entry.provider === "openai-codex").length;

      await harness.runModelSyncCommand();

      assert.deepEqual(requestedUrls, ["https://models.dev/api.json"]);
      const added = harness.registry.find("openai-codex", synthetic.firstId);
      assert.ok(added);
      assert.ok(isMarkedTemplateCopy(added));
      assert.equal(harness.notifications.length, 1);
      assert.equal(harness.notifications[0]?.level, "info");
      assert.ok(
        harness.notifications[0]?.message.includes(
          `✓ openai-codex: ${initialCount + 1} models (1 new)`,
        ),
      );

      const savedCache = parseCache(
        JSON.parse(await readFile(join(harness.agentDir, "model-sync-cache.json"), "utf8")),
      );
      assert.ok(savedCache?.modelsDev?.providers.openai?.models?.[synthetic.firstId]);
    } finally {
      await harness.cleanup();
    }
  });

  it("updates renamed copies and adds new models on rerun without duplicating existing copies", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    let modelsDevResponse: Record<string, ModelsDevProvider> = {
      openai: {
        models: {
          [synthetic.firstId]: { id: synthetic.firstId, name: synthetic.firstName },
        },
      },
    };
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      fetchImpl: (async () => jsonResponse(modelsDevResponse)) as unknown as typeof fetch,
    });

    try {
      const initialCount = harness.registry
        .getAll()
        .filter((entry) => entry.provider === "openai-codex").length;

      await harness.runModelSyncCommand();

      const renamedFirstName = `${synthetic.firstName} Renamed`;
      modelsDevResponse = {
        openai: {
          models: {
            [synthetic.firstId]: { id: synthetic.firstId, name: renamedFirstName },
            [synthetic.secondId]: { id: synthetic.secondId, name: synthetic.secondName },
          },
        },
      };
      await harness.runModelSyncCommand();

      const codexModels = harness.registry
        .getAll()
        .filter((entry) => entry.provider === "openai-codex");
      assert.equal(codexModels.length, initialCount + 2);
      assert.equal(
        harness.registry.find("openai-codex", synthetic.firstId)?.name,
        renamedFirstName,
      );
      assert.equal(
        harness.registry.find("openai-codex", synthetic.secondId)?.name,
        synthetic.secondName,
      );
      assert.ok(
        harness.notifications
          .at(-1)
          ?.message.includes(`✓ openai-codex: ${initialCount + 2} models (2 new)`),
      );
    } finally {
      await harness.cleanup();
    }
  });

  it("keeps template copies separate from base models across extension reload", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    let modelsDevResponse: Record<string, ModelsDevProvider> = {
      openai: {
        models: {
          [synthetic.firstId]: { id: synthetic.firstId, name: synthetic.firstName },
        },
      },
    };
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      fetchImpl: (async () => jsonResponse(modelsDevResponse)) as unknown as typeof fetch,
    });

    try {
      const initialCount = harness.registry
        .getAll()
        .filter((entry) => entry.provider === "openai-codex").length;

      await harness.runModelSyncCommand();
      await harness.reloadExtension();

      const afterReload = harness.registry
        .getAll()
        .filter((entry) => entry.provider === "openai-codex");
      assert.equal(afterReload.length, initialCount + 1);
      assert.ok(isMarkedTemplateCopy(harness.registry.find("openai-codex", synthetic.firstId)!));

      const renamedAfterReload = `${synthetic.firstName} After Reload`;
      modelsDevResponse = {
        openai: {
          models: {
            [synthetic.firstId]: { id: synthetic.firstId, name: renamedAfterReload },
          },
        },
      };
      await harness.runModelSyncCommand();

      assert.equal(
        harness.registry.find("openai-codex", synthetic.firstId)?.name,
        renamedAfterReload,
      );
      assert.equal(
        harness.registry.getAll().filter((entry) => entry.provider === "openai-codex").length,
        initialCount + 1,
      );
    } finally {
      await harness.cleanup();
    }
  });

  it("removes previously copied models when models.dev no longer lists them", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    let modelsDevResponse: Record<string, ModelsDevProvider> = {
      openai: {
        models: {
          [synthetic.firstId]: { id: synthetic.firstId, name: synthetic.firstName },
          [synthetic.secondId]: { id: synthetic.secondId, name: synthetic.secondName },
        },
      },
    };
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      fetchImpl: (async () => jsonResponse(modelsDevResponse)) as unknown as typeof fetch,
    });

    try {
      const initialCount = harness.registry
        .getAll()
        .filter((entry) => entry.provider === "openai-codex").length;

      await harness.runModelSyncCommand();
      assert.equal(
        harness.registry.getAll().filter((entry) => entry.provider === "openai-codex").length,
        initialCount + 2,
      );

      modelsDevResponse = { openai: { models: {} } };
      await harness.runModelSyncCommand();

      const restoredModels = harness.registry
        .getAll()
        .filter((entry) => entry.provider === "openai-codex");
      assert.equal(restoredModels.length, initialCount);
      assert.equal(harness.registry.find("openai-codex", synthetic.firstId), undefined);
      assert.equal(harness.registry.find("openai-codex", synthetic.secondId), undefined);
      assert.ok(
        harness.notifications
          .at(-1)
          ?.message.includes(`✓ openai-codex: ${initialCount} models (0 new)`),
      );
    } finally {
      await harness.cleanup();
    }
  });

  it("skips registerProvider when models.dev contains only existing or unmatched models", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      fetchImpl: (async () =>
        jsonResponse({
          openai: {
            models: {
              [synthetic.template.id]: {
                id: synthetic.template.id,
                name: synthetic.template.name,
              },
              o3: { id: "o3", name: "o3" },
            },
          },
        })) as unknown as typeof fetch,
    });

    try {
      await harness.runModelSyncCommand();

      assert.equal(harness.registerCalls.length, 0);
      assert.equal(harness.notifications[0]?.level, "info");
      assert.ok(harness.notifications[0]?.message.includes("(0 new)"));
    } finally {
      await harness.cleanup();
    }
  });

  it("skips cached openai-codex template models on startup when unauthenticated", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    let fetchCount = 0;
    const harness = await createCodexHarness({
      codexAuthenticated: false,
      cacheContent: {
        version: 1,
        providers: {},
        modelsDev: {
          fetchedAt: Date.now(),
          providers: {
            openai: {
              models: { [synthetic.firstId]: { id: synthetic.firstId, name: synthetic.firstName } },
            },
          },
        },
      },
      fetchImpl: (async () => {
        fetchCount++;
        return jsonResponse({});
      }) as unknown as typeof fetch,
    });

    try {
      await harness.emitSessionStart("startup");

      assert.equal(harness.registerCalls.length, 0);
      assert.equal(harness.registry.find("openai-codex", synthetic.firstId), undefined);
      assert.equal(fetchCount, 0);
    } finally {
      await harness.cleanup();
    }
  });

  it("reports openai-codex as no auth on /model-sync without fetching when unauthenticated", async () => {
    let fetchCount = 0;
    const harness = await createCodexHarness({
      codexAuthenticated: false,
      fetchImpl: (async () => {
        fetchCount++;
        return jsonResponse({});
      }) as unknown as typeof fetch,
    });

    try {
      await harness.runModelSyncCommand();

      assert.equal(fetchCount, 0);
      assert.ok(harness.notifications[0]?.message.includes("- openai-codex: no auth"));
    } finally {
      await harness.cleanup();
    }
  });

  it("treats expired openai-codex OAuth credentials as configured without triggering token refresh", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    const requestedUrls: string[] = [];
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      codexOAuthExpiresAt: Date.now() - 60_000,
      fetchImpl: (async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        requestedUrls.push(url);
        return jsonResponse({
          openai: {
            models: {
              [synthetic.firstId]: { id: synthetic.firstId, name: synthetic.firstName },
            },
          },
        });
      }) as unknown as typeof fetch,
    });

    try {
      assert.equal(harness.registry.getProviderAuthStatus("openai-codex").configured, true);

      await harness.runModelSyncCommand();

      assert.deepEqual(requestedUrls, ["https://models.dev/api.json"]);
      assert.equal(
        harness.registry.find("openai-codex", synthetic.firstId)?.name,
        synthetic.firstName,
      );
      assert.equal(harness.notifications[0]?.level, "info");
      assert.match(harness.notifications[0]?.message ?? "", /✓ openai-codex: .* \(1 new\)/);
    } finally {
      await harness.cleanup();
    }
  });

  it("reports openai-codex failure without altering existing models when models.dev fails", async () => {
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      fetchImpl: (async () => {
        throw new Error("network unreachable");
      }) as unknown as typeof fetch,
    });

    try {
      const initialIds = harness.registry
        .getAll()
        .filter((entry) => entry.provider === "openai-codex")
        .map((entry) => entry.id);

      await harness.runModelSyncCommand();

      assert.equal(harness.registerCalls.length, 0);
      assert.deepEqual(
        harness.registry
          .getAll()
          .filter((entry) => entry.provider === "openai-codex")
          .map((entry) => entry.id),
        initialIds,
      );
      assert.equal(harness.notifications[0]?.level, "warning");
      assert.match(harness.notifications[0]?.message ?? "", /✗ openai-codex: /);
    } finally {
      await harness.cleanup();
    }
  });

  for (const { scenario, response, failure } of [
    { scenario: "invalid JSON", response: new Response("{"), failure: "MalformedResponse" },
    { scenario: "an array", response: jsonResponse([]), failure: "invalid models.dev response" },
  ]) {
    it(`skips openai-codex when models.dev returns ${scenario}`, async () => {
      const harness = await createCodexHarness({
        codexAuthenticated: true,
        fetchImpl: (async () => response) as unknown as typeof fetch,
      });

      try {
        await harness.runModelSyncCommand();
        assert.equal(harness.registerCalls.length, 0);
        assert.ok(harness.notifications[0]?.message.includes(`✗ openai-codex: ${failure}`));
      } finally {
        await harness.cleanup();
      }
    });
  }

  it("aborts the models.dev request after 15 seconds and skips openai-codex", async () => {
    let signal: AbortSignal | null | undefined;
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      fetchImpl: (async (_input: unknown, init?: RequestInit) => {
        signal = init?.signal;
        jest.advanceTimersByTime(15_000);
        signal?.throwIfAborted();
        return jsonResponse({ openai: { models: {} } });
      }) as typeof fetch,
    });

    try {
      jest.useFakeTimers();
      await harness.runModelSyncCommand();
      assert.equal(signal?.aborted, true);
      assert.equal(harness.registerCalls.length, 0);
      assert.match(harness.notifications[0]?.message ?? "", /✗ openai-codex: Transport/);
    } finally {
      jest.useRealTimers();
      await harness.cleanup();
    }
  });

  it("preserves cached openai metadata and stale fetchedAt when models.dev HTTP 200 omits openai and reapplies it on next startup", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    const staleFetchedAt = Date.now() - CACHE_TTL_MS - 1_000;
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      cacheContent: {
        version: 1,
        providers: {},
        modelsDev: {
          fetchedAt: staleFetchedAt,
          providers: {
            openai: {
              models: {
                [synthetic.firstId]: { id: synthetic.firstId, name: synthetic.firstName },
              },
            },
          },
        },
      },
      fetchImpl: (async () =>
        jsonResponse({
          anthropic: {
            models: { "claude-test": { id: "claude-test", name: "Claude Test" } },
          },
        })) as unknown as typeof fetch,
    });

    try {
      await harness.runModelSyncCommand();

      assert.equal(harness.registerCalls.length, 0);
      assert.equal(harness.notifications[0]?.level, "warning");
      assert.match(
        harness.notifications[0]?.message ?? "",
        /✗ openai-codex: models\.dev provider "openai" not found/,
      );

      const savedCache = parseCache(
        JSON.parse(await readFile(join(harness.agentDir, "model-sync-cache.json"), "utf8")),
      );
      assert.equal(savedCache?.modelsDev?.fetchedAt, staleFetchedAt);
      assert.equal(
        savedCache?.modelsDev?.providers.openai?.models?.[synthetic.firstId]?.name,
        synthetic.firstName,
      );
      assert.ok(savedCache?.modelsDev?.providers.anthropic?.models?.["claude-test"]);

      harness.statusUpdates.length = 0;
      harness.setFetch((async () => {
        throw new Error("offline on retry");
      }) as unknown as typeof fetch);
      await harness.restartSession();
      await harness.emitSessionStart("startup");

      assert.equal(
        harness.registry.find("openai-codex", synthetic.firstId)?.name,
        synthetic.firstName,
      );
      assert.equal(harness.statusUpdates[0], "model-sync: syncing…");
      await waitForCondition(() => harness.statusUpdates.at(-1) === undefined);
    } finally {
      await harness.cleanup();
    }
  });

  it("keeps cached openai metadata and existing template copies when models.dev returns a non-object models map", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    const cachedFetchedAt = Date.now();
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      cacheContent: {
        version: 1,
        providers: {},
        modelsDev: {
          fetchedAt: cachedFetchedAt,
          providers: {
            openai: {
              models: {
                [synthetic.firstId]: { id: synthetic.firstId, name: synthetic.firstName },
              },
            },
          },
        },
      },
      fetchImpl: (async () =>
        jsonResponse({ openai: { id: "openai", models: null } })) as unknown as typeof fetch,
    });

    try {
      await harness.emitSessionStart("startup");
      assert.equal(
        harness.registry.find("openai-codex", synthetic.firstId)?.name,
        synthetic.firstName,
      );
      assert.equal(harness.registerCalls.length, 1);

      await harness.runModelSyncCommand();

      assert.equal(harness.registerCalls.length, 1);
      assert.equal(
        harness.registry.find("openai-codex", synthetic.firstId)?.name,
        synthetic.firstName,
      );
      assert.match(
        harness.notifications[0]?.message ?? "",
        /✗ openai-codex: models\.dev provider "openai" not found/,
      );

      const savedCache = parseCache(
        JSON.parse(await readFile(join(harness.agentDir, "model-sync-cache.json"), "utf8")),
      );
      assert.equal(savedCache?.modelsDev?.fetchedAt, cachedFetchedAt);
      assert.equal(
        savedCache?.modelsDev?.providers.openai?.models?.[synthetic.firstId]?.name,
        synthetic.firstName,
      );
    } finally {
      await harness.cleanup();
    }
  });

  it("reports failure without retrying registerProvider when template registration throws during /model-sync", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      onRegisterProvider() {
        throw new Error("template registration exploded");
      },
      fetchImpl: (async () =>
        jsonResponse({
          openai: {
            models: {
              [synthetic.firstId]: { id: synthetic.firstId, name: synthetic.firstName },
            },
          },
        })) as unknown as typeof fetch,
    });

    try {
      await harness.runModelSyncCommand();

      assert.equal(harness.registerCalls.length, 1);
      assert.equal(harness.notifications[0]?.level, "warning");
      assert.match(
        harness.notifications[0]?.message ?? "",
        /✗ openai-codex: template registration exploded/,
      );
    } finally {
      await harness.cleanup();
    }
  });

  it("reports failure without retrying registerProvider when endpoint registration throws during /model-sync", async () => {
    const harness = await createCodexHarness({
      codexAuthenticated: false,
      openaiApiKey: "sk-test-openai",
      onRegisterProvider() {
        throw new Error("endpoint registration exploded");
      },
      fetchImpl: (async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === "https://models.dev/api.json") {
          return jsonResponse({ openai: { models: {} } });
        }
        if (url === "https://api.openai.com/v1/models") {
          return jsonResponse({ data: [{ id: "gpt-99-endpoint", name: "GPT 99 Endpoint" }] });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as unknown as typeof fetch,
    });

    try {
      await harness.runModelSyncCommand();

      assert.equal(harness.registerCalls.length, 1);
      assert.equal(harness.notifications[0]?.level, "warning");
      assert.match(
        harness.notifications[0]?.message ?? "",
        /✗ openai: endpoint registration exploded/,
      );
    } finally {
      await harness.cleanup();
    }
  });

  it("notifies all providers failed without unhandled rejection when registration throws during background sync", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      onRegisterProvider() {
        throw new Error("background register boom");
      },
      fetchImpl: (async () =>
        jsonResponse({
          openai: {
            models: {
              [synthetic.firstId]: { id: synthetic.firstId, name: synthetic.firstName },
            },
          },
        })) as unknown as typeof fetch,
    });

    try {
      const rejections = await trackUnhandledRejections(async () => {
        await harness.emitSessionStart("startup");
        assert.equal(harness.statusUpdates[0], "model-sync: syncing…");
        await waitForCondition(() => harness.statusUpdates.at(-1) === undefined);
      });

      assert.deepEqual(rejections, []);
      assert.equal(harness.registerCalls.length, 1);
      assert.deepEqual(harness.notifications, [
        { message: "model-sync: all providers failed", level: "warning" },
      ]);
    } finally {
      await harness.cleanup();
    }
  });

  it("logs and clears status without unhandled rejection when background sync throws unexpectedly", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    const stderrSpy = spyOn(console, "error").mockImplementation(() => {});
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      onGetAll() {
        throw new Error("unexpected registry failure");
      },
      fetchImpl: (async () =>
        jsonResponse({
          openai: {
            models: {
              [synthetic.firstId]: { id: synthetic.firstId, name: synthetic.firstName },
            },
          },
        })) as unknown as typeof fetch,
    });

    try {
      const rejections = await trackUnhandledRejections(async () => {
        await harness.emitSessionStart("startup");
        assert.equal(harness.statusUpdates[0], "model-sync: syncing…");
        await waitForCondition(() => harness.statusUpdates.at(-1) === undefined);
      });

      assert.deepEqual(rejections, []);
      assert.deepEqual(stderrSpy.mock.calls, [
        ["[model-sync] background sync failed: unexpected registry failure"],
      ]);
    } finally {
      stderrSpy.mockRestore();
      await harness.cleanup();
    }
  });

  it("preserves models-store.json overlay and models.json custom openai-codex models across template registration", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    const overlayOnlyId = "gpt-98.1-overlay";
    const customModelId = "custom-codex-model";
    const overlayModel = {
      ...structuredClone(synthetic.template),
      id: overlayOnlyId,
      name: "Overlay Only Codex Model",
    };

    const harness = await createCodexHarness({
      codexAuthenticated: true,
      modelsStoreContent: {
        "openai-codex": {
          models: [overlayModel],
          lastModified: Date.UTC(2099, 0, 1),
          checkedAt: Date.now(),
        },
      },
      modelsJsonContent: {
        providers: {
          "openai-codex": {
            models: [{ id: customModelId, name: "Custom Codex Model" }],
          },
        },
      },
      cacheContent: {
        version: 1,
        providers: {},
        modelsDev: {
          fetchedAt: Date.now(),
          providers: {
            openai: {
              models: {
                [synthetic.firstId]: { id: synthetic.firstId, name: synthetic.firstName },
              },
            },
          },
        },
      },
    });

    try {
      const preSyncIds = harness.registry
        .getAll()
        .filter((entry) => entry.provider === "openai-codex")
        .map((entry) => entry.id);
      assert.ok(preSyncIds.includes(overlayOnlyId));
      assert.ok(preSyncIds.includes(customModelId));

      await harness.emitSessionStart("startup");
      await harness.runtime.refresh({ allowNetwork: false });

      const availableIds = harness.registry
        .getAvailable()
        .filter((entry) => entry.provider === "openai-codex")
        .map((entry) => entry.id);
      assert.ok(availableIds.includes(overlayOnlyId));
      assert.ok(availableIds.includes(customModelId));
      assert.ok(availableIds.includes(synthetic.firstId));
    } finally {
      await harness.cleanup();
    }
  });

  it("applies models.json modelOverrides to template-copied openai-codex models", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      modelsJsonContent: {
        providers: {
          "openai-codex": {
            modelOverrides: {
              [synthetic.firstId]: {
                name: "User Overridden Synthetic Astra",
                contextWindow: 123_456,
              },
            },
          },
        },
      },
      fetchImpl: (async () =>
        jsonResponse({
          openai: {
            models: {
              [synthetic.firstId]: { id: synthetic.firstId, name: synthetic.firstName },
            },
          },
        })) as unknown as typeof fetch,
    });

    try {
      await harness.runModelSyncCommand();
      await harness.runtime.refresh({ allowNetwork: false });

      const overridden = harness.registry.find("openai-codex", synthetic.firstId);
      assert.ok(overridden);
      assert.equal(overridden.name, "User Overridden Synthetic Astra");
      assert.equal(overridden.contextWindow, 123_456);
      assert.equal(overridden.maxTokens, synthetic.template.maxTokens);
      assert.deepEqual(overridden.compat, synthetic.template.compat);
      assert.ok(isMarkedTemplateCopy(overridden));
    } finally {
      await harness.cleanup();
    }
  });

  it("refreshes stale models.dev cache in the background for openai-codex only", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    const staleFetchedAt = Date.now() - CACHE_TTL_MS - 1_000;
    const cachedName = `${synthetic.firstName} Cached`;
    const freshName = `${synthetic.firstName} Fresh`;
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      cacheContent: {
        version: 1,
        providers: {},
        modelsDev: {
          fetchedAt: staleFetchedAt,
          providers: {
            openai: {
              models: {
                [synthetic.firstId]: { id: synthetic.firstId, name: cachedName },
              },
            },
          },
        },
      },
      fetchImpl: (async () =>
        jsonResponse({
          openai: {
            models: {
              [synthetic.firstId]: { id: synthetic.firstId, name: freshName },
            },
          },
        })) as unknown as typeof fetch,
    });

    try {
      await harness.emitSessionStart("startup");

      assert.equal(harness.registry.find("openai-codex", synthetic.firstId)?.name, cachedName);
      assert.equal(harness.statusUpdates[0], "model-sync: syncing…");

      await waitForCondition(() => harness.statusUpdates.at(-1) === undefined);

      assert.equal(harness.registry.find("openai-codex", synthetic.firstId)?.name, freshName);
      assert.equal(harness.notifications.length, 0);
    } finally {
      await harness.cleanup();
    }
  });

  it("refreshes models.dev in the background when the fresh cache lacks the openai entry required by openai-codex", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    const requestedUrls: string[] = [];
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      cacheContent: {
        version: 1,
        providers: {},
        modelsDev: {
          fetchedAt: Date.now(),
          providers: {
            anthropic: {
              models: { "claude-test": { id: "claude-test", name: "Claude Test" } },
            },
          },
        },
      },
      fetchImpl: (async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        requestedUrls.push(url);
        return jsonResponse({
          openai: {
            models: {
              [synthetic.firstId]: { id: synthetic.firstId, name: synthetic.firstName },
            },
          },
        });
      }) as unknown as typeof fetch,
    });

    try {
      await harness.emitSessionStart("startup");
      assert.equal(harness.statusUpdates[0], "model-sync: syncing…");

      await waitForCondition(() => harness.statusUpdates.at(-1) === undefined);

      assert.deepEqual(requestedUrls, ["https://models.dev/api.json"]);
      const added = harness.registry.find("openai-codex", synthetic.firstId);
      assert.ok(added);
      assert.ok(isMarkedTemplateCopy(added));
      assert.equal(added.name, synthetic.firstName);
    } finally {
      await harness.cleanup();
    }
  });

  it("notifies when background sync fails for openai-codex as the only configured provider", async () => {
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      fetchImpl: (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
    });

    try {
      await harness.emitSessionStart("startup");
      assert.equal(harness.statusUpdates[0], "model-sync: syncing…");

      await waitForCondition(() => harness.statusUpdates.at(-1) === undefined);

      assert.deepEqual(harness.notifications, [
        { message: "model-sync: all providers failed", level: "warning" },
      ]);
    } finally {
      await harness.cleanup();
    }
  });

  it("uses the last models.dev metadata for endpoint models after an HTTP error", async () => {
    const modelId = "catalog-test";
    const modelsDev = {
      fetchedAt: Date.now() - CACHE_TTL_MS - 1,
      providers: { openai: { models: { [modelId]: { limit: { context: 42_000 } } } } },
    };
    const unavailable = Response.json({ openai: { models: {} } }, { status: 503 });
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      openaiApiKey: "sk-test-openai",
      cacheContent: { version: 1, providers: {}, modelsDev },
      fetchImpl: (async (input: string | URL | Request) => {
        if (String(input) === "https://models.dev/api.json") return unavailable;
        return jsonResponse({ data: [{ id: modelId }] });
      }) as typeof fetch,
    });

    try {
      await harness.runModelSyncCommand();
      assert.equal(unavailable.bodyUsed, true);
      assert.equal(harness.registry.find("openai", modelId)?.contextWindow, 42_000);
      assert.match(harness.notifications[0]?.message ?? "", /✗ openai-codex: UnexpectedStatus/);
      const savedCache = parseCache(
        JSON.parse(await readFile(join(harness.agentDir, "model-sync-cache.json"), "utf8")),
      );
      assert.deepEqual(savedCache?.modelsDev, modelsDev);
    } finally {
      await harness.cleanup();
    }
  });

  it("keeps endpoint provider sync succeeding when models.dev fails alongside openai-codex", async () => {
    const synthetic = await probeSyntheticAstraFixture();
    const harness = await createCodexHarness({
      codexAuthenticated: true,
      openaiApiKey: "sk-test-openai",
      fetchImpl: (async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === "https://models.dev/api.json") throw new Error("models.dev down");
        if (url === "https://api.openai.com/v1/models") {
          return jsonResponse({ data: [{ id: synthetic.firstId, name: synthetic.firstName }] });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as unknown as typeof fetch,
    });

    try {
      await harness.runModelSyncCommand();

      assert.ok(harness.registry.find("openai", synthetic.firstId));
      assert.equal(harness.registry.find("openai-codex", synthetic.firstId), undefined);
      assert.equal(harness.notifications[0]?.level, "info");
      assert.match(harness.notifications[0]?.message ?? "", /✓ openai: 1 models/);
      assert.match(harness.notifications[0]?.message ?? "", /✗ openai-codex: /);
    } finally {
      await harness.cleanup();
    }
  });
});

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}
