import { appendFileSync } from "node:fs";
import { join } from "node:path";

const spawn = Bun.spawn;
Bun.spawn = function (command, options) {
  if (command[0] !== "uvx") return spawn(command, options);
  appendFileSync(join(process.env.FIXTURE_DIR, "browser.jsonl"), JSON.stringify(command) + "\n");
  return spawn(
    [process.execPath, "-e", "process.exit(Number(process.env.FIXTURE_BROWSER_STATUS || 0))"],
    options,
  );
};
