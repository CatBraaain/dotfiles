import assert from "node:assert/strict";
import { homedir } from "node:os";
import { describe, it } from "bun:test";
import {
  findUntrackableWorktreeMutation,
  findWorktreeScopes,
  type WorktreeAction,
} from "./git-worktree-command.ts";

const rootScope = { shellDirectories: [], gitDirectories: [] };
const home = process.env.HOME || homedir();

describe("worktree command scopes", () => {
  it("finds ordinary git mutations but not mentions in echo or scripts", () => {
    const scopes = findWorktreeScopes(
      'echo "git worktree add /x"; ./script.sh; git worktree add /x',
    );
    assert.deepEqual(scopes, [
      { ...rootScope, mutations: [{ action: "add", path: 0 }], paths: ["/x"] },
    ]);
  });

  it("preserves git -C and cd operands separately for multiple mutations", () => {
    const command =
      'cd "main repo" && git -c core.autocrlf=false -C sub -C .. worktree add /a; git -C. worktree move /a /b; git worktree remove /b';
    const scopes = findWorktreeScopes(command);
    assert.deepEqual(scopes, [
      {
        shellDirectories: ["main repo"],
        gitDirectories: ["sub", ".."],
        mutations: [{ action: "add", path: 0 }],
        paths: ["/a"],
      },
      {
        shellDirectories: ["main repo"],
        gitDirectories: ["."],
        mutations: [{ action: "move", from: 0, to: 1 }],
        paths: ["/a", "/b"],
      },
      {
        shellDirectories: ["main repo"],
        gitDirectories: [],
        mutations: [{ action: "remove", path: 0 }],
        paths: ["/b"],
      },
    ]);
  });

  it("passes Git Bash and Windows drive paths to pi-mux without host normalization", () => {
    const scopes = findWorktreeScopes(
      'cd "/c/work space" && git -C "C:/main repo" worktree move "sub dir" "C:/move here"',
    );
    assert.deepEqual(scopes, [
      {
        shellDirectories: ["/c/work space"],
        gitDirectories: ["C:/main repo"],
        mutations: [{ action: "move", from: 0, to: 1 }],
        paths: ["sub dir", "C:/move here"],
      },
    ]);
  });

  it("keeps Bash reference characters literal in cd, git -C and mutation paths", () => {
    const scopes = findWorktreeScopes(
      "cd '@repo' && git -C '~/nested' worktree add --detach '@feature' HEAD",
    );
    assert.deepEqual(scopes, [
      {
        shellDirectories: ["@repo"],
        gitDirectories: ["~/nested"],
        mutations: [{ action: "add", path: 0 }],
        paths: ["@feature"],
      },
    ]);
  });

  it("expands only an unquoted Bash home prefix", () => {
    const scopes = findWorktreeScopes(
      "git worktree add --detach ~/feature HEAD; git worktree add --detach '~/quoted' HEAD; git worktree add --detach \\~/escaped HEAD",
    );
    assert.deepEqual(scopes, [
      {
        ...rootScope,
        mutations: [
          { action: "add", path: 0 },
          { action: "add", path: 1 },
          { action: "add", path: 2 },
        ],
        paths: [home + "/feature", "~/quoted", "~/escaped"],
      },
    ]);
  });

  it("uses Git Bash HOME rather than USERPROFILE for cd and unquoted tilde", () => {
    const previousHome = process.env.HOME;
    const previousProfile = process.env.USERPROFILE;
    try {
      process.env.HOME = "C:/Bash Home";
      process.env.USERPROFILE = "C:/Windows Profile";
      const scopes = findWorktreeScopes(
        "cd && git worktree add ~/feature && git worktree add '~/quoted' && git worktree add \\~/escaped",
      );
      assert.deepEqual(scopes, [
        {
          ...rootScope,
          shellDirectories: ["C:/Bash Home"],
          mutations: [
            { action: "add", path: 0 },
            { action: "add", path: 1 },
            { action: "add", path: 2 },
          ],
          paths: ["C:/Bash Home/feature", "~/quoted", "~/escaped"],
        },
      ]);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousProfile;
    }
  });

  it("keeps home expansion independent of quotes in shell comments", () => {
    const scopes = findWorktreeScopes(
      "# don't expand '~/comment'\ngit worktree add --detach ~/feature HEAD",
    );
    assert.deepEqual(scopes, [
      { ...rootScope, mutations: [{ action: "add", path: 0 }], paths: [home + "/feature"] },
    ]);
  });

  it("does not mistake option values and start points for worktree paths", () => {
    const scopes = findWorktreeScopes(
      "git worktree add --lock --reason reason -b branch ../target HEAD",
    );
    assert.deepEqual(scopes, [
      { ...rootScope, mutations: [{ action: "add", path: 0 }], paths: ["../target"] },
    ]);
  });

  it("keeps the path after a branch name that is a shell variable", () => {
    for (const branch of ["$BR", '"$BR"']) {
      const scopes = findWorktreeScopes(`git worktree add -b ${branch} /b HEAD`);
      assert.deepEqual(
        scopes,
        [{ ...rootScope, mutations: [{ action: "add", path: 0 }], paths: ["/b"] }],
        branch,
      );
    }
  });

  it("recognizes newline-separated commands and RTK pass-through wrappers", () => {
    const command =
      "rtk git -C /one worktree add /a\nrtk proxy git -C /two worktree remove /b\ncommand git worktree move /a /b";
    assert.deepEqual(findWorktreeScopes(command), [
      {
        ...rootScope,
        gitDirectories: ["/one"],
        mutations: [{ action: "add", path: 0 }],
        paths: ["/a"],
      },
      {
        ...rootScope,
        gitDirectories: ["/two"],
        mutations: [{ action: "remove", path: 0 }],
        paths: ["/b"],
      },
      { ...rootScope, mutations: [{ action: "move", from: 0, to: 1 }], paths: ["/a", "/b"] },
    ]);
  });

  it("does not treat worktree list as a mutation or reinterpret an explicit git command string", () => {
    assert.deepEqual(findWorktreeScopes('git worktree list; echo "git worktree remove /x"'), []);
  });

  it("skips quoted empty git -C operands instead of throwing", () => {
    assert.deepEqual(findWorktreeScopes('git -C "$d" status'), []);
    assert.deepEqual(findWorktreeScopes('git -C "$d" worktree add /a'), []);
    assert.deepEqual(findWorktreeScopes('git -C "" worktree add /a'), []);
  });

  it("scans loop commands over quoted variables without throwing", () => {
    const command =
      'for d in ~/mirrors/github.com/*/*/; do [ -d "$d/.git" ] || continue; n=$(git -C "$d" status --porcelain 2>/dev/null | wc -l); [ "$n" -gt 0 ] && echo "$n $d"; done; echo "scan done"';
    assert.deepEqual(findWorktreeScopes(command), []);
  });

  it("ignores empty worktree mutation paths instead of throwing", () => {
    assert.deepEqual(findWorktreeScopes('git worktree add ""'), []);
    assert.deepEqual(findWorktreeScopes('git worktree move "" /b'), [
      { ...rootScope, mutations: [{ action: "move", from: undefined, to: 0 }], paths: ["/b"] },
    ]);
  });
});

describe("untrackable worktree mutations", () => {
  it("finds add, move and remove whose -C or path operands contain a shell expansion", () => {
    const untrackable: [string, WorktreeAction][] = [
      [`MAIN='/a'; WT2='/b'; BR='x'; git -C "$MAIN" worktree add -b "$BR" "$WT2" HEAD`, "add"],
      [`git -C "$MAIN" worktree add '/b' HEAD`, "add"],
      [`git -C"$MAIN" worktree add /b HEAD`, "add"],
      [`git -C '/a' worktree add "$HOME/wt/x"`, "add"],
      [`git worktree add "/home/u/wt/$name" HEAD`, "add"],
      [`git -C "$MAIN" worktree move '/a' '/b'`, "move"],
      [`git worktree move '/a' "$(pwd)/b"`, "move"],
      [`git -C "/a/$N" worktree remove '/b'`, "remove"],
      [`rtk proxy git -C "$d" worktree add /a`, "add"],
      [`cd "$X" && git -C "$MAIN" worktree add /b`, "add"],
      [`git worktree add '/b' HEAD; git worktree remove "$X"`, "remove"],
      [`git worktree add -- "$WT" HEAD`, "add"],
    ];
    for (const [command, action] of untrackable)
      assert.equal(findUntrackableWorktreeMutation(command), action, command);
    assert.equal(
      findUntrackableWorktreeMutation('command git.exe -C "$d" worktree add /a', "win32"),
      "add",
    );
  });

  it("finds none for literal paths, branch variables, cd variables, reads and quoted mentions", () => {
    for (const command of [
      `git -C '/a' worktree add -b 'x' '/b' HEAD`,
      `git -C '/a' worktree add -b "$BR" '/b' HEAD`,
      `git -C '/a' worktree add -b $BR /b HEAD`,
      `cd "$X" && git worktree add '/b' HEAD`,
      `git worktree list`,
      `git worktree prune`,
      `git -C "$MAIN" status`,
      `git -C "$MAIN" worktree list`,
      `echo "git worktree add $x"`,
      `git -C '/a' worktree add '~/wt' HEAD`,
      `git -C '/a' worktree add ~/wt HEAD`,
      `git worktree add '/b' "$REV"`,
      `git worktree add --reason "$R" '/b' HEAD`,
      `git -C '' worktree add /a`,
    ])
      assert.equal(findUntrackableWorktreeMutation(command), undefined, command);
  });

  it("does not find the same text inside a heredoc body", () => {
    const heredocs = [
      `cat > /tmp/x.sh <<'EOF'\ngit -C "$MAIN" worktree add "$WT" HEAD\nEOF`,
      `cat > /tmp/x.sh <<EOF\n$(git -C "$MAIN" worktree add "$WT" HEAD)\nEOF`,
      'cat > /tmp/x.sh <<EOF\n`git -C "$MAIN" worktree add "$WT" HEAD`\nEOF',
    ];
    for (const heredoc of heredocs) {
      assert.equal(findUntrackableWorktreeMutation(heredoc), undefined, heredoc);
      assert.equal(
        findUntrackableWorktreeMutation(`${heredoc}\ngit -C "$MAIN" worktree add "$WT" HEAD`),
        "add",
        heredoc,
      );
    }
  });

  it("propagates parse failures instead of deciding", () => {
    const command = `git -C "$d" worktree add /a $'\\u3042'`;
    assert.throws(() => findUntrackableWorktreeMutation(command), /Unable to parse Bash command/);
    assert.throws(() => findWorktreeScopes(command), /Unable to parse Bash command/);
  });
});

describe("Windows worktree command scopes", () => {
  it("recognizes git.exe in Git Bash without changing POSIX command names", () => {
    const command = 'command git.exe -C "/c/main repo" worktree add "C:/new tree"';
    assert.deepEqual(findWorktreeScopes(command, "bash", "win32"), [
      {
        ...rootScope,
        gitDirectories: ["/c/main repo"],
        mutations: [{ action: "add", path: 0 }],
        paths: ["C:/new tree"],
      },
    ]);
    assert.deepEqual(findWorktreeScopes(command, "bash", "linux"), []);
  });

  it("preserves Windows paths, quoting, and operations in direct PowerShell calls", () => {
    const command = String.raw`& 'git.exe' -C 'C:\main repo' worktree add -b feature 'C:\tree''s; new'
git -C 'C:\main repo' worktree move 'C:\tree''s; new' "C:\新 worktree"
git.exe -C 'C:\main repo' worktree remove "C:\新 worktree"; exit 1`;
    assert.deepEqual(findWorktreeScopes(command, "powershell", "win32"), [
      {
        ...rootScope,
        gitDirectories: [String.raw`C:\main repo`],
        mutations: [
          { action: "add", path: 0 },
          { action: "move", from: 1, to: 2 },
          { action: "remove", path: 3 },
        ],
        paths: [
          String.raw`C:\tree's; new`,
          String.raw`C:\tree's; new`,
          String.raw`C:\新 worktree`,
          String.raw`C:\新 worktree`,
        ],
      },
    ]);
  });

  it("distinguishes PowerShell comments from quoted path contents", () => {
    const command =
      "# git worktree add ignored\r\ngit.exe worktree add 'topic # one' HEAD # without tracking git worktree add ignored\r\ngit worktree remove 'topic # two'";
    assert.deepEqual(findWorktreeScopes(command, "powershell", "win32"), [
      {
        ...rootScope,
        paths: ["topic # one", "topic # two"],
        mutations: [
          { action: "add", path: 0 },
          { action: "remove", path: 1 },
        ],
      },
    ]);
  });

  it("does not assume locations or operands that need PowerShell evaluation", () => {
    for (const command of [
      "Set-Location other; git worktree add target",
      "git worktree add $target",
      'git worktree add "$target/child"',
      "git worktree add `$target",
      "git -C $main worktree add 'C:\\new'",
      "git.exe worktree move 'C:\\old' $dest",
      "& 'git.exe' -C $(pwd) worktree remove 'C:\\old'",
      "& $git worktree add target",
      "git --% worktree add %TARGET%",
      "git worktree add -b '' topic 'new tree' HEAD",
      `git worktree add -b 'to"pic' 'new tree' HEAD`,
      "git --no-pager worktree add target",
      "git --git-dir elsewhere worktree add target",
      "git --work-tree=elsewhere worktree add target",
      "git worktree add 'C:relative'",
      "git worktree add '/c/relative'",
      "git worktree move 'C:relative' 'C:/absolute'",
      "'git.exe' worktree add target",
      "Write-Output 'git.exe worktree add target'",
      "& { git worktree add target }",
    ]) {
      assert.deepEqual(findWorktreeScopes(command, "powershell", "win32"), [], command);
    }
  });

  it("tracks a PowerShell branch name that is a variable", () => {
    assert.deepEqual(
      findWorktreeScopes("git worktree add -b $branch 'C:\\new' HEAD", "powershell", "win32"),
      [{ ...rootScope, mutations: [{ action: "add", path: 0 }], paths: ["C:\\new"] }],
    );
  });

  it("tracks a literal PowerShell mutation that follows an untrackable one", () => {
    assert.deepEqual(
      findWorktreeScopes(
        "git worktree add $target; git worktree remove 'C:\\old'",
        "powershell",
        "win32",
      ),
      [{ ...rootScope, mutations: [{ action: "remove", path: 0 }], paths: ["C:\\old"] }],
    );
  });

  it("does not treat PowerShell tool calls on POSIX as Windows operations", () => {
    assert.deepEqual(findWorktreeScopes("git worktree add target", "powershell", "linux"), []);
  });
});
