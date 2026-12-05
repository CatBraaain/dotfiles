import { createHash } from "node:crypto";

const MARKER_PREFIX = "/* ow-local-patch v1";
const MARKER = /\/\* ow-local-patch v1 ([0-9a-f]{12}) ([0-9a-f]{8}) \*\//;
const BACKUP_KEY_HEX_LENGTH = 12;
const PROMPT_HASH_HEX_LENGTH = 8;
const CHUNK_DIR = "src/dist/assets/";
export const MAX_PROMPT_LENGTH = 890;
const AUDIO_MANAGER_CLASS =
  /(?:([$\w]+)=class|class ([$\w]+))\{constructor\(\)\{this\.mediaRecorder=null/g;
const WHISPER_PROMPT_METHOD = /\bgetWhisperPrompt\([^{}]*\)\{return /g;
const KEYWORDS_FUNCTION =
  /\bvar ([$\w]+)=900;function [$\w]+\([$\w]+\)\{[^{}]*`gpt-transcribe`\}function ([$\w]+)\([$\w]+\)\{[^{}]*\}function ([$\w]+)\(([$\w]+)\)\{return \2\(\4\)\.slice\(0,\1\)\}/g;
const ARCHIVE_PREFIX_BYTES = 8;
const JSON_OFFSET_BYTES = 16;
const PICKLE_ALIGNMENT_BYTES = 4;
const STRING_LENGTH_BYTES = 4;
const DEFAULT_INTEGRITY_BLOCK_BYTES = 4 * 1024 * 1024;

type Integrity = {
  algorithm: string;
  hash: string;
  blockSize: number;
  blocks: string[];
};
type AsarEntry = {
  size?: number;
  offset?: string;
  unpacked?: boolean;
  integrity?: Integrity;
  files?: Record<string, AsarEntry>;
};
type AsarArchive = { header: AsarEntry; dataOffset: number };
type PackedFile = { path: string; entry: AsarEntry };
type Replacement = { file: PackedFile; content: Buffer };
type Marker = { backupKey: string; promptHash: string };
export type PatchResult = {
  patched: Buffer;
  backupKey: string;
  promptHash: string;
};
export type Inspection = {
  version: string;
  audioChunkPath?: string;
  audioClassName?: string;
  keywordsChunkPath?: string;
  keywordsFunctionName?: string;
  marker?: Marker;
  isPartial: boolean;
};

export function parseArchive(asar: Buffer): AsarArchive {
  const headerLength = asar.readUInt32LE(4);
  const jsonLength = asar.readUInt32LE(12);
  const json = asar
    .subarray(JSON_OFFSET_BYTES, JSON_OFFSET_BYTES + jsonLength)
    .toString("utf8");
  return {
    header: JSON.parse(json),
    dataOffset: ARCHIVE_PREFIX_BYTES + headerLength,
  };
}

export function listPackedFiles(entry: AsarEntry, prefix = ""): PackedFile[] {
  return Object.entries(entry.files ?? {}).flatMap(([name, child]) => {
    const path = prefix ? `${prefix}/${name}` : name;
    if (child.files) return listPackedFiles(child, path);
    return child.offset === undefined ? [] : [{ path, entry: child }];
  });
}

export function readEntry(
  asar: Buffer,
  archive: AsarArchive,
  entry: AsarEntry,
): Buffer {
  const start = archive.dataOffset + Number(entry.offset);
  return asar.subarray(start, start + (entry.size ?? 0));
}

export function sha256Hex(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function backupKeyOf(asar: Buffer): string {
  return sha256Hex(asar).slice(0, BACKUP_KEY_HEX_LENGTH);
}

export function promptHashOf(prompt: string): string {
  return sha256Hex(prompt).slice(0, PROMPT_HASH_HEX_LENGTH);
}

function blockHashesHex(content: Buffer, blockSize: number): string[] {
  const blockCount = Math.max(1, Math.ceil(content.length / blockSize));
  return Array.from({ length: blockCount }, (_, index) =>
    sha256Hex(content.subarray(index * blockSize, (index + 1) * blockSize)),
  );
}

function integrityFor(
  content: Buffer,
  previous: Integrity | undefined,
): Integrity {
  const blockSize = previous?.blockSize ?? DEFAULT_INTEGRITY_BLOCK_BYTES;
  return {
    algorithm: previous?.algorithm ?? "SHA256",
    hash: sha256Hex(content),
    blockSize,
    blocks: blockHashesHex(content, blockSize),
  };
}

function assertIntegrityMatches(file: PackedFile, content: Buffer): void {
  const integrity = file.entry.integrity;
  if (!integrity) return;
  if (sha256Hex(content) !== integrity.hash) {
    throw new Error(
      `integrity hash of ${file.path} does not match its content: unexpected archive format`,
    );
  }
  const [firstBlock] = blockHashesHex(content, integrity.blockSize);
  if (firstBlock !== integrity.blocks[0]) {
    throw new Error(
      `integrity block format of ${file.path} differs: unexpected archive format`,
    );
  }
}

function serializeArchive(archive: AsarArchive, data: Buffer[]): Buffer {
  const json = Buffer.from(JSON.stringify(archive.header));
  const paddedJsonLength =
    Math.ceil(json.length / PICKLE_ALIGNMENT_BYTES) * PICKLE_ALIGNMENT_BYTES;
  const payloadLength = STRING_LENGTH_BYTES + paddedJsonLength;
  const headerLength = STRING_LENGTH_BYTES + payloadLength;
  const prefix = Buffer.alloc(ARCHIVE_PREFIX_BYTES);
  prefix.writeUInt32LE(STRING_LENGTH_BYTES, 0);
  prefix.writeUInt32LE(headerLength, 4);
  const header = Buffer.alloc(headerLength);
  header.writeUInt32LE(payloadLength, 0);
  header.writeUInt32LE(json.length, 4);
  json.copy(header, STRING_LENGTH_BYTES * 2);
  return Buffer.concat([prefix, header, ...data]);
}

function rebuildArchive(
  asar: Buffer,
  archive: AsarArchive,
  replacements: Replacement[],
): Buffer {
  const sorted = [...replacements].sort(
    (a, b) => Number(a.file.entry.offset) - Number(b.file.entry.offset),
  );
  const deltas = sorted.map((replacement) => ({
    offset: Number(replacement.file.entry.offset),
    delta: replacement.content.length - (replacement.file.entry.size ?? 0),
  }));

  const segments: Buffer[] = [];
  let cursor = archive.dataOffset;
  for (const replacement of sorted) {
    const start = archive.dataOffset + Number(replacement.file.entry.offset);
    const end = start + (replacement.file.entry.size ?? 0);
    if (start < cursor) {
      throw new Error(`replacement ranges overlap at ${replacement.file.path}`);
    }
    segments.push(asar.subarray(cursor, start), replacement.content);
    cursor = end;
  }
  segments.push(asar.subarray(cursor));

  for (const { entry } of listPackedFiles(archive.header)) {
    const oldOffset = Number(entry.offset);
    const shift = deltas
      .filter((delta) => delta.offset < oldOffset)
      .reduce((sum, delta) => sum + delta.delta, 0);
    if (shift !== 0) entry.offset = String(oldOffset + shift);
  }
  for (const replacement of sorted) {
    replacement.file.entry.size = replacement.content.length;
    replacement.file.entry.integrity = integrityFor(
      replacement.content,
      replacement.file.entry.integrity,
    );
  }
  return serializeArchive(archive, segments);
}

function versionOf(asar: Buffer, archive: AsarArchive): string {
  const packageJson = archive.header.files?.["package.json"];
  if (!packageJson) return "unknown";
  try {
    const { version } = JSON.parse(
      readEntry(asar, archive, packageJson).toString("utf8"),
    ) as {
      version?: unknown;
    };
    return typeof version === "string" &&
      /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)
      ? version
      : "unknown";
  } catch {
    return "unknown";
  }
}

function chunkFiles(archive: AsarArchive): PackedFile[] {
  return listPackedFiles(archive.header).filter(
    (file) => file.path.startsWith(CHUNK_DIR) && file.path.endsWith(".js"),
  );
}

function exactlyOne<T>(items: T[], what: string): T | undefined {
  if (items.length > 1) {
    throw new Error(`found ${items.length} matches for ${what}`);
  }
  return items[0];
}

function locateAudioChunk(
  asar: Buffer,
  archive: AsarArchive,
): PackedFile | undefined {
  return exactlyOne(
    chunkFiles(archive).flatMap((file) => {
      const content = readEntry(asar, archive, file.entry).toString("utf8");
      if (
        !exactlyOne(
          [...content.matchAll(WHISPER_PROMPT_METHOD)],
          "Whisper prompt method",
        )
      ) {
        return [];
      }
      return Array.from(content.matchAll(AUDIO_MANAGER_CLASS), () => file);
    }),
    "AudioManager class",
  );
}

function locateKeywordsChunk(
  asar: Buffer,
  archive: AsarArchive,
): PackedFile | undefined {
  return exactlyOne(
    chunkFiles(archive).flatMap((file) =>
      Array.from(
        readEntry(asar, archive, file.entry)
          .toString("utf8")
          .matchAll(KEYWORDS_FUNCTION),
        () => file,
      ),
    ),
    "keyword dictionary function",
  );
}

export function inspectArchive(asar: Buffer): Inspection {
  const archive = parseArchive(asar);
  const audioChunk = locateAudioChunk(asar, archive);
  const keywordsChunk = locateKeywordsChunk(asar, archive);
  const audioText = audioChunk
    ? readEntry(asar, archive, audioChunk.entry).toString("utf8")
    : "";
  const keywordsText = keywordsChunk
    ? readEntry(asar, archive, keywordsChunk.entry).toString("utf8")
    : "";
  const audioMarker = MARKER.exec(audioText);
  const keywordsMarker = MARKER.exec(keywordsText);
  const markers = [audioMarker, keywordsMarker].filter(
    (marker) => marker !== null,
  );
  const [first] = markers;
  if (audioMarker && keywordsMarker && audioMarker[0] !== keywordsMarker[0]) {
    throw new Error("patch markers disagree between the two chunks");
  }
  const [audioClass] = audioText.matchAll(AUDIO_MANAGER_CLASS);
  const [keywordsFunction] = keywordsText.matchAll(KEYWORDS_FUNCTION);
  return {
    version: versionOf(asar, archive),
    audioChunkPath: audioChunk?.path,
    audioClassName: audioClass?.[1] ?? audioClass?.[2],
    keywordsChunkPath: keywordsChunk?.path,
    keywordsFunctionName: keywordsFunction?.[3],
    marker: first ? { backupKey: first[1]!, promptHash: first[2]! } : undefined,
    isPartial: markers.length === 1,
  };
}

export function verifyArchive(asar: Buffer): string[] {
  const archive = parseArchive(asar);
  return listPackedFiles(archive.header).flatMap(({ path, entry }) => {
    if (!entry.integrity) return [];
    return sha256Hex(readEntry(asar, archive, entry)) === entry.integrity.hash
      ? []
      : [path];
  });
}

function patchBlock(
  backupKey: string,
  promptHash: string,
  body: string,
): string {
  return `\n${MARKER_PREFIX} ${backupKey} ${promptHash} */\n${body}\n`;
}

export function patchArchive(asar: Buffer, prompt: string): PatchResult {
  const normalizedPrompt = prompt.trim();
  if (normalizedPrompt.length > MAX_PROMPT_LENGTH) {
    throw new Error(
      `prompt exceeds the patch limit of ${MAX_PROMPT_LENGTH} UTF-16 code units`,
    );
  }
  const archive = parseArchive(asar);
  const audioChunk = locateAudioChunk(asar, archive);
  const keywordsChunk = locateKeywordsChunk(asar, archive);
  if (!audioChunk || !keywordsChunk) {
    throw new Error(
      "patch anchors not found: the renderer bundle changed, refusing to patch",
    );
  }
  const inspection = inspectArchive(asar);
  if (inspection.isPartial || inspection.marker) {
    throw new Error(`already patched: ${inspection.audioChunkPath}`);
  }
  const className = inspection.audioClassName;
  const keywordsFunctionName = inspection.keywordsFunctionName;
  if (!className || !keywordsFunctionName) {
    throw new Error(
      "patch anchors not found: the renderer bundle changed, refusing to patch",
    );
  }
  const audioContent = readEntry(asar, archive, audioChunk.entry);
  const keywordsContent = readEntry(asar, archive, keywordsChunk.entry);
  assertIntegrityMatches(audioChunk, audioContent);
  assertIntegrityMatches(keywordsChunk, keywordsContent);

  const backupKey = backupKeyOf(asar);
  const promptHash = promptHashOf(normalizedPrompt);
  const promptLiteral = JSON.stringify(
    normalizedPrompt.length > 0 ? normalizedPrompt : null,
  );
  const audioBlock = patchBlock(
    backupKey,
    promptHash,
    `${className}.prototype.getWhisperPrompt = function () { return ${promptLiteral}; };`,
  );
  const keywordsBlock = patchBlock(
    backupKey,
    promptHash,
    `${keywordsFunctionName} = () => [];`,
  );
  const patched = rebuildArchive(asar, archive, [
    {
      file: audioChunk,
      content: Buffer.concat([audioContent, Buffer.from(audioBlock)]),
    },
    {
      file: keywordsChunk,
      content: Buffer.concat([keywordsContent, Buffer.from(keywordsBlock)]),
    },
  ]);
  return { patched, backupKey, promptHash };
}

export function unpatchArchive(asar: Buffer): {
  restored: Buffer;
  marker: Marker;
} {
  const archive = parseArchive(asar);
  const inspection = inspectArchive(asar);
  if (!inspection.marker || inspection.isPartial) {
    throw new Error("not patched");
  }
  const replacements: Replacement[] = [];
  for (const path of [
    inspection.audioChunkPath,
    inspection.keywordsChunkPath,
  ]) {
    if (!path) continue;
    const file = listPackedFiles(archive.header).find(
      (candidate) => candidate.path === path,
    );
    if (!file) throw new Error(`patched chunk not found: ${path}`);
    const content = readEntry(asar, archive, file.entry);
    const blockIndex = content.indexOf(MARKER_PREFIX);
    if (blockIndex <= 0 || content[blockIndex - 1] !== 0x0a) {
      throw new Error(`patch marker is not at a block start: ${path}`);
    }
    replacements.push({ file, content: content.subarray(0, blockIndex - 1) });
  }
  const restored = rebuildArchive(asar, archive, replacements);
  if (backupKeyOf(restored) !== inspection.marker.backupKey) {
    throw new Error("restored archive does not match the recorded original");
  }
  return { restored, marker: inspection.marker };
}
