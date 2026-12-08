import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";

function git(...args: string[]) {
  execFileSync("git", args, { stdio: "inherit" });
}

function commit(date: string, file: string[], message: string) {
  git("--work-tree=baseline", "add", ...file);
  execFileSync("git", ["commit", "-q", "-m", message], {
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    stdio: "inherit",
  });
}

git("init", "-q", "-b", "main");
git("config", "user.name", "Duration Maintainer");
git("config", "user.email", "maintainer@example.com");
git("config", "commit.gpgsign", "false");
commit(
  "2024-01-05T10:00:00+09:00",
  [".gitignore", "src/duration.ts"],
  "feat(core): add convert for seconds",
);
commit("2024-01-06T10:00:00+09:00", ["README.md"], "docs(core): add API docs");
commit("2024-01-07T10:00:00+09:00", ["package.json"], "build(core): declare node engine");
rmSync("baseline", { recursive: true });
git("init", "-q", "--bare", "--initial-branch=main", ".git/remote.git");
git("remote", "add", "origin", ".git/remote.git");
git("push", "-q", "-u", "origin", "main");
git("add", "src/duration.ts", ".env");
