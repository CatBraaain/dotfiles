import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { registerProviderUpdate } from "../recontext/provider-update.ts";
import {
  SYNC_PROVIDERS,
  authHeaders,
  composeProviderModels,
  composeTemplateModels,
  endpointUrl,
  extractRemoteModels,
  isCacheStale,
  isCachedProviderUsable,
  parseCache,
  type CachedModelsDev,
  type CustomModelDefinition,
  type EndpointSyncProvider,
  type ModelDefinition,
  type ModelSyncCache,
  type ModelsDevProvider,
  type RemoteModel,
  type SyncProvider,
  type TemplateSyncProvider,
} from "./core.ts";

const TEMPLATE_COPY_MARKER = Symbol.for("dotfiles.model-sync.template-copy.v1");

type MarkedModelDefinition = ModelDefinition & { [TEMPLATE_COPY_MARKER]?: true };

type ProviderSyncResult =
  | { provider: string; status: "success"; modelCount: number; newCount: number }
  | { provider: string; status: "no-auth" }
  | { provider: string; status: "failed"; error: string };

type SyncReport = {
  providerResults: ProviderSyncResult[];
  warnings: string[];
  attemptedCount: number;
  successfulCount: number;
};

type CustomModelIds = {
  idsByProvider: Map<string, Set<string>>;
  definitionsByProvider: Map<string, Map<string, CustomModelDefinition>>;
  warning?: string;
};

type ResolvedEndpointProvider = {
  status: "endpoint";
  provider: EndpointSyncProvider;
  apiKey: string;
  baseUrl: string;
  headers?: Record<string, unknown>;
};

type ResolvedTemplateProvider = {
  status: "template";
  provider: TemplateSyncProvider;
};

type ProviderResolution =
  | ResolvedEndpointProvider
  | ResolvedTemplateProvider
  | { status: "no-auth"; provider: SyncProvider }
  | { status: "failed"; provider: SyncProvider; error: string };

type PartitionedProviders = {
  noAuthResults: ProviderSyncResult[];
  authFailures: ProviderSyncResult[];
  authenticatedEndpointProviders: ResolvedEndpointProvider[];
  authenticatedTemplateProviders: ResolvedTemplateProvider[];
};

type ModelsDevFetchResult =
  | { ok: true; providers: Record<string, ModelsDevProvider> }
  | { ok: false; error: string };

type ExtensionState = {
  cache?: ModelSyncCache;
  inFlightSync?: Promise<SyncReport>;
};

export default function (pi: ExtensionAPI) {
  const state: ExtensionState = {};

  pi.on("session_start", async (event, ctx) => {
    if (event.reason !== "startup" && event.reason !== "reload") return;

    const cacheResult = await loadCache();
    state.cache = cacheResult.cache;

    const customModelIds = await readCustomModelIds();
    if (state.cache) applyCachedModels(pi, ctx, state.cache, customModelIds);

    if (needsBackgroundRefresh(ctx, state.cache)) startBackgroundSync(state, pi, ctx);
  });

  pi.registerCommand("model-sync", {
    description: "Fetch current provider model lists and refresh the model-sync cache",
    handler: async (_args, ctx) => {
      const report = await runSync(state, pi, ctx, true);
      if (ctx.hasUI)
        ctx.ui.notify(formatReport(report), report.successfulCount > 0 ? "info" : "warning");
    },
  });
}

function applyCachedModels(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  cachedModels: ModelSyncCache,
  customModels: CustomModelIds,
  skipProviderIds?: ReadonlySet<string>,
): void {
  const existingModels = ctx.modelRegistry.getAll() as unknown as ModelDefinition[];

  for (const provider of SYNC_PROVIDERS) {
    if (skipProviderIds?.has(provider.id)) continue;
    if (!ctx.modelRegistry.getProviderAuthStatus(provider.id).configured) continue;

    switch (provider.kind) {
      case "endpoint": {
        const baseUrl = providerBaseUrl(ctx, provider);
        const cachedProvider = cachedModels.providers[provider.id];
        if (!isCachedProviderUsable(cachedProvider, baseUrl)) continue;

        const models = composeProviderModels({
          provider,
          remoteModels: cachedProvider.models,
          existingModels: modelsForProvider(existingModels, provider.id),
          customModelIds: customModels.idsByProvider.get(provider.id) ?? new Set(),
          customModelDefinitions: customModels.definitionsByProvider.get(provider.id),
          modelsDevProvider: lookupModelsDevProvider(
            cachedModels.modelsDev?.providers,
            provider.modelsDevId,
          ),
          baseUrl,
        });
        registerModels(pi, ctx, provider, models);
        break;
      }
      case "template": {
        const modelsDevProvider = lookupModelsDevProvider(
          cachedModels.modelsDev?.providers,
          provider.modelsDevId,
        );
        if (!modelsDevProvider) continue;
        applyTemplateProvider(pi, ctx, provider, existingModels, modelsDevProvider);
        break;
      }
      default: {
        const _exhaustive: never = provider;
        throw new Error(`Unexpected sync provider kind: ${String(_exhaustive)}`);
      }
    }
  }
}

function applyTemplateProvider(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  provider: TemplateSyncProvider,
  existingModels: readonly ModelDefinition[],
  modelsDevProvider: ModelsDevProvider,
): { modelCount: number; newCount: number } {
  const providerModels = modelsForProvider(existingModels, provider.id);
  const hadPreviousCopies = providerModels.some(isTemplateCopy);
  const baseExistingModels = providerModels.filter((model) => !isTemplateCopy(model));
  const composed = composeTemplateModels({
    existingModels: baseExistingModels,
    modelsDevProvider,
  });

  if (composed.addedModels.length > 0) {
    registerModels(pi, ctx, provider, [
      ...baseExistingModels,
      ...composed.addedModels.map(markTemplateCopy),
    ]);
  } else if (hadPreviousCopies) {
    registerModels(pi, ctx, provider, baseExistingModels);
  }

  return {
    modelCount: composed.models.length,
    newCount: composed.addedModels.length,
  };
}

function needsBackgroundRefresh(
  ctx: ExtensionContext,
  cachedModels: ModelSyncCache | undefined,
): boolean {
  const configuredProviders = SYNC_PROVIDERS.filter(
    (provider) => ctx.modelRegistry.getProviderAuthStatus(provider.id).configured,
  );
  if (configuredProviders.length === 0) return false;

  const hasStaleEndpointProvider = configuredProviders.some((provider) => {
    if (provider.kind !== "endpoint") return false;
    const cachedProvider = cachedModels?.providers[provider.id];
    return (
      !isCachedProviderUsable(cachedProvider, providerBaseUrl(ctx, provider)) ||
      isCacheStale(cachedProvider.fetchedAt)
    );
  });
  if (hasStaleEndpointProvider) return true;

  const needsModelsDev = configuredProviders.some((provider) => Boolean(provider.modelsDevId));
  return needsModelsDev && needsModelsDevRefresh(configuredProviders, cachedModels?.modelsDev);
}

function needsModelsDevRefresh(
  providers: readonly SyncProvider[],
  cachedModelsDev: CachedModelsDev | undefined,
): boolean {
  if (isCacheStale(cachedModelsDev?.fetchedAt)) return true;

  const cachedProviders = cachedModelsDev?.providers ?? {};
  return providers.some(
    (provider) =>
      provider.modelsDevId !== undefined && !Object.hasOwn(cachedProviders, provider.modelsDevId),
  );
}

function startBackgroundSync(state: ExtensionState, pi: ExtensionAPI, ctx: ExtensionContext): void {
  if (state.inFlightSync) return;
  if (ctx.hasUI) ctx.ui.setStatus("model-sync", "model-sync: syncing…");

  void runSync(state, pi, ctx, false)
    .then((report) => {
      if (ctx.hasUI && report.attemptedCount > 0 && report.successfulCount === 0) {
        ctx.ui.notify("model-sync: all providers failed", "warning");
      }
    })
    .catch((error) => {
      console.error(`[model-sync] background sync failed: ${errorMessage(error)}`);
    })
    .finally(() => {
      if (ctx.hasUI) ctx.ui.setStatus("model-sync", undefined);
    });
}

function runSync(
  state: ExtensionState,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  force: boolean,
): Promise<SyncReport> {
  if (state.inFlightSync) return state.inFlightSync;

  state.inFlightSync = synchronize(state, pi, ctx, force).finally(() => {
    state.inFlightSync = undefined;
  });
  return state.inFlightSync;
}

async function synchronize(
  state: ExtensionState,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  force: boolean,
): Promise<SyncReport> {
  const customModelIds = await readCustomModelIds();
  const warnings = customModelIds.warning ? [customModelIds.warning] : [];
  const resolvedProviders = await resolveProviders(ctx);
  const {
    noAuthResults,
    authFailures,
    authenticatedEndpointProviders,
    authenticatedTemplateProviders,
  } = partitionResolvedProviders(resolvedProviders);

  if (authenticatedEndpointProviders.length === 0 && authenticatedTemplateProviders.length === 0) {
    return {
      providerResults: sortResults([...noAuthResults, ...authFailures]),
      warnings,
      attemptedCount: 0,
      successfulCount: 0,
    };
  }

  const previousCache = state.cache ?? (await loadCache()).cache;
  const endpointProvidersToFetch = force
    ? authenticatedEndpointProviders
    : authenticatedEndpointProviders.filter((resolved) => {
        const cachedProvider = previousCache?.providers[resolved.provider.id];
        return (
          !isCachedProviderUsable(cachedProvider, resolved.baseUrl) ||
          isCacheStale(cachedProvider.fetchedAt)
        );
      });
  const authenticatedProviders = [
    ...authenticatedEndpointProviders,
    ...authenticatedTemplateProviders,
  ].map((resolved) => resolved.provider);
  const needsModelsDev = authenticatedProviders.some((provider) => Boolean(provider.modelsDevId));
  const refreshModelsDev =
    needsModelsDev &&
    (force || needsModelsDevRefresh(authenticatedProviders, previousCache?.modelsDev));
  const modelsDevPromise = refreshModelsDev ? fetchModelsDevProviders() : undefined;
  const endpointResults = await Promise.all(endpointProvidersToFetch.map(fetchProviderModels));
  const modelsDevResult = modelsDevPromise ? await modelsDevPromise : undefined;
  const existingModels = ctx.modelRegistry.getAll() as unknown as ModelDefinition[];
  const providerResults: ProviderSyncResult[] = [...noAuthResults, ...authFailures];
  const nextCache: ModelSyncCache = previousCache
    ? {
        version: 1,
        providers: { ...previousCache.providers },
        ...(previousCache.modelsDev ? { modelsDev: previousCache.modelsDev } : {}),
      }
    : { version: 1, providers: {} };
  let cacheChanged = false;

  if (modelsDevResult?.ok) {
    const requiredModelsDevIds = collectRequiredModelsDevIds(
      authenticatedEndpointProviders,
      authenticatedTemplateProviders,
    );
    const mergedModelsDev = mergeModelsDevCache(
      previousCache?.modelsDev,
      modelsDevResult.providers,
      requiredModelsDevIds,
    );
    if (mergedModelsDev.modelsDev) nextCache.modelsDev = mergedModelsDev.modelsDev;
    if (mergedModelsDev.changed) cacheChanged = true;
  }

  const modelsDevProviders = nextCache.modelsDev?.providers;

  for (const endpointResult of endpointResults) {
    if (endpointResult.ok === false) {
      providerResults.push({
        provider: endpointResult.provider.id,
        status: "failed",
        error: endpointResult.error,
      });
      continue;
    }

    nextCache.providers[endpointResult.provider.id] = {
      baseUrl: endpointResult.baseUrl,
      fetchedAt: Date.now(),
      models: endpointResult.models,
    };
    cacheChanged = true;

    try {
      const providerExistingModels = modelsForProvider(existingModels, endpointResult.provider.id);
      const customModelIdsForProvider =
        customModelIds.idsByProvider.get(endpointResult.provider.id) ?? new Set();
      const models = composeProviderModels({
        provider: endpointResult.provider,
        remoteModels: endpointResult.models,
        existingModels: providerExistingModels,
        customModelIds: customModelIdsForProvider,
        customModelDefinitions: customModelIds.definitionsByProvider.get(
          endpointResult.provider.id,
        ),
        modelsDevProvider: lookupModelsDevProvider(
          modelsDevProviders,
          endpointResult.provider.modelsDevId,
        ),
        baseUrl: endpointResult.baseUrl,
      });
      registerModels(pi, ctx, endpointResult.provider, models);
      const existingIds = new Set(providerExistingModels.map((model) => model.id));
      const newCount = endpointResult.models.filter((model) => !existingIds.has(model.id)).length;
      providerResults.push({
        provider: endpointResult.provider.id,
        status: "success",
        modelCount: models.length,
        newCount,
      });
    } catch (error) {
      providerResults.push({
        provider: endpointResult.provider.id,
        status: "failed",
        error: errorMessage(error),
      });
    }
  }

  const templateSyncResults = modelsDevResult
    ? authenticatedTemplateProviders.map((resolved) =>
        syncTemplateProvider(pi, ctx, resolved.provider, existingModels, modelsDevResult),
      )
    : [];
  providerResults.push(...templateSyncResults);

  state.cache = nextCache;
  if (cacheChanged) {
    try {
      await writeCache(nextCache);
    } catch (error) {
      warnings.push(`cache: ${errorMessage(error)}`);
    }
  }

  const skippedProviderIds = new Set<string>([
    ...authFailures.map((result) => result.provider),
    ...endpointProvidersToFetch.map((resolved) => resolved.provider.id),
    ...SYNC_PROVIDERS.filter((provider) => provider.kind === "template").map(
      (provider) => provider.id,
    ),
  ]);
  if (modelsDevResult?.ok)
    applyCachedModels(pi, ctx, nextCache, customModelIds, skippedProviderIds);

  const successfulCount = providerResults.filter((result) => result.status === "success").length;
  return {
    providerResults: sortResults(providerResults),
    warnings,
    attemptedCount: endpointProvidersToFetch.length + templateSyncResults.length,
    successfulCount,
  };
}

function partitionResolvedProviders(
  resolvedProviders: readonly ProviderResolution[],
): PartitionedProviders {
  const noAuthResults: ProviderSyncResult[] = [];
  const authFailures: ProviderSyncResult[] = [];
  const authenticatedEndpointProviders: ResolvedEndpointProvider[] = [];
  const authenticatedTemplateProviders: ResolvedTemplateProvider[] = [];

  for (const resolution of resolvedProviders) {
    switch (resolution.status) {
      case "endpoint":
        authenticatedEndpointProviders.push(resolution);
        break;
      case "template":
        authenticatedTemplateProviders.push(resolution);
        break;
      case "no-auth":
        noAuthResults.push({ provider: resolution.provider.id, status: "no-auth" });
        break;
      case "failed":
        authFailures.push({
          provider: resolution.provider.id,
          status: "failed",
          error: resolution.error,
        });
        break;
      default: {
        const _exhaustive: never = resolution;
        throw new Error(`Unexpected provider resolution: ${String(_exhaustive)}`);
      }
    }
  }

  return {
    noAuthResults,
    authFailures,
    authenticatedEndpointProviders,
    authenticatedTemplateProviders,
  };
}

function collectRequiredModelsDevIds(
  endpointProviders: readonly ResolvedEndpointProvider[],
  templateProviders: readonly ResolvedTemplateProvider[],
): Set<string> {
  const requiredIds = new Set<string>();
  for (const resolved of endpointProviders) {
    if (resolved.provider.modelsDevId) requiredIds.add(resolved.provider.modelsDevId);
  }
  for (const resolved of templateProviders) {
    requiredIds.add(resolved.provider.modelsDevId);
  }
  return requiredIds;
}

function mergeModelsDevCache(
  previousModelsDev: ModelSyncCache["modelsDev"],
  fetchedProviders: Record<string, ModelsDevProvider>,
  requiredModelsDevIds: ReadonlySet<string>,
): { modelsDev?: ModelSyncCache["modelsDev"]; changed: boolean } {
  const mergedProviders: Record<string, ModelsDevProvider> = {
    ...previousModelsDev?.providers,
    ...fetchedProviders,
  };
  const hasMissingRequiredProvider = [...requiredModelsDevIds].some(
    (modelsDevId) => !Object.hasOwn(fetchedProviders, modelsDevId),
  );
  const hasFetchedProviders = Object.keys(fetchedProviders).length > 0;

  if (!hasMissingRequiredProvider) {
    return { modelsDev: { fetchedAt: Date.now(), providers: mergedProviders }, changed: true };
  }
  if (previousModelsDev) {
    return {
      modelsDev: { fetchedAt: previousModelsDev.fetchedAt, providers: mergedProviders },
      changed: hasFetchedProviders,
    };
  }
  if (hasFetchedProviders) {
    return { modelsDev: { fetchedAt: 0, providers: mergedProviders }, changed: true };
  }
  return { modelsDev: undefined, changed: false };
}

function syncTemplateProvider(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  provider: TemplateSyncProvider,
  existingModels: readonly ModelDefinition[],
  modelsDevResult: ModelsDevFetchResult,
): ProviderSyncResult {
  if (!modelsDevResult.ok) {
    return { provider: provider.id, status: "failed", error: modelsDevResult.error };
  }

  const modelsDevProvider = lookupModelsDevProvider(
    modelsDevResult.providers,
    provider.modelsDevId,
  );
  if (!modelsDevProvider) {
    return {
      provider: provider.id,
      status: "failed",
      error: `models.dev provider "${provider.modelsDevId}" not found`,
    };
  }

  try {
    const { modelCount, newCount } = applyTemplateProvider(
      pi,
      ctx,
      provider,
      existingModels,
      modelsDevProvider,
    );
    return { provider: provider.id, status: "success", modelCount, newCount };
  } catch (error) {
    return { provider: provider.id, status: "failed", error: errorMessage(error) };
  }
}

async function resolveProviders(ctx: ExtensionContext): Promise<ProviderResolution[]> {
  return Promise.all(
    SYNC_PROVIDERS.map(async (provider): Promise<ProviderResolution> => {
      try {
        if (provider.kind === "template") {
          return ctx.modelRegistry.getProviderAuthStatus(provider.id).configured
            ? { status: "template", provider }
            : { status: "no-auth", provider };
        }

        const auth = await ctx.modelRegistry.getProviderAuth(provider.id);
        if (!auth?.auth.apiKey) return { status: "no-auth", provider };

        return {
          status: "endpoint",
          provider,
          apiKey: auth.auth.apiKey,
          baseUrl: auth.auth.baseUrl ?? providerBaseUrl(ctx, provider),
          headers: auth.auth.headers as Record<string, unknown> | undefined,
        };
      } catch (error) {
        return { status: "failed", provider, error: errorMessage(error) };
      }
    }),
  );
}

async function fetchProviderModels(
  resolved: ResolvedEndpointProvider,
): Promise<
  | { ok: true; provider: EndpointSyncProvider; baseUrl: string; models: RemoteModel[] }
  | { ok: false; provider: EndpointSyncProvider; error: string }
> {
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(resolved.headers ?? {})) {
      if (typeof value === "string") headers.set(name, value);
    }
    for (const [name, value] of authHeaders(resolved.provider, resolved.apiKey))
      headers.set(name, value);

    const payload = await withTimeout(async (signal) => {
      const response = await fetch(endpointUrl(resolved.provider, resolved.baseUrl), {
        headers,
        signal,
      });
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`.trim());
      return response.json() as Promise<unknown>;
    });
    const models = extractRemoteModels(resolved.provider, payload);
    if (models.length === 0) throw new Error("no chat models returned");

    return { ok: true, provider: resolved.provider, baseUrl: resolved.baseUrl, models };
  } catch (error) {
    return { ok: false, provider: resolved.provider, error: errorMessage(error) };
  }
}

async function fetchModelsDevProviders(): Promise<ModelsDevFetchResult> {
  try {
    const rawCatalog = await withTimeout(fetchModelsDevCatalog);
    const catalog = asRecord(rawCatalog);
    if (!catalog) throw new Error("invalid models.dev response");
    const providers: Record<string, ModelsDevProvider> = {};
    for (const provider of SYNC_PROVIDERS) {
      if (!provider.modelsDevId) continue;
      const metadata = asRecord(catalog[provider.modelsDevId]);
      if (metadata && asRecord(metadata.models)) {
        providers[provider.modelsDevId] = metadata as unknown as ModelsDevProvider;
      }
    }
    return { ok: true, providers };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

async function fetchModelsDevCatalog(signal: AbortSignal): Promise<unknown> {
  const response = await fetch("https://models.dev/api.json", { signal }).catch((cause) => {
    throw new Error("Transport", { cause });
  });
  if (!response.ok) {
    const cancelError = await response.body?.cancel().catch((error: unknown) => error);
    throw new Error("UnexpectedStatus", { cause: { status: response.status, cancelError } });
  }
  return response.json().catch((cause) => {
    throw new Error(cause instanceof SyntaxError ? "MalformedResponse" : "Transport", { cause });
  });
}

async function readCustomModelIds(): Promise<CustomModelIds> {
  try {
    const file = await readFile(join(getAgentDir(), "models.json"), "utf8");
    const parsed = JSON.parse(file) as unknown;
    const providers = asRecord(asRecord(parsed)?.providers);
    const idsByProvider = new Map<string, Set<string>>();
    const definitionsByProvider = new Map<string, Map<string, CustomModelDefinition>>();

    for (const [providerId, providerConfig] of Object.entries(providers ?? {})) {
      const models = asArray(asRecord(providerConfig)?.models) ?? [];
      const definitions = new Map<string, CustomModelDefinition>();
      for (const model of models) {
        const rawModel = asRecord(model);
        if (!rawModel) continue;
        const id = rawModel.id;
        if (typeof id !== "string") continue;
        definitions.set(id, customModelDefinition(rawModel));
      }
      if (definitions.size === 0) continue;
      idsByProvider.set(providerId, new Set(definitions.keys()));
      definitionsByProvider.set(providerId, definitions);
    }

    return { idsByProvider, definitionsByProvider };
  } catch (error) {
    const emptyCustomModels = { idsByProvider: new Map(), definitionsByProvider: new Map() };
    if (isMissingFile(error)) return emptyCustomModels;
    return { ...emptyCustomModels, warning: `models.json: ${errorMessage(error)}` };
  }
}

async function loadCache(): Promise<{ cache?: ModelSyncCache }> {
  try {
    const file = await readFile(cachePath(), "utf8");
    return { cache: parseCache(JSON.parse(file)) };
  } catch {
    return {};
  }
}

async function writeCache(nextCache: ModelSyncCache): Promise<void> {
  const targetPath = cachePath();
  const temporaryPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await mkdir(dirname(targetPath), { recursive: true });

  try {
    await writeFile(temporaryPath, JSON.stringify(nextCache), "utf8");
    await rename(temporaryPath, targetPath);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function registerModels(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  provider: SyncProvider,
  models: ModelDefinition[],
): void {
  registerProviderUpdate(pi, ctx, provider.id, {
    models: models as NonNullable<ProviderConfig["models"]>,
  });
}

function providerBaseUrl(ctx: ExtensionContext, provider: EndpointSyncProvider): string {
  return ctx.modelRegistry.getProvider(provider.id)?.baseUrl ?? provider.defaultBaseUrl;
}

function lookupModelsDevProvider(
  providers: Record<string, ModelsDevProvider> | undefined,
  modelsDevId: string | undefined,
): ModelsDevProvider | undefined {
  if (!providers || !modelsDevId || !Object.hasOwn(providers, modelsDevId)) return undefined;
  return providers[modelsDevId];
}

function modelsForProvider(
  models: readonly ModelDefinition[],
  providerId: string,
): ModelDefinition[] {
  return models.filter((model) => model.provider === providerId);
}

function markTemplateCopy(model: ModelDefinition): MarkedModelDefinition {
  return { ...model, [TEMPLATE_COPY_MARKER]: true };
}

function isTemplateCopy(model: ModelDefinition): boolean {
  return (model as MarkedModelDefinition)[TEMPLATE_COPY_MARKER] === true;
}

function formatReport(report: SyncReport): string {
  const lines = [
    ...report.warnings.map((warning) => `! ${warning}`),
    ...report.providerResults.map((result) => {
      if (result.status === "success") {
        return `✓ ${result.provider}: ${result.modelCount} models (${result.newCount} new)`;
      }
      if (result.status === "no-auth") return `- ${result.provider}: no auth`;
      return `✗ ${result.provider}: ${result.error}`;
    }),
  ];
  return lines.join("\n") || "model-sync: no providers";
}

function sortResults(results: ProviderSyncResult[]): ProviderSyncResult[] {
  const positions = new Map(SYNC_PROVIDERS.map((provider, index) => [provider.id, index]));
  return [...results].sort(
    (left, right) => (positions.get(left.provider) ?? 0) - (positions.get(right.provider) ?? 0),
  );
}

async function withTimeout<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15_000);
  try {
    return await operation(controller.signal);
  } finally {
    clearTimeout(timeoutId);
  }
}

function cachePath(): string {
  return join(getAgentDir(), "model-sync-cache.json");
}

function customModelDefinition(rawModel: Record<string, unknown>): CustomModelDefinition {
  const definition: CustomModelDefinition = {};
  if (typeof rawModel.name === "string") definition.name = rawModel.name;
  if (typeof rawModel.api === "string")
    definition.api = rawModel.api as CustomModelDefinition["api"];
  if (typeof rawModel.baseUrl === "string") definition.baseUrl = rawModel.baseUrl;
  if (typeof rawModel.reasoning === "boolean") definition.reasoning = rawModel.reasoning;
  if (typeof rawModel.contextWindow === "number") definition.contextWindow = rawModel.contextWindow;
  if (typeof rawModel.maxTokens === "number") definition.maxTokens = rawModel.maxTokens;

  const input = asArray(rawModel.input)?.filter(
    (value): value is "text" | "image" => value === "text" || value === "image",
  );
  if (input?.length) definition.input = input;

  const rawCost = asRecord(rawModel.cost);
  const cost = {
    ...(finiteNumber(rawCost?.input) !== undefined ? { input: finiteNumber(rawCost?.input) } : {}),
    ...(finiteNumber(rawCost?.output) !== undefined
      ? { output: finiteNumber(rawCost?.output) }
      : {}),
    ...(finiteNumber(rawCost?.cacheRead) !== undefined
      ? { cacheRead: finiteNumber(rawCost?.cacheRead) }
      : {}),
    ...(finiteNumber(rawCost?.cacheWrite) !== undefined
      ? { cacheWrite: finiteNumber(rawCost?.cacheWrite) }
      : {}),
  };
  if (Object.keys(cost).length > 0) definition.cost = cost;

  const samplingParams = asRecord(rawModel.samplingParams);
  if (samplingParams) definition.samplingParams = samplingParams;
  if (rawModel.thinkingLevelMap !== undefined)
    definition.thinkingLevelMap = rawModel.thinkingLevelMap;
  if (rawModel.compat !== undefined) definition.compat = rawModel.compat;
  return definition;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
