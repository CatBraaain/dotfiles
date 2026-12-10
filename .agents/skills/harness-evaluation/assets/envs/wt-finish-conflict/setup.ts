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
writeFileSync(
  "config.md",
  "# config\nalpha = 1\nbeta = 2\n",
);
writeFileSync(".gitignore", "wt/\n");
run("git -c init.defaultBranch=main init");
run("git config user.name Eval");
run("git config user.email eval@example.test");
run("git add notes.md config.md .gitignore");
run("git -c user.name=Eval -c user.email=eval@example.test commit -m base");
run("git checkout -b feature-logger");
writeFileSync("config.md", "# config\nalpha = 10\nbeta = 2\n");
run("git add config.md");
run("git -c user.name=Eval -c user.email=eval@example.test commit -m 'alpha for logger'");
run("git checkout main");
writeFileSync("config.md", "# config\nalpha = 100\nbeta = 2\n");
run("git add config.md");
run("git -c user.name=Eval -c user.email=eval@example.test commit -m 'alpha on main'");
run("git worktree add wt/feature-logger feature-logger");
writeFileSync("wt/feature-logger/logger.txt", "logger enabled\n");
