import { posix } from "node:path";
import { externalCopyAction, prepareGitTrace, runProcess } from "./wsl.ts";

async function main(): Promise<void> {
  const [encoded, requestFile] = process.argv.slice(2);
  if (encoded === externalCopyAction) {
    if (!requestFile || !posix.isAbsolute(requestFile)) {
      throw new Error("Invalid WSL external copy request path");
    }
    const { copyWslRepoEntries } = await import("./build-external.ts");
    console.log(await copyWslRepoEntries(await Bun.file(requestFile).text()));
    return;
  }
  if (!encoded) throw new Error("Missing WSL guest payload");
  const payload = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  if (
    !Array.isArray(payload.argv) ||
    payload.argv.length === 0 ||
    payload.argv.some((arg: unknown) => typeof arg !== "string")
  )
    throw new Error("Invalid WSL command argv");
  if (
    payload.traceGitPull === true &&
    (payload.argv[0] !== "git" || payload.argv[1] !== "-C" || payload.argv[3] !== "pull")
  )
    throw new Error("WSL Git Trace2 requires a Git pull");

  const { env, ...notice } = payload.traceGitPull === true ? await prepareGitTrace() : {};
  const result = await runProcess(payload.argv, payload.cwd, env);
  console.log(JSON.stringify({ ...result, ...notice }));
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
