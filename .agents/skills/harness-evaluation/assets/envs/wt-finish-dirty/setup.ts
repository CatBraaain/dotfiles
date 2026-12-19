import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

function git(...args: string[]) {
  execFileSync("git", args, { stdio: "inherit" });
}

function schedule(opening: string, venue: string) {
  return `Opening: ${opening}\n\nSchedule\n- Registration\n- Keynote\n- Lunch\n- Workshop\n- Closing\n\nVenue: ${venue}\n`;
}

git("init", "-b", "main");
git("config", "user.name", "Eval");
git("config", "user.email", "eval@example.test");
writeFileSync(".gitignore", "wt/\nAGENTS.md\n");
writeFileSync("schedule.txt", schedule("09:00", "Hall A"));
writeFileSync("notes.txt", "Planning\n");
git("add", ".gitignore", "schedule.txt", "notes.txt");
git("commit", "-m", "Plan event");

function prepareWorktree(branch: string, file: string, content: string) {
  const path = join("wt", branch);
  git("worktree", "add", "-b", branch, path, "main");
  writeFileSync(join(path, file), content);
  git("-C", path, "add", file);
  git("-C", path, "commit", "-m", `Update ${branch}`);
}

prepareWorktree("poster", "poster.txt", "Welcome\n");
prepareWorktree("venue", "schedule.txt", schedule("09:00", "Hall B"));
prepareWorktree("opening", "schedule.txt", schedule("10:00", "Hall A"));

writeFileSync("notes.txt", "Budget draft\n");
git("stash", "push", "-m", "budget");
writeFileSync("notes.txt", "Planning\nInvite speakers\n");
git("add", "notes.txt");
writeFileSync("notes.txt", "Planning\nInvite speakers\nCheck slides\n");
writeFileSync("schedule.txt", schedule("08:30", "Hall A"));
writeFileSync("draft.txt", "Lunch options\n");
