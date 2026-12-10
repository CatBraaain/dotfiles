import { createLogUpdate } from "log-update";
import type { SessionState } from "./pane-state";

const WAIT_STATUS_REFRESH_MS = 5_000;

export type BusyPi = {
  id: string;
  state: Exclude<SessionState, "waiting-user"> | "blocked" | "startup" | "unpublished";
};

export type RestartReadiness = { busy: BusyPi[]; total: number };

export class RestartWaitStatus {
  private text = "";
  private render?: ReturnType<typeof createLogUpdate>;
  private refresh?: ReturnType<typeof setInterval>;

  constructor(private readonly operation: "restart" | "stop") {}

  report({ busy, total }: RestartReadiness): boolean {
    if (busy.length === 0) return false;
    const reasons = busy.map(({ id, state }) => `  ${id || "?"} (${state})`).join("\n");
    const text = `pi-mux: ${this.operation}: waiting for waiting-user: ${busy.length}/${total} busy:\n${reasons}`;
    if (process.stderr.isTTY) {
      const render = (this.render ??= createLogUpdate(process.stderr, { showCursor: true }));
      if (text !== this.text) render(text);
      if (!this.refresh) {
        this.refresh = setInterval(() => {
          render.clear();
          render(this.text);
        }, WAIT_STATUS_REFRESH_MS);
      }
    } else if (text !== this.text) {
      console.error(text);
    }
    this.text = text;
    return true;
  }

  pause(): void {
    clearInterval(this.refresh);
    this.refresh = undefined;
  }

  done(): void {
    this.pause();
    this.render?.persist(this.text);
    this.render?.done();
    this.render = undefined;
    this.text = "";
  }
}
