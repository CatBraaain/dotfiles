import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "bun:test";
import {
  backupDirFor,
  defaultAsarPath,
  formatOutcome,
  runPatchHook,
  type HookTarget,
} from "./hook";
import { backupKeyOf, inspectArchive, promptHashOf } from "./patch";
import { STT_PROMPT } from "./stt-prompt";
import {
  AUDIO_CHUNK,
  AUDIO_CHUNK_PATH,
  KEYWORDS_CHUNK,
  KEYWORDS_CHUNK_PATH,
  PACKAGE_JSON,
  PATCHABLE_ARCHIVE,
  buildArchive,
} from "./test-archive";

const OTHER_PROMPT = "別のプロンプト。";
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ow-patch-hook-"));
  tempDirs.push(dir);
  return dir;
}

function targetWith(asar: Buffer | undefined): {
  target: HookTarget;
  env: Record<string, string>;
} {
  const dir = tempDir();
  const asarPath = join(dir, "resources", "app.asar");
  if (asar) {
    mkdirSync(join(dir, "resources"));
    writeFileSync(asarPath, asar);
  }
  return {
    target: { platform: "linux", asarPath },
    env: { XDG_DATA_HOME: join(dir, "data"), HOME: dir },
  };
}

const runOnce = (
  target: HookTarget,
  env: Record<string, string>,
  prompt = STT_PROMPT,
) => runPatchHook({ platform: "linux", env, prompt, targets: [target] })[0]!;

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("openwhispr patch apply hook", () => {
  it("skips a target whose OpenWhispr is not installed", () => {
    const { target, env } = targetWith(undefined);
    const outcome = runOnce(target, env);
    assert.equal(outcome.status, "skipped");
    assert.match(outcome.detail, /not installed/);
  });

  it("only patches a managed archive at the default Linux path", () => {
    const env = { XDG_DATA_HOME: tempDir() };
    const asar = defaultAsarPath("linux", env);
    const app = dirname(dirname(asar));
    const original = PATCHABLE_ARCHIVE();
    const apply = () =>
      runPatchHook({ platform: "linux", env, prompt: STT_PROMPT })[0];
    mkdirSync(dirname(asar), { recursive: true });
    writeFileSync(asar, original);
    writeFileSync(join(app, "open-whispr-app"), "fixture executable");
    const unmanaged = apply();
    assert.equal(unmanaged?.status, "error");
    assert.match(unmanaged.detail, /not a managed OpenWhispr installation/);
    assert.deepEqual(readFileSync(asar), original);

    writeFileSync(join(app, ".dotfiles-openwhispr-tag"), "v9.9.9\n");
    assert.equal(apply()?.status, "applied");
    assert.equal(
      inspectArchive(readFileSync(asar)).marker?.promptHash,
      promptHashOf(STT_PROMPT),
    );
  });

  it.skipIf(process.platform === "win32")(
    "does not follow a linked resources directory at the default Linux path",
    () => {
      const env = { XDG_DATA_HOME: tempDir() };
      const app = dirname(dirname(defaultAsarPath("linux", env)));
      const external = tempDir();
      const original = PATCHABLE_ARCHIVE();
      writeFileSync(join(external, "app.asar"), original);
      mkdirSync(app, { recursive: true });
      writeFileSync(join(app, ".dotfiles-openwhispr-tag"), "v9.9.9\n");
      writeFileSync(join(app, "open-whispr-app"), "fixture executable");
      symlinkSync(external, join(app, "resources"), "dir");

      const [outcome] = runPatchHook({
        platform: "linux",
        env,
        prompt: STT_PROMPT,
      });
      assert.equal(outcome?.status, "error");
      assert.deepEqual(readFileSync(join(external, "app.asar")), original);
    },
  );

  it("reports an error when the asar exists but cannot be read", () => {
    const { target, env } = targetWith(PATCHABLE_ARCHIVE());
    chmodSync(target.asarPath, 0o000);
    try {
      assert.equal(runOnce(target, env).status, "error");
    } finally {
      chmodSync(target.asarPath, 0o644);
    }
  });

  it("patches an installed asar with the declared prompt and keeps the original as a backup", () => {
    const original = PATCHABLE_ARCHIVE();
    const { target, env } = targetWith(original);
    const outcome = runOnce(target, env);
    assert.equal(outcome.status, "applied");
    const inspection = inspectArchive(readFileSync(target.asarPath));
    assert.equal(inspection.marker?.promptHash, promptHashOf(STT_PROMPT));
    const backupPath = join(
      backupDirFor("linux", env, "9.9.9", backupKeyOf(original)),
      "app.asar",
    );
    assert.ok(existsSync(backupPath), `backup not found: ${backupPath}`);
    assert.deepEqual(readFileSync(backupPath), original);
  });

  it("reports unchanged when the declared prompt is already applied", () => {
    const { target, env } = targetWith(PATCHABLE_ARCHIVE());
    runOnce(target, env);
    const outcome = runOnce(target, env);
    assert.equal(outcome.status, "unchanged");
  });

  it("re-patches with the new prompt when the declared prompt changed", () => {
    const original = PATCHABLE_ARCHIVE();
    const { target, env } = targetWith(original);
    runOnce(target, env, OTHER_PROMPT);
    const outcome = runOnce(target, env);
    assert.equal(outcome.status, "applied");
    assert.match(outcome.detail, /re-patched with prompt/);
    const inspection = inspectArchive(readFileSync(target.asarPath));
    assert.equal(inspection.marker?.promptHash, promptHashOf(STT_PROMPT));
    assert.equal(inspection.marker?.backupKey, backupKeyOf(original));
  });

  it("reports prepared with the install hint when the asar cannot be replaced", () => {
    const { target, env } = targetWith(PATCHABLE_ARCHIVE());
    chmodSync(join(target.asarPath, ".."), 0o555);
    try {
      const outcome = runOnce(target, env);
      assert.equal(outcome.status, "prepared");
      assert.match(
        outcome.detail,
        /check that the user can write to the resources directory, then retry/,
      );
      assert.doesNotMatch(outcome.detail, /sudo/);
      assert.equal(
        inspectArchive(readFileSync(target.asarPath)).marker,
        undefined,
      );
    } finally {
      chmodSync(join(target.asarPath, ".."), 0o755);
    }
  });

  it("reports an error and leaves the asar untouched when an anchor is missing", () => {
    const other = buildArchive([
      ["package.json", PACKAGE_JSON],
      ["src/dist/assets/index-x.js", "export{};"],
      [KEYWORDS_CHUNK_PATH, KEYWORDS_CHUNK],
    ]);
    const { target, env } = targetWith(other);
    const outcome = runOnce(target, env);
    assert.equal(outcome.status, "error");
    assert.match(outcome.detail, /anchors not found/);
    assert.deepEqual(readFileSync(target.asarPath), other);
  });

  it("reports an error when only one chunk carries the marker", () => {
    const partial = buildArchive([
      ["package.json", PACKAGE_JSON],
      [
        AUDIO_CHUNK_PATH,
        `${AUDIO_CHUNK}\n/* ow-local-patch v1 0123456789ab abcdef01 */\n`,
      ],
      [KEYWORDS_CHUNK_PATH, KEYWORDS_CHUNK],
    ]);
    const { target, env } = targetWith(partial);
    const outcome = runOnce(target, env);
    assert.equal(outcome.status, "error");
    assert.match(outcome.detail, /partially patched/);
  });

  it("prints one line per target and joins a multi-line hint with semicolons", () => {
    const line = formatOutcome({
      target: { platform: "linux", asarPath: "/x/app.asar" },
      status: "prepared",
      detail:
        "cannot write /x/app.asar\ncheck that the user can write to the resources directory, then retry",
    });
    assert.equal(line.split("\n").length, 1);
    assert.equal(
      line,
      "status=prepared code=OK target=linux detail=cannot write /x/app.asar; check that the user can write to the resources directory, then retry",
    );
  });
});
