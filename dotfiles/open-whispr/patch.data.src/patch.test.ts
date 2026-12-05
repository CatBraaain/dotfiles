import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "bun:test";
import {
  MAX_PROMPT_LENGTH,
  backupKeyOf,
  inspectArchive,
  listPackedFiles,
  parseArchive,
  patchArchive,
  promptHashOf,
  readEntry,
  unpatchArchive,
  verifyArchive,
} from "./patch";
import {
  AUDIO_CHUNK,
  AUDIO_CHUNK_PATH,
  KEYWORDS_CHUNK,
  KEYWORDS_CHUNK_PATH,
  PACKAGE_JSON,
  PATCHABLE_ARCHIVE,
  buildArchive,
} from "./test-archive";

const PROMPT = "技術の話題。pi、tmux、worktree。";

function textOf(archive: Buffer, path: string): string {
  const parsed = parseArchive(archive);
  const file = listPackedFiles(parsed.header).find(
    (candidate) => candidate.path === path,
  );
  assert.ok(file, `missing entry: ${path}`);
  return readEntry(archive, parsed, file.entry).toString("utf8");
}

describe("openwhispr asar patch", () => {
  it("reports an unpatched archive with the anchors it found", () => {
    const inspection = inspectArchive(PATCHABLE_ARCHIVE());
    assert.equal(inspection.version, "9.9.9");
    assert.equal(inspection.audioClassName, "ac");
    assert.equal(inspection.audioChunkPath, AUDIO_CHUNK_PATH);
    assert.equal(inspection.keywordsFunctionName, "Wa");
    assert.equal(inspection.keywordsChunkPath, KEYWORDS_CHUNK_PATH);
    assert.equal(inspection.marker, undefined);
    assert.equal(inspection.isPartial, false);
  });

  it("appends the prompt override and the keywords override after the original code", () => {
    const { patched, backupKey, promptHash } = patchArchive(
      PATCHABLE_ARCHIVE(),
      PROMPT,
    );
    const marker = `/* ow-local-patch v1 ${backupKey} ${promptHash} */`;
    assert.equal(
      textOf(patched, AUDIO_CHUNK_PATH),
      `${AUDIO_CHUNK}\n${marker}\nac.prototype.getWhisperPrompt = function () { return ${JSON.stringify(PROMPT)}; };\n`,
    );
    assert.equal(
      textOf(patched, KEYWORDS_CHUNK_PATH),
      `${KEYWORDS_CHUNK}\n${marker}\nWa = () => [];\n`,
    );
    assert.equal(backupKey, backupKeyOf(PATCHABLE_ARCHIVE()));
    assert.equal(promptHash, promptHashOf(PROMPT));
  });

  it("runs the appended overrides through the original ESM exports", async () => {
    const original = PATCHABLE_ARCHIVE();
    const { patched } = patchArchive(original, PROMPT);
    const load = (asar: Buffer, path: string) =>
      import(
        `data:text/javascript;base64,${Buffer.from(textOf(asar, path)).toString("base64")}`
      );
    const before = await load(original, AUDIO_CHUNK_PATH);
    const after = await load(patched, AUDIO_CHUNK_PATH);
    assert.equal(
      new before.ac().getWhisperPrompt(),
      "dictionary entry, snippet trigger",
    );
    assert.equal(
      new after.ac().getWhisperPrompt({}, "another dictionary entry"),
      PROMPT,
    );
    assert.deepEqual(
      (await load(original, KEYWORDS_CHUNK_PATH)).Wa(
        "dictionary entry, snippet trigger",
      ),
      ["dictionary entry", "snippet trigger"],
    );
    assert.deepEqual(
      (await load(patched, KEYWORDS_CHUNK_PATH)).Wa(
        "dictionary entry, snippet trigger",
      ),
      [],
    );
  });

  it("keeps the files around the chunks readable at their shifted offsets", () => {
    const { patched } = patchArchive(PATCHABLE_ARCHIVE(), PROMPT);
    assert.equal(textOf(patched, "package.json"), PACKAGE_JSON);
    assert.equal(textOf(patched, "assets/before.txt"), "before");
    assert.equal(textOf(patched, "assets/after.txt"), "after");
    assert.deepEqual(verifyArchive(patched), []);
  });

  it("records the marker so the patched archive is recognised as applied", () => {
    const { patched, backupKey, promptHash } = patchArchive(
      PATCHABLE_ARCHIVE(),
      PROMPT,
    );
    const inspection = inspectArchive(patched);
    assert.deepEqual(inspection.marker, { backupKey, promptHash });
    assert.equal(inspection.isPartial, false);
    assert.equal(inspection.audioClassName, "ac");
    assert.throws(() => patchArchive(patched, PROMPT), /already patched/);
  });

  it("makes the override return null when the declared prompt is empty", () => {
    const { patched } = patchArchive(PATCHABLE_ARCHIVE(), "  ");
    assert.match(textOf(patched, AUDIO_CHUNK_PATH), /return null;/);
  });

  it("rejects 891 UTF-16 code units and accepts 890 after trimming", () => {
    const limit = "あ".repeat(MAX_PROMPT_LENGTH);
    assert.equal(
      patchArchive(PATCHABLE_ARCHIVE(), ` ${limit} `).promptHash,
      promptHashOf(limit),
    );
    assert.throws(
      () => patchArchive(PATCHABLE_ARCHIVE(), limit + "あ"),
      /patch limit of 890 UTF-16 code units/,
    );
  });

  it("restores the original archive from the markers and verifies it against the recorded key", () => {
    const original = PATCHABLE_ARCHIVE();
    const { patched } = patchArchive(original, PROMPT);
    const { restored, marker } = unpatchArchive(patched);
    assert.deepEqual(restored, original);
    assert.equal(marker.backupKey, backupKeyOf(original));
    assert.deepEqual(verifyArchive(restored), []);
  });

  it("refuses to restore when the restored archive does not match the recorded key", () => {
    const { patched } = patchArchive(PATCHABLE_ARCHIVE(), PROMPT);
    const tampered = Buffer.from(patched);
    const parsed = parseArchive(tampered);
    const before = listPackedFiles(parsed.header).find(
      (file) => file.path === "assets/before.txt",
    )!;
    tampered[parsed.dataOffset + Number(before.entry.offset)] = 0x20;
    assert.throws(
      () => unpatchArchive(tampered),
      /does not match the recorded original/,
    );
  });

  it("refuses an archive whose renderer bundle lacks an anchor", () => {
    const other = buildArchive([
      ["package.json", PACKAGE_JSON],
      ["src/dist/assets/index-x.js", "export{};"],
      [KEYWORDS_CHUNK_PATH, KEYWORDS_CHUNK],
    ]);
    const inspection = inspectArchive(other);
    assert.equal(inspection.audioClassName, undefined);
    assert.throws(() => patchArchive(other, PROMPT), /anchors not found/);
  });

  it("reports a partially patched archive when only one chunk carries the marker", () => {
    const partiallyPatched = buildArchive([
      ["package.json", PACKAGE_JSON],
      [
        AUDIO_CHUNK_PATH,
        `${AUDIO_CHUNK}\n/* ow-local-patch v1 0123456789ab abcdef01 */\nac.prototype.getWhisperPrompt = function () { return null; };\n`,
      ],
      [KEYWORDS_CHUNK_PATH, KEYWORDS_CHUNK],
    ]);
    const inspection = inspectArchive(partiallyPatched);
    assert.equal(inspection.isPartial, true);
    assert.throws(() => unpatchArchive(partiallyPatched), /not patched/);
  });

  it("rejects mismatched prompt hashes even when the original archive key agrees", () => {
    const markerStart = "/* ow-local-patch v1 0123456789ab";
    const archive = buildArchive([
      ["package.json", PACKAGE_JSON],
      [AUDIO_CHUNK_PATH, `${AUDIO_CHUNK}\n${markerStart} abcdef01 */\n`],
      [KEYWORDS_CHUNK_PATH, `${KEYWORDS_CHUNK}\n${markerStart} abcdef02 */\n`],
    ]);
    assert.throws(() => inspectArchive(archive), /patch markers disagree/);
  });

  it("finds the anchors when the minified parameter names differ", () => {
    const renamed = buildArchive([
      ["package.json", PACKAGE_JSON],
      [
        AUDIO_CHUNK_PATH,
        "class Ss{constructor(){this.mediaRecorder=null}" +
          "getWhisperPrompt(t=X(),n=this.getCustomDictionaryPrompt()){return P(n,q(this.getEffectiveSttLanguage(t),t.chineseScriptPreference))}};",
      ],
      [KEYWORDS_CHUNK_PATH, KEYWORDS_CHUNK.replaceAll("Wa", "ji")],
    ]);
    const inspection = inspectArchive(renamed);
    assert.equal(inspection.audioClassName, "Ss");
    assert.equal(inspection.keywordsFunctionName, "ji");
    const { patched } = patchArchive(renamed, PROMPT);
    assert.match(
      textOf(patched, AUDIO_CHUNK_PATH),
      /Ss\.prototype\.getWhisperPrompt = function/,
    );
    assert.match(textOf(patched, KEYWORDS_CHUNK_PATH), /ji = \(\) => \[\];\n$/);
  });

  it("records the new chunk hashes in the header", () => {
    const { patched, promptHash } = patchArchive(PATCHABLE_ARCHIVE(), PROMPT);
    const parsed = parseArchive(patched);
    const chunk = listPackedFiles(parsed.header).find(
      (file) => file.path === AUDIO_CHUNK_PATH,
    );
    const actual = createHash("sha256")
      .update(readEntry(patched, parsed, chunk!.entry))
      .digest("hex");
    assert.equal(chunk?.entry.integrity?.hash, actual);
    assert.equal(promptHash.length, 8);
  });
});
