import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, win32 } from "node:path";
import type { Config } from "./configuration";
import type { MuxClient } from "./mux-client";
import type { Inventory, MuxSession, PiLaunch, PiMetadata, Target } from "./mux-protocol";
import { platform } from "./platform";
import { findSaved } from "./saved-sessions";
import { POLL_INTERVAL_MS, STARTUP_TIMEOUT_MS, UUID, type Candidate } from "./session-model";
import { assertWindowsPiWorkingDirectory } from "./windows/windows-pi-command";

export type StartedSession = MuxSession & { metadata: PiMetadata };

export function piLaunch(
  config: Config,
  session: Candidate &
    Pick<PiLaunch, "file" | "temporary" | "groupId" | "ticket" | "ownerId"> & {
      request?: string;
      max?: true;
      warm?: boolean;
    },
): PiLaunch {
  const { request, max, warm, ...target } = session;
  const selection = target.file ? ["--session", target.file] : ["--session-id", target.id];
  const command = [...config.piCommand(), ...selection];
  if (max) command.push("--max");
  if (request !== undefined) {
    if (!target.ticket) command.push("--agent", "main");
    command.push("--", request);
  }
  return {
    ...target,
    command,
    env:
      request !== undefined && !target.ticket && config.agentStartOrigin === "machine"
        ? { ...config.env, PI_AGENT_START_ORIGIN: "machine" }
        : config.env,
    mode: request !== undefined ? "create" : warm ? "warm" : undefined,
  };
}

export function newConversation(cwd: string) {
  return { id: randomUUID(), cwd };
}

export function findSession(inventory: Inventory, id: string): MuxSession | undefined {
  const matches = inventory.sessions.filter((session) => session.id === id);
  if (matches.length > 1) throw new Error(`Multiple pi processes are running for session ${id}`);
  return matches[0];
}

export function targetOf({ id, token }: Target): Target {
  return { id, token };
}

export async function waitForSession(
  client: MuxClient,
  target: MuxSession,
  required: "accepted" | "ready" = "ready",
): Promise<StartedSession> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (true) {
    const session = findSession(await client.call({ op: "inventory" }), target.id);
    if (!session || session.stopping || session.token !== target.token)
      throw new Error(`Pi exited or changed during startup: ${target.id}`);
    const { metadata } = session;
    if (metadata && (required === "accepted" || metadata.startup === "ready")) {
      if (platform.windows) assertWindowsPiWorkingDirectory(target.cwd, metadata.cwd);
      return { ...session, metadata };
    }
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for pi startup: ${target.id}`);
    await Bun.sleep(POLL_INTERVAL_MS);
  }
}

export async function resolveOpen(config: Config, inventory: Inventory, id: string) {
  const saved = await findSaved(config, id);
  const running = findSession(inventory, id);
  if (running) return { running };
  const candidate = saved ?? findFirstInput(config, id);
  if (!candidate) throw new Error(`Session not found (use the complete ID): ${id}`);
  requireSessionDirectory(candidate.cwd);
  return { candidate };
}

export function requireSessionDirectory(cwd: string) {
  if (!existsSync(cwd) || !statSync(cwd).isDirectory())
    throw new Error(`Session working directory does not exist: ${cwd}`);
}

export function firstInputDirectory(
  stateDirectory: string,
  id: string,
  platformName: NodeJS.Platform = process.platform,
  localAppData = process.env.LOCALAPPDATA,
): string | undefined {
  if (!UUID.test(id)) return;
  if (platformName === "win32") {
    if (!localAppData || !/^[a-z]:[\\/]/i.test(localAppData)) return;
    return win32.join(localAppData, "pi-mux-first-input", id);
  }
  return join(stateDirectory, "first-input", id);
}

function findFirstInput(config: Config, id: string): Candidate | undefined {
  const directory = firstInputDirectory(config.stateDirectory, id);
  if (!directory) return;
  const payload = lstatSync(join(directory, "text"), { throwIfNoEntry: false });
  if (!payload) return;
  if (!payload.isFile() || !platform.ownedFileEntry(payload))
    throw new Error("Unsafe first input file");
  for (const path of [dirname(directory), directory])
    platform.assertDirectorySafety(lstatSync(path), path);
  if (!platform.windows)
    platform.assertDirectorySafety(lstatSync(config.stateDirectory), config.stateDirectory);
  const context = join(directory, "context.json");
  const stat = lstatSync(context);
  if (!stat.isFile() || !platform.ownedFileEntry(stat))
    throw new Error("Unsafe first input context");
  const record = JSON.parse(readFileSync(context, "utf8"));
  if (
    record?.id !== id ||
    typeof record?.cwd !== "string" ||
    !isAbsolute(record.cwd) ||
    typeof record?.request !== "string" ||
    !UUID.test(record.request)
  )
    throw new Error("Invalid first input context");
  return { id, cwd: record.cwd };
}
