import {
  isProjectList,
  isProjectName,
  type TicketDispatchRequest,
  type TicketDispatchSettings,
  type TicketDispatchViewState,
} from "./webview/protocol";

const DEFAULT_SETTINGS: TicketDispatchSettings = {
  max: 5,
  include: [],
  exclude: [],
  statuses: ["open"],
};

type ReadyState = Extract<TicketDispatchViewState, { state: "ready" }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isDispatchStatus(value: unknown): value is "open" | "locked" {
  return value === "open" || value === "locked";
}

function parseStatus(text: string, lastSettings: TicketDispatchSettings): ReadyState {
  const value: unknown = JSON.parse(text);
  const invalid = () => new Error("Unrecognized ticket dispatch status response");
  if (!isRecord(value) || typeof value.running !== "boolean" || !Array.isArray(value.projects))
    throw invalid();
  const running = value.running;
  const projects = value.projects.map((project: unknown) => {
    if (!isRecord(project) || !isProjectName(project.name)) throw invalid();
    const { name, included } = project;
    if (included !== null && typeof included !== "boolean") throw invalid();
    if (running === (included === null)) throw invalid();
    return { name, included };
  });
  if (!running) return { state: "ready", running, settings: lastSettings, projects };
  const { max, include, exclude, statuses } = value;
  if (
    typeof max !== "number" ||
    !Number.isInteger(max) ||
    max < 1 ||
    !isProjectList(include) ||
    !isProjectList(exclude) ||
    !Array.isArray(statuses) ||
    statuses.length === 0 ||
    !statuses.every(isDispatchStatus)
  )
    throw invalid();
  return { state: "ready", running, settings: { max, include, exclude, statuses }, projects };
}

function filterArgs(flag: "--include" | "--exclude", names: string[]): string[] {
  return names.flatMap((name) => (name.startsWith("--") ? [`${flag}=${name}`] : [flag, name]));
}

function startArgs({ max, statuses, include, exclude }: TicketDispatchSettings): string[] {
  return [
    "dispatch",
    "start",
    "--max",
    String(max),
    ...filterArgs("--include", include),
    ...filterArgs("--exclude", exclude),
    ...statuses.flatMap((status) => ["--status", status]),
  ];
}

function sameNames(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((name) => right.includes(name));
}

export function createTicketDispatch(
  runTicket: (args: readonly string[]) => Promise<{ stdout: string }>,
  reportFailure: (error: unknown, operation: string, notify: boolean) => void,
) {
  let lastSettings = DEFAULT_SETTINGS;
  let state: TicketDispatchViewState = { state: "loading" };
  let queue = Promise.resolve();
  let pending = 0;
  let pendingRefreshes = 0;

  function visibleState(): TicketDispatchViewState {
    if (pendingRefreshes > 0) return { state: "loading" };
    return state.state === "ready" && pending > 0 ? { ...state, busy: true } : state;
  }

  async function readStatus(): Promise<ReadyState> {
    const { stdout } = await runTicket(["dispatch", "status", "--json"]);
    const result = parseStatus(stdout, lastSettings);
    if (result.running) lastSettings = result.settings;
    return result;
  }

  async function apply(request: TicketDispatchRequest): Promise<void> {
    const current = await readStatus();
    state = current;
    if (request.type === "refreshTicketDispatch") return;
    const settings = current.settings;
    let nextSettings: TicketDispatchSettings | undefined;
    let args: string[];
    if (request.type === "toggleTicketDispatch") {
      if (current.running === request.running) return;
      if (request.running) nextSettings = settings;
      args = nextSettings ? startArgs(nextSettings) : ["dispatch", "stop"];
    } else {
      const { change } = request;
      if (
        "max" in change
          ? change.max === settings.max
          : sameNames(change.include, settings.include) &&
            sameNames(change.exclude, settings.exclude)
      )
        return;
      nextSettings = { ...settings, ...change };
      args = startArgs(nextSettings);
    }

    try {
      await runTicket(args);
      if (nextSettings) lastSettings = nextSettings;
    } catch (error) {
      reportFailure(error, `${args[1]} ticket dispatch`, true);
    }
    state = await readStatus();
  }

  return function handleTicketDispatch(
    request: TicketDispatchRequest | { type: "pollTicketDispatch"; signal: AbortSignal },
    post: (state: TicketDispatchViewState) => void,
    notify = true,
  ): Promise<void> {
    if (request.type === "pollTicketDispatch") {
      if (pending > 0) return queue;
      queue = queue.then(async () => {
        if (pending > 0 || request.signal.aborted) return;
        let result: TicketDispatchViewState;
        try {
          result = await readStatus();
        } catch (error) {
          result = { state: "unknown" };
          reportFailure(error, "read ticket dispatch status", false);
        }
        if (pending > 0 || request.signal.aborted) return;
        state = result;
        post(state);
      });
      return queue;
    }
    if (request.type === "toggleTicketDispatch" && pending > 0) return queue;
    pending++;
    const refresh = request.type === "refreshTicketDispatch";
    if (refresh) pendingRefreshes++;
    post(visibleState());
    queue = queue.then(async () => {
      try {
        await apply(request);
      } catch (error) {
        state = { state: "unknown" };
        reportFailure(error, "read ticket dispatch status", notify);
      } finally {
        pending--;
        if (refresh) pendingRefreshes--;
        post(refresh && request.requestId ? state : visibleState());
      }
    });
    return queue;
  };
}
