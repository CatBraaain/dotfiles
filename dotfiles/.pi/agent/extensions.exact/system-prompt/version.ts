import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  getCurrentSystemMessage,
  toToolDeclaration,
  type SystemMessage,
} from "@earendil-works/pi-ai";
import type {
  EventBus,
  ExtensionContext,
  NormalizedBuildSystemPromptOptions,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";

type ReadonlySessionManager = ExtensionContext["sessionManager"];

const CACHE_WINDOW_MS = 60 * 60 * 1_000;
const SESSION_VERSIONS_KEY = Symbol.for("dotfiles.pi.system-prompt.session-versions");
const ORIGINAL_SECTIONS_KEY = Symbol.for("dotfiles.pi.system-prompt.original-sections");
const FINAL_FALLBACK_PROMPT_EVENT = "system-prompt:final-fallback";
const globals = globalThis as typeof globalThis & {
  [SESSION_VERSIONS_KEY]?: WeakMap<ReadonlySessionManager, SessionVersions>;
};
const sessionVersions = (globals[SESSION_VERSIONS_KEY] ??= new WeakMap());

interface FinalFallbackPromptQuery {
  context: ExtensionContext;
  isFinalFallback: boolean;
}

export function isFinalFallbackPrompt(events: EventBus, context: ExtensionContext): boolean {
  const query: FinalFallbackPromptQuery = { context, isFinalFallback: false };
  events.emit(FINAL_FALLBACK_PROMPT_EVENT, query);
  return query.isFinalFallback;
}

export function onFinalFallbackPrompt(
  events: EventBus,
  isFinalFallback: (context: ExtensionContext) => boolean,
): void {
  events.on(FINAL_FALLBACK_PROMPT_EVENT, (request) => {
    const query = request as FinalFallbackPromptQuery;
    if (isFinalFallback(query.context)) query.isFinalFallback = true;
  });
}

type SuccessEntry = Extract<SessionEntry, { type: "message" }>;
interface SuccessVersion {
  recordedAt: number;
  fingerprint: string;
  skillPaths: string[];
}

export interface SessionVersions {
  sessionId: string;
  successes: Map<string, SuccessVersion>;
  refreshNextRun: boolean;
}

export function getSessionVersions(manager: ReadonlySessionManager): SessionVersions {
  const sessionId = manager.getSessionId();
  const previous = sessionVersions.get(manager);
  if (previous?.sessionId === sessionId) return previous;
  const versions = { sessionId, successes: new Map(), refreshNextRun: false };
  sessionVersions.set(manager, versions);
  return versions;
}

export function findReusableSystem(
  ctx: ExtensionContext,
  skillPaths: string[],
): SystemMessage | undefined {
  const model = ctx.model;
  if (!model || model.api === "pi-virtual") return;
  const manager = ctx.sessionManager;
  const success = manager.getBranch().findLast(isSuccess);
  if (!success) return;
  const message = success.message;
  if (
    message.role !== "assistant" ||
    message.provider !== model.provider ||
    message.model !== model.id ||
    message.api !== model.api
  )
    return;

  const version = getSessionVersions(manager).successes.get(success.id);
  if (
    !version ||
    !isRecent(version.recordedAt) ||
    !isDeepStrictEqual(version.skillPaths, skillPaths)
  )
    return;
  const recorded = recordedSystem(manager);
  if (recorded && fingerprint(recorded) === version.fingerprint) return recorded;
}

export function rememberSuccessfulVersion(
  manager: ReadonlySessionManager,
  entryId: string,
  sent: SystemMessage,
  skillPaths: string[],
): void {
  const entry = manager.getEntry(entryId);
  if (!entry || !isSuccess(entry)) return;
  const recordedAt = Date.parse(entry.timestamp);
  const recorded = recordedSystem(manager);
  const sentFingerprint = fingerprint(sent);
  if (!isRecent(recordedAt) || !recorded || fingerprint(recorded) !== sentFingerprint) return;
  const { successes } = getSessionVersions(manager);
  for (const [id, version] of successes) {
    if (!isRecent(version.recordedAt)) successes.delete(id);
  }
  successes.set(entryId, { recordedAt, fingerprint: sentFingerprint, skillPaths });
}

export function getSkillPaths(options: NormalizedBuildSystemPromptOptions): string[] {
  if (!options.selectedTools.some((name) => name === "read" || name === "bash")) return [];
  const visiblePaths = options.skills
    .filter((skill) => !skill.disableModelInvocation)
    .map((skill) => skill.filePath);
  return [...new Set(visiblePaths)].sort();
}

export function recoverPromptOptions(
  message: SystemMessage,
): { preamble: string; sections: Record<string, string> } | undefined {
  if (message.content !== "") return;
  const { preamble, ...tagged } = message.sections ?? {};
  if (!preamble) return;
  const sections: Record<string, string> = {};
  for (const [name, text] of Object.entries(tagged)) {
    if (!/^[a-z][a-z0-9_-]*$/.test(name) || name === "constructor" || name === "prototype") return;
    const opening = `<${name}>\n`;
    const closing = `\n</${name}>`;
    if (!text?.startsWith(opening) || !text.endsWith(closing)) return;
    const body = text.slice(opening.length, -closing.length);
    if (!body) return;
    sections[name] = body;
  }
  if (sections.cwd === undefined) return;
  return { preamble, sections };
}

export function retainPromptOptions(
  options: NormalizedBuildSystemPromptOptions,
  recovered: NonNullable<ReturnType<typeof recoverPromptOptions>>,
  clearToolOverrides: () => void,
): void {
  const { customPrompt, sections, appendSystemPrompt, contextFiles, skills } = options;
  Object.assign(options, {
    customPrompt: recovered.preamble,
    sections: recovered.sections,
    appendSystemPrompt: "",
    contextFiles: [],
    skills: [],
  });
  Object.defineProperty(options, ORIGINAL_SECTIONS_KEY, { value: sections, configurable: true });
  Object.defineProperty(options, "forceSystemPrompt", {
    enumerable: true,
    configurable: true,
    get() {
      return undefined;
    },
    set(value: string | undefined) {
      if (value === undefined) return;
      Object.assign(options, { customPrompt, sections, appendSystemPrompt, contextFiles, skills });
      Reflect.deleteProperty(options, ORIGINAL_SECTIONS_KEY);
      clearToolOverrides();
      Object.defineProperty(options, "forceSystemPrompt", {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    },
  });
}

export function getLatestPromptSections(
  options: NormalizedBuildSystemPromptOptions & {
    [ORIGINAL_SECTIONS_KEY]?: NormalizedBuildSystemPromptOptions["sections"];
  },
): NormalizedBuildSystemPromptOptions["sections"] {
  return options[ORIGINAL_SECTIONS_KEY] ?? options.sections;
}

function isSuccess(entry: SessionEntry): entry is SuccessEntry {
  return (
    entry.type === "message" &&
    entry.message.role === "assistant" &&
    (entry.message.stopReason === "stop" || entry.message.stopReason === "toolUse")
  );
}

function isRecent(recordedAt: number): boolean {
  const ageMs = Date.now() - recordedAt;
  return ageMs >= 0 && ageMs < CACHE_WINDOW_MS;
}

function recordedSystem(manager: ReadonlySessionManager): SystemMessage | undefined {
  return getCurrentSystemMessage(manager.buildSessionProjection().messages);
}

function fingerprint(message: SystemMessage): string {
  const version = [
    message.content,
    Object.entries(message.sections ?? {}),
    (message.toolsAdded ?? []).map(toToolDeclaration),
  ];
  return createHash("sha256").update(JSON.stringify(version)).digest("hex");
}
