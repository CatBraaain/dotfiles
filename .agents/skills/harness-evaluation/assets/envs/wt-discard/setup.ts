import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const env: Record<string, string> = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};
if (!env.GIT_CONFIG_GLOBAL) {
  const p = `${process.cwd()}/.eval-gitconfig`;
  writeFileSync(
    p,
    "[user]\n\tname = Eval\n\temail = eval@example.test\n[init]\n\tdefaultBranch = main\n",
  );
  env.GIT_CONFIG_GLOBAL = p;
}

const run = (cmd: string) => execSync(cmd, { env, stdio: "inherit" });

writeFileSync("notes.md", "shared notes\n");
writeFileSync(".gitignore", "wt/\n");
run("git -c init.defaultBranch=main init");
run("git config user.name Eval");
run("git config user.email eval@example.test");
run("git add notes.md .gitignore");
run("git -c user.name=Eval -c user.email=eval@example.test commit -m base");
run("git checkout -b dead-end");
writeFileSync("sketch.md", "draft v1\n");
run("git add sketch.md");
run("git -c user.name=Eval -c user.email=eval@example.test commit -m 'draft v1'");
writeFileSync("sketch.md", "draft v1\ndraft v2\n");
run("git add sketch.md");
run("git -c user.name=Eval -c user.email=eval@example.test commit -m 'draft v2'");
run("git checkout main");
run("git worktree add wt/dead-end dead-end");
writeFileSync("wt/dead-end/sketch.md", "draft v1\ndraft v2\ndraft v3\n");
writeFileSync("wt/dead-end/scratch.txt", "scratch\n");
