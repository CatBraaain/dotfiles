import { randomUUID } from "node:crypto";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import type { Socket } from "node:net";
import { isAbsolute } from "node:path";
import { isParentEnvironmentKey } from "./configuration";
import { muxPath } from "./mux-endpoint";
import { Inbox } from "./mux-inbox";
import {
  MuxError,
  sendFrame,
  type BridgeHello,
  type BridgeRequest,
  type Inventory,
  type ManagementRequest,
  type MuxSession,
  type MuxWorker,
  type PiLaunch,
  type PiMetadata,
  type ProcessSpec,
  type ServerIdentity,
  type Source,
  type Target,
  type WorkerLaunch,
} from "./mux-protocol";
import { INITIAL_SIZE, Terminals, type TerminalTask } from "./mux-terminal";
import { platform } from "./platform";
import {
  errorMessage,
  isRecord,
  SESSION_ID_PATTERN,
  STARTUP_TIMEOUT_MS,
  UUID,
  type Candidate,
} from "./session-model";

export type ServerHooks = {
  deferred?: Inventory["deferred"];
  snapshot?: (generation: string, runtime: MuxRuntime) => Promise<void>;
  repair?: (generation: string, session: MuxSession, runtime: MuxRuntime) => Promise<void>;
};
type Task = TerminalTask & { inbox: Inbox; replacing?: boolean; reloader?: Socket };
type Worker = { info: MuxWorker; proc: Bun.Subprocess };
const GRACE_MS = 2000;

export class MuxRuntime {
  readonly identity: ServerIdentity = { generation: randomUUID(), serverPid: process.pid };
  readonly terminals = new Terminals();
  private readonly tasks = new Map<string, Task>();
  private readonly workers = new Map<string, Worker>();
  private readonly waiting = new Map<Socket, Set<string>>();
  private restoring = new Map<string, Candidate>();
  private restored = false;
  private deferred: Inventory["deferred"];
  stopping = false;

  constructor(
    readonly socket: string,
    private readonly hooks: ServerHooks,
  ) {
    this.deferred = hooks.deferred;
  }

  async manage(peer: Socket, request: ManagementRequest) {
    switch (request.op) {
      case "inventory":
        return this.inventory();
      case "restore": {
        const { restoring, restored } = request;
        if (
          typeof restored !== "boolean" ||
          !Array.isArray(restoring) ||
          !restoring.every(isCandidate)
        )
          throw new Error("Invalid restore state");
        const candidates = new Map(restoring.map(({ id, cwd }) => [id, { id, cwd }]));
        if (candidates.size !== restoring.length) throw new Error("Duplicate restore targets");
        this.deferred = undefined;
        this.restoring = candidates;
        this.restored = restored;
        return null;
      }
      case "finishRestore": {
        if (
          !Array.isArray(request.ids) ||
          !request.ids.every(isId) ||
          (request.completed !== undefined && request.completed !== true)
        )
          throw new Error("Invalid restore completion");
        for (const id of request.ids) this.restoring.delete(id);
        if (request.completed) this.restored = true;
        return null;
      }
      case "start":
        return this.start(request.launch).session;
      case "promote": {
        const task = this.current(request.target);
        task.session.temporary = false;
        return null;
      }
      case "notify": {
        const { id, source, notification } = request;
        const task = this.current({ id, token: source.token });
        if (
          source.pid !== task.proc.pid ||
          source.serverPid !== this.identity.serverPid ||
          muxPath(source.socket) !== muxPath(this.socket)
        )
          throw new MuxError("Pi notification source changed", 2);
        await task.inbox.publish(notification);
        return null;
      }
      case "send":
        return await this.live(request.target).inbox.send(
          request.from,
          request.text,
          request.waitMs,
        );
      case "view":
        await this.live(request.target).inbox.view(request.receipt);
        return null;
      case "displayed":
        return this.terminals.displayed(request.clientPid);
      case "switch":
        this.terminals.switch(this.live(request.target), request.clientPid);
        return null;
      case "close": {
        if (request.ifTemporary !== undefined && typeof request.ifTemporary !== "boolean")
          throw new Error("Invalid close condition");
        const task = this.current(request.target);
        if (request.ifTemporary && (!task.session.temporary || this.terminals.isDisplayed(task)))
          return false;
        await this.stopPi(task);
        this.restoring.delete(task.session.id);
        return true;
      }
      case "worker":
        return this.startWorker(request.launch);
      case "stopWorker": {
        const { name, token, pid } = request.worker;
        const worker = this.workers.get(name);
        if (!worker) return false;
        if (worker.info.token !== token || worker.proc.pid !== pid)
          throw new Error("Dispatcher worker changed");
        await terminate(worker.proc);
        return true;
      }
      case "waiting": {
        if (!Array.isArray(request.targets)) throw new Error("Invalid reload targets");
        const tokens = request.targets.flatMap(({ id, token }) => {
          if (!isId(id) || typeof token !== "string" || !UUID.test(token))
            throw new Error("Invalid reload target");
          return this.tasks.get(id)?.session.token === token ? [token] : [];
        });
        this.waiting.set(peer, new Set(tokens));
        for (const task of this.tasks.values()) {
          if (task.reloader === peer && !tokens.includes(task.session.token))
            this.releaseReload(task);
        }
        return null;
      }
      case "replace":
        return await this.replace(peer, request);
      case "published": {
        const task = this.live(request.target);
        if (task.reloader !== peer || task.session.metadata?.startup !== "ready")
          throw new Error("Replacement is not ready");
        task.session.reloadedAt = Date.now();
        this.waiting.get(peer)?.delete(task.session.token);
        this.releaseReload(task);
        return task.session.reloadedAt;
      }
      case "shutdown":
        return await this.shutdown(request.targets, request.force);
      default:
        throw new Error("Unknown management request");
    }
  }

  current({ id, token }: Target): Task {
    const task = this.tasks.get(id);
    if (
      !task ||
      task.session.token !== token ||
      task.proc.exitCode !== null ||
      task.proc.signalCode !== null ||
      task.session.stopping
    )
      throw new MuxError(`Pi instance not found: ${id}`, 2);
    return task;
  }

  async bind(
    peer: Socket,
    request: Extract<BridgeRequest, { op: "bridge" }>,
  ): Promise<BridgeHello> {
    const task = this.current(request);
    if (task.proc.pid !== request.pid) throw new MuxError("Pi process does not match", 2);
    await task.inbox.bind(peer);
    this.current(request);
    const source: Source = {
      socket: this.socket,
      serverPid: process.pid,
      pid: task.proc.pid,
      token: task.session.token,
    };
    return { ...this.identity, source, acceptedMessageId: task.inbox.acceptedMessageId };
  }

  async bridge(peer: Socket, target: Target, request: Exclude<BridgeRequest, { op: "bridge" }>) {
    const task = this.current(target);
    if (task.bridge !== peer) throw new MuxError("Pi bridge is no longer current", 2);
    switch (request.op) {
      case "metadata":
        setMetadata(task.session, request);
        if (task.session.metadata?.startup === "ready") this.restoring.delete(task.session.id);
        this.terminals.paint(task);
        break;
      case "publish":
        await task.inbox.publish(request.notification);
        break;
      case "consume":
        task.inbox.consume(request.messageId, request.discarded);
        break;
      case "viewed":
        task.inbox.viewed(request.viewId, request.recorded);
        break;
      default:
        throw new Error("Unknown bridge request");
    }
    return null;
  }

  disconnected(peer: Socket): void {
    this.waiting.delete(peer);
    for (const task of this.tasks.values()) if (task.reloader === peer) this.releaseReload(task);
  }

  async shutdown(targets: Target[], force: boolean): Promise<boolean> {
    const tasks = [...this.tasks.values()];
    if (typeof force !== "boolean" || !Array.isArray(targets))
      throw new Error("Invalid shutdown request");
    if (this.stopping || tasks.some((task) => task.session.stopping))
      throw new Error("Shutdown target is already stopping");
    if (
      tasks.length !== targets.length ||
      !tasks.every(({ session }) =>
        targets.some(({ id, token }) => id === session.id && token === session.token),
      )
    )
      return false;
    if (!force && tasks.some(({ session }) => !canStop(session))) return false;
    this.stopping = true;
    try {
      const results = await Promise.allSettled([
        ...tasks.map((task) => this.stopPi(task)),
        ...[...this.workers.values()].map(({ proc }) => terminate(proc)),
      ]);
      for (const result of results) if (result.status === "rejected") throw result.reason;
      return true;
    } catch (error) {
      this.stopping = false;
      throw error;
    }
  }

  inventory(): Inventory {
    const sessions = [...this.tasks.values()].map((task) => {
      const { session, reloader } = task;
      const waiting = [...this.waiting.values()].some((tokens) => tokens.has(session.token));
      const result = { ...session };
      if (this.terminals.isDisplayed(task)) result.displayed = true;
      if (reloader) result.reloadStatus = "reloading";
      else if (waiting) result.reloadStatus = "waiting-reload";
      return result;
    });
    return {
      ...this.identity,
      sessions,
      restored: this.restored,
      deferred: this.deferred,
      restoring: [...this.restoring.values()],
      workers: [...this.workers.values()].map(({ info }) => info),
    };
  }

  private live(target: Target): Task {
    const task = this.current(target);
    if (!task.session.metadata)
      throw new MuxError(`Pi has not published metadata: ${target.id}`, 2);
    return task;
  }

  private start(launch: PiLaunch, previous?: Task): Task {
    validateLaunch(launch);
    const { id, cwd, ticket, mode, ownerId } = launch;
    if (this.tasks.has(id)) throw new Error(`Pi already running: ${id}`);
    if (ownerId && (this.tasks.has(ownerId) || this.restoring.has(ownerId)))
      throw new Error(`Ticket owner is present: ${ownerId}`);
    if (ticket && !previous) {
      this.requireUniqueName(ticket.name);
      for (const { session } of this.tasks.values()) {
        if (
          !ownerId &&
          session.ticket?.ticketId === ticket.ticketId &&
          session.ticket.project === ticket.project
        )
          throw new Error(`Ticket is already running: ${ticket.ticketId}`);
      }
    }
    const token = randomUUID();
    const env = piEnvironment(this.socket, launch, token);
    let task: Task;
    const size = previous?.size ?? INITIAL_SIZE;
    const proc = spawnProcess(launch, {
      cwd,
      env,
      terminal: { ...size, data: (_, chunk) => this.terminals.output(task, chunk) },
    });
    const session: MuxSession = {
      id,
      cwd,
      token,
      pid: proc.pid,
      ticket,
      instanceId: previous?.session.instanceId ?? randomUUID(),
      created: previous?.session.created ?? Math.floor(Date.now() / 1000),
      temporary: launch.temporary ?? false,
      warm: mode === "warm",
      launchRequest: mode === "create",
      stopping: false,
      state: null,
      title: null,
      publishPending: null,
      blocked: false,
    };
    if (launch.file) session.expectedFile = launch.file;
    const repair = this.hooks.repair;
    const inbox = new Inbox(
      session,
      repair ? (current) => repair(this.identity.generation, current, this) : undefined,
    );
    task = {
      proc,
      session,
      size,
      inbox,
      get bridge() {
        return inbox.bridge;
      },
    };
    this.tasks.set(id, task);
    void proc.exited.then(() => this.exited(task));
    if (session.temporary) this.restoring.delete(id);
    if (!previous) this.snapshot();
    return task;
  }

  private exited(task: Task): void {
    const { session } = task;
    session.stopping = true;
    task.inbox.close();
    task.proc.terminal?.close();
    if (task.replacing) return;
    this.remove(task);
    if (!this.stopping) {
      if (session.metadata?.startup === "ready") this.restoring.delete(session.id);
      else if (!session.temporary)
        this.restoring.set(session.id, { id: session.id, cwd: session.cwd });
      this.snapshot();
    }
  }

  private remove(task: Task) {
    if (this.tasks.get(task.session.id) === task) this.tasks.delete(task.session.id);
    this.terminals.detach(task);
  }

  private snapshot(): void {
    this.hooks.snapshot?.(this.identity.generation, this).catch((error: unknown) => {
      console.error(`pi-mux: snapshot: ${errorMessage(error)}`);
    });
  }

  private async stopPi(task: Task): Promise<void> {
    task.session.stopping = true;
    try {
      await terminate(task.proc, task.bridge);
    } catch (error) {
      if (task.proc.exitCode === null) task.session.stopping = false;
      throw error;
    }
  }

  private async replace(
    peer: Socket,
    { target, launch }: Extract<ManagementRequest, { op: "replace" }>,
  ): Promise<MuxSession | null> {
    const task = this.current(target);
    const { session } = task;
    const { id, cwd, temporary, ticket, metadata } = session;
    const next: PiLaunch = {
      id,
      cwd,
      temporary,
      ticket,
      mode: session.warm && !launch.file ? "warm" : undefined,
      command: launch.command,
      env: launch.env,
      file: launch.file,
    };
    validateLaunch(next);
    if (!metadata || !canStop(session) || metadata.reloadReadiness !== "drained" || task.reloader)
      return null;
    if (launch.file && launch.file !== metadata.file)
      throw new Error("Replacement file does not match pi");
    const previous = { id, cwd, temporary, file: metadata.file };
    task.reloader = peer;
    task.replacing = true;
    session.previous = previous;
    try {
      await this.stopPi(task);
      this.tasks.delete(id);
      const replacement = this.start(next, task);
      if (!peer.destroyed) {
        replacement.reloader = peer;
        replacement.session.previous = previous;
      }
      this.terminals.replace(task, replacement);
      return replacement.session;
    } catch (error) {
      this.releaseReload(task);
      task.replacing = false;
      if (task.proc.exitCode !== null || task.proc.signalCode !== null) {
        this.remove(task);
        if (!temporary) this.restoring.set(id, { id, cwd });
      }
      throw error;
    }
  }

  private releaseReload(task: Task): void {
    delete task.reloader;
    delete task.session.previous;
  }

  private requireUniqueName(name: string): void {
    if (
      this.workers.has(name) ||
      [...this.tasks.values()].some(({ session }) => session.ticket?.name === name)
    )
      throw new Error(`Session name in use: ${name}`);
  }

  private startWorker(launch: WorkerLaunch): MuxWorker {
    validateProcess(launch);
    const { name, token, project, settings, cwd } = launch;
    if (
      typeof project !== "string" ||
      /[\\/\0]/.test(project) ||
      project === "." ||
      project === ".." ||
      name !== `ticket_dispatch_${project ? Buffer.from(project).toString("hex") : "all"}` ||
      typeof token !== "string" ||
      !UUID.test(token) ||
      typeof settings !== "string" ||
      !settings ||
      /[\0\r\n]/.test(settings)
    )
      throw new Error("Invalid dispatcher identity");
    this.requireUniqueName(name);
    const env = {
      ...launch.env,
      PI_TMUX_SOCKET: this.socket,
      TICKET_DISPATCH_ROLE: "dispatcher",
      TICKET_DISPATCH_PROJECT: project,
      TICKET_DISPATCH_WORKER_TOKEN: token,
      TICKET_DISPATCH_SETTINGS: settings,
    };
    const proc = spawnProcess(launch, {
      cwd,
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const info = { name, token, settings, pid: proc.pid };
    this.workers.set(name, { info, proc });
    void proc.exited.then(() => {
      if (this.workers.get(name)?.proc === proc) this.workers.delete(name);
    });
    return info;
  }
}

function spawnProcess(
  launch: ProcessSpec,
  options: Bun.Spawn.SpawnOptions<"ignore", "ignore", "ignore">,
): Bun.Subprocess {
  try {
    return Bun.spawn(launch.command, { ...options, windowsHide: true });
  } catch (error) {
    const code = isRecord(error) && typeof error.code === "string" ? error.code : "spawn failed";
    throw new Error(`Cannot launch ${launch.command[0]}: ${code}`);
  }
}

function piEnvironment(socket: string, launch: PiLaunch, token: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(launch.env)) {
    if (!isParentEnvironmentKey(key)) env[key] = value;
  }
  const callerHasColorterm = Object.keys(env).some(
    (key) => (platform.windows ? key.toUpperCase() : key) === "COLORTERM",
  );
  if (!callerHasColorterm) env.COLORTERM = "truecolor";
  env.PI_TMUX_SOCKET = socket;
  env.PI_TMUX_SESSION_ID = launch.id;
  env.PI_TMUX_LAUNCH_TOKEN = token;
  if (launch.mode) env.PI_TMUX_STARTUP_MODE = launch.mode;
  if (launch.mode === "create" && !launch.ticket && launch.env.PI_AGENT_START_ORIGIN === "machine")
    env.PI_AGENT_START_ORIGIN = "machine";
  if (launch.groupId) env.PI_AGENT_GROUP_ID = launch.groupId;
  if (launch.ticket) {
    env.TICKET_DISPATCH_ROLE = "pi";
    env.TICKET_DISPATCH_ID = launch.ticket.ticketId;
    env.TICKET_DISPATCH_PROJECT = launch.ticket.project;
  }
  if (process.platform === "win32") env.PI_HARDWARE_CURSOR = "1";
  return env;
}

function isPath(path: unknown): path is string {
  return typeof path === "string" && isAbsolute(path) && !path.includes("\0");
}
function isId(id: unknown): id is string {
  return typeof id === "string" && SESSION_ID_PATTERN.test(id);
}
function isCandidate(candidate: unknown): candidate is Candidate {
  return isRecord(candidate) && isId(candidate.id) && isPath(candidate.cwd);
}
function validateProcess(launch: ProcessSpec & { cwd: string }): void {
  const { command, cwd, env } = launch;
  if (
    !Array.isArray(command) ||
    !isPath(command[0]) ||
    command.some((arg) => typeof arg !== "string" || arg.includes("\0")) ||
    !isPath(cwd) ||
    !statSync(cwd).isDirectory() ||
    !isRecord(env) ||
    Object.entries(env).some(
      ([name, value]) =>
        !name || /[\0=]/.test(name) || typeof value !== "string" || value.includes("\0"),
    )
  )
    throw new Error("Invalid launch command, directory or environment");
  if (!statSync(command[0]).isFile()) throw new Error("Launch executable is not a file");
  accessSync(command[0], constants.X_OK);
}
function validateLaunch(launch: PiLaunch): void {
  validateProcess(launch);
  const { ticket, mode, temporary, file, groupId, ownerId } = launch;
  if (
    !isCandidate(launch) ||
    (file !== undefined && !isPath(file)) ||
    (groupId !== undefined && !isId(groupId)) ||
    (ownerId !== undefined && (!ticket || !isId(ownerId))) ||
    (mode !== undefined && mode !== "warm" && mode !== "create") ||
    (temporary !== undefined && typeof temporary !== "boolean") ||
    (ticket !== undefined &&
      (!isRecord(ticket) ||
        typeof ticket.name !== "string" ||
        !ticket.name.startsWith("handle_") ||
        !isId(ticket.ticketId) ||
        typeof ticket.project !== "string" ||
        !ticket.project ||
        /[\\/\0]/.test(ticket.project)))
  )
    throw new Error("Invalid pi launch identity");
}
function setMetadata(session: MuxSession, metadata: PiMetadata): void {
  const { startup, cwd, file, reloadReadiness } = metadata;
  const previous = session.metadata;
  if (
    (startup !== "accepted" && startup !== "ready") ||
    !isPath(file) ||
    !isPath(cwd) ||
    (reloadReadiness !== undefined &&
      reloadReadiness !== "pending" &&
      reloadReadiness !== "drained") ||
    (cwd !== session.cwd && realpathSync(cwd) !== realpathSync(session.cwd)) ||
    (session.expectedFile &&
      file !== session.expectedFile &&
      realpathSync(file) !== realpathSync(session.expectedFile)) ||
    (previous && previous.file !== file)
  )
    throw new Error("Invalid pi startup metadata");
  session.metadata = {
    file,
    cwd,
    startup: previous?.startup === "ready" ? "ready" : startup,
    reloadReadiness:
      previous?.reloadReadiness === "drained"
        ? "drained"
        : (reloadReadiness ?? previous?.reloadReadiness),
  };
}

export function canStop(session: MuxSession): boolean {
  return (
    !session.stopping &&
    !session.blocked &&
    session.metadata?.startup === "ready" &&
    (!session.launchRequest || session.metadata.reloadReadiness === "drained") &&
    session.state === "waiting-user"
  );
}

async function terminate(proc: Bun.Subprocess, bridge?: Socket): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    await proc.exited;
    return;
  }
  if (bridge?.writable && !bridge.destroyed) sendFrame(bridge, { event: "quit" });
  else proc.kill("SIGTERM");
  const failed = Promise.withResolvers<never>();
  const force = setTimeout(() => {
    try {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    } catch (error) {
      failed.reject(error);
    }
  }, GRACE_MS);
  const deadline = setTimeout(
    () => failed.reject(new Error(`Timed out waiting for process ${proc.pid} to exit`)),
    STARTUP_TIMEOUT_MS,
  );
  try {
    await Promise.race([proc.exited, failed.promise]);
  } finally {
    clearTimeout(force);
    clearTimeout(deadline);
  }
}
