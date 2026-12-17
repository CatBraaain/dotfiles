import {
  formatOutcome,
  runPatchHook,
  type HookPlatform,
} from "./patch.data.src/hook";
import { STT_PROMPT } from "./patch.data.src/stt-prompt";

const exitCodeByError = { INVALID_INPUT: 2, APPLY_FAILED: 5 } as const;

async function main(): Promise<void> {
  const platform: HookPlatform | null =
    process.platform === "win32"
      ? "win32"
      : process.platform === "linux"
        ? "linux"
        : null;
  if (!platform) {
    console.log(
      `status=error code=INVALID_INPUT detail=unsupported platform: ${process.platform}`,
    );
    process.exit(exitCodeByError.INVALID_INPUT);
  }
  const outcomes = runPatchHook({
    platform,
    env: process.env,
    prompt: STT_PROMPT,
  });
  for (const outcome of outcomes) {
    if (outcome.status === "unchanged" && "loadHookContext" in globalThis) continue;
    const line = formatOutcome(outcome);
    if (outcome.status === "error") console.error(line);
    else if (outcome.status === "prepared" || outcome.status === "skipped")
      console.warn(line);
    else console.log(line);
  }
  if (outcomes.some((outcome) => outcome.status === "error")) {
    process.exit(exitCodeByError.APPLY_FAILED);
  }
}

if (import.meta.main) await main();
