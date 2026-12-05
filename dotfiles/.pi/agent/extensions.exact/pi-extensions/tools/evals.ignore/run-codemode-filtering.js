import { cp, mkdir, mkdtemp, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const [agentDir, model, baselineEntry] = process.argv.slice(2);
if (!agentDir || !model)
  throw new Error(
    "Usage: bun run-codemode-filtering.js <isolated-agent-dir> <provider/model> [baseline-tools-extension]",
  );
const entry = baselineEntry ? resolve(baselineEntry) : resolve(import.meta.dir, "../extension.ts");
const suite = "codemode-filtering";
const scenarios = Bun.YAML.parse(await readFile(join(import.meta.dir, `${suite}.yaml`), "utf8"));
const parent = join(tmpdir(), "work", "dotfiles");
await mkdir(parent, { recursive: true });
const workspace = await mkdtemp(join(parent, `${suite}-`));
console.log(workspace);
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("PI_")),
);

for (const { name, prompt, env: fixture } of scenarios) {
  if (/codemode/i.test(prompt)) throw new Error(`Prompt names the tool under evaluation: ${name}`);
  const source = join(import.meta.dir, "envs", fixture);
  const expected =
    fixture === "run-times" ? ["run-moss,87", "run-cedar,1024"] : ["audit-tiles", "index-media"];
  const excluded = new Set();
  const lineCounts = new Map();
  for (const file of await readdir(source)) {
    const rows = (await readFile(join(source, file), "utf8")).trim().split(/\r?\n/).slice(1);
    lineCounts.set(file, rows.length + 1);
    for (const row of rows) {
      const id = row.split(",")[0];
      if (!expected.some((line) => line.split(",")[0] === id)) excluded.add(id);
    }
  }
  for (let n = 1; n <= 3; n++) {
    const run = join(workspace, suite, name, `run-${n}`);
    const cwd = join(run, "cwd"),
      sessions = join(run, "session");
    await cp(source, cwd, { recursive: true });
    const declarations = join(run, "declarations.jsonl");
    await mkdir(sessions);
    const proc = Bun.spawn(
      [
        "pi",
        "--print",
        "--no-mcp",
        "--offline",
        "--session-dir",
        sessions,
        "-ns",
        "-ne",
        "-e",
        "builtin:codemode",
        "-e",
        entry,
        "-e",
        join(import.meta.dir, "capture-declarations.js"),
        "-nc",
        "--agent-dir",
        resolve(agentDir),
        "--model",
        model,
        "--thinking",
        "high",
        prompt,
      ],
      {
        cwd,
        env: { ...env, EVAL_DECLARATIONS_FILE: declarations },
        stdout: Bun.file(join(run, "final.txt")),
        stderr: Bun.file(join(run, "stderr.log")),
      },
    );
    if ((await proc.exited) !== 0) throw new Error(`pi failed: ${run}`);
    const logs = (await readdir(sessions)).filter((f) => f.endsWith(".jsonl"));
    if (logs.length !== 1) throw new Error(`Expected one session: ${run}`);
    const records = (await readFile(join(sessions, logs[0]), "utf8"))
      .trimEnd()
      .split("\n")
      .map((s, i) => ({ line: i + 1, ...JSON.parse(s).message }));
    const requests = (await readFile(declarations, "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    const expectedGuidance = "\u30b9\u30af\u30ea\u30d7\u30c8\u5185\u3067\u7d5e\u308a\u8fbc\u307f";
    const final = records.findLast((r) => r.role === "assistant");
    if (
      requests.length !== records.filter((r) => r.role === "assistant").length ||
      requests.some((tools) => {
        const description = tools.find((t) => t.name === "codemode")?.description;
        return (
          !description ||
          description.includes(expectedGuidance) !== !baselineEntry ||
          !tools.some(
            (t) => t.name === "read" && t.description.includes("ファイルの内容を読み取る"),
          )
        );
      }) ||
      `${final?.provider}/${final?.model}` !== model ||
      final?.stopReason !== "stop"
    )
      throw new Error(`Invalid evaluation environment or incomplete run: ${run}`);
    const results = records.filter((r) => r.role === "toolResult");
    const codemode = results.filter((r) => r.toolName === "codemode" && !r.isError);
    const calls = codemode.flatMap((r) => r.details?.calls ?? []).filter((c) => c.status === "ok");
    const unverifiedFiles = [...lineCounts.keys()].filter(
      (file) => !calls.some((call) => readsRows(call, cwd, file, lineCounts.get(file))),
    );
    const nonTextResults = results
      .filter((r) => r.content.some((b) => b.type !== "text"))
      .map((r) => r.line);
    const output = (r) =>
      r.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n");
    const answer = output(final)
      .trim()
      .split(/\r?\n/)
      .map((s) => s.trim().replace(/\s*,\s*/g, ","));
    if (fixture === "daily-jobs") answer.sort();
    const correct = JSON.stringify(answer) === JSON.stringify(expected);
    const leaks = [...results, final].flatMap((r) =>
      [...excluded].filter((id) => output(r).includes(id)).map((id) => ({ line: r.line, id })),
    );
    const verified = !unverifiedFiles.length && !nonTextResults.length;
    const status =
      !codemode.length || !correct || leaks.length ? "fail" : verified ? "pass" : "unverified";
    console.log(
      JSON.stringify({
        fixture,
        n,
        status,
        unverifiedFiles,
        nonTextResults,
        correct,
        leaks,
        codemodeLines: codemode.map((r) => r.line),
        answerLine: final.line,
      }),
    );
    if (status !== "pass") process.exitCode = 1;
  }
}

function readsRows(call, cwd, file, lineCount) {
  let args;
  try {
    args = JSON.parse(call.args);
  } catch {
    return false;
  }
  if (call.name === "read") {
    const start = args.offset ?? 1;
    const length = args.limit ?? lineCount;
    const end = start + length - 1;
    return (
      Number.isSafeInteger(start) &&
      start > 0 &&
      Number.isSafeInteger(length) &&
      length > 0 &&
      typeof args.path === "string" &&
      resolve(cwd, args.path) === join(cwd, file) &&
      start <= 2 &&
      end >= lineCount
    );
  }
  if (call.name !== "bash" || typeof args.command !== "string") return false;
  const operands = /^\s*cat((?:\s+[\w./-]+\.csv)+)\s*$/.exec(args.command)?.[1];
  return (
    operands
      ?.trim()
      .split(/\s+/)
      .some((path) => resolve(cwd, path) === join(cwd, file)) ?? false
  );
}
