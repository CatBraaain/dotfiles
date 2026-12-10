import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  CAMOUFOX_DEFAULT_BASE_URL,
  camoufoxBaseUrl,
  currentSlotNumber,
  LOCK_CONFLICT_EXIT_CODE,
  LOCKED_SUBCOMMAND,
  openserpBaseUrl,
  RESTART_COOLDOWN_MS,
  RESTART_LOCK_FILE,
  SERVER_HEALTH_POLL_INTERVAL_MS,
  SERVER_STOP_TIMEOUT_MS,
  SERVER_SUBCOMMAND,
  SERVER_WAIT_TIMEOUT_MS,
  slotLockFile,
  SLOT_COUNT,
  stateDir,
  WEBSOCKET_HEALTH_TIMEOUT_MS,
  withLockCli,
} from "./config";
import {
  DISPLAY_NUMBER,
  ensureDisplay,
  ensureX11vnc,
  hasLocalVncListeners,
  resolveHeadless,
  showVnc,
} from "./display";
import {
  isProcessGone,
  linuxListenInodes,
  linuxProcessArgs,
  linuxProcessComm,
  linuxSameUserPids,
  linuxSocketInodes,
  openLinuxProcess,
} from "./linux-process";
import { loadCliPlaywrightCore } from "./playwright-cli";
import { delay, selfRunArgv, selfRunPath } from "./util";
import {
  findWindowsPortListeners,
  findWindowsServerProcesses,
  stopWindowsProcess,
} from "./windows-process";

export const CAMOUFOX_RESTART_SUBCOMMAND = "__restart-camoufox";

// Spec: camoufox server のヘルスチェックは websocket 接続が成功するかで判定。
// 1 接続試行は 1 秒で打ち切り（half-open socket 対策）。
export function camoufoxServerHealthy(baseUrl: string, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = new WebSocket(baseUrl);
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), WEBSOCKET_HEALTH_TIMEOUT_MS);
    socket.addEventListener("open", () => finish(true));
    socket.addEventListener("error", () => finish(false));
    signal.addEventListener("abort", () => finish(false), { once: true });
  });
}

// Spec: `browse server start` は冪等。起動済みなら何もせず終了コード 0。
export async function startCamoufoxServer(): Promise<void> {
  const baseUrl = camoufoxBaseUrl();
  const port = camoufoxServerPort(baseUrl);
  const signal = AbortSignal.timeout(SERVER_WAIT_TIMEOUT_MS);
  if (await camoufoxServerHealthy(baseUrl, signal)) return;
  const supportsDiscovery = process.platform === "linux" || process.platform === "win32";
  if (!supportsDiscovery || !findServerProcess(port)) {
    spawnBrowseDetached([SERVER_SUBCOMMAND, port]);
  }
  await waitForServerHealthy(baseUrl, signal);
}

export function camoufoxServerPort(baseUrl: string | URL = camoufoxBaseUrl()): string {
  const url = new URL(baseUrl);
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error("CAMOUFOX_BASE_URL must use ws: or wss:");
  }
  const port = url.port || (url.protocol === "ws:" ? "80" : "443");
  if (port === "0") throw new Error("CAMOUFOX_BASE_URL must use a nonzero port");
  return port;
}

type ServerProcess = { pid: number; identity: string; startedAtMs?: number };

export async function restartCamoufoxServer(): Promise<void> {
  const endpoint = camoufoxBaseUrl();
  const port = camoufoxServerPort(endpoint);
  const target = findServerProcess(port);
  if (target) await stopServerProcess(target, port);

  const signal = AbortSignal.timeout(SERVER_WAIT_TIMEOUT_MS);
  if (await camoufoxServerHealthy(endpoint, signal)) {
    throw new Error(`Cannot restart Camoufox: ${endpoint} is already responding`);
  }
  const child = spawnBrowseDetached([SERVER_SUBCOMMAND, port], "notify");
  let ready = false;
  child.on("message", (message) => {
    if (message === "camoufox-ready") ready = true;
  });
  try {
    await waitForServerHealthy(endpoint, signal, () => ready && child.exitCode == null);
  } finally {
    if (child.connected) child.disconnect();
  }
}

export async function stopCamoufoxServer(): Promise<void> {
  const port = camoufoxServerPort();
  const target = findServerProcess(port);
  if (target) await stopServerProcess(target, port);
}

// --- machine-scoped server group (spec: server 群) ---

// Spec: `browse server start` は priming 対象（camoufox server と openserp）の
// 起動を保証する冪等なサブコマンド。openserp は PATH に無ければ省略する。
export async function startServers(): Promise<void> {
  await startCamoufoxServer();
  if (openserpExecutable()) {
    await ensureOpenserpServer(AbortSignal.timeout(SERVER_WAIT_TIMEOUT_MS));
  }
}

// Spec: `browse server stop` は server 群を依存の逆順で止める。1つでも失敗したら
// 残りの対象も止め、失敗理由をまとめて 1 つのエラーにする（終了コード 1）。
export async function stopServers(): Promise<void> {
  const failures: string[] = [];
  for (const target of stopTargets()) {
    try {
      await target.stop();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      failures.push(`${target.name}: ${reason.replace(/\s+/g, " ")}`);
    }
  }
  if (failures.length > 0) throw new Error("server stop failed: " + failures.join("; "));
}

// Spec: `browse server restart` は `server stop` と同じ停止をしてから `server start`
// と同じ起動をする。停止に失敗したら起動しない。
export async function restartServers(): Promise<void> {
  await stopServers();
  await startServers();
}

interface StopTarget {
  readonly name: string;
  readonly stop: () => Promise<void>;
}

// Linux 以外では Xvfb と x11vnc を対象から外し、openserp が PATH に無ければ
// openserp を対象から外す。
function stopTargets(): StopTarget[] {
  const targets: StopTarget[] = [];
  if (process.platform === "linux") targets.push({ name: "x11vnc", stop: stopX11vnc });
  targets.push({ name: "camoufox server", stop: stopCamoufoxServer });
  if (process.platform === "linux") targets.push({ name: "Xvfb :99", stop: stopXvfb });
  const openserp = openserpExecutable();
  if (openserp) targets.push({ name: "openserp", stop: () => stopOpenserpServer(openserp) });
  return targets;
}

function openserpExecutable(): string | undefined {
  return Bun.which("openserp") ?? undefined;
}

async function stopX11vnc(): Promise<void> {
  for (const pid of findLinuxHelperPids(isX11vnc)) {
    await stopLinuxProcess(pid, () => isX11vnc(pid), "x11vnc");
  }
}

function isX11vnc(pid: number): boolean {
  return linuxProcessComm(pid) === "x11vnc" && hasLocalVncListeners(pid);
}

async function stopXvfb(): Promise<void> {
  for (const pid of findLinuxHelperPids(isXvfbOnDisplay)) {
    await stopLinuxProcess(pid, () => isXvfbOnDisplay(pid), "Xvfb :99");
  }
}

function isXvfbOnDisplay(pid: number): boolean {
  return linuxProcessComm(pid) === "Xvfb" && linuxProcessArgs(pid).includes(`:${DISPLAY_NUMBER}`);
}

async function stopOpenserpServer(executable: string): Promise<void> {
  if (process.platform !== "linux" && process.platform !== "win32") {
    throw new Error("openserp process discovery is only supported on Linux and Windows");
  }
  const { port } = new URL(openserpBaseUrl());
  if (process.platform === "win32") {
    for (const target of findWindowsPortListeners(basename(executable), port)) {
      stopWindowsProcess(target.pid, target.identity, SERVER_STOP_TIMEOUT_MS, "openserp");
    }
    return;
  }
  const listenInodes = linuxListenInodes(Number(port));
  const isListener = (pid: number): boolean => isOpenserpListener(pid, listenInodes);
  for (const pid of findLinuxHelperPids(isListener)) {
    await stopLinuxProcess(pid, () => isListener(pid), "openserp");
  }
}

function isOpenserpListener(pid: number, listenInodes: Set<string>): boolean {
  if (linuxProcessComm(pid) !== "openserp") return false;
  for (const inode of linuxSocketInodes(`/proc/${pid}/fd`)) {
    if (listenInodes.has(inode)) return true;
  }
  return false;
}

function findLinuxHelperPids(isHelper: (pid: number) => boolean): number[] {
  return linuxSameUserPids().filter((pid) => {
    try {
      return isHelper(pid);
    } catch (error) {
      if (isProcessGone(error)) return false;
      throw error;
    }
  });
}

// --- render-recovery restart arbitration ---

// Spec: render 復旧に伴う server 再起動は restart ロックで仲裁する。restart ロック
// を獲得した側は、自分の render スロット以外を獲得してから再起動する（自身の
// スロットは呼び出し元が保持中のため、4 スロットすべてが再起動中に排除される）。
// 獲得できなかった側は再起動を申請せず、healthy を待つ。restart ロックは
// 非ブロッキングでしか取らないため、複数の復旧や drain restart と循環待ちに
// ならない。
type RecoveryRestartOutcome = "won" | "lost" | "no-lock";

function tryRunRecoveryRestart(): RecoveryRestartOutcome {
  const lock = withLockCli();
  if (lock === undefined) return "no-lock";
  const stateDirPath = stateDir();
  const mySlot = currentSlotNumber();
  const args = ["-n", "-E", String(LOCK_CONFLICT_EXIT_CODE), join(stateDirPath, RESTART_LOCK_FILE)];
  for (let slot = 0; slot < SLOT_COUNT; slot++) {
    if (slot === mySlot) continue;
    args.push(lock, join(stateDirPath, slotLockFile(slot)));
  }
  // The re-entered `__locked __restart-camoufox` runs the camoufox-only restart
  // body directly; the public `server restart` stops the whole server group.
  args.push(...selfRunArgv, LOCKED_SUBCOMMAND, CAMOUFOX_RESTART_SUBCOMMAND);
  const result = spawnSync(lock, args, { stdio: "inherit", env: process.env });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return "no-lock";
  if (result.status === LOCK_CONFLICT_EXIT_CODE) return "lost";
  if (result.status === 0) return "won";
  const reason = result.error?.message ?? result.signal ?? result.status;
  throw new Error("Camoufox recovery restart failed: " + reason);
}

// Recovery entry for the camoufox retry hook (the caller holds a render slot).
export async function recoverCamoufoxServer(): Promise<void> {
  // Spec: server が起動してから 30 秒以内の再起動申請は、再起動せず healthy を
  // 15 秒まで待つ（起動直後の server の立て続けな再起動を避ける）。
  if (restartInCooldown(serverStartedAtMs(), Date.now())) {
    await waitForServerHealthy(camoufoxBaseUrl(), AbortSignal.timeout(SERVER_WAIT_TIMEOUT_MS));
    return;
  }
  if (process.platform === "win32") return restartCamoufoxServer();
  const outcome = tryRunRecoveryRestart();
  if (outcome === "won") return;
  if (outcome === "no-lock") return restartCamoufoxServer();
  // Another restart holds the lock: wait for the restarted server instead of
  // queueing a second restart (spec: healthy を 15 秒まで待つ).
  await waitForServerHealthy(camoufoxBaseUrl(), AbortSignal.timeout(SERVER_WAIT_TIMEOUT_MS));
}

function serverStartedAtMs(): number | undefined {
  const port = camoufoxServerPort();
  const target = findServerProcess(port);
  if (!target) return undefined;
  if (process.platform === "win32") return target.startedAtMs;

  const age = spawnSync("ps", ["-p", String(target.pid), "-o", "etimes="], {
    encoding: "utf8",
    timeout: SERVER_STOP_TIMEOUT_MS,
  });
  const seconds = age.stdout?.trim() ?? "";
  if (age.status !== 0 || !/^\d+$/.test(seconds)) return undefined;
  if (linuxProcessIdentity(target.pid, port) !== target.identity) return undefined;
  return Date.now() - Number(seconds) * 1000;
}

export function restartInCooldown(startedAtMs: number | undefined, nowMs: number): boolean {
  return startedAtMs !== undefined && nowMs - startedAtMs < RESTART_COOLDOWN_MS;
}

// --- restart-lock observation (queued render slots) ---

// Spec: restart ロックの保持を探知する。Acquiring it for a no-op (and letting
// go right away) means no restart is in flight; a lost probe means `browse
// server restart` or a render-recovery restart holds the lock. Crashes cannot
// wedge this: the OS releases the lock with the holder process, unlike a flag
// file.
export function restartInFlight(): boolean {
  const lock = withLockCli();
  if (lock === undefined) return false;
  const probe = spawnSync(lock, [
    "-n",
    "-E",
    String(LOCK_CONFLICT_EXIT_CODE),
    join(stateDir(), RESTART_LOCK_FILE),
    "true",
  ]);
  return !probe.error && probe.status === LOCK_CONFLICT_EXIT_CODE;
}

// Wait up to the timeout for the in-flight restart to release the restart lock
// (running a no-op under it, then letting go right away). Returning without the
// lock on timeout is fine: the caller re-probes restartInFlight() and yields
// again while a restart is still in flight.
export function waitForRestartToFinish(timeoutMs = SERVER_WAIT_TIMEOUT_MS): void {
  const lock = withLockCli();
  if (lock === undefined) return;
  spawnSync(lock, [
    "-w",
    String(Math.ceil(timeoutMs / 1000)),
    join(stateDir(), RESTART_LOCK_FILE),
    "true",
  ]);
}

// --- server bootstrap (health check -> spawn -> wait) ---

export async function ensureCamoufoxServer(signal: AbortSignal): Promise<void> {
  const baseUrl = camoufoxBaseUrl();
  if (await camoufoxServerHealthy(baseUrl, signal)) return;
  // The start subcommand owns the server launch recipe; wait here for the
  // server it brings up.
  spawnBrowseDetached([LOCKED_SUBCOMMAND, "server", "start"]);
  await waitForServerHealthy(baseUrl, signal);
}

async function waitForServerHealthy(
  baseUrl: string,
  signal: AbortSignal,
  isLocalServerReady?: () => boolean,
): Promise<void> {
  while (!signal.aborted) {
    await delay(SERVER_HEALTH_POLL_INTERVAL_MS, signal);
    if (isLocalServerReady && !isLocalServerReady()) continue;
    if (
      (await camoufoxServerHealthy(baseUrl, signal)) &&
      (!isLocalServerReady || isLocalServerReady())
    ) {
      return;
    }
  }
  throw new Error(`camoufox server not ready at ${baseUrl}`);
}

export async function ensureOpenserpServer(signal: AbortSignal): Promise<void> {
  const baseUrl = openserpBaseUrl();
  if (await serverHealthy(baseUrl, "/ready", signal)) return;

  const { hostname, port } = new URL(baseUrl);
  let startupFailure: string | undefined;
  const recordSpawnError = (error: unknown): void => {
    startupFailure = error instanceof Error ? error.message : String(error);
  };
  try {
    const child = spawnDetachedServer(
      "openserp",
      openserpServeArgs(hostname, port),
      { detached: true, stdio: "ignore", shell: process.platform === "win32" },
      recordSpawnError,
    );
    child.on("exit", (code, exitSignal) => {
      if (exitSignal !== null) startupFailure ??= `process exited with signal ${exitSignal}`;
      else if (code !== null && code !== 0) startupFailure ??= `process exited with code ${code}`;
    });
  } catch (error) {
    recordSpawnError(error);
  }

  while (!signal.aborted) {
    await delay(SERVER_HEALTH_POLL_INTERVAL_MS, signal);
    if (await serverHealthy(baseUrl, "/ready", signal)) return;
  }
  if (startupFailure !== undefined) {
    throw new Error(`openserp startup failed at ${baseUrl}: ${startupFailure}`);
  }
  throw new Error(`openserp server not ready at ${baseUrl} (timed out waiting for /ready)`);
}

async function serverHealthy(baseUrl: string, path: string, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl}${path}`, { signal });
    return response.ok;
  } catch {
    return false;
  }
}

// Spec: camoufox server のログは <XDG_CACHE_HOME|~/.cache>/pi/web-search/
// camoufox-server.log へ追記（書き込み不能なら出力破棄で続行）。
function spawnBrowseDetached(args: readonly string[], readiness?: "notify"): ChildProcess {
  let logFd: number | "ignore" = "ignore";
  try {
    mkdirSync(stateDir(), { recursive: true });
    logFd = openSync(join(stateDir(), "camoufox-server.log"), "a");
  } catch {
    // The append log is best effort; run the child with discarded output.
  }
  try {
    // The child keeps its own dup of the fd, so close ours right away.
    return spawnDetachedServer(selfRunArgv[0], [...selfRunArgv.slice(1), ...args], {
      detached: true,
      stdio: readiness ? ["ignore", logFd, logFd, "ipc"] : ["ignore", logFd, logFd],
    });
  } finally {
    if (typeof logFd === "number") closeSync(logFd);
  }
}

// --quiet keeps logs on stderr only (no logs.txt in the CWD); --log_level
// error suppresses warn-level logs.
export function openserpServeArgs(hostname: string, port: string): string[] {
  return ["serve", "-a", hostname, "-p", port, "--quiet", "--log_level", "error"];
}

// The servers are machine-scoped and outlive this CLI process, so spawn them
// detached.
function spawnDetachedServer(
  command: string,
  args: readonly string[],
  options: SpawnOptions,
  onError: (error: Error) => void = () => {},
): ChildProcess {
  // windowsHide prevents the child from allocating a visible console window
  // when browse itself runs console-less on Windows
  // (bun.com/docs/lint/rules/bun/no-console-window-flash)
  const child = spawn(command, args, { windowsHide: true, ...options });
  child.on("error", onError);
  child.unref();
  return child;
}

// --- camoufox server process (`browse __server`) ---

const nodeRequire = createRequire(import.meta.url);
const EXCLUSIVE_MIN_CAMOUFOX_RELEASE = "alpha.1";
const EXCLUSIVE_MAX_CAMOUFOX_RELEASE = "1";

function resolveWindowsCamoufoxInstall(): string {
  const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  const installDir = resolve(
    process.env.CAMOUFOX_INSTALL_DIR || join(localAppData, "Programs", "Camoufox"),
  );
  try {
    validateCamoufoxMetadata(join(installDir, "version.json"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid Camoufox installation at ${installDir}: ${reason}`, { cause: error });
  }

  const executablePath = resolve(
    process.env.CAMOUFOX_EXECUTABLE_PATH ?? join(installDir, "camoufox.exe"),
  );
  if (!statSync(executablePath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Camoufox executable not found at ${executablePath}`);
  }
  return executablePath;
}

function validateCamoufoxMetadata(metadataPath: string): void {
  const metadata = JSON.parse(readFileSync(metadataPath, "utf8")) as {
    release?: unknown;
    version?: unknown;
  } | null;
  const { release, version } = metadata ?? {};
  if (typeof version !== "string" || version.length === 0) {
    throw new Error(`Invalid version in ${metadataPath}`);
  }
  if (typeof release !== "string" || !/^(?:[a-z]+\.)?\d+(?:\.\d+)*$/.test(release)) {
    throw new Error(`Invalid release in ${metadataPath}`);
  }
  if (
    !isEarlierRelease(EXCLUSIVE_MIN_CAMOUFOX_RELEASE, release) ||
    !isEarlierRelease(release, EXCLUSIVE_MAX_CAMOUFOX_RELEASE)
  ) {
    throw new Error(
      `Unsupported Camoufox release ${release} (expected >${EXCLUSIVE_MIN_CAMOUFOX_RELEASE}, <${EXCLUSIVE_MAX_CAMOUFOX_RELEASE})`,
    );
  }
}

function isEarlierRelease(left: string, right: string): boolean {
  function releaseParts(release: string): number[] {
    return release.split(".").map((part) => {
      const numericPart = Number(part);
      if (!Number.isNaN(numericPart)) return numericPart;
      const channelRankBelowZero = part.charCodeAt(0) - "z".charCodeAt(0) - 1;
      return channelRankBelowZero;
    });
  }
  const leftParts = releaseParts(left);
  const rightParts = releaseParts(right);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index++) {
    const leftPart = leftParts[index] ?? 0;
    const rightPart = rightParts[index] ?? 0;
    if (leftPart !== rightPart) return leftPart < rightPart;
  }
  return false;
}

interface CamoufoxServerHandle {
  close(): Promise<void>;
}

interface PlaywrightCoreModule {
  firefox: { launchServer(options: Record<string, unknown>): Promise<CamoufoxServerHandle> };
}

function resolvePlaywrightCore(): PlaywrightCoreModule {
  const override = process.env.CAMOUFOX_PLAYWRIGHT_CORE;
  if (override) return nodeRequire(override) as PlaywrightCoreModule;
  return loadCliPlaywrightCore() as PlaywrightCoreModule;
}

// Spec: 接続先（CAMOUFOX_BASE_URL）の host・port・path で待ち受ける。
export async function runCamoufoxServer(): Promise<void> {
  const baseUrl = new URL(process.env.CAMOUFOX_BASE_URL ?? CAMOUFOX_DEFAULT_BASE_URL);

  // The spawner appends this server's stdout/stderr to the log file across
  // starts, so leave a timestamped line to tell the runs apart when debugging
  // hangs.
  console.log(`[camoufox-server] starting on ${baseUrl} at ${new Date().toISOString()}`);

  const headless = resolveHeadless();
  if (process.platform === "win32" && process.env.CAMOUFOX_HEADLESS === "0") {
    console.log("[camoufox-server] headed mode is not supported on Windows; using headless mode");
  }

  const executablePath = resolveCamoufoxExecutablePath();
  const { firefox } = resolvePlaywrightCore();

  if (!headless) {
    await ensureDisplay();
    if (process.platform !== "linux") await ensureX11vnc();
  }

  // Headed 起動では DISPLAY を Xvfb の :99 へ固定する。未指定のままでは
  // server が親シェルから継承した実画面の DISPLAY（例: WSLg の :0）へ
  // ブラウザのウィンドウが出てしまう。
  // Headed on Xvfb must go through X11: with WAYLAND_DISPLAY in the
  // environment (e.g. WSLg), Firefox picks the Wayland backend and shows the
  // window on the real screen regardless of DISPLAY. Keep Firefox's process
  // sandboxes enabled; guardrail exposes the procfs needed by nested
  // user namespaces.
  const env = {
    ...process.env,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 1000}`,
    ...(headless ? {} : { MOZ_ENABLE_WAYLAND: "0", DISPLAY: `:${DISPLAY_NUMBER}` }),
  };

  const server = await firefox.launchServer({
    executablePath,
    headless,
    env,
    host: baseUrl.hostname,
    port: Number(camoufoxServerPort(baseUrl)),
    wsPath: baseUrl.pathname === "/" ? "/camoufox" : baseUrl.pathname,
  });
  console.log(`[camoufox-server] listening on ${baseUrl}`);
  console.log(`[camoufox-server] executablePath: ${executablePath}`);

  process.on("SIGINT", () => void shutdownServer(server));
  process.on("SIGTERM", () => void shutdownServer(server));
  process.send?.("camoufox-ready");
}

function resolveCamoufoxExecutablePath(): string {
  if (process.platform === "win32") return resolveWindowsCamoufoxInstall();
  return resolve(
    process.env.CAMOUFOX_EXECUTABLE_PATH ?? join(homedir(), ".cache", "camoufox", "camoufox-bin"),
  );
}

async function shutdownServer(server: CamoufoxServerHandle): Promise<void> {
  await server.close();
  process.exit(0);
}

function findServerProcess(port: string): ServerProcess | undefined {
  const candidates =
    process.platform === "win32"
      ? findWindowsServerProcesses(selfRunArgv, SERVER_SUBCOMMAND, port)
      : findLinuxServerProcesses(port);
  if (candidates.length > 1)
    throw new Error("Multiple local Camoufox servers match the configured port");
  return candidates[0];
}

async function stopServerProcess(target: ServerProcess, port: string): Promise<void> {
  if (process.platform === "win32") {
    stopWindowsProcess(target.pid, target.identity, SERVER_STOP_TIMEOUT_MS);
    return;
  }
  await stopLinuxProcess(
    target.pid,
    () => linuxProcessIdentity(target.pid, port) === target.identity,
    "Camoufox server",
  );
}

// SIGTERM, wait up to SERVER_STOP_TIMEOUT_MS, SIGKILL, wait 2s. The pidfd pins
// the process, so the identity is re-checked once right after opening it.
async function stopLinuxProcess(
  pid: number,
  isSameProcess: () => boolean,
  name: string,
): Promise<void> {
  const handle = openLinuxProcess(pid, name);
  if (!handle) return;
  try {
    if (!isConfirmedLinuxProcess(isSameProcess)) {
      if (handle.hasExited()) return;
      throw new Error(`Cannot confirm the Linux ${name} process identity`);
    }

    handle.send("SIGTERM");
    const deadline = Date.now() + SERVER_STOP_TIMEOUT_MS;
    while (Date.now() < deadline && !handle.hasExited()) await delay(100);
    if (handle.hasExited()) return;

    handle.send("SIGKILL");
    const killDeadline = Date.now() + 2_000;
    while (Date.now() < killDeadline && !handle.hasExited()) await delay(50);
    if (!handle.hasExited()) throw new Error(`${name} did not stop`);
  } finally {
    handle.close();
  }
}

function isConfirmedLinuxProcess(isSameProcess: () => boolean): boolean {
  try {
    return isSameProcess();
  } catch (error) {
    if (isProcessGone(error)) return false;
    throw error;
  }
}

export function showCamoufoxDisplay(): Promise<void> {
  return showVnc(hasLocalHeadedCamoufox);
}

function hasLocalHeadedCamoufox(): boolean {
  const endpoint = new URL(camoufoxBaseUrl());
  const port = camoufoxServerPort(endpoint);
  const server = findServerProcess(port);
  if (!server) return false;
  const serverBaseUrl = linuxProcessEnv(server.pid, "CAMOUFOX_BASE_URL");
  if (new URL(serverBaseUrl ?? CAMOUFOX_DEFAULT_BASE_URL).href !== endpoint.href) return false;
  const children = findLinuxPids(["-P", String(server.pid)]);
  return (
    children.some(linuxBrowserUsesXvfb) &&
    linuxProcessIdentity(server.pid, port) === server.identity
  );
}

function linuxBrowserUsesXvfb(pid: number): boolean {
  try {
    const args = linuxProcessArgs(pid);
    if (!args.includes("-juggler-pipe") || args.includes("-headless")) return false;
    return linuxProcessEnv(pid, "DISPLAY") === `:${DISPLAY_NUMBER}`;
  } catch (error) {
    if (isProcessGone(error)) return false;
    throw error;
  }
}

function linuxProcessEnv(pid: number, key: string): string | undefined {
  const prefix = key + "=";
  return readFileSync(`/proc/${pid}/environ`, "utf8")
    .split("\0")
    .find((entry) => entry.startsWith(prefix))
    ?.slice(prefix.length);
}

function findLinuxServerProcesses(port: string): ServerProcess[] {
  if (process.platform !== "linux") {
    throw new Error("Camoufox process discovery is only supported on Linux and Windows");
  }
  const pattern = SERVER_SUBCOMMAND + " " + port + "$";
  return findLinuxPids(["-f", "--", pattern]).flatMap((pid) => {
    const identity = linuxProcessIdentity(pid, port);
    return identity === undefined ? [] : [{ pid, identity }];
  });
}

function findLinuxPids(args: string[]): number[] {
  const sweep = spawnSync("pgrep", ["-u", String(process.geteuid?.()), ...args], {
    encoding: "utf8",
    timeout: SERVER_STOP_TIMEOUT_MS,
  });
  if (sweep.status === 1) return [];
  if (sweep.status !== 0) {
    const reason = sweep.error?.message || sweep.stderr?.trim() || sweep.signal || sweep.status;
    throw new Error("Cannot find local Camoufox processes: pgrep: " + reason);
  }
  const pids = new Set(sweep.stdout.trim().split(/\s+/).map(Number));
  return [...pids].filter((pid) => Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
}

function linuxProcessStartTicks(proc: string): string | undefined {
  const stat = readFileSync(proc + "/stat", "utf8");
  const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
  const startTicks = fields[19];
  return fields[0] !== "Z" && startTicks && /^\d+$/.test(startTicks) ? startTicks : undefined;
}

function linuxProcessIdentity(pid: number, port: string): string | undefined {
  const proc = "/proc/" + pid;
  try {
    if (statSync(proc).uid !== process.geteuid?.()) return undefined;
    const identity = linuxProcessStartTicks(proc);
    if (!identity) return undefined;
    const args = linuxProcessArgs(pid);
    if (
      args.length !== selfRunArgv.length + 2 ||
      args.at(-2) !== SERVER_SUBCOMMAND ||
      args.at(-1) !== port
    ) {
      return undefined;
    }
    const expectedExecutable = realpathSync(process.execPath);
    const executable = readlinkSync(proc + "/exe");
    if (executable !== expectedExecutable && executable !== expectedExecutable + " (deleted)") {
      return undefined;
    }
    if (selfRunArgv.length === 2 && args[1] !== selfRunPath) return undefined;
    return linuxProcessStartTicks(proc) === identity ? identity : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return undefined;
    throw error;
  }
}
