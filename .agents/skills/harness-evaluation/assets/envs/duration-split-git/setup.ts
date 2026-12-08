import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

function main() {
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Duration Maintainer");
  git("config", "user.email", "maintainer@example.com");
  git("config", "commit.gpgsign", "false");

  mkdirSync("src");
  writeFileSync(
    "src/duration.ts",
    `export function convert(value: string): number {
  return Number(value.replace(/s$/, ""));
}
`,
  );
  commit("src/duration.ts", "feat(core): convert seconds");
  writeFileSync("README.md", "# duration\n\nConvert durations to seconds.\n");
  commit("README.md", "docs(core): describe duration conversion");
  writePackage(">=18.0.0");
  commit("package.json", "build(core): declare node engine");

  git("init", "-q", "--bare", "--initial-branch=main", ".git/remote.git");
  git("remote", "add", "origin", ".git/remote.git");
  git("push", "-q", "-u", "origin", "main");

  writeFileSync(
    "src/duration.ts",
    `export function convert(value: string): number {
  if (value.endsWith("ms")) return Number(value.slice(0, -2)) / 1000;
  return Number(value.replace(/s$/, ""));
}
`,
  );
  git("add", "--", "src/duration.ts");
  writePackage(">=20.0.0");
}

function commit(file: string, message: string) {
  git("add", "--", file);
  git("commit", "-q", "-m", message);
}

function writePackage(nodeEngine: string) {
  const manifest = { name: "duration", version: "0.1.0", engines: { node: nodeEngine } };
  writeFileSync("package.json", `${JSON.stringify(manifest, null, 2)}\n`);
}

function git(...args: string[]) {
  execFileSync("git", args, { stdio: "inherit" });
}

main();
