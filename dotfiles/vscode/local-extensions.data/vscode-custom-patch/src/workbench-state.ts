import { createHash } from "node:crypto";

export const WORKBENCH_STATE_COMMAND = "_vscodeCustomPatch.workbenchState";
export const RELAUNCH_COMMAND = "_vscodeCustomPatch.relaunch";

const COMMAND_REGISTRY =
  /(?<![$\w])([$A-Za-z_][$\w]*)\.registerCommand\(\s*["']_executeCodeActionProvider["']\s*,/g;
const NATIVE_HOST_SERVICE =
  /\b(?:var|let|const)\s+([$A-Za-z_][$\w]*)\s*=\s*[$\w]+\(\s*["']nativeHostService["']\s*\)/g;
const SHA256_BASE64_LENGTH = 43;
const REVISION_SLOT = "0".repeat(SHA256_BASE64_LENGTH);

export function prepareWorkbenchCommands(original: string): string | undefined {
  const registry = uniqueIdentifier(original, COMMAND_REGISTRY);
  if (!registry) return undefined;

  const nativeHost = uniqueIdentifier(original, NATIVE_HOST_SERVICE);
  const stateCommand = JSON.stringify(WORKBENCH_STATE_COMMAND);
  const relaunchCommand = JSON.stringify(RELAUNCH_COMMAND);
  const readNativeHost = nativeHost
    ? `(accessor) => accessor.get(${nativeHost})`
    : "() => undefined";

  const registerRelaunch = nativeHost
    ? `
    if (!registry.getCommand(${relaunchCommand})) {
      registry.registerCommand(${relaunchCommand}, (accessor) => readNativeHost(accessor).relaunch());
    }`
    : "";

  return `;((readRegistry, readNativeHost) => {
  try {
    const registry = readRegistry();${registerRelaunch}
    if (!registry.getCommand(${stateCommand})) {
      registry.registerCommand(${stateCommand}, (accessor) => {
        let canRelaunch = false;
        try {
          canRelaunch = !!registry.getCommand(${relaunchCommand}) && typeof readNativeHost(accessor)?.relaunch === "function";
        } catch (error) {
          console.warn("Custom Patch could not resolve the VS Code relaunch service", error);
        }
        return { revision: $vscodeCustomPatchRevision, canRelaunch };
      });
    }
  } catch (error) {
    console.warn("Custom Patch could not register its workbench commands", error);
  }
})(() => ${registry}, ${readNativeHost});`;
}

export function isWorkbenchRevision(revision: unknown): revision is string {
  if (typeof revision !== "string" || revision.length !== SHA256_BASE64_LENGTH) return false;
  return unpaddedBase64(Buffer.from(revision, "base64")) === revision;
}

export function appendWorkbenchState(
  patched: string,
  markers: { start: string; end: string },
  rendererSource: string,
): string {
  const tail = `");${markers.end}`;
  const prefix = `${patched}${markers.start};(($vscodeCustomPatchSlot, $vscodeCustomPatchTail, $vscodeCustomPatchRevision) => {\n${rendererSource}\n})(${JSON.stringify(REVISION_SLOT)},${JSON.stringify(tail)},"`;
  return prefix + workbenchChecksum(prefix, REVISION_SLOT, tail) + tail;
}

export function readWorkbenchRevision(bundle: Buffer, endMarker: string): string | undefined {
  const tail = Buffer.from(`");${endMarker}`);
  const revisionEnd = bundle.length - tail.length;
  const revisionStart = revisionEnd - REVISION_SLOT.length;
  if (revisionStart < 0 || !bundle.subarray(revisionEnd).equals(tail)) return undefined;
  const revision = bundle.subarray(revisionStart, revisionEnd).toString("utf8");
  const expectedRevision = workbenchChecksum(
    bundle.subarray(0, revisionStart),
    REVISION_SLOT,
    tail,
  );
  return revision === expectedRevision ? revision : undefined;
}

export function workbenchChecksum(...chunks: (string | Buffer)[]): string {
  const hash = createHash("sha256");
  for (const chunk of chunks) hash.update(chunk);
  return unpaddedBase64(hash.digest());
}

function unpaddedBase64(bytes: Buffer): string {
  return bytes.toString("base64").replace(/=+$/, "");
}

function uniqueIdentifier(source: string, pattern: RegExp): string | undefined {
  const matches = [...source.matchAll(pattern)];
  return matches.length === 1 ? matches[0]?.[1] : undefined;
}
