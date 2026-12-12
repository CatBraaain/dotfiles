import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import {
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type Api,
  type Model,
  type Provider,
} from "@earendil-works/pi-ai";
import {
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  convertToLlm,
  createEventBus,
  type ExtensionAPI,
  type ExtensionContext,
  type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import modelSyncExtension, { registerModels } from "./extension.ts";
import {
  SYNC_PROVIDERS,
  compareModelVersions,
  parseModelIdPattern,
  type ModelDefinition,
  type ModelsDevProvider,
} from "./core.ts";
import { installProviderGates } from "../recontext/provider-gate.ts";
import { fakeProvider, gateFixture, seedConversation } from "../recontext/test-fixture.ts";
import { registerProviderUpdate } from "../recontext/provider-update.ts";

const TEMPLATE_COPY_MARKER = Symbol.for("dotfiles.model-sync.template-copy.v1");

function isMarkedTemplateCopy(model: Model<Api>): boolean {
  return (model as unknown as Record<symbol, unknown>)[TEMPLATE_COPY_MARKER] === true;
}

function selectSyntheticAstra(existingCodexModels: readonly Model<Api>[]) {
  const astraShape = parseModelIdPattern("gpt-0-astra")!.shape;
  const existingIds = new Set(existingCodexModels.map((entry) => entry.id));

  let template: Model<Api> | undefined;
  let highestVersion: number[] | undefined;
  for (const entry of existingCodexModels) {
    const pattern = parseModelIdPattern(entry.id);
    if (!pattern || pattern.shape !== astraShape) continue;
    if (!highestVersion || compareModelVersions(pattern.version, highestVersion) > 0) {
      template = entry;
      highestVersion = pattern.version;
    }
  }
  assert.ok(template && highestVersion, "Expected at least one versioned astra model");

  const nextMajor = Math.max(99, highestVersion[0]! + 10);
  const firstId = `gpt-${nextMajor}.1-astra`;
  const secondId = `gpt-${nextMajor}.2-astra`;
  assert.ok(!existingIds.has(firstId), `Synthetic model already exists: ${firstId}`);
  assert.ok(!existingIds.has(secondId), `Synthetic model already exists: ${secondId}`);

  return {
    template,
    firstId,
    firstName: `Synthetic GPT-${nextMajor}.1 Astra`,
    secondId,
    secondName: `Synthetic GPT-${nextMajor}.2 Astra`,
  };
}

async function fixture() {
  const h = await gateFixture();
  const fake = fakeProvider("openai");
  const legacy: ProviderConfig = {
    api: "openai-responses",
    apiKey: "synthetic-key",
    baseUrl: "https://fake.invalid/v1",
    models: fake.state.models,
    streamSimple: fake.provider.streamSimple,
  };
  h.registry.registerProvider("openai", legacy);
  await h.gates.ensure();
  return {
    ...h,
    synced: fake,
    legacy,
    providerConfig: SYNC_PROVIDERS.find((provider) => provider.id === "openai")!,
  };
}

describe("model-sync atomic registration cooperation", () => {
  it("updates models and reinstalls the final native gate in one synchronous operation", async () => {
    const h = await fixture();
    try {
      seedConversation(h.manager, 12_500);
      const oldGate = h.registry.getRegisteredNativeProvider("openai");
      const models = [{ ...h.synced.state.models[0]!, id: "synced-model" }];
      registerModels(h.pi, h.ctx, h.providerConfig, models as ModelDefinition[]);
      const gate = h.registry.getRegisteredNativeProvider("openai");
      assert.ok(gate);
      assert.notStrictEqual(gate, oldGate);
      assert.ok(h.registry.find("openai", "synced-model"));
      const model = h.registry.find("openai", "synced-model")!;
      const result = await h.registry
        .streamSimple(
          model,
          { messages: convertToLlm(h.manager.buildSessionProjection().messages) },
          { sessionId: h.manager.getSessionId() },
        )
        .result();
      assert.equal(result.stopReason, "stop");
      assert.deepEqual(
        h.synced.state.requests.map((request) => request.kind),
        ["summary", "normal"],
      );
      assert.equal(h.synced.state.requests[0]!.model.id, "synced-model");
    } finally {
      h.gates.close();
    }
  });

  it("keeps the latest endpoint, header, auth, and catalog updates after cleanup", async () => {
    const h = await fixture();
    try {
      const models = [
        { ...h.synced.state.models[0]!, id: "latest", baseUrl: "https://updated.invalid/v2" },
      ];
      registerProviderUpdate(h.pi, h.ctx, "openai", {
        ...h.legacy,
        apiKey: "updated-auth",
        baseUrl: "https://updated.invalid/v2",
        headers: { "X-Updated": "yes" },
        models,
      });
      seedConversation(h.manager, 12_500);
      const model = h.registry.find("openai", "latest")!;
      await h.registry
        .streamSimple(
          model,
          { messages: convertToLlm(h.manager.buildSessionProjection().messages) },
          { sessionId: h.manager.getSessionId() },
        )
        .result();
      const summary = h.synced.state.requests[0]!;
      assert.equal(summary.options.apiKey, "updated-auth");
      assert.equal(summary.options.headers?.["X-Updated"], "yes");
      assert.equal(summary.model.baseUrl, "https://updated.invalid/v2");
      h.gates.close();
      const restored = h.registry.getRegisteredProviderConfig("openai");
      assert.equal(restored?.apiKey, "updated-auth");
      assert.equal(restored?.baseUrl, "https://updated.invalid/v2");
      assert.equal(restored?.models?.[0]?.id, "latest");
      assert.strictEqual(restored?.streamSimple, h.legacy.streamSimple);
    } finally {
      h.gates.close();
    }
  });

  it("blocks requests after a rejected update until a successful registration", async () => {
    const h = await fixture();
    try {
      assert.throws(
        () =>
          registerProviderUpdate(h.pi, h.ctx, "openai", {
            streamSimple: h.synced.provider.streamSimple,
          }),
        /api/i,
      );
      assert.ok(h.registry.getRegisteredNativeProvider("openai"));
      seedConversation(h.manager, 12_500);
      const model = h.registry.find("openai", "physical")!;
      const context = { messages: convertToLlm(h.manager.buildSessionProjection().messages) };
      const options = { sessionId: h.manager.getSessionId() };
      await assert.rejects(h.gates.ensure(), /api/i);
      const blocked = await h.registry.streamSimple(model, context, options).result();
      assert.equal(blocked.stopReason, "aborted");
      assert.match(blocked.errorMessage ?? "", /api.*required.*streamSimple/i);
      assert.equal(h.synced.state.requests.length, 0);

      registerProviderUpdate(h.pi, h.ctx, "openai", h.legacy);
      await h.gates.ensure();
      assert.ok(h.registry.getRegisteredNativeProvider("openai"));
      const recovered = await h.registry.streamSimple(model, context, options).result();
      assert.equal(recovered.stopReason, "stop");
      assert.deepEqual(
        h.synced.state.requests.map((request) => request.kind),
        ["summary", "normal"],
      );
    } finally {
      h.gates.close();
    }
  });

  it("keeps a native gate after models-only registration for a builtin provider ID", async () => {
    const h = await gateFixture();
    try {
      const native = fakeProvider("openai");
      h.registry.registerProvider(native.provider);
      await h.gates.ensure();
      registerModels(
        h.pi,
        h.ctx,
        SYNC_PROVIDERS.find((provider) => provider.id === "openai")!,
        native.state.models.map((model) => ({ ...model })),
      );
      assert.ok(h.registry.getRegisteredNativeProvider("openai"));
      assert.ok(h.registry.find("openai", "physical"));
      assert.equal(native.state.requests.length, 0);
    } finally {
      h.gates.close();
    }
  });

  it("keeps a native gate and template metadata after models-only registration for openai-codex", async () => {
    const h = await gateFixture();
    try {
      await h.gates.ensure();
      const codexProvider = SYNC_PROVIDERS.find((provider) => provider.id === "openai-codex")!;
      const existingCodexModels = h.registry
        .getAll()
        .filter((model) => model.provider === "openai-codex");
      const synthetic = selectSyntheticAstra(existingCodexModels);
      const added = {
        ...structuredClone(synthetic.template),
        id: synthetic.firstId,
        name: synthetic.firstName,
        [TEMPLATE_COPY_MARKER]: true,
      };

      registerModels(h.pi, h.ctx, codexProvider, [
        ...existingCodexModels,
        added,
      ] as unknown as ModelDefinition[]);

      assert.ok(h.registry.getRegisteredNativeProvider("openai-codex"));
      const markedModels = h.registry
        .getAll()
        .filter((model) => model.provider === "openai-codex" && isMarkedTemplateCopy(model));
      assert.equal(markedModels.length, 1);
      const registered = markedModels[0]!;
      assert.equal(registered.id, synthetic.firstId);
      assert.equal(registered.name, synthetic.firstName);
      assert.deepEqual(registered.compat, synthetic.template.compat);
      assert.deepEqual(registered.thinkingLevelMap, synthetic.template.thinkingLevelMap);
      assert.deepEqual(registered.inputLimits, synthetic.template.inputLimits);
    } finally {
      h.gates.close();
    }
  });

  it("preserves template-copy markers across active recontext gates, a second sync, and gate close", async () => {
    const agentDir = await mkdtemp(join(tmpdir(), "model-sync-gate-roundtrip-"));
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousFetch = globalThis.fetch;
    process.env.PI_CODING_AGENT_DIR = agentDir;

    const credentials = new InMemoryCredentialStore();
    await credentials.modify("openai-codex", async () => ({
      type: "oauth",
      access: "test-access-token",
      refresh: "test-refresh-token",
      expires: Date.now() + 3_600_000,
    }));

    const runtime = await ModelRuntime.create({
      credentials,
      modelsPath: null,
      modelsStore: new InMemoryModelsStore(),
      allowModelNetwork: false,
    });
    const registry = new ModelRegistry(runtime);
    const manager = SessionManager.inMemory(agentDir);
    const events = createEventBus();

    const isolatedRegistry = new Proxy(registry, {
      get(target, property, receiver) {
        if (property === "getProviderAuthStatus") {
          return (providerId: string) =>
            providerId === "openai-codex"
              ? target.getProviderAuthStatus(providerId)
              : { configured: false };
        }
        if (property === "getProviderAuth") {
          return async (providerId: string) => {
            if (providerId === "openai-codex") {
              throw new Error("openai-codex should not call getProviderAuth");
            }
            return undefined;
          };
        }
        const member = Reflect.get(target, property, receiver);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });

    const ctx = {
      hasUI: true,
      modelRegistry: isolatedRegistry,
      sessionManager: manager,
      ui: {
        notify() {},
        setStatus() {},
      },
    } as unknown as ExtensionContext;

    let commandHandler: ((args: string, ctx: ExtensionContext) => Promise<void>) | undefined;
    const pi = {
      events,
      on() {},
      registerCommand(
        name: string,
        command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> },
      ) {
        if (name === "model-sync") commandHandler = command.handler;
      },
      registerProvider(providerId: string | Provider, config?: ProviderConfig) {
        if (typeof providerId === "string") registry.registerProvider(providerId, config!);
        else registry.registerProvider(providerId);
      },
    } as unknown as ExtensionAPI;

    const gates = installProviderGates(pi, () => ctx);
    modelSyncExtension(pi);

    let modelsDevResponse: Record<string, ModelsDevProvider> = {};
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(modelsDevResponse), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    try {
      await gates.ensure();
      assert.ok(registry.getRegisteredNativeProvider("openai-codex"));
      assert.ok(commandHandler);

      const initialCodexModels = registry
        .getAll()
        .filter((model) => model.provider === "openai-codex");
      const synthetic = selectSyntheticAstra(initialCodexModels);

      modelsDevResponse = {
        openai: {
          models: {
            [synthetic.firstId]: { id: synthetic.firstId, name: synthetic.firstName },
          },
        },
      };
      await commandHandler("", ctx);

      assert.ok(registry.getRegisteredNativeProvider("openai-codex"));
      const firstMarked = registry
        .getAll()
        .filter((model) => model.provider === "openai-codex" && isMarkedTemplateCopy(model));
      assert.deepEqual(
        firstMarked.map((model) => [model.id, model.name]),
        [[synthetic.firstId, synthetic.firstName]],
      );

      const renamedFirstName = `${synthetic.firstName} Updated`;
      modelsDevResponse = {
        openai: {
          models: {
            [synthetic.firstId]: { id: synthetic.firstId, name: renamedFirstName },
            [synthetic.secondId]: { id: synthetic.secondId, name: synthetic.secondName },
          },
        },
      };
      await commandHandler("", ctx);

      assert.ok(registry.getRegisteredNativeProvider("openai-codex"));
      const codexAfterSecondSync = registry
        .getAll()
        .filter((model) => model.provider === "openai-codex");
      assert.equal(codexAfterSecondSync.length, initialCodexModels.length + 2);
      const secondMarked = codexAfterSecondSync.filter(isMarkedTemplateCopy);
      assert.deepEqual(
        secondMarked.map((model) => [model.id, model.name]),
        [
          [synthetic.firstId, renamedFirstName],
          [synthetic.secondId, synthetic.secondName],
        ],
      );

      gates.close();

      assert.equal(registry.getRegisteredNativeProvider("openai-codex"), undefined);
      const afterCloseMarked = registry
        .getAll()
        .filter((model) => model.provider === "openai-codex" && isMarkedTemplateCopy(model));
      assert.deepEqual(
        afterCloseMarked.map((model) => [model.id, model.name]),
        [
          [synthetic.firstId, renamedFirstName],
          [synthetic.secondId, synthetic.secondName],
        ],
      );

      modelsDevResponse = { openai: { models: {} } };
      await commandHandler("", ctx);

      const afterCleanupCodex = registry
        .getAll()
        .filter((model) => model.provider === "openai-codex");
      assert.equal(afterCleanupCodex.length, initialCodexModels.length);
      assert.equal(afterCleanupCodex.filter(isMarkedTemplateCopy).length, 0);
    } finally {
      gates.close();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      globalThis.fetch = previousFetch;
      await rm(agentDir, { recursive: true, force: true });
    }
  });
});
