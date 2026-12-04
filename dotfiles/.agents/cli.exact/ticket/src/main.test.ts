import assert from "node:assert/strict";
import { afterEach, describe, it } from "bun:test";
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { renameStoreFile, StoreDirectory, validateStoreFile } from "./store";

// The CLI project dir (the source tree compiled by cli.build.ts; the same
// sources that run as the deployed `~/.agents/cli/ticket` executable).
const CLI_DIR = join(import.meta.dir, "..");
const homes: string[] = [];

async function ticketHome(...projects: string[]): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "ticket-cli-"));
  homes.push(home);
  await Promise.all(
    [...new Set(["demo", basename(home), ...projects])].map((project) =>
      mkdir(join(home, "projects", project), { recursive: true }),
    ),
  );
  return home;
}

function cliCommand(args: string[]): string[] {
  return process.env.TICKET_DISPATCH_BIN
    ? [process.env.TICKET_DISPATCH_BIN, ...args]
    : [process.execPath, CLI_DIR, ...args];
}

function runAt(home: string, cwd: string, args: string[], extraEnv: Record<string, string> = {}) {
  const result = Bun.spawnSync(cliCommand(args), {
    cwd,
    env: { ...process.env, HOME: home, USERPROFILE: home, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 3_000,
  });
  return {
    code: result.exitCode,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

function run(home: string, args: string[], extraEnv: Record<string, string> = {}) {
  return runAt(home, home, args, extraEnv);
}

function create(home: string, title: string, project = "demo"): string {
  const result = run(home, ["create", JSON.stringify({ title }), "--project", project, "--json"]);
  assert.equal(result.code, 0, result.stderr);
  return (JSON.parse(result.stdout) as { id: string }).id;
}

function ticketPath(home: string, project: string, id: string): string {
  return join(home, ".agents", "tickets", project, `${id}.md`);
}

function createAfter(home: string, title: string, after: string, project = "demo"): string {
  const result = run(home, [
    "create",
    JSON.stringify({ title, after }),
    "--project",
    project,
    "--json",
  ]);
  assert.equal(result.code, 0, result.stderr);
  return (JSON.parse(result.stdout) as { id: string }).id;
}

afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

describe("ticket list project selection", () => {
  it.each(["demo", "other project", "quote's project", "dotted.project"])(
    "uses either project flag for %j",
    async (project) => {
      const home = await ticketHome(project);
      const id = create(home, "selected", project);
      create(home, "wrong", basename(home));
      for (const args of [
        ["-p", project],
        ["--project", project],
      ]) {
        const result = run(home, ["list", "--json", ...args]);
        assert.equal(result.code, 0, result.stderr);
        const tickets = JSON.parse(result.stdout) as Array<{ id: string; title: string }>;
        assert.deepEqual(
          tickets.map((ticket) => ({ id: ticket.id, title: ticket.title })),
          [{ id, title: "selected" }],
        );
        assert.equal(result.stderr, "");
      }
    },
  );

  it.each([true, false])(
    "falls back to the cwd project outside Git (remove Git from PATH: %j)",
    async (hideGit) => {
      const home = await ticketHome();
      const id = create(home, "default", basename(home));
      create(home, "wrong");
      const result = run(home, ["list", "--json"], hideGit ? { PATH: home } : {});
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stderr, "");
      const tickets = JSON.parse(result.stdout) as Array<{ id: string }>;
      assert.deepEqual(
        tickets.map((ticket) => ticket.id),
        [id],
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "only uses Git output within the size limit",
    async () => {
      const gitProject = "git-project";
      const home = await ticketHome(gitProject);
      const gitId = create(home, "from git", gitProject);
      const cwdId = create(home, "from cwd", basename(home));
      const git = join(home, "git");
      for (const [bytes, expected] of [
        [1_048_576, gitId],
        [1_048_577, cwdId],
      ] as const) {
        const program = [
          `#!${process.execPath}`,
          `const prefix = ${JSON.stringify("worktree /example/" + gitProject + "\n")};`,
          `process.stdout.write(prefix + " ".repeat(${bytes} - prefix.length));`,
          'process.stderr.write("diagnostic");',
        ].join("\n");
        await writeFile(git, program, { mode: 0o755 });
        const result = run(home, ["list", "--json"], { PATH: home });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.stderr, "");
        const tickets = JSON.parse(result.stdout) as Array<{ id: string }>;
        assert.deepEqual(
          tickets.map((ticket) => ticket.id),
          [expected],
        );
      }
    },
  );

  it("keeps status filtering and text output with a project flag", async () => {
    const home = await ticketHome();
    const id = create(home, "locked");
    create(home, "open");
    const locked = run(home, ["set", id, '{"status":"locked"}', "-p", "demo"]);
    assert.equal(locked.code, 0, locked.stderr);
    const result = run(home, ["list", "-p", "demo", "-s", "locked"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `${id}\tlocked\tlocked\n`);
  });

  it("keeps all-project listing regardless of the ignored project flag", async () => {
    const home = await ticketHome("other");
    const first = create(home, "one", "demo");
    const second = create(home, "two", "other");
    for (const args of [[], ["-p", "missing"], ["--project", "missing"], ["-p", "../ignored"]]) {
      const result = run(home, ["list", "-a", "--json", ...args]);
      assert.equal(result.code, 0, result.stderr);
      const checked = run(home, ["check", "-a", "--json", ...args]);
      assert.equal(checked.code, 0, checked.stderr);
      assert.deepEqual(JSON.parse(checked.stdout), []);
      const tickets = JSON.parse(result.stdout) as Array<{ id: string; project: string }>;
      assert.deepEqual(
        tickets.map((ticket) => ({ id: ticket.id, project: ticket.project })),
        [
          { id: first, project: "demo" },
          { id: second, project: "other" },
        ],
      );
    }
  });

  it.each(["", ".", "..", "../outside", "/tmp/demo", "nested/demo", "nested\\demo"])(
    "rejects invalid project flag value %j",
    async (project) => {
      const home = await ticketHome();
      const result = run(home, ["list", "-p", project]);
      assert.equal(result.code, 1);
      assert.equal(result.stderr, `invalid project: ${project}\n`);
      assert.equal(result.stdout, "");
    },
  );

  it.each([
    { args: ["demo"] },
    { args: ["--", "demo"] },
    { args: ["demo", "other"] },
    { args: ["demo", "-p", "demo"] },
    { args: ["demo", "--project", "other"] },
    { args: ["-p", "demo", "demo"] },
    { args: ["--project", "demo", "other"] },
    { args: ["demo", "-p", "demo", "-a"] },
  ])("rejects positional project arguments %j", async ({ args }) => {
    const home = await ticketHome();
    const result = run(home, ["list", ...args]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /^usage: ticket list \[-s/);
    assert.equal(result.stdout, "");
  });

  it("returns code 1 for a missing named store", async () => {
    const home = await ticketHome();
    const result = run(home, ["list", "-p", "missing"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^project not found:/);
    assert.equal(result.stdout, "");
  });
});

describe("ticket CLI", () => {
  it("rejects traversal projects without creating a store-external file", async () => {
    const home = await ticketHome();
    const result = run(home, ["create", '{"title":"outside"}', "--project", "../outside"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /invalid project/);
    assert.equal(result.stdout, "");
  });

  it.each([undefined, "draft", "open", "blocked", "locked", "closed", "cancelled"])(
    "rejects create with status %j when the explicit project directory is missing",
    async (status) => {
      const home = await ticketHome();
      const project = "missing";
      const projectDir = join(home, "projects", project);
      const result = run(home, ["create", JSON.stringify({ title: "New", status }), "-p", project]);

      assert.equal(result.code, 1);
      assert.ok(result.stderr.includes(projectDir), result.stderr);
      await assert.rejects(readdir(join(home, ".agents", "tickets")), { code: "ENOENT" });
    },
  );

  it("rejects create when the inferred project directory is missing", async () => {
    const home = await ticketHome();
    const cwd = join(home, "outside");
    await mkdir(cwd);
    const result = runAt(home, cwd, ["create", '{"title":"New"}']);

    assert.equal(result.code, 1);
    assert.ok(result.stderr.includes(join(home, "projects", basename(cwd))), result.stderr);
  });

  it("rejects create without changing the ticket store when the project path is a file", async () => {
    const home = await ticketHome();
    const project = "not-a-directory";
    const projectDir = join(home, "projects", project);
    const ticketDir = join(home, ".agents", "tickets", project);
    const oldTicket = "20261127-100000.md";
    const previous = "---\nstatus: draft\n---\n\n# Existing\n";
    await writeFile(projectDir, "not a directory");
    await mkdir(ticketDir, { recursive: true });
    await writeFile(join(ticketDir, oldTicket), previous);
    const result = run(home, ["create", '{"title":"New"}', "-p", project, "--json"]);

    assert.equal(result.code, 1);
    const { error } = JSON.parse(result.stdout) as { error: string };
    assert.equal(result.stderr.trimEnd(), error);
    assert.ok(error.includes(projectDir), error);
    assert.deepEqual(await readdir(ticketDir), [oldTicket]);
    assert.equal(await readFile(join(ticketDir, oldTicket), "utf8"), previous);
  });

  it("creates distinct IDs for same-second requests", async () => {
    const home = await ticketHome();
    const first = create(home, "one");
    const second = create(home, "two");
    assert.notEqual(first, second);
    assert.match(await readFile(ticketPath(home, "demo", first), "utf8"), /# one/);
    assert.match(await readFile(ticketPath(home, "demo", second), "utf8"), /# two/);
  });

  for (const body of [undefined, "Details"]) {
    it(`preserves frontmatter spacing through set and edit ${body === undefined ? "without" : "with"} a body`, async () => {
      const home = await ticketHome();
      const created = run(home, [
        "create",
        JSON.stringify({ title: "Spacing", body }),
        "--project",
        "demo",
        "--json",
      ]);
      assert.equal(created.code, 0, created.stderr);
      const id = (JSON.parse(created.stdout) as { id: string }).id;
      const path = ticketPath(home, "demo", id);
      const expectedBody = body === undefined ? "# Spacing\n" : `# Spacing\n\n${body}\n`;
      assert.equal(await readFile(path, "utf8"), `---\nstatus: open\n---\n\n${expectedBody}`);

      const set = run(home, ["set", id, '{"status":"locked"}', "--project", "demo"]);
      assert.equal(set.code, 0, set.stderr);
      const expectedLocked = `---\nstatus: locked\n---\n\n${expectedBody}`;
      assert.equal(await readFile(path, "utf8"), expectedLocked);

      const edited = run(home, ["edit", id, "Spacing", "Renamed", "--project", "demo"]);
      assert.equal(edited.code, 0, edited.stderr);
      assert.equal(await readFile(path, "utf8"), expectedLocked.replace("Spacing", "Renamed"));
    });
  }

  it("normalizes a unique after prefix to the complete ID", async () => {
    const home = await ticketHome();
    const dependency = create(home, "dependency");
    const result = run(home, [
      "create",
      JSON.stringify({ title: "dependent", after: dependency.slice(0, -2) }),
      "--project",
      "demo",
      "--json",
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal((JSON.parse(result.stdout) as { after: string }).after, dependency);
    const id = (JSON.parse(result.stdout) as { id: string }).id;
    assert.equal(
      await readFile(ticketPath(home, "demo", id), "utf8"),
      `---\nstatus: blocked\nafter: ${dependency}\n---\n\n# dependent\n`,
    );
  });

  it("releases every current blocked dependent when closing a ticket", async () => {
    const home = await ticketHome();
    const dependency = create(home, "dependency");
    const dependent = run(home, [
      "create",
      JSON.stringify({ title: "dependent", after: dependency }),
      "--project",
      "demo",
      "--json",
    ]);
    assert.equal(dependent.code, 0, dependent.stderr);
    const dependentId = (JSON.parse(dependent.stdout) as { id: string }).id;
    assert.equal(
      run(home, ["set", dependency, '{"status":"locked"}', "--project", "demo"]).code,
      0,
    );
    assert.equal(
      run(home, ["set", dependency, '{"status":"closed"}', "--project", "demo"]).code,
      0,
    );
    const reopened = run(home, ["show", dependentId, "--project", "demo", "--json"]);
    assert.equal((JSON.parse(reopened.stdout) as { status: string }).status, "open");
  });

  it("rejects duplicate frontmatter fields and leaves them unchanged", async () => {
    const home = await ticketHome();
    const id = create(home, "duplicate");
    const path = ticketPath(home, "demo", id);
    const duplicate = "---\nstatus: open\nstatus: locked\n---\n# duplicate\n";
    await writeFile(path, duplicate);
    const result = run(home, ["set", id, '{"status":"closed"}', "--project", "demo"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /duplicate status field/);
    assert.equal(await readFile(path, "utf8"), duplicate);
  });

  it("uses literal edit matching and preserves the file on a non-unique match", async () => {
    const home = await ticketHome();
    const id = create(home, "a.*\na.*");
    const path = ticketPath(home, "demo", id);
    const before = await readFile(path, "utf8");
    const result = run(home, ["edit", id, "a.*", "literal", "--project", "demo"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /appears 2 times/);
    assert.equal(await readFile(path, "utf8"), before);
  });

  it("rejects a flag used as another flag's missing value", async () => {
    const home = await ticketHome();
    const result = run(home, ["list", "--project", "--json"]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /^usage: ticket list/m);
  });

  it("does not treat a literal --json after -- as the output flag", async () => {
    const home = await ticketHome();
    const id = create(home, "literal");
    const path = ticketPath(home, "demo", id);
    const before = await readFile(path, "utf8");
    const result = run(home, ["edit", id, "--project", "demo", "--", "missing", "--json"]);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /appears 0 times/);
    assert.equal(await readFile(path, "utf8"), before);
  });

  it("returns one JSON error object for JSON-mode validation failures", async () => {
    const home = await ticketHome();
    const result = run(home, ["create", '{"title":', "--project", "demo", "--json"]);
    assert.equal(result.code, 2);
    assert.equal(typeof (JSON.parse(result.stdout) as { error: string }).error, "string");
    assert.match(result.stderr, /^usage: ticket list/m);
  });

  it("keeps JSON-mode edit errors on one stderr line", async () => {
    const home = await ticketHome();
    const id = create(home, "a\na");
    const result = run(home, ["edit", id, "a", "b", "--project", "demo", "--json"]);
    const error = (JSON.parse(result.stdout) as { error: string }).error;
    assert.equal(result.code, 1);
    assert.equal(result.stderr.trimEnd(), error);
    assert.equal(result.stderr.trimEnd().includes("\\n"), true);
    assert.match(error, /Current body:\\n/);
  });

  it("returns a controlled JSON error for an I/O failure", async () => {
    const home = await ticketHome("broken");
    await mkdir(join(home, ".agents", "tickets"), { recursive: true });
    await writeFile(join(home, ".agents", "tickets", "broken"), "not a directory");
    const result = run(home, ["create", '{"title":"io"}', "--project", "broken", "--json"]);
    assert.equal(result.code, 1);
    assert.equal(typeof (JSON.parse(result.stdout) as { error: string }).error, "string");
    assert.match(result.stderr, /I\/O error/);
  });

  it("restores every file after a multi-file transaction failure", async () => {
    const home = await ticketHome();
    const dependency = create(home, "dependency");
    const dependentOne = createAfter(home, "dependent one", dependency);
    const dependentTwo = createAfter(home, "dependent two", dependency);
    assert.equal(
      run(home, ["set", dependency, '{"status":"locked"}', "--project", "demo"]).code,
      0,
    );
    const before = await Promise.all([
      readFile(ticketPath(home, "demo", dependency), "utf8"),
      readFile(ticketPath(home, "demo", dependentOne), "utf8"),
      readFile(ticketPath(home, "demo", dependentTwo), "utf8"),
    ]);
    const failed = run(home, ["set", dependency, '{"status":"closed"}', "--project", "demo"], {
      TICKET_TEST_FAIL_STEP: "rename:1",
    });
    assert.equal(failed.code, 1);
    assert.deepEqual(
      await Promise.all([
        readFile(ticketPath(home, "demo", dependency), "utf8"),
        readFile(ticketPath(home, "demo", dependentOne), "utf8"),
        readFile(ticketPath(home, "demo", dependentTwo), "utf8"),
      ]),
      before,
    );
    assert.equal(
      run(home, ["set", dependency, '{"status":"closed"}', "--project", "demo"]).code,
      0,
    );
    assert.equal(
      (
        JSON.parse(run(home, ["show", dependentOne, "--project", "demo", "--json"]).stdout) as {
          status: string;
        }
      ).status,
      "open",
    );
    assert.equal(
      (
        JSON.parse(run(home, ["show", dependentTwo, "--project", "demo", "--json"]).stdout) as {
          status: string;
        }
      ).status,
      "open",
    );
  });

  it("recovers a transaction when rollback itself fails before the next write", async () => {
    const home = await ticketHome();
    const dependency = create(home, "dependency");
    const dependent = createAfter(home, "dependent", dependency);
    assert.equal(
      run(home, ["set", dependency, '{"status":"locked"}', "--project", "demo"]).code,
      0,
    );
    const failed = run(home, ["set", dependency, '{"status":"closed"}', "--project", "demo"], {
      TICKET_TEST_FAIL_STEP: "rename:1,rollback:0",
    });
    assert.equal(failed.code, 1);
    assert.equal(
      (
        JSON.parse(run(home, ["show", dependency, "--project", "demo", "--json"]).stdout) as {
          status: string;
        }
      ).status,
      "closed",
    );
    assert.equal(
      run(home, ["set", dependency, '{"status":"closed"}', "--project", "demo"]).code,
      0,
    );
    assert.equal(
      (
        JSON.parse(run(home, ["show", dependent, "--project", "demo", "--json"]).stdout) as {
          status: string;
        }
      ).status,
      "open",
    );
  });

  it("uses the main worktree basename from a subworktree cwd", async () => {
    const home = await ticketHome();
    const repo = await mkdtemp(join(home, "projects", "ticket-repo-"));
    const subParent = await mkdtemp(join(home, "ticket-sub-"));
    const git = (args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], {
        cwd: repo,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "ticket-test",
          GIT_AUTHOR_EMAIL: "ticket-test@example.com",
          GIT_COMMITTER_NAME: "ticket-test",
          GIT_COMMITTER_EMAIL: "ticket-test@example.com",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      assert.equal(result.exitCode, 0, new TextDecoder().decode(result.stderr));
    };
    await writeFile(join(repo, "README"), "repo\n");
    git(["init", "-b", "main"]);
    git(["add", "README"]);
    git(["commit", "-m", "init"]);
    const subworktree = join(subParent, "worktree");
    git(["worktree", "add", "-b", "feature", subworktree]);
    const created = runAt(home, subworktree, ["create", '{"title":"from subworktree"}', "--json"]);
    assert.equal(created.code, 0, created.stderr);
    const id = (JSON.parse(created.stdout) as { id: string }).id;
    const project = basename(repo);
    assert.match(await readFile(ticketPath(home, project, id), "utf8"), /from subworktree/);
    const shown = runAt(home, subworktree, ["show", id, "--json"]);
    assert.equal((JSON.parse(shown.stdout) as { id: string }).id, id);
    const listed = runAt(home, subworktree, ["list", "--json"]);
    assert.equal(listed.code, 0, listed.stderr);
    const tickets = JSON.parse(listed.stdout) as Array<{ id: string }>;
    assert.deepEqual(
      tickets.map((ticket) => ticket.id),
      [id],
    );
    if (process.platform === "linux") {
      const dedicated = runTool(home, ["list", "--json"], subworktree);
      assert.equal(dedicated.code, 0, dedicated.stderr);
      assert.deepEqual(JSON.parse(dedicated.stdout), tickets);
    }
  });

  it("uses the cwd project and lists locked tickets", async () => {
    const home = await ticketHome();
    const id = run(home, ["create", '{"title":"default"}', "--json"]).stdout.trim();
    const project = basename(home);
    const ticketId = (JSON.parse(id) as { id: string }).id;
    assert.ok((await readdir(join(home, ".agents", "tickets"))).includes(project));
    const locked = create(home, "locked");
    assert.equal(run(home, ["set", locked, '{"status":"locked"}', "--project", "demo"]).code, 0);
    const show = JSON.parse(
      run(home, ["show", locked, "--project", "demo", "--json"]).stdout,
    ) as Record<string, unknown>;
    const list = JSON.parse(
      run(home, ["list", "--status", "locked", "--project", "demo", "--json"]).stdout,
    ) as Array<Record<string, unknown>>;
    assert.equal(show.id, locked);
    assert.equal(list.find((ticket) => ticket.id === locked)?.id, locked);
    assert.equal(
      (JSON.parse(run(home, ["show", ticketId, "--json"]).stdout) as { id: string }).id,
      ticketId,
    );
  });

  it("resolves exact, unique-prefix, ambiguous, and next selectors", async () => {
    const home = await ticketHome();
    const first = create(home, "first");
    const second = create(home, "second");
    let divergence = 0;
    while (first[divergence] === second[divergence]) divergence++;
    const uniquePrefix = first.slice(0, divergence + 1);
    const ambiguousPrefix = first.slice(0, divergence);
    assert.equal(run(home, ["show", uniquePrefix, "--project", "demo", "--json"]).code, 0);
    const ambiguous = run(home, ["show", ambiguousPrefix, "--project", "demo"]);
    assert.equal(ambiguous.code, 1);
    assert.match(ambiguous.stderr, /ambiguous id/);
    assert.equal(
      (JSON.parse(run(home, ["show", "--project", "demo", "--json"]).stdout) as { id: string }).id,
      first,
    );
  });

  it("rejects unknown create fields and null after values", async () => {
    const home = await ticketHome();
    for (const input of [
      { title: "unknown", unexpected: true },
      { title: "null-after", after: null },
    ]) {
      const result = run(home, ["create", JSON.stringify(input), "--project", "demo", "--json"]);
      assert.equal(result.code, 2);
      assert.equal(typeof (JSON.parse(result.stdout) as { error: string }).error, "string");
    }
    await assert.rejects(() => readdir(join(home, ".agents", "tickets", "demo")));
  });

  it("applies after linkage rules and rejects unavailable dependencies", async () => {
    const home = await ticketHome();
    const dependency = create(home, "dependency");
    const explicit = run(home, [
      "create",
      JSON.stringify({ title: "explicit", after: dependency, status: "open" }),
      "--project",
      "demo",
      "--json",
    ]);
    assert.equal((JSON.parse(explicit.stdout) as { status: string }).status, "open");
    const target = create(home, "target");
    const blocked = run(home, [
      "set",
      target,
      JSON.stringify({ after: dependency }),
      "--project",
      "demo",
      "--json",
    ]);
    assert.equal(
      (JSON.parse(blocked.stdout) as { status: string; after: string }).status,
      "blocked",
    );
    assert.equal((JSON.parse(blocked.stdout) as { after: string }).after, dependency);
    const reopened = run(home, ["set", target, '{"after":null}', "--project", "demo", "--json"]);
    assert.equal(
      (JSON.parse(reopened.stdout) as { status: string; after: string | null }).status,
      "open",
    );
    const closed = create(home, "closed");
    assert.equal(run(home, ["set", closed, '{"status":"closed"}', "--project", "demo"]).code, 0);
    const closedAfter = run(home, [
      "create",
      JSON.stringify({ title: "bad", after: closed }),
      "--project",
      "demo",
    ]);
    assert.equal(closedAfter.code, 1);
    const cancelled = create(home, "cancelled");
    assert.equal(
      run(home, ["set", cancelled, '{"status":"cancelled"}', "--project", "demo"]).code,
      0,
    );
    const cancelledAfter = run(home, [
      "create",
      JSON.stringify({ title: "bad", after: cancelled }),
      "--project",
      "demo",
    ]);
    assert.equal(cancelledAfter.code, 1);
  });

  it("rejects after cycles without changing the target", async () => {
    const home = await ticketHome();
    const first = create(home, "first");
    const second = create(home, "second");
    assert.equal(
      run(home, ["set", first, JSON.stringify({ after: second }), "--project", "demo"]).code,
      0,
    );
    const failed = run(home, [
      "set",
      second,
      JSON.stringify({ after: first }),
      "--project",
      "demo",
    ]);
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /cycle/);
    assert.equal(
      (
        JSON.parse(run(home, ["show", second, "--project", "demo", "--json"]).stdout) as {
          status: string;
          after: string | null;
        }
      ).after,
      null,
    );
  });

  it("checks missing after, cycles, and duplicate frontmatter fields", async () => {
    const home = await ticketHome();
    const projectDir = join(home, ".agents", "tickets", "demo");
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      join(projectDir, "missing.md"),
      "---\nstatus: open\nafter: absent\n---\n# missing\n",
    );
    await writeFile(
      join(projectDir, "cycle-a.md"),
      "---\nstatus: open\nafter: cycle-b\n---\n# a\n",
    );
    await writeFile(
      join(projectDir, "cycle-b.md"),
      "---\nstatus: open\nafter: cycle-a\n---\n# b\n",
    );
    await writeFile(
      join(projectDir, "duplicate-after.md"),
      "---\nstatus: open\nafter: a\nafter: b\n---\n# duplicate\n",
    );
    const result = run(home, ["check", "--project", "demo", "--json"]);
    assert.equal(result.code, 1);
    const kinds = new Set(
      (JSON.parse(result.stdout) as Array<{ kind: string }>).map((issue) => issue.kind),
    );
    assert.deepEqual([...kinds].sort(), ["after-cycle", "invalid-frontmatter", "missing-after"]);
    const cleanHome = await ticketHome();
    create(cleanHome, "clean");
    const clean = run(cleanHome, ["check", "--project", "demo"]);
    assert.equal(clean.code, 0);
    assert.equal(clean.stdout.trim(), "ok");
  });

  it("lists the first complete title or the ID across ticket prefix boundaries", async () => {
    const home = await ticketHome();
    const project = "demo";
    const header = "---\nstatus: open\n---\n";
    const titlePreamble = "x".repeat(1023 - Buffer.byteLength(header + "\n# ")) + "\n# ";
    const unicodeTitle = "境界をまたぐ見出し";
    const tickets = [
      {
        id: "a",
        content: `---\nnotes: ${"x".repeat(2048)}\nstatus: open\n---\n# First title\n# Later title\n`,
        title: "First title",
      },
      {
        id: "b",
        content: `${header}${titlePreamble}${unicodeTitle}\n# Later title\n`,
        title: unicodeTitle,
      },
      { id: "c", content: `${header}${"No heading\n".repeat(300)}\n`, title: "c" },
      { id: "d", content: `${header}${"\n".repeat(2050)}# Title at EOF`, title: "Title at EOF" },
    ];
    await mkdir(join(home, ".agents", "tickets", project), { recursive: true });
    for (const { id, content } of tickets.toReversed()) {
      await writeFile(ticketPath(home, project, id), content);
    }

    const result = run(home, ["list", "--project", project, "--json"]);
    assert.equal(result.code, 0, result.stderr);
    const listed = JSON.parse(result.stdout) as Array<{ id: string; title: string }>;
    assert.deepEqual(
      listed.map(({ id, title }) => ({ id, title })),
      tickets.map(({ id, title }) => ({ id, title })),
    );
  });

  it("shows the full next actionable ticket after checking closed dependencies", async () => {
    const home = await ticketHome();
    const project = "demo";
    const body = `\n# Selected\n${"長い本文\n".repeat(512)}\t  \n\n`;
    const files = [
      ["a", "---\nstatus: open\nafter: missing\n---\n# Unresolved\n"],
      ["b", `---\nstatus: open\nafter: z\n---\n${body}`],
      ["c", "---\nstatus: open\n---\n# Later\n"],
      ["z", `---\nnotes: ${"x".repeat(2048)}\nstatus: closed\n---\n${"\n".repeat(3000)}`],
    ] as const;
    await mkdir(join(home, ".agents", "tickets", project), { recursive: true });
    for (const [id, content] of files) await writeFile(ticketPath(home, project, id), content);

    const result = run(home, ["show", "next", "--project", project, "--json"]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      id: "b",
      status: "open",
      after: "z",
      title: "Selected",
      path: ticketPath(home, project, "b"),
      body,
    });
  });

  it("validates unrelated tickets in filename order before filtering, selecting, or writing", async () => {
    const home = await ticketHome();
    const project = "demo";
    const target = "000-target";
    const targetPath = ticketPath(home, project, target);
    const targetContent = "---\nstatus: open\n---\n\n# Target\n";
    const store = join(home, ".agents", "tickets", project);
    await mkdir(store, { recursive: true });
    await writeFile(targetPath, targetContent);
    for (let index = 39; index > 0; index--) {
      const id = `0${String(index).padStart(2, "0")}-closed`;
      await writeFile(ticketPath(home, project, id), "---\nstatus: closed\n---\n# Closed\n");
    }
    const firstBroken = "038-closed";
    const secondBroken = "039-closed";
    await writeFile(ticketPath(home, project, secondBroken), "---\nstatus: wrong\n---\n# Broken\n");
    await writeFile(
      ticketPath(home, project, firstBroken),
      `---\nstatus: closed\nnotes: ${"x".repeat(2048)}\nstatus: open\n---\n# Duplicate\n`,
    );
    const before = (await readdir(store)).sort();
    const error = join("demo", firstBroken + ".md") + ": duplicate status field";
    for (const args of [
      ["list"],
      ["show", target],
      ["edit", target, "Target", "Replaced"],
      ["create", '{"title":"New ticket"}'],
    ]) {
      const result = run(home, [...args, "-p", project, "--json"]);
      assert.deepEqual(
        result,
        {
          code: 1,
          stdout: JSON.stringify({ error }, null, 2) + "\n",
          stderr: error + "\n",
        },
        args.join(" "),
      );
    }
    assert.equal(await readFile(targetPath, "utf8"), targetContent);
    assert.deepEqual((await readdir(store)).sort(), before);

    const check = run(home, ["check", "-p", project, "--json"]);
    assert.equal(check.code, 1);
    assert.deepEqual(
      (JSON.parse(check.stdout) as Array<{ file: string; kind: string }>).map(({ file, kind }) => [
        file,
        kind,
      ]),
      [
        [join("demo", firstBroken + ".md"), "invalid-frontmatter"],
        [join("demo", secondBroken + ".md"), "invalid-status"],
      ],
    );
  });

  it.skipIf(process.platform === "win32")(
    "reports an earlier validation error without reading a later named pipe",
    async () => {
      const home = await ticketHome();
      const store = join(home, ".agents", "tickets", "demo");
      await mkdir(store, { recursive: true });
      await writeFile(join(store, "a.md"), "---\nstatus: broken\n---\n");
      const fifo = Bun.spawnSync(["mkfifo", join(store, "b.md")]);
      assert.equal(fifo.exitCode, 0, fifo.stderr.toString());

      const result = run(home, ["list", "--project", "demo"]);
      assert.equal(result.code, 1, result.stderr);
      assert.match(result.stderr, /^invalid status "broken"/);
    },
  );

  it.each(["$&", "$`", "$'", "$$", "first line\nsecond line\t  "])(
    "saves replacement text %j literally",
    async (replacement) => {
      const home = await ticketHome();
      const id = create(home, "before needle after");
      const result = run(home, ["edit", "--project", "demo", "--", id, "needle", replacement]);
      const expectedContent = `---\nstatus: open\n---\n\n# before ${replacement} after\n`;
      assert.equal(result.code, 0, result.stderr);
      assert.equal(await readFile(ticketPath(home, "demo", id), "utf8"), expectedContent);
    },
  );

  it("supports empty literal replacements", async () => {
    const home = await ticketHome();
    const id = create(home, "before replace after");
    const result = run(home, ["edit", id, "replace", "", "--project", "demo"]);
    const expectedContent = "---\nstatus: open\n---\n\n# before  after\n";
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await readFile(ticketPath(home, "demo", id), "utf8"), expectedContent);
  });

  it("rejects an empty old string without changing the ticket", async () => {
    const home = await ticketHome();
    const id = create(home, "unchanged");
    const path = ticketPath(home, "demo", id);
    const before = await readFile(path, "utf8");
    const result = run(home, ["edit", "--project", "demo", "--", id, "", "replacement"]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /^usage: ticket list/m);
    assert.equal(await readFile(path, "utf8"), before);
  });

  it("renders the spec text output for create, show, list, edit, and set", async () => {
    const home = await ticketHome();
    const created = run(home, ["create", '{"title":"First"}', "--project", "demo"]);
    assert.equal(created.code, 0, created.stderr);
    const id = created.stdout.match(/^created (\S+)/)?.[1]!;
    const path = ticketPath(home, "demo", id);
    assert.deepEqual(created.stdout, `created ${id}\nstatus: open\nafter: -\npath: ${path}\n`);

    const shown = run(home, ["show", id, "--project", "demo"]);
    assert.deepEqual(
      shown.stdout,
      `id: ${id}\nstatus: open\nafter: -\ntitle: First\n\nbody:\n\n# First\n`,
    );

    const listed = run(home, ["list", "--project", "demo"]);
    assert.deepEqual(listed.stdout, `${id}\topen\tFirst\n`);

    const edited = run(home, ["edit", id, "First", "Renamed", "--project", "demo"]);
    assert.equal(edited.code, 0, edited.stderr);
    assert.deepEqual(edited.stdout, `updated ${id}\nstatus: open\nafter: -\npath: ${path}\n`);

    const set = run(home, ["set", id, '{"status":"locked"}', "--project", "demo"]);
    assert.deepEqual(set.stdout, `updated ${id}\nstatus: locked\nafter: -\npath: ${path}\n`);
  });

  it("lists no tickets when the store is empty and prefixes the project with --all", async () => {
    const home = await ticketHome();
    await mkdir(join(home, ".agents", "tickets", "demo"), { recursive: true });
    assert.deepEqual(run(home, ["list", "--project", "demo"]).stdout, "no tickets\n");
    const id = create(home, "First");
    const all = run(home, ["list", "--all"]);
    assert.deepEqual(all.stdout, `demo\t${id}\topen\tFirst\n`);
  });
});

describe("ticket stats", () => {
  const statuses = ["draft", "open", "blocked", "locked", "closed", "cancelled"] as const;
  const statusCounts = {
    draft: 1,
    open: 2,
    blocked: 3,
    locked: 4,
    closed: 5,
    cancelled: 6,
  };

  async function addStatsFixtures(home: string) {
    const root = join(home, ".agents", "tickets");
    for (const [project, multiplier] of [
      ["zeta", 2],
      ["alpha", 1],
    ] as const) {
      const projectDir = join(root, project);
      await mkdir(projectDir, { recursive: true });
      for (const [statusIndex, status] of statuses.entries()) {
        for (let ticketIndex = 0; ticketIndex < statusCounts[status] * multiplier; ticketIndex++) {
          const id = `20260101-${String(statusIndex * 10 + ticketIndex).padStart(6, "0")}`;
          await writeFile(
            join(projectDir, `${id}.md`),
            `---\nstatus: ${status}\n---\n# ${project} ${status} ${ticketIndex}\n`,
          );
        }
      }
    }
    await mkdir(join(root, "empty"), { recursive: true });
  }

  it("counts every status in sorted project and status order, including empty projects", async () => {
    const home = await ticketHome();
    await addStatsFixtures(home);
    const result = run(home, ["stats"]);
    const expectedRows = [
      ["project", "draft", "open", "blocked", "locked", "closed", "cancelled"],
      ["alpha  ", "    1", "   2", "      3", "     4", "     5", "        6"],
      ["empty  ", "    0", "   0", "      0", "     0", "     0", "        0"],
      ["zeta   ", "    2", "   4", "      6", "     8", "    10", "       12"],
      ["───────", "─────", "────", "───────", "──────", "──────", "─────────"],
      ["total  ", "    3", "   6", "      9", "    12", "    15", "       18"],
    ].map((cells) => cells.join("  "));
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `${expectedRows.join("\n")}\n`);
    assert.equal(result.stderr, "");
  });

  it.each([
    { project: "日本語プロジェクト", displayWidth: 18, columnWidth: 19 },
    { project: "日本語プロジェクト日本語", displayWidth: 24, columnWidth: 24 },
  ])(
    "aligns long ASCII and Japanese names by display width ($project)",
    async ({ project, displayWidth, columnWidth }) => {
      const home = await ticketHome();
      for (const name of ["a-long-project-name", "dotfiles", project]) {
        const dir = join(home, ".agents", "tickets", name);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "20260101-000000.md"), "---\nstatus: open\n---\n# ticket\n");
      }
      const result = run(home, ["stats"]);
      const expectedRows = [
        [
          "project" + " ".repeat(columnWidth - 7),
          "draft",
          "open",
          "blocked",
          "locked",
          "closed",
          "cancelled",
        ],
        ...[
          "a-long-project-name" + " ".repeat(columnWidth - 19),
          "dotfiles" + " ".repeat(columnWidth - 8),
          project + " ".repeat(columnWidth - displayWidth),
        ].map((cell) => [cell, "    0", "   1", "      0", "     0", "     0", "        0"]),
        ["─".repeat(columnWidth), "─────", "────", "───────", "──────", "──────", "─────────"],
        [
          "total" + " ".repeat(columnWidth - 5),
          "    0",
          "   3",
          "      0",
          "     0",
          "     0",
          "        0",
        ],
      ].map((cells) => cells.join("  "));
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, `${expectedRows.join("\n")}\n`);
      assert.equal(result.stderr, "");
      const json = run(home, ["stats", "--json"]);
      assert.equal(json.code, 0, json.stderr);
      assert.deepEqual(
        JSON.parse(json.stdout),
        ["a-long-project-name", "dotfiles", project].map((name) => ({
          project: name,
          draft: 0,
          open: 1,
          blocked: 0,
          locked: 0,
          closed: 0,
          cancelled: 0,
        })),
      );
    },
  );

  it("widens a count column when its decimal digits exceed the heading", async () => {
    const home = await ticketHome();
    const dir = join(home, ".agents", "tickets", "large");
    await mkdir(dir, { recursive: true });
    for (let index = 0; index < 10_000; index++) {
      await writeFile(join(dir, `${index}.md`), "---\nstatus: open\n---\n# ticket\n");
    }
    const result = run(home, ["stats"]);
    const expectedRows = [
      ["project", "draft", " open", "blocked", "locked", "closed", "cancelled"],
      ["large  ", "    0", "10000", "      0", "     0", "     0", "        0"],
      ["───────", "─────", "─────", "───────", "──────", "──────", "─────────"],
      ["total  ", "    0", "10000", "      0", "     0", "     0", "        0"],
    ].map((cells) => cells.join("  "));
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `${expectedRows.join("\n")}\n`);
    assert.equal(result.stderr, "");
  }, 30_000);

  it("returns all project counts as a status-ordered JSON array", async () => {
    const home = await ticketHome();
    await addStatsFixtures(home);
    const result = run(home, ["stats", "--json"]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [
      { project: "alpha", ...statusCounts },
      {
        project: "empty",
        draft: 0,
        open: 0,
        blocked: 0,
        locked: 0,
        closed: 0,
        cancelled: 0,
      },
      {
        project: "zeta",
        draft: 2,
        open: 4,
        blocked: 6,
        locked: 8,
        closed: 10,
        cancelled: 12,
      },
    ]);
    assert.equal(result.stderr, "");
  });

  it("returns the empty result when the store root exists without projects", async () => {
    const home = await ticketHome();
    await mkdir(join(home, ".agents", "tickets"), { recursive: true });
    const text = run(home, ["stats"]);
    const json = run(home, ["stats", "--json"]);
    assert.equal(text.code, 0, text.stderr);
    assert.equal(text.stdout, "no tickets\n");
    assert.equal(json.code, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout), []);
  });

  it("fails without partial output when the store root is missing", async () => {
    const home = await ticketHome();
    const text = run(home, ["stats"]);
    const json = run(home, ["stats", "--json"]);
    assert.equal(text.code, 1);
    assert.equal(text.stdout, "");
    assert.notEqual(text.stderr, "");
    assert.equal(json.code, 1);
    assert.equal(typeof (JSON.parse(json.stdout) as { error: string }).error, "string");
    assert.equal(json.stderr.trimEnd(), (JSON.parse(json.stdout) as { error: string }).error);
  });

  it.each([
    { name: "invalid frontmatter", contents: "---\nstatus: open\nstatus: locked\n---\n# bad\n" },
    { name: "invalid status", contents: "---\nstatus: unknown\n---\n# bad\n" },
  ])("fails without partial output or file changes for $name", async ({ contents }) => {
    const home = await ticketHome();
    const projectDir = join(home, ".agents", "tickets", "demo");
    await mkdir(projectDir, { recursive: true });
    const validPath = join(projectDir, "20260101-000000.md");
    const invalidPath = join(projectDir, "20260101-000001.md");
    await writeFile(validPath, "---\nstatus: open\n---\n# valid\n");
    await writeFile(invalidPath, contents);
    const before = await Promise.all([readFile(validPath, "utf8"), readFile(invalidPath, "utf8")]);

    for (const args of [["stats"], ["stats", "--json"]]) {
      const result = run(home, args);
      assert.equal(result.code, 1);
      if (args.includes("--json")) {
        const error = (JSON.parse(result.stdout) as { error: string }).error;
        assert.equal(typeof error, "string");
        assert.equal(result.stderr.trimEnd(), error);
      } else {
        assert.equal(result.stdout, "");
        assert.notEqual(result.stderr, "");
      }
    }
    assert.deepEqual(
      await Promise.all([readFile(validPath, "utf8"), readFile(invalidPath, "utf8")]),
      before,
    );
  });

  it.each([
    { name: "position argument", args: ["stats", "demo"] },
    { name: "position argument after --", args: ["stats", "--", "demo"] },
    { name: "project flag", args: ["stats", "-p", "demo"] },
    { name: "long project flag", args: ["stats", "--project", "demo"] },
    { name: "all flag", args: ["stats", "-a"] },
    { name: "long all flag", args: ["stats", "--all"] },
    { name: "status flag", args: ["stats", "-s", "open"] },
    { name: "long status flag", args: ["stats", "--status", "open"] },
  ])("rejects the unsupported $name with usage status", async ({ args }) => {
    const home = await ticketHome();
    const result = run(home, [...args]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /^usage: ticket list/m);
    assert.match(result.stderr, /^\s+ticket stats \[--json\]$/m);
    assert.equal(result.stdout, "");
  });
});

describe("TICKET_HOME", () => {
  it("places the store under TICKET_HOME and keeps project directories under HOME", async () => {
    const home = await ticketHome();
    const storeHome = await mkdtemp(join(tmpdir(), "ticket-cli-home-"));
    homes.push(storeHome);
    const result = run(home, ["create", '{"title":"isolated"}', "--project", "demo", "--json"], {
      TICKET_HOME: storeHome,
    });
    assert.equal(result.code, 0, result.stderr);
    const ticket = JSON.parse(result.stdout) as { id: string; path: string };
    assert.equal(ticket.path, join(storeHome, ".agents", "tickets", "demo", `${ticket.id}.md`));
    assert.equal(await readFile(ticket.path, "utf8"), "---\nstatus: open\n---\n\n# isolated\n");
    await assert.rejects(readdir(join(home, ".agents")), { code: "ENOENT" });
    const listed = run(home, ["list", "--json", "-p", "demo"], { TICKET_HOME: storeHome });
    assert.equal(listed.code, 0, listed.stderr);
    assert.deepEqual(JSON.parse(listed.stdout), [
      { id: ticket.id, status: "open", after: null, title: "isolated", path: ticket.path },
    ]);
    assert.equal(run(home, ["list", "--json", "-p", "demo"]).code, 1);
  });

  it.each([undefined, ""])("keeps the store under HOME when TICKET_HOME is %j", async (value) => {
    const home = await ticketHome();
    const result = run(
      home,
      ["create", '{"title":"default"}', "--project", "demo", "--json"],
      value === undefined ? {} : { TICKET_HOME: value },
    );
    assert.equal(result.code, 0, result.stderr);
    const ticket = JSON.parse(result.stdout) as { id: string; path: string };
    assert.equal(ticket.path, join(home, ".agents", "tickets", "demo", `${ticket.id}.md`));
  });

  it.each(["missing", "file"])(
    "rejects a %s TICKET_HOME without falling back to HOME",
    async (kind) => {
      const home = await ticketHome();
      const storeHome = join(home, "ticket-home");
      if (kind === "file") await writeFile(storeHome, "not a directory");
      const result = run(home, ["create", '{"title":"unwanted"}', "--project", "demo", "--json"], {
        TICKET_HOME: storeHome,
      });
      assert.equal(result.code, 1);
      assert.match(result.stderr, kind === "missing" ? /^project not found: / : /^I\/O error/);
      await assert.rejects(readdir(join(home, ".agents")), { code: "ENOENT" });
    },
  );
});

function runTool(home: string, args: string[], cwd = join(home, "projects", "demo")) {
  const [command, ...rest] = args;
  return runAt(home, home, [command!, "--session-cwd", cwd, ...rest]);
}

describe("dedicated ticket store boundary", () => {
  it.skipIf(process.platform !== "linux")(
    "enforces the opened root on Linux independently of path validation",
    async () => {
      const home = await ticketHome();
      const store = join(home, ".agents", "tickets");
      const outside = join(home, "outside.txt");
      await mkdir(store, { recursive: true });
      await writeFile(outside, "sentinel");
      const child = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          [
            'import assert from "node:assert/strict";',
            'import { readFileSync, writeFileSync } from "node:fs";',
            'import { join } from "node:path";',
            "import { StoreDirectory } from " +
              JSON.stringify(join(CLI_DIR, "src", "store.ts")) +
              ";",
            "const [home] = process.argv.slice(1);",
            "using anchor = StoreDirectory.trustedHome(home);",
            'using agents = anchor.child(".agents");',
            'using root = agents.child("tickets");',
            "root.restrictLinuxAccess();",
            'const outside = join(home, "outside.txt");',
            'assert.throws(() => readFileSync(outside), { code: "EACCES" });',
            'assert.throws(() => writeFileSync(outside, "denied"), { code: "EACCES" });',
            'const internal = root.path("inside.txt");',
            'writeFileSync(internal, "inside");',
            'assert.equal(readFileSync(internal, "utf8"), "inside");',
          ].join("\n"),
          home,
        ],
        { cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home } },
      );
      assert.equal(child.exitCode, 0, child.stderr.toString());
      assert.equal(await readFile(outside, "utf8"), "sentinel");
    },
  );

  it.each(["hard link", "symbolic link"])(
    "replaces the local entry without following a substituted %s",
    async (kind) => {
      const home = await ticketHome();
      const projectPath = join(home, ".agents", "tickets", "demo");
      const external = join(home, "outside.txt");
      const target = join(projectPath, "target.md");
      const source = join(projectPath, "temp");
      await mkdir(projectPath, { recursive: true });
      await writeFile(external, "sentinel");
      if (kind === "hard link") await link(external, target);
      else await writeFile(target, "old");
      await writeFile(source, "new");
      using anchored = StoreDirectory.trustedHome(home);
      using agents = anchored.child(".agents");
      using root = agents.child("tickets");
      using project = root.child("demo");
      if (kind === "symbolic link") {
        validateStoreFile(project, "target.md");
        await rm(target);
        await symlink(external, target, "file");
      } else {
        assert.throws(() => validateStoreFile(project, "target.md"), /unsafe ticket store entry/);
      }

      renameStoreFile(project, "temp", "target.md", true);
      assert.equal(await readFile(target, "utf8"), "new");
      assert.equal(await readFile(external, "utf8"), "sentinel");
      await assert.rejects(readFile(source), { code: "ENOENT" });
    },
  );

  it.skipIf(process.platform !== "linux")(
    "stops and waits for the real Git child when the caller closes stdin",
    async () => {
      const home = await ticketHome();
      const cwd = join(home, "projects", "demo");
      const gitDir = join(cwd, ".git");
      await mkdir(join(gitDir, "objects"), { recursive: true });
      await mkdir(join(gitDir, "refs", "heads"), { recursive: true });
      await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
      await writeFile(join(gitDir, "config"), "[include]\n path = stalled.conf\n");
      assert.equal(Bun.spawnSync(["mkfifo", join(gitDir, "stalled.conf")]).exitCode, 0);

      const child = Bun.spawn(cliCommand(["list", "--session-cwd", cwd]), {
        cwd: home,
        env: { ...process.env, HOME: home, USERPROFILE: home, TICKET_ABORT_PIPE: "1" },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5_000,
      });
      child.stdin.write("S");
      child.stdin.flush();
      const exit = Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      const childrenPath = "/proc/" + child.pid + "/task/" + child.pid + "/children";
      const deadline = Date.now() + 2_000;
      let gitPid: string | undefined;
      let requested = false;
      try {
        while (!gitPid && Date.now() < deadline && child.exitCode === null) {
          const children = await readFile(childrenPath, "utf8");
          gitPid = children.trim().split(" ").find(Boolean);
          if (!gitPid) await Bun.sleep(10);
        }
        assert.ok(gitPid, "Git must be running before cancellation");
        child.stdin.end();
        requested = true;
        const [code, stdout, stderr] = await exit;
        assert.equal(code, 1, stderr);
        assert.equal(stdout, "");
        assert.match(stderr, /abort/i);
        await assert.rejects(readFile("/proc/" + gitPid + "/stat"), { code: "ENOENT" });
      } finally {
        if (!requested) child.stdin.end();
        await exit;
      }
    },
    7_000,
  );

  it.each(["", "X"])("does not create a store without a valid start byte (%j)", async (input) => {
    const home = await ticketHome();
    const cwd = join(home, "projects", "demo");
    const child = Bun.spawn(
      cliCommand([
        "create",
        "--session-cwd",
        cwd,
        "--project",
        "demo",
        '{"title":"must not be written"}',
      ]),
      {
        cwd: home,
        env: { ...process.env, HOME: home, USERPROFILE: home, TICKET_ABORT_PIPE: "1" },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 3_000,
      },
    );
    if (input) child.stdin.write(input);
    child.stdin.end();
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    assert.equal(code, 1, stderr);
    assert.equal(stdout, "");
    assert.match(stderr, /abort/i);
    await assert.rejects(readdir(join(home, ".agents", "tickets")), { code: "ENOENT" });
  });

  it("flushes complete output without waiting for cancellation", async () => {
    const home = await ticketHome();
    const cwd = join(home, "projects", "demo");
    const path = ticketPath(home, "demo", "large");
    const body = "# Large\n" + "日本語\n".repeat(150_000);
    await mkdir(join(home, ".agents", "tickets", "demo"), { recursive: true });
    await writeFile(path, "---\nstatus: open\n---\n" + body);
    const child = Bun.spawn(
      cliCommand(["show", "--session-cwd", cwd, "--project", "demo", "--json"]),
      {
        cwd: home,
        env: { ...process.env, HOME: home, USERPROFILE: home, TICKET_ABORT_PIPE: "1" },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5_000,
      },
    );
    try {
      child.stdin.write("S");
      child.stdin.flush();
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      assert.equal(code, 0, stderr);
      assert.equal(JSON.parse(stdout).body, body);
    } finally {
      child.stdin.end();
    }
  }, 7_000);

  it("cancels a queued writer without touching the current lock or journal", async () => {
    const home = await ticketHome();
    const id = create(home, "first");
    const path = ticketPath(home, "demo", id);
    const stored = await readFile(path, "utf8");
    const before = "---\nstatus: open\n---\n\n# recovered\n";
    const project = join(home, ".agents", "tickets", "demo");
    const lock = join(project, ".ticket.lock");
    const journal = join(project, ".ticket-transaction.json");
    const prepared = JSON.stringify({ state: "prepared", changes: [{ path, oldContent: before }] });
    await mkdir(lock);
    await writeFile(journal, prepared);
    const child = Bun.spawn(
      cliCommand([
        "edit",
        "--session-cwd",
        join(home, "projects", "demo"),
        "--project",
        "demo",
        "--",
        id,
        "first",
        "cancelled",
      ]),
      {
        cwd: home,
        env: { ...process.env, HOME: home, USERPROFILE: home, TICKET_ABORT_PIPE: "1" },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 3_000,
      },
    );
    child.stdin.write("S");
    child.stdin.end();
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    assert.equal(code, 1, stderr);
    assert.equal(stdout, "");
    assert.match(stderr, /abort/i);
    assert.deepEqual(await readdir(lock), []);
    assert.equal(await readFile(path, "utf8"), stored);
    assert.equal(await readFile(journal, "utf8"), prepared);
    await rm(lock, { recursive: true });
    const edited = run(home, ["edit", "--project", "demo", "--", id, "recovered", "after"]);
    assert.equal(edited.code, 0, edited.stderr);
    assert.equal(await readFile(path, "utf8"), before.replace("recovered", "after"));
    await assert.rejects(readFile(journal), { code: "ENOENT" });
  }, 7_000);

  it("keeps all five operations in the same store and releases dependencies", async () => {
    const home = await ticketHome();
    const created = runTool(home, ["create", "--json", '{"title":"one","body":"before"}']);
    assert.equal(created.code, 0, created.stderr);
    const first = JSON.parse(created.stdout).id as string;
    const dependent = runTool(home, [
      "create",
      "--json",
      JSON.stringify({ title: "two", after: first }),
    ]);
    assert.equal(dependent.code, 0, dependent.stderr);
    const second = JSON.parse(dependent.stdout).id as string;
    assert.equal(JSON.parse(dependent.stdout).status, "blocked");
    const edited = runTool(home, ["edit", "--", first, "before", "--json"]);
    assert.equal(edited.code, 0, edited.stderr);
    const shown = runTool(home, ["show", "--json", "--", first]);
    assert.equal(shown.code, 0, shown.stderr);
    assert.match(JSON.parse(shown.stdout).body, /\n--json\n$/);
    const closed = runTool(home, ["set", "--json", "--", first, '{"status":"closed"}']);
    assert.equal(closed.code, 0, closed.stderr);
    const listed = runTool(home, ["list", "--all", "--json"]);
    assert.equal(listed.code, 0, listed.stderr);
    assert.deepEqual(
      JSON.parse(listed.stdout).map(({ id, project }: { id: string; project: string }) => [
        id,
        project,
      ]),
      [[second, "demo"]],
    );
  });

  it("does not treat option-like selectors, option values or payloads as commands", async () => {
    const home = await ticketHome();
    const store = join(home, ".agents", "tickets", "demo");
    await mkdir(store, { recursive: true });
    const ticket = join(store, "--json.md");
    await writeFile(ticket, "---\nstatus: open\n---\n\n# literal\n");
    const shown = runTool(home, ["show", "--", "--json"]);
    assert.equal(shown.code, 0, shown.stderr);
    assert.match(shown.stdout, /^id: --json\n/);
    for (const bad of [
      ["list", "--project", "--all"],
      ["list", "--status", "--all"],
      ["show", "--json", "--", "dispatch"],
      ["set", "--", "--all", '{"status":"--json"}'],
    ]) {
      const result = runTool(home, bad);
      assert.notEqual(result.code, 0, bad.join(" "));
      assert.doesNotMatch(result.stdout, /\bliteral\b/, bad.join(" "));
    }
    assert.equal(await readFile(ticket, "utf8"), "---\nstatus: open\n---\n\n# literal\n");
  });

  it.each([".agents", "tickets", "project"])(
    "does not traverse a linked %s directory",
    async (part) => {
      const home = await ticketHome();
      const outside = join(home, "outside-store");
      const agents = join(home, ".agents");
      const root = join(agents, "tickets");
      const project = join(root, "demo");
      const linkPath = part === ".agents" ? agents : part === "tickets" ? root : project;
      const externalProject =
        part === ".agents"
          ? join(outside, "tickets", "demo")
          : part === "tickets"
            ? join(outside, "demo")
            : outside;
      await mkdir(externalProject, { recursive: true });
      const externalTicket = join(externalProject, "a.md");
      const sentinel = "---\nstatus: open\n---\n# Outside sentinel\n";
      await writeFile(externalTicket, sentinel);
      if (part !== ".agents") await mkdir(part === "tickets" ? agents : root, { recursive: true });
      await symlink(outside, linkPath, process.platform === "win32" ? "junction" : "dir");

      for (const args of [
        ["list"],
        ["show", "--", "a"],
        ["create", '{"title":"unwanted"}'],
        ["set", "--", "a", '{"status":"closed"}'],
        ["edit", "--", "a", "sentinel", "changed"],
      ]) {
        const result = runTool(home, args);
        assert.equal(result.code, 1, result.stderr);
        assert.equal(result.stdout, "");
      }
      const all = runTool(home, ["list", "--all"]);
      if (part === "project") {
        assert.equal(all.code, 0, all.stderr);
        assert.equal(all.stdout, "no tickets\n");
      } else {
        assert.equal(all.code, 1, all.stderr);
        assert.equal(all.stdout, "");
      }
      assert.equal(await readFile(externalTicket, "utf8"), sentinel);
      assert.deepEqual(await readdir(externalProject), ["a.md"]);
    },
  );

  it.each(["hardlink", "symlink"])("rejects a ticket file with an external %s", async (kind) => {
    if (kind === "symlink" && process.platform === "win32") return;
    const home = await ticketHome();
    const id = create(home, "valid");
    const outside = join(home, "outside.md");
    const sentinel = "---\nstatus: open\n---\n# Outside sentinel\n";
    await writeFile(outside, sentinel);
    const alias = ticketPath(home, "demo", "alias");
    await (kind === "hardlink" ? link(outside, alias) : symlink(outside, alias));
    for (const args of [
      ["list", "--all"],
      ["show", "--", "alias"],
      ["create", '{"title":"unwanted"}'],
      ["set", "--", id, '{"status":"closed"}'],
      ["edit", "--", id, "valid", "changed"],
    ]) {
      const result = runTool(home, args);
      assert.equal(result.code, 1, result.stderr);
      assert.equal(result.stdout, "");
    }
    assert.equal(await readFile(outside, "utf8"), sentinel);
    assert.match(await readFile(ticketPath(home, "demo", id), "utf8"), /# valid/);
  });

  it.skipIf(process.platform === "win32")(
    "rejects a FIFO without blocking a ticket read",
    async () => {
      const home = await ticketHome();
      create(home, "regular");
      const path = ticketPath(home, "demo", "pipe");
      assert.equal(Bun.spawnSync(["mkfifo", path]).exitCode, 0);
      for (const args of [["list"], ["show", "--", "pipe"]]) {
        const result = runTool(home, args);
        assert.equal(result.code, 1, result.stderr);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /unsafe ticket store entry/);
      }
    },
  );

  it.each(["external path", "linked target", "linked journal", "malformed entry"])(
    "keeps the journal and does not partially recover %s",
    async (kind) => {
      const home = await ticketHome();
      const id = create(home, "valid");
      const first = ticketPath(home, "demo", id);
      const firstBefore = await readFile(first, "utf8");
      const outside = join(home, "outside.md");
      const sentinel = "---\nstatus: open\n---\n# Outside sentinel\n";
      const previous = "---\nstatus: open\n---\n# Should not restore\n";
      await writeFile(outside, sentinel);
      const journal = join(home, ".agents", "tickets", "demo", ".ticket-transaction.json");
      let target = outside;
      if (kind === "linked target") {
        target = ticketPath(home, "demo", "alias");
        await link(outside, target);
      }
      const raw = JSON.stringify({
        state: "prepared",
        changes: [
          { path: first, oldContent: previous },
          kind === "malformed entry"
            ? { path: first, oldContent: false }
            : { path: target, oldContent: previous },
        ],
      });
      if (kind === "linked journal") {
        const externalJournal = join(home, "external-journal.json");
        await writeFile(externalJournal, raw);
        await link(externalJournal, journal);
      } else await writeFile(journal, raw);

      for (const args of [
        ["create", '{"title":"unwanted"}'],
        ["set", "--", id, '{"status":"closed"}'],
        ["edit", "--", id, "valid", "changed"],
      ]) {
        const result = runTool(home, args);
        assert.equal(result.code, 1, result.stderr);
        assert.equal(result.stdout, "");
      }
      assert.equal(await readFile(journal, "utf8"), raw);
      assert.equal(await readFile(first, "utf8"), firstBefore);
      assert.equal(await readFile(outside, "utf8"), sentinel);
    },
  );

  it("recovers a valid legacy journal before a write", async () => {
    const home = await ticketHome();
    const id = create(home, "current");
    const path = ticketPath(home, "demo", id);
    const journal = join(home, ".agents", "tickets", "demo", ".ticket-transaction.json");
    const previous = "---\nstatus: open\n---\n\n# restore me\n";
    await writeFile(
      journal,
      JSON.stringify({ state: "prepared", changes: [{ path, oldContent: previous }] }),
    );
    const result = runTool(home, ["edit", "--", id, "restore", "recovered"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await readFile(path, "utf8"), previous.replace("restore", "recovered"));
    await assert.rejects(() => readFile(journal), { code: "ENOENT" });
  });

  it("serializes simultaneous writers without overwriting tickets", async () => {
    const home = await ticketHome();
    const cwd = join(home, "projects", "demo");
    const children = Array.from({ length: 6 }, (_, index) =>
      Bun.spawn(
        cliCommand([
          "create",
          "--session-cwd",
          cwd,
          "--json",
          JSON.stringify({ title: "race " + index }),
        ]),
        {
          cwd: home,
          env: { ...process.env, HOME: home, USERPROFILE: home },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 9_000,
        },
      ),
    );
    const created = await Promise.all(
      children.map(async (child) => {
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        assert.equal(code, 0, stderr);
        return JSON.parse(stdout).id as string;
      }),
    );
    assert.equal(new Set(created).size, children.length);
    const contents = await readdir(join(home, ".agents", "tickets", "demo"));
    assert.deepEqual(contents.sort(), created.map((id) => id + ".md").sort());
  });
});
