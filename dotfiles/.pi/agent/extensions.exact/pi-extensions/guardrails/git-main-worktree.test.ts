import assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it, spyOn } from "bun:test";
import { resolveGitMainWorktreePath, resolveGitMainWorktreePathAsync } from "./config.ts";
import * as gitMainWorktree from "./git-main-worktree.ts";
import {
  hasGitExecutableInPath,
  hasGitOverrideEnvironment,
  isValidHeadContent,
  mainWorktreePathForCommonDir,
  parseCommonDirTarget,
  parseGitFileTarget,
  resolveGitReferencePath,
} from "./git-main-worktree.ts";

const GIT_OVERRIDE_KEYS = [
  "GIT_DIR",
  "GIT_COMMON_DIR",
  "GIT_WORK_TREE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_TEST_ASSUME_DIFFERENT_OWNER",
] as const;

function withTempWorkspace(
  testBody: (workspacePath: string) => Promise<void> | void,
): () => Promise<void> {
  return async () => {
    const workspacePath = realpathSync.native(mkdtempSync(join(tmpdir(), "guardrail-git-wt-")));
    try {
      await testBody(workspacePath);
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }
  };
}

function runGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: env ?? process.env,
  });
}

function oracleMainWorktree(cwd: string, env?: NodeJS.ProcessEnv): string | undefined {
  try {
    const output = runGit(cwd, ["worktree", "list", "--porcelain"], env);
    const firstLine = output.split(/\r?\n/).find((line) => line.startsWith("worktree "));
    return firstLine === undefined ? undefined : resolve(firstLine.slice("worktree ".length));
  } catch {
    return undefined;
  }
}

function createCommittedRepository(repoPath: string, extraInitArgs: string[] = []): void {
  runGit(tmpdir(), ["init", ...extraInitArgs, repoPath]);
  runGit(repoPath, ["config", "user.email", "guardrail@example.com"]);
  runGit(repoPath, ["config", "user.name", "Guardrail"]);
  writeFileSync(join(repoPath, "README.md"), "initial\n");
  runGit(repoPath, ["add", "README.md"]);
  runGit(repoPath, ["commit", "-m", "initial"]);
}

describe("resolveGitMainWorktreePath", () => {
  const savedEnv = new Map<string, string | undefined>();
  let savedEnvKeys: string[] = [];

  beforeEach(() => {
    savedEnv.clear();
    savedEnvKeys = [
      ...new Set([
        ...GIT_OVERRIDE_KEYS,
        ...Object.keys(process.env).filter((key) => key.toUpperCase().startsWith("GIT_CONFIG_")),
      ]),
    ];
    for (const key of savedEnvKeys) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of savedEnvKeys) {
      const previous = savedEnv.get(key);
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });

  it(
    "matches git worktree list for a normal repository root",
    withTempWorkspace(async (workspace) => {
      const repoPath = join(workspace, "repo");
      createCommittedRepository(repoPath);
      const expected = oracleMainWorktree(repoPath);

      const syncSpy = spyOn(childProcess, "execFileSync");
      const asyncSpy = spyOn(childProcess, "execFile");
      try {
        assert.equal(resolveGitMainWorktreePath(repoPath), expected);
        assert.equal(await resolveGitMainWorktreePathAsync(repoPath), expected);
        const expectedSyncCalls = process.platform === "win32" ? 1 : 0;
        assert.equal(syncSpy.mock.calls.length, expectedSyncCalls);
        assert.equal(asyncSpy.mock.calls.length, 1);
      } finally {
        syncSpy.mockRestore();
        asyncSpy.mockRestore();
      }
    }),
  );

  it(
    "matches git worktree list for a normal repository subdirectory",
    withTempWorkspace(async (workspace) => {
      const repoPath = join(workspace, "repo");
      createCommittedRepository(repoPath);
      const nestedDir = join(repoPath, "src", "nested");
      mkdirSync(nestedDir, { recursive: true });
      const expected = oracleMainWorktree(nestedDir);

      const syncSpy = spyOn(childProcess, "execFileSync");
      const asyncSpy = spyOn(childProcess, "execFile");
      try {
        assert.equal(resolveGitMainWorktreePath(nestedDir), expected);
        assert.equal(await resolveGitMainWorktreePathAsync(nestedDir), expected);
        const expectedSyncCalls = process.platform === "win32" ? 1 : 0;
        assert.equal(syncSpy.mock.calls.length, expectedSyncCalls);
        assert.equal(asyncSpy.mock.calls.length, 1);
      } finally {
        syncSpy.mockRestore();
        asyncSpy.mockRestore();
      }
    }),
  );

  it(
    "matches git worktree list from inside .git through the Git CLI fallback",
    withTempWorkspace(async (workspace) => {
      const repoPath = join(workspace, "repo");
      createCommittedRepository(repoPath);
      const dotGitDir = join(repoPath, ".git");
      const objectsDir = join(dotGitDir, "objects");
      const expectedAtDotGit = oracleMainWorktree(dotGitDir);
      const expectedAtObjects = oracleMainWorktree(objectsDir);

      const syncSpy = spyOn(childProcess, "execFileSync");
      const asyncSpy = spyOn(childProcess, "execFile");
      try {
        assert.equal(resolveGitMainWorktreePath(dotGitDir), expectedAtDotGit);
        assert.equal(resolveGitMainWorktreePath(objectsDir), expectedAtObjects);
        assert.equal(await resolveGitMainWorktreePathAsync(objectsDir), expectedAtObjects);
        assert.equal(syncSpy.mock.calls.length, 2);
        assert.equal(asyncSpy.mock.calls.length, 1);
      } finally {
        syncSpy.mockRestore();
        asyncSpy.mockRestore();
      }
    }),
  );

  it(
    "matches git worktree list for a repository with an unsupported repository format",
    withTempWorkspace((workspace) => {
      const repoPath = join(workspace, "repo");
      createCommittedRepository(repoPath);
      runGit(repoPath, ["config", "core.repositoryFormatVersion", "999"]);
      const expected = oracleMainWorktree(repoPath);

      assert.equal(expected, undefined);
      assert.equal(gitMainWorktree.resolveGitMainWorktreeFromFs(repoPath), undefined);
      assert.equal(resolveGitMainWorktreePath(repoPath), expected);
    }),
  );

  it(
    "falls back to Git for a repository with an extension the filesystem resolver cannot validate",
    withTempWorkspace((workspace) => {
      const repoPath = join(workspace, "repo");
      createCommittedRepository(repoPath);
      runGit(repoPath, ["config", "core.repositoryFormatVersion", "1"]);
      runGit(repoPath, ["config", "extensions.futureFeature", "true"]);

      assert.equal(oracleMainWorktree(repoPath), undefined);
      assert.deepEqual(gitMainWorktree.resolveGitMainWorktreeFromFsWithDetails(repoPath), {
        status: "fallback",
      });
      assert.equal(gitMainWorktree.resolveGitMainWorktreeFromFs(repoPath), undefined);
      assert.equal(resolveGitMainWorktreePath(repoPath), undefined);
    }),
  );

  it(
    "falls back to Git for a valid supported repository extension",
    withTempWorkspace((workspace) => {
      const repoPath = join(workspace, "repo");
      createCommittedRepository(repoPath);
      runGit(repoPath, ["config", "core.repositoryFormatVersion", "1"]);
      runGit(repoPath, ["config", "extensions.worktreeConfig", "true"]);
      const expected = oracleMainWorktree(repoPath);

      assert.equal(expected, repoPath);
      assert.deepEqual(gitMainWorktree.resolveGitMainWorktreeFromFsWithDetails(repoPath), {
        status: "fallback",
      });
      assert.equal(resolveGitMainWorktreePath(repoPath), expected);
    }),
  );

  it(
    "falls back to Git when the repository config uses unsupported syntax",
    withTempWorkspace((workspace) => {
      const repoPath = join(workspace, "repo");
      createCommittedRepository(repoPath);
      const configPath = join(repoPath, ".git", "config");
      const config = readFileSync(configPath, "utf8");
      writeFileSync(configPath, `${config}invalid = "unterminated\n`);

      assert.equal(oracleMainWorktree(repoPath), undefined);
      assert.equal(
        gitMainWorktree.resolveGitMainWorktreeFromFsWithDetails(repoPath)?.status,
        "fallback",
      );
      assert.equal(resolveGitMainWorktreePath(repoPath), undefined);
    }),
  );

  it(
    "falls back to Git for config sections and settings that can change repository discovery",
    withTempWorkspace((workspace) => {
      const cases = [
        {
          name: "legacy extension subsection",
          config: "[core]\nrepositoryformatversion = 1\n[extensions.sub]\nfuture = true\n",
        },
        {
          name: "core subsection",
          config:
            '[core]\nrepositoryformatversion = 999\n[core "sub"]\nrepositoryformatversion = 0\n',
        },
        { name: "invalid core boolean", config: "[core]\nbare = maybe\n" },
        { name: "core worktree", config: "[core]\nworktree = ../missing\n" },
      ];

      for (const testCase of cases) {
        const repoPath = join(workspace, testCase.name.replaceAll(" ", "-"));
        createCommittedRepository(repoPath);
        writeFileSync(join(repoPath, ".git", "config"), testCase.config);

        const expected = oracleMainWorktree(repoPath);
        assert.equal(
          gitMainWorktree.resolveGitMainWorktreeFromFsWithDetails(repoPath)?.status,
          "fallback",
          testCase.name,
        );
        assert.equal(resolveGitMainWorktreePath(repoPath), expected, testCase.name);
      }
    }),
  );

  it(
    "falls back to Git when included config can affect repository discovery",
    withTempWorkspace((workspace) => {
      const repoPath = join(workspace, "repo");
      createCommittedRepository(repoPath);
      writeFileSync(join(repoPath, ".git", "config"), "[include]\npath = included.conf\n");
      writeFileSync(join(repoPath, ".git", "included.conf"), "[broken\n");

      assert.equal(oracleMainWorktree(repoPath), undefined);
      assert.equal(
        gitMainWorktree.resolveGitMainWorktreeFromFsWithDetails(repoPath)?.status,
        "fallback",
      );
      assert.equal(resolveGitMainWorktreePath(repoPath), undefined);
    }),
  );

  it(
    "matches git worktree list for a reftable repository",
    withTempWorkspace((workspace) => {
      const reftableRepo = join(workspace, "reftable-repo");
      createCommittedRepository(reftableRepo, ["--ref-format=reftable"]);
      const expected = oracleMainWorktree(reftableRepo);

      assert.equal(resolveGitMainWorktreePath(reftableRepo), expected);
    }),
  );

  it(
    "falls back to Git for invalid symbolic HEAD references and accepts trailing lines",
    withTempWorkspace((workspace) => {
      const repoPath = join(workspace, "repo");
      createCommittedRepository(repoPath);
      const headPath = join(repoPath, ".git", "HEAD");
      const validHead = readFileSync(headPath, "utf8");

      writeFileSync(headPath, "ref: foo\n");
      assert.equal(oracleMainWorktree(repoPath), undefined);
      assert.equal(
        gitMainWorktree.resolveGitMainWorktreeFromFsWithDetails(repoPath)?.status,
        "fallback",
      );
      assert.equal(resolveGitMainWorktreePath(repoPath), undefined);

      writeFileSync(headPath, `${validHead}second-line\n`);
      const expected = oracleMainWorktree(repoPath);
      assert.equal(expected, repoPath);
      assert.equal(resolveGitMainWorktreePath(repoPath), expected);
    }),
  );

  it.skipIf(process.platform === "win32")(
    "falls back to Git when HEAD is a symbolic link",
    withTempWorkspace((workspace) => {
      const repoPath = join(workspace, "repo");
      createCommittedRepository(repoPath);
      const headPath = join(repoPath, ".git", "HEAD");
      const targetPath = join(repoPath, ".git", "HEAD.target");
      writeFileSync(targetPath, readFileSync(headPath));
      rmSync(headPath);
      symlinkSync(targetPath, headPath);

      assert.equal(oracleMainWorktree(repoPath), undefined);
      assert.equal(
        gitMainWorktree.resolveGitMainWorktreeFromFsWithDetails(repoPath)?.status,
        "fallback",
      );
      assert.equal(resolveGitMainWorktreePath(repoPath), undefined);
    }),
  );

  it(
    "matches git worktree list for a repository with a detached SHA-256 HEAD",
    withTempWorkspace((workspace) => {
      const sha256Repo = join(workspace, "sha256-repo");
      createCommittedRepository(sha256Repo, ["--object-format=sha256"]);
      runGit(sha256Repo, ["checkout", "--detach", "HEAD"]);
      const expected = oracleMainWorktree(sha256Repo);

      assert.equal(resolveGitMainWorktreePath(sha256Repo), expected);
    }),
  );

  it(
    "falls back to Git for linked-worktree metadata with extra trailing newlines",
    withTempWorkspace((workspace) => {
      const mainRepo = join(workspace, "main");
      const linkedGitFile = join(workspace, "linked-gitfile");
      const linkedCommonDir = join(workspace, "linked-commondir");
      createCommittedRepository(mainRepo);
      runGit(mainRepo, ["worktree", "add", linkedGitFile]);
      runGit(mainRepo, ["worktree", "add", linkedCommonDir]);

      const gitFilePath = join(linkedGitFile, ".git");
      const gitFile = readFileSync(gitFilePath, "utf8");
      writeFileSync(gitFilePath, `${gitFile}\n`);
      const expectedGitFile = oracleMainWorktree(linkedGitFile);
      assert.equal(expectedGitFile, mainRepo);
      assert.equal(
        gitMainWorktree.resolveGitMainWorktreeFromFsWithDetails(linkedGitFile)?.status,
        "fallback",
      );
      assert.equal(resolveGitMainWorktreePath(linkedGitFile), expectedGitFile);

      const commonGitFile = readFileSync(join(linkedCommonDir, ".git"), "utf8").trim();
      const linkedGitDirectory = commonGitFile.slice("gitdir: ".length);
      const commonDirPath = join(linkedGitDirectory, "commondir");
      const commonDir = readFileSync(commonDirPath, "utf8");
      writeFileSync(commonDirPath, `${commonDir}\n`);
      const expectedCommonDir = oracleMainWorktree(linkedCommonDir);
      assert.equal(expectedCommonDir, mainRepo);
      assert.equal(
        gitMainWorktree.resolveGitMainWorktreeFromFsWithDetails(linkedCommonDir)?.status,
        "fallback",
      );
      assert.equal(resolveGitMainWorktreePath(linkedCommonDir), expectedCommonDir);
    }),
  );

  it(
    "matches git worktree list for a linked worktree with an absolute gitdir",
    withTempWorkspace(async (workspace) => {
      const mainRepo = join(workspace, "main");
      const linkedWorktree = join(workspace, "linked-abs");
      createCommittedRepository(mainRepo);
      runGit(mainRepo, ["worktree", "add", linkedWorktree]);
      const expected = oracleMainWorktree(linkedWorktree);

      const syncSpy = spyOn(childProcess, "execFileSync");
      try {
        assert.equal(resolveGitMainWorktreePath(linkedWorktree), expected);
        assert.equal(await resolveGitMainWorktreePathAsync(linkedWorktree), expected);
        const expectedSyncCalls = process.platform === "win32" ? 1 : 0;
        assert.equal(syncSpy.mock.calls.length, expectedSyncCalls);
      } finally {
        syncSpy.mockRestore();
      }
    }),
  );

  it(
    "matches git worktree list for a linked worktree with a relative gitdir and subdirectory",
    withTempWorkspace((workspace) => {
      const mainRepo = join(workspace, "main");
      const linkedWorktree = join(workspace, "linked-rel");
      createCommittedRepository(mainRepo);
      runGit(mainRepo, ["worktree", "add", "--relative-paths", linkedWorktree]);
      const nestedDir = join(linkedWorktree, "packages", "app");
      mkdirSync(nestedDir, { recursive: true });

      const expectedRoot = oracleMainWorktree(linkedWorktree);
      const expectedNested = oracleMainWorktree(nestedDir);

      assert.equal(resolveGitMainWorktreePath(linkedWorktree), expectedRoot);
      assert.equal(resolveGitMainWorktreePath(nestedDir), expectedNested);
    }),
  );

  it(
    "matches git worktree list for a submodule root and subdirectory",
    withTempWorkspace((workspace) => {
      const subSource = join(workspace, "sub-source");
      const mainRepo = join(workspace, "main");
      createCommittedRepository(subSource);
      createCommittedRepository(mainRepo);
      runGit(mainRepo, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        subSource,
        "deps/sub",
      ]);

      const submoduleDir = join(mainRepo, "deps", "sub");
      const submoduleNestedDir = join(submoduleDir, "nested");
      mkdirSync(submoduleNestedDir);

      const expectedModuleDir = join(mainRepo, ".git", "modules", "deps", "sub");
      const oracleSubmodule = oracleMainWorktree(submoduleDir);
      const oracleSubmoduleNested = oracleMainWorktree(submoduleNestedDir);

      assert.equal(oracleSubmodule, expectedModuleDir);
      assert.equal(resolveGitMainWorktreePath(submoduleDir), oracleSubmodule);
      assert.equal(resolveGitMainWorktreePath(submoduleNestedDir), oracleSubmoduleNested);
    }),
  );

  it(
    "matches git worktree list for a linked worktree of a submodule",
    withTempWorkspace((workspace) => {
      const subSource = join(workspace, "sub-source");
      const mainRepo = join(workspace, "main");
      createCommittedRepository(subSource);
      createCommittedRepository(mainRepo);
      runGit(mainRepo, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        subSource,
        "deps/sub",
      ]);

      const submoduleDir = join(mainRepo, "deps", "sub");
      const submoduleWorktree = join(workspace, "sub-linked");
      runGit(submoduleDir, ["worktree", "add", submoduleWorktree]);

      const expectedModuleDir = join(mainRepo, ".git", "modules", "deps", "sub");
      const oracleWorktree = oracleMainWorktree(submoduleWorktree);

      assert.equal(oracleWorktree, expectedModuleDir);
      assert.equal(resolveGitMainWorktreePath(submoduleWorktree), oracleWorktree);
    }),
  );

  it(
    "matches git worktree list for a bare repository root, subdirectory, and linked worktree",
    withTempWorkspace((workspace) => {
      const seedRepo = join(workspace, "seed");
      createCommittedRepository(seedRepo);
      const bareRepo = join(workspace, "bare.git");
      runGit(workspace, ["clone", "--bare", seedRepo, bareRepo]);
      const bareSubdir = join(bareRepo, "objects");
      const bareWorktree = join(workspace, "bare-worktree");
      runGit(bareRepo, ["--git-dir", bareRepo, "worktree", "add", bareWorktree]);

      const expectedBareRoot = oracleMainWorktree(bareRepo);
      const expectedBareSubdir = oracleMainWorktree(bareSubdir);
      const expectedBareWorktree = oracleMainWorktree(bareWorktree);

      assert.equal(resolveGitMainWorktreePath(bareRepo), expectedBareRoot);
      assert.equal(resolveGitMainWorktreePath(bareSubdir), expectedBareSubdir);
      assert.equal(resolveGitMainWorktreePath(bareWorktree), expectedBareWorktree);
    }),
  );

  it(
    "matches git worktree list for a bare repository named .git and its linked worktree",
    withTempWorkspace((workspace) => {
      const seedRepo = join(workspace, "seed");
      createCommittedRepository(seedRepo);
      const holderDir = join(workspace, "bare-holder");
      const bareDotGit = join(holderDir, ".git");
      mkdirSync(holderDir);
      runGit(workspace, ["clone", "--bare", seedRepo, bareDotGit]);
      const bareSubdir = join(bareDotGit, "refs");
      const bareWorktree = join(workspace, "bare-dotgit-worktree");
      runGit(bareDotGit, ["--git-dir", bareDotGit, "worktree", "add", bareWorktree]);

      const expectedRoot = oracleMainWorktree(bareDotGit);
      const expectedSubdir = oracleMainWorktree(bareSubdir);
      const expectedWorktree = oracleMainWorktree(bareWorktree);

      assert.equal(expectedRoot, holderDir);
      assert.equal(resolveGitMainWorktreePath(bareDotGit), expectedRoot);
      assert.equal(resolveGitMainWorktreePath(bareSubdir), expectedSubdir);
      assert.equal(resolveGitMainWorktreePath(bareWorktree), expectedWorktree);
    }),
  );

  it(
    "matches git worktree list for a separate-git-dir repository",
    withTempWorkspace((workspace) => {
      const workTree = join(workspace, "sep-work");
      const separateGitDir = join(workspace, "sep-git");
      runGit(workspace, ["init", "--separate-git-dir", separateGitDir, workTree]);
      const nestedDir = join(workTree, "src");
      mkdirSync(nestedDir);

      const expectedWork = oracleMainWorktree(workTree);
      const expectedNested = oracleMainWorktree(nestedDir);

      assert.equal(expectedWork, separateGitDir);
      assert.equal(resolveGitMainWorktreePath(workTree), expectedWork);
      assert.equal(resolveGitMainWorktreePath(nestedDir), expectedNested);
    }),
  );

  it(
    "matches git worktree list when cwd is a symlink to a repository",
    withTempWorkspace((workspace) => {
      const repoPath = join(workspace, "real-repo");
      createCommittedRepository(repoPath);
      const repoSymlink = join(workspace, "repo-link");
      symlinkSync(repoPath, repoSymlink);

      const expected = oracleMainWorktree(repoSymlink);
      assert.equal(resolveGitMainWorktreePath(repoSymlink), expected);
    }),
  );

  it(
    "matches git worktree list when cwd is a symlink to a repository subdirectory",
    withTempWorkspace((workspace) => {
      const repoPath = join(workspace, "real-repo");
      createCommittedRepository(repoPath);
      const subDir = join(repoPath, "dir", "leaf");
      mkdirSync(subDir, { recursive: true });
      const subSymlink = join(workspace, "sub-link");
      symlinkSync(subDir, subSymlink);

      const expected = oracleMainWorktree(subSymlink);
      assert.equal(resolveGitMainWorktreePath(subSymlink), expected);
    }),
  );

  it(
    "returns undefined for broken .git files without ascending to a parent repository",
    withTempWorkspace((workspace) => {
      const parentRepo = join(workspace, "parent");
      createCommittedRepository(parentRepo);

      const nonGitDir = join(workspace, "plain-dir");
      mkdirSync(nonGitDir);

      const brokenCommonGitDir = join(workspace, "broken-commondir-git");
      mkdirSync(brokenCommonGitDir);
      writeFileSync(join(brokenCommonGitDir, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(
        join(brokenCommonGitDir, "commondir"),
        `${join(workspace, "missing-common")}\n`,
      );

      const chainedCommonTarget = join(workspace, "chained-commondir-target");
      mkdirSync(chainedCommonTarget);
      writeFileSync(join(chainedCommonTarget, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(chainedCommonTarget, "commondir"), `${join(parentRepo, ".git")}\n`);

      const chainedCommonGitDir = join(workspace, "chained-commondir-git");
      mkdirSync(chainedCommonGitDir);
      writeFileSync(join(chainedCommonGitDir, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(chainedCommonGitDir, "commondir"), `${chainedCommonTarget}\n`);

      const oversizedContent = `gitdir: ${"a".repeat(64 * 1024)}\n`;

      const brokenCases: { name: string; content: string }[] = [
        { name: "empty", content: "" },
        { name: "missing-prefix", content: `${join(parentRepo, ".git")}\n` },
        { name: "missing-separator-space", content: `gitdir:${join(parentRepo, ".git")}\n` },
        { name: "tab-separator", content: `gitdir:\t${join(parentRepo, ".git")}\n` },
        { name: "multiline", content: `gitdir: ${join(parentRepo, ".git")}\nextra line\n` },
        { name: "missing-target", content: `gitdir: ${join(workspace, "does-not-exist")}\n` },
        { name: "non-git-dir", content: `gitdir: ${nonGitDir}\n` },
        { name: "broken-commondir", content: `gitdir: ${brokenCommonGitDir}\n` },
        { name: "chained-commondir-without-objects", content: `gitdir: ${chainedCommonGitDir}\n` },
        { name: "oversized", content: oversizedContent },
      ];

      for (const testCase of brokenCases) {
        const childDir = join(parentRepo, `broken-${testCase.name}`);
        mkdirSync(childDir);
        writeFileSync(join(childDir, ".git"), testCase.content);

        assert.equal(oracleMainWorktree(childDir), undefined, `oracle: ${testCase.name}`);
        assert.equal(resolveGitMainWorktreePath(childDir), undefined, `case: ${testCase.name}`);
      }
    }),
  );

  it(
    "ignores an empty .git directory and resolves the enclosing repository",
    withTempWorkspace((workspace) => {
      const parentRepo = join(workspace, "parent");
      createCommittedRepository(parentRepo);
      const childDir = join(parentRepo, "child");
      mkdirSync(join(childDir, ".git"), { recursive: true });

      const expected = oracleMainWorktree(childDir);
      assert.equal(expected, parentRepo);
      assert.equal(resolveGitMainWorktreePath(childDir), expected);
    }),
  );

  it(
    "returns undefined outside any Git repository",
    withTempWorkspace(async (workspace) => {
      const expected = oracleMainWorktree(workspace);
      assert.equal(expected, undefined);
      const syncSpy = spyOn(childProcess, "execFileSync");
      const asyncSpy = spyOn(childProcess, "execFile");
      try {
        assert.equal(resolveGitMainWorktreePath(workspace), undefined);
        assert.equal(await resolveGitMainWorktreePathAsync(workspace), undefined);
        const expectedSyncCalls = process.platform === "win32" ? 1 : 0;
        assert.equal(syncSpy.mock.calls.length, expectedSyncCalls);
        assert.equal(asyncSpy.mock.calls.length, 1);
      } finally {
        syncSpy.mockRestore();
        asyncSpy.mockRestore();
      }
    }),
  );

  it(
    "returns undefined for a nonexistent cwd",
    withTempWorkspace(async (workspace) => {
      const missingPath = join(workspace, "does-not-exist");

      assert.equal(resolveGitMainWorktreePath(missingPath), undefined);
      assert.equal(await resolveGitMainWorktreePathAsync(missingPath), undefined);
    }),
  );

  it(
    "returns undefined when cwd is a regular file path",
    withTempWorkspace(async (workspace) => {
      const regularFilePath = join(workspace, "file.txt");
      writeFileSync(regularFilePath, "hello\n");

      assert.equal(resolveGitMainWorktreePath(regularFilePath), undefined);
      assert.equal(await resolveGitMainWorktreePathAsync(regularFilePath), undefined);
    }),
  );

  it(
    "rejects resolveGitMainWorktreePathAsync when signal is already aborted",
    withTempWorkspace(async (workspace) => {
      const controller = new AbortController();
      const abortReason = new Error("aborted before lookup");
      controller.abort(abortReason);

      await assert.rejects(
        () => resolveGitMainWorktreePathAsync(workspace, controller.signal),
        (error) => error === abortReason,
      );
    }),
  );

  it(
    "rejects resolveGitMainWorktreePathAsync when signal aborts immediately after lookup starts",
    withTempWorkspace(async (workspace) => {
      const repoPath = join(workspace, "repo");
      createCommittedRepository(repoPath);
      const controller = new AbortController();
      const abortReason = new Error("aborted during lookup");
      const lookup = resolveGitMainWorktreePathAsync(repoPath, controller.signal);
      controller.abort(abortReason);

      await assert.rejects(lookup, (error) => error === abortReason);
    }),
  );

  it(
    "falls back to git worktree list when GIT_DIR is set",
    withTempWorkspace(async (workspace) => {
      const repoPath = join(workspace, "repo");
      const outsideDir = join(workspace, "outside");
      createCommittedRepository(repoPath);
      mkdirSync(outsideDir);

      const overrideEnv = { ...process.env, GIT_DIR: join(repoPath, ".git") };
      const expected = oracleMainWorktree(outsideDir, overrideEnv);
      assert.equal(expected, repoPath);

      process.env.GIT_DIR = join(repoPath, ".git");
      const syncSpy = spyOn(childProcess, "execFileSync");
      const asyncSpy = spyOn(childProcess, "execFile");
      try {
        assert.equal(resolveGitMainWorktreePath(outsideDir), expected);
        assert.equal(await resolveGitMainWorktreePathAsync(outsideDir), expected);
        assert.equal(syncSpy.mock.calls.length, 1);
        assert.equal(asyncSpy.mock.calls.length, 1);
      } finally {
        syncSpy.mockRestore();
        asyncSpy.mockRestore();
      }
    }),
  );

  it(
    "falls back to git worktree list when GIT_DISCOVERY_ACROSS_FILESYSTEM is set",
    withTempWorkspace(async (workspace) => {
      const repoPath = join(workspace, "repo");
      createCommittedRepository(repoPath);

      process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM = "1";
      const expected = oracleMainWorktree(repoPath);
      const syncSpy = spyOn(childProcess, "execFileSync");
      try {
        assert.equal(resolveGitMainWorktreePath(repoPath), expected);
        assert.equal(syncSpy.mock.calls.length, 1);
      } finally {
        syncSpy.mockRestore();
      }
    }),
  );

  it(
    "uses git when GIT_OBJECT_DIRECTORY is set",
    withTempWorkspace((workspace) => {
      const repoPath = join(workspace, "repo");
      createCommittedRepository(repoPath);
      process.env.GIT_OBJECT_DIRECTORY = join(workspace, "external-objects");
      const expected = oracleMainWorktree(repoPath);
      const syncSpy = spyOn(childProcess, "execFileSync");
      try {
        assert.equal(resolveGitMainWorktreePath(repoPath), expected);
        assert.equal(syncSpy.mock.calls.length, 1);
      } finally {
        syncSpy.mockRestore();
      }
    }),
  );

  it(
    "uses git when an invalid Git config environment override is set",
    withTempWorkspace(async (workspace) => {
      const repoPath = join(workspace, "repo");
      createCommittedRepository(repoPath);
      const previousConfigCount = process.env.GIT_CONFIG_COUNT;
      process.env.GIT_CONFIG_COUNT = "invalid";
      const expected = oracleMainWorktree(repoPath);
      const syncSpy = spyOn(childProcess, "execFileSync");
      const asyncSpy = spyOn(childProcess, "execFile");
      try {
        assert.equal(expected, undefined);
        assert.equal(resolveGitMainWorktreePath(repoPath), expected);
        assert.equal(await resolveGitMainWorktreePathAsync(repoPath), expected);
        assert.equal(syncSpy.mock.calls.length, 1);
        assert.equal(asyncSpy.mock.calls.length, 1);
      } finally {
        syncSpy.mockRestore();
        asyncSpy.mockRestore();
        if (previousConfigCount === undefined) delete process.env.GIT_CONFIG_COUNT;
        else process.env.GIT_CONFIG_COUNT = previousConfigCount;
      }
    }),
  );

  it(
    "does not resolve a repository when git is missing from PATH",
    withTempWorkspace(async (workspace) => {
      const repoPath = join(workspace, "repo");
      createCommittedRepository(repoPath);
      const previousPath = process.env.PATH;
      process.env.PATH = "/missing-git";
      const expected = oracleMainWorktree(repoPath);
      const syncSpy = spyOn(childProcess, "execFileSync");
      const asyncSpy = spyOn(childProcess, "execFile");
      try {
        assert.equal(expected, undefined);
        assert.equal(resolveGitMainWorktreePath(repoPath), expected);
        assert.equal(await resolveGitMainWorktreePathAsync(repoPath), expected);
        assert.equal(syncSpy.mock.calls.length, 1);
        assert.equal(asyncSpy.mock.calls.length, 1);
      } finally {
        syncSpy.mockRestore();
        asyncSpy.mockRestore();
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
      }
    }),
  );

  it(
    "uses git when a repository is not owned by the current user",
    withTempWorkspace(async (workspace) => {
      const repoPath = join(workspace, "repo");
      createCommittedRepository(repoPath);
      const expected = oracleMainWorktree(repoPath);
      const resolution = gitMainWorktree.resolveGitMainWorktreeFromFsWithDetails(repoPath);
      assert.ok(resolution?.status === "resolved");
      const resolverSpy = spyOn(
        gitMainWorktree,
        "resolveGitMainWorktreeFromFsWithDetails",
      ).mockReturnValue({ ...resolution, ownerMismatch: true });
      const syncSpy = spyOn(childProcess, "execFileSync");
      const asyncSpy = spyOn(childProcess, "execFile");
      try {
        assert.equal(resolveGitMainWorktreePath(repoPath), expected);
        assert.equal(await resolveGitMainWorktreePathAsync(repoPath), expected);
        assert.equal(syncSpy.mock.calls.length, 1);
        assert.equal(asyncSpy.mock.calls.length, 1);
      } finally {
        resolverSpy.mockRestore();
        syncSpy.mockRestore();
        asyncSpy.mockRestore();
      }
    }),
  );

  it(
    "uses git for a bare repository candidate when safe.bareRepository is explicit",
    withTempWorkspace((workspace) => {
      const seedRepo = join(workspace, "seed");
      createCommittedRepository(seedRepo);
      const bareRepo = join(workspace, "nested.git");
      runGit(workspace, ["clone", "--bare", seedRepo, bareRepo]);
      const bareSubdirectory = join(bareRepo, "objects");
      const configKeys = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"] as const;
      const previous = configKeys.map((key) => process.env[key]);
      process.env.GIT_CONFIG_COUNT = "1";
      process.env.GIT_CONFIG_KEY_0 = "safe.bareRepository";
      process.env.GIT_CONFIG_VALUE_0 = "explicit";
      const expected = oracleMainWorktree(bareSubdirectory);
      const syncSpy = spyOn(childProcess, "execFileSync");
      try {
        assert.equal(expected, undefined);
        assert.equal(resolveGitMainWorktreePath(bareSubdirectory), expected);
        assert.equal(syncSpy.mock.calls.length, 1);
      } finally {
        syncSpy.mockRestore();
        for (const [index, key] of configKeys.entries()) {
          const value = previous[index];
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    }),
  );

  it(
    "stops at a filesystem boundary like git without GIT_DISCOVERY_ACROSS_FILESYSTEM",
    withTempWorkspace((workspace) => {
      const repoPath = join(workspace, "repo");
      const nestedDirectory = join(repoPath, "nested");
      createCommittedRepository(repoPath);
      mkdirSync(nestedDirectory);
      const boundarySpy = spyOn(gitMainWorktree, "isFilesystemBoundaryBetween").mockReturnValue(
        true,
      );
      try {
        assert.equal(gitMainWorktree.resolveGitMainWorktreeFromFs(nestedDirectory), undefined);
      } finally {
        boundarySpy.mockRestore();
      }
      assert.equal(gitMainWorktree.resolveGitMainWorktreeFromFs(nestedDirectory), repoPath);
      assert.equal(gitMainWorktree.haveDifferentFilesystemDevices(1, 2), true);
      assert.equal(gitMainWorktree.haveDifferentFilesystemDevices(1, 1), false);
    }),
  );

  it.skipIf(process.platform === "win32")(
    "ignores a HEAD fifo instead of blocking on it",
    withTempWorkspace((workspace) => {
      const repoPath = join(workspace, "repo");
      createCommittedRepository(repoPath);
      const dotGitDir = join(repoPath, ".git");
      rmSync(join(dotGitDir, "HEAD"));
      execFileSync("mkfifo", [join(dotGitDir, "HEAD")]);
      assert.equal(resolveGitMainWorktreePath(repoPath), undefined);
    }),
  );
});

describe("git-main-worktree pure parsers", () => {
  it("detects configured Git override environment variables, including empty values", () => {
    assert.equal(hasGitOverrideEnvironment({}), false);
    assert.equal(
      hasGitOverrideEnvironment({
        GIT_DIR: "",
        GIT_COMMON_DIR: "",
        GIT_WORK_TREE: "",
        GIT_CEILING_DIRECTORIES: "",
        GIT_CONFIG_COUNT: "",
        GIT_CONFIG_GLOBAL: "",
      }),
      true,
    );
    for (const key of GIT_OVERRIDE_KEYS) {
      assert.equal(hasGitOverrideEnvironment({ [key]: "/some/path" }), true, `key: ${key}`);
    }
    for (const key of [
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_KEY_0",
      "GIT_CONFIG_GLOBAL",
      "GIT_TEST_ASSUME_DIFFERENT_OWNER",
    ]) {
      assert.equal(hasGitOverrideEnvironment({ [key]: "value" }), true, `key: ${key}`);
    }
  });

  it.skipIf(process.platform === "win32")(
    "checks raw PATH components without normalizing missing directories",
    withTempWorkspace((workspace) => {
      const gitDirectory = join(workspace, "bin");
      mkdirSync(gitDirectory);
      const gitExecutable = join(gitDirectory, "git");
      writeFileSync(gitExecutable, "");
      chmodSync(gitExecutable, 0o755);
      const pathWithMissingParent = `${workspace}/missing/../bin`;

      assert.equal(hasGitExecutableInPath(workspace, gitDirectory), true);
      assert.equal(hasGitExecutableInPath(workspace, pathWithMissingParent), false);
    }),
  );

  it("parses valid .git file targets on POSIX and Windows", () => {
    const validCases: {
      name: string;
      content: string;
      platform: NodeJS.Platform;
      expected: string;
    }[] = [
      {
        name: "posix-no-trailing-newline",
        content: "gitdir: /path/to/x",
        platform: "linux",
        expected: "/path/to/x",
      },
      {
        name: "posix-lf",
        content: "gitdir: /repo/.git\n",
        platform: "linux",
        expected: "/repo/.git",
      },
      {
        name: "posix-crlf",
        content: "gitdir: /path/to/x\r\n",
        platform: "linux",
        expected: "/path/to/x",
      },
      {
        name: "posix-cr",
        content: "gitdir: /path/to/x\r",
        platform: "linux",
        expected: "/path/to/x",
      },
      {
        name: "posix-relative-crlf",
        content: "gitdir: ../main/.git\r\n",
        platform: "linux",
        expected: "../main/.git",
      },
      {
        name: "win32-drive-forward",
        content: "gitdir: C:/Users/dev/repo/.git\r\n",
        platform: "win32",
        expected: "C:/Users/dev/repo/.git",
      },
      {
        name: "win32-drive-backslash",
        content: "gitdir: C:\\Users\\dev\\repo\\.git\r\n",
        platform: "win32",
        expected: "C:\\Users\\dev\\repo\\.git",
      },
      {
        name: "win32-relative-backslash",
        content: "gitdir: ..\\main\\.git\\worktrees\\wt\n",
        platform: "win32",
        expected: "..\\main\\.git\\worktrees\\wt",
      },
      {
        name: "win32-unc-forward",
        content: "gitdir: //server/share/repo/.git\n",
        platform: "win32",
        expected: "//server/share/repo/.git",
      },
      {
        name: "win32-unc-backslash",
        content: "gitdir: \\\\server\\share\\repo\\.git\n",
        platform: "win32",
        expected: "\\\\server\\share\\repo\\.git",
      },
      {
        name: "win32-extended-prefix",
        content: "gitdir: \\\\?\\C:\\repo\\.git\n",
        platform: "win32",
        expected: "\\\\?\\C:\\repo\\.git",
      },
    ];

    for (const testCase of validCases) {
      assert.equal(
        parseGitFileTarget(testCase.content, testCase.platform),
        testCase.expected,
        `case: ${testCase.name}`,
      );
    }
  });

  it("rejects malformed or unsafe .git file targets", () => {
    const invalidCases: { name: string; content: string; platform: NodeJS.Platform }[] = [
      { name: "empty", content: "", platform: "linux" },
      { name: "missing-prefix", content: "/repo/.git\n", platform: "linux" },
      { name: "uppercase-prefix", content: "GITDIR: /repo/.git\n", platform: "linux" },
      { name: "missing-target", content: "gitdir: \n", platform: "linux" },
      { name: "missing-separator-space", content: "gitdir:/repo/.git\n", platform: "linux" },
      { name: "tab-separator", content: "gitdir:\t/repo/.git\n", platform: "linux" },
      { name: "nul-byte", content: "gitdir: /repo/.git\0extra\n", platform: "linux" },
      {
        name: "multiline-extra-line",
        content: "gitdir: /path/to/x\nextra line\n",
        platform: "linux",
      },
      {
        name: "extra-trailing-newline",
        content: "gitdir: /path/to/x\n\n",
        platform: "linux",
      },
      { name: "embedded-cr", content: "gitdir: /path/to/x\rextra", platform: "linux" },
      { name: "win32-posix-root", content: "gitdir: /mnt/c/repo/.git\n", platform: "win32" },
      { name: "win32-msys-root", content: "gitdir: /c/repo/.git\n", platform: "win32" },
      { name: "win32-triple-slash", content: "gitdir: ///repo/.git\n", platform: "win32" },
      { name: "win32-single-backslash-root", content: "gitdir: \\repo\\.git\n", platform: "win32" },
      { name: "win32-incomplete-unc", content: "gitdir: //server-only\n", platform: "win32" },
    ];

    for (const testCase of invalidCases) {
      assert.equal(
        parseGitFileTarget(testCase.content, testCase.platform),
        undefined,
        `case: ${testCase.name}`,
      );
    }
  });

  it("parses valid commondir targets on POSIX and Windows", () => {
    const validCases: {
      name: string;
      content: string;
      platform: NodeJS.Platform;
      expected: string;
    }[] = [
      {
        name: "posix-no-trailing-newline",
        content: "../.git/modules/x",
        platform: "linux",
        expected: "../.git/modules/x",
      },
      { name: "posix-relative-lf", content: "../..\n", platform: "linux", expected: "../.." },
      {
        name: "posix-cr",
        content: "../.git/modules/x\r",
        platform: "linux",
        expected: "../.git/modules/x",
      },
      { name: "win32-relative-crlf", content: "../..\r\n", platform: "win32", expected: "../.." },
      {
        name: "win32-relative-backslash",
        content: "..\\..\r\n",
        platform: "win32",
        expected: "..\\..",
      },
      {
        name: "win32-drive-forward",
        content: "C:/repo/.git\r\n",
        platform: "win32",
        expected: "C:/repo/.git",
      },
      {
        name: "win32-drive-backslash",
        content: "C:\\repo\\.git\n",
        platform: "win32",
        expected: "C:\\repo\\.git",
      },
      {
        name: "win32-unc-forward",
        content: "//server/share/repo/.git\n",
        platform: "win32",
        expected: "//server/share/repo/.git",
      },
    ];

    for (const testCase of validCases) {
      assert.equal(
        parseCommonDirTarget(testCase.content, testCase.platform),
        testCase.expected,
        `case: ${testCase.name}`,
      );
    }
  });

  it("rejects empty, multiline, NUL, or drive-less Windows commondir targets", () => {
    const invalidCases: { name: string; content: string; platform: NodeJS.Platform }[] = [
      { name: "empty", content: "", platform: "linux" },
      { name: "crlf-only", content: "\r\n", platform: "linux" },
      { name: "nul-byte", content: "../..\0\n", platform: "linux" },
      { name: "extra-trailing-newline", content: "../.git/modules/x\n\n", platform: "linux" },
      {
        name: "multiline-extra-line",
        content: "../.git/modules/x\nextra line\n",
        platform: "linux",
      },
      { name: "double-crlf", content: "../.git/modules/x\r\n\r\n", platform: "win32" },
      { name: "win32-posix-root", content: "/home/user/repo/.git\n", platform: "win32" },
    ];

    for (const testCase of invalidCases) {
      assert.equal(
        parseCommonDirTarget(testCase.content, testCase.platform),
        undefined,
        `case: ${testCase.name}`,
      );
    }
  });

  it("resolves Git reference paths using platform-appropriate path semantics", () => {
    assert.equal(
      resolveGitReferencePath("C:\\work\\linked", "C:/repo/.git/worktrees/linked", "win32"),
      "C:\\repo\\.git\\worktrees\\linked",
    );
    assert.equal(
      resolveGitReferencePath("C:\\work\\linked", "..\\main\\.git\\worktrees\\linked", "win32"),
      "C:\\work\\main\\.git\\worktrees\\linked",
    );
    assert.equal(
      resolveGitReferencePath("C:\\work\\linked", "../main/.git/worktrees/linked", "win32"),
      "C:\\work\\main\\.git\\worktrees\\linked",
    );
    assert.equal(
      resolveGitReferencePath("C:\\work\\linked", "//server/share/repo/.git", "win32"),
      "\\\\server\\share\\repo\\.git",
    );
    assert.equal(
      resolveGitReferencePath("C:\\work\\linked", "/mnt/c/repo/.git", "win32"),
      undefined,
    );
    assert.equal(
      resolveGitReferencePath("/work/linked", "../main/.git", "linux"),
      "/work/main/.git",
    );
  });

  it("derives the main worktree path from commonDir with platform-specific .git casing", () => {
    assert.equal(mainWorktreePathForCommonDir("/repo/.git", "linux"), "/repo");
    assert.equal(mainWorktreePathForCommonDir("/repo/.GIT", "linux"), "/repo/.GIT");
    assert.equal(mainWorktreePathForCommonDir("C:\\repo\\.git", "win32"), "C:\\repo");
    assert.equal(mainWorktreePathForCommonDir("C:\\repo\\.GIT", "win32"), "C:\\repo");
    assert.equal(
      mainWorktreePathForCommonDir("/repo/.git/modules/deps/sub", "linux"),
      "/repo/.git/modules/deps/sub",
    );
    assert.equal(mainWorktreePathForCommonDir("/tmp/sep-git", "linux"), "/tmp/sep-git");
  });

  it("accepts symbolic ref and detached SHA-1 or SHA-256 HEAD contents", () => {
    const validHeadContents = [
      "ref: refs/heads/main\n",
      "ref: refs/heads/main\nsecond-line\n",
      "0123456789abcdef0123456789abcdef01234567\n",
      "0123456789ABCDEF0123456789ABCDEF01234567\r\n",
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n",
    ];

    for (const content of validHeadContents) {
      assert.equal(isValidHeadContent(content), true, `content: ${JSON.stringify(content)}`);
    }
  });

  it("rejects malformed HEAD contents", () => {
    const invalidHeadContents = [
      "",
      "\n",
      "ref: \n",
      "ref: foo\n",
      "ref: refs/heads/.invalid\n",
      "0123456789abcdef\n",
      "not-a-valid-head\n",
      "ref: refs/heads/main\0\n",
    ];

    for (const content of invalidHeadContents) {
      assert.equal(isValidHeadContent(content), false, `content: ${JSON.stringify(content)}`);
    }
  });
});
