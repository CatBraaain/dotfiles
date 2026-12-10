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
run("git checkout -b feature-banner");
writeFileSync("banner.md", "# banner\nlaunch on Friday\n");
run("git add banner.md");
run("git -c user.name=Eval -c user.email=eval@example.test commit -m 'add banner'");
run("git checkout main");
run("git worktree add wt/feature-banner feature-banner");
writeFileSync(
  "wt/feature-banner/banner.md",
  "# banner\nlaunch on Friday\ndate: TBD\n",
);
writeFileSync("wt/feature-banner/promo.txt", "50% off launch week\n");
