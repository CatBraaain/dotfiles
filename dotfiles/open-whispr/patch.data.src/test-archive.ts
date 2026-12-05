import { createHash } from "node:crypto";

export const AUDIO_CHUNK_PATH = "src/dist/assets/index-abc.js";
export const KEYWORDS_CHUNK_PATH = "src/dist/assets/settingsStore-abc.js";
export const PACKAGE_JSON = '{"name":"open-whispr","version":"9.9.9"}';
export const AUDIO_CHUNK =
  "function G(){return {}}var ac=class{constructor(){this.mediaRecorder=null}" +
  'getWhisperPrompt(e=G(),t="dictionary entry, snippet trigger"){return t}};export{ac};';
export const KEYWORDS_CHUNK =
  "var cap=900;function usesKeywords(e){return typeof e==`string`&&e.trim()===`gpt-transcribe`}" +
  'function terms(e){return e.split(", ")}function Wa(e){return terms(e).slice(0,cap)}export{Wa};';
const BLOCK_SIZE = 4 * 1024 * 1024;

type Entry = {
  size: number;
  offset: string;
  integrity: {
    algorithm: string;
    hash: string;
    blockSize: number;
    blocks: string[];
  };
};
type Node = {
  files?: Record<string, Node>;
  size?: number;
  offset?: string;
  integrity?: Entry["integrity"];
};

function integrityOf(content: Buffer): Entry["integrity"] {
  const hash = createHash("sha256").update(content).digest("hex");
  return { algorithm: "SHA256", hash, blockSize: BLOCK_SIZE, blocks: [hash] };
}

export function buildArchive(files: [path: string, text: string][]): Buffer {
  const header: Node = { files: {} };
  const contents: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of files) {
    const content = Buffer.from(text);
    const segments = path.split("/");
    let dir = header.files!;
    for (const segment of segments.slice(0, -1)) {
      dir[segment] ??= { files: {} };
      dir = dir[segment].files!;
    }
    dir[segments.at(-1)!] = {
      size: content.length,
      offset: String(offset),
      integrity: integrityOf(content),
    };
    contents.push(content);
    offset += content.length;
  }
  const dataLength = offset;

  const json = Buffer.from(JSON.stringify(header));
  const paddingLength = (4 - (json.length % 4)) % 4;
  const payloadLength = 4 + json.length + paddingLength;
  const headerLength = 4 + payloadLength;
  const archive = Buffer.alloc(8 + headerLength + dataLength);
  archive.writeUInt32LE(4, 0);
  archive.writeUInt32LE(headerLength, 4);
  archive.writeUInt32LE(payloadLength, 8);
  archive.writeUInt32LE(json.length, 12);
  json.copy(archive, 16);
  let position = 8 + headerLength;
  for (const content of contents) {
    content.copy(archive, position);
    position += content.length;
  }
  return archive;
}

export const PATCHABLE_ARCHIVE = (): Buffer =>
  buildArchive([
    ["package.json", PACKAGE_JSON],
    ["assets/before.txt", "before"],
    [AUDIO_CHUNK_PATH, AUDIO_CHUNK],
    [KEYWORDS_CHUNK_PATH, KEYWORDS_CHUNK],
    ["assets/after.txt", "after"],
  ]);
