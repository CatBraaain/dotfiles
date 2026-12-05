import { describe, expect, it, vi } from "vitest";
import { createTicketDispatch } from "../../src/ticket-dispatch";
import { parseWebviewRequest } from "../../src/webview/protocol";

const statusArgs = ["dispatch", "status", "--json"];
const external = {
  running: true,
  max: 44,
  include: ["alpha", "not in store"],
  exclude: ["--beta"],
  statuses: ["locked", "open"],
  projects: [
    { name: "alpha", included: true },
    { name: "--beta", included: false },
  ],
};

function fixture(responses: (object | Error | undefined)[]) {
  const run = vi.fn(async (_args: readonly string[]) => {
    if (responses.length === 0) throw new Error("unexpected command");
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return { stdout: response === undefined ? "" : JSON.stringify(response) };
  });
  const report = vi.fn();
  const post = vi.fn();
  return { handle: createTicketDispatch(run, report), run, report, post };
}

describe("ticket dispatch host", () => {
  it("overlays a slider change on the current CLI settings", async () => {
    const f = fixture([external, undefined, { ...external, max: 3 }]);
    await f.handle({ type: "configureTicketDispatch", change: { max: 3 } }, f.post);
    expect(f.run.mock.calls.map(([args]) => args)).toEqual([
      statusArgs,
      [
        "dispatch",
        "start",
        "--max",
        "3",
        "--include",
        "alpha",
        "--include",
        "not in store",
        "--exclude=--beta",
        "--status",
        "locked",
        "--status",
        "open",
      ],
      statusArgs,
    ]);
    expect(f.post).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: "ready",
        settings: {
          max: 3,
          include: external.include,
          exclude: external.exclude,
          statuses: external.statuses,
        },
      }),
    );
  });

  it("serializes changes, keeping both the first and the last confirmed value", async () => {
    const updated = { ...external, max: 5 };
    const changed = { ...updated, include: [], exclude: [] };
    const f = fixture([external, undefined, updated, updated, undefined, changed]);
    await Promise.all([
      f.handle({ type: "configureTicketDispatch", change: { max: 5 } }, f.post),
      f.handle({ type: "configureTicketDispatch", change: { include: [], exclude: [] } }, f.post),
    ]);
    expect(f.run.mock.calls[4]?.[0]).toEqual([
      "dispatch",
      "start",
      "--max",
      "5",
      "--status",
      "locked",
      "--status",
      "open",
    ]);
    expect(f.post).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: "ready", running: true }),
    );
  });

  it("keeps an externally configured slider limit when only the folders change", async () => {
    const f = fixture([external, undefined, { ...external, include: ["alpha"], exclude: [] }]);
    await f.handle(
      { type: "configureTicketDispatch", change: { include: ["alpha"], exclude: [] } },
      f.post,
    );
    expect(f.run.mock.calls[1]?.[0]).toEqual([
      "dispatch",
      "start",
      "--max",
      "44",
      "--include",
      "alpha",
      "--status",
      "locked",
      "--status",
      "open",
    ]);
  });

  it("rechecks an outdated toggle and skips an unchanged filter", async () => {
    const f = fixture([external, external]);
    await f.handle({ type: "toggleTicketDispatch", running: true }, f.post);
    await f.handle(
      {
        type: "configureTicketDispatch",
        change: { include: [...external.include].reverse(), exclude: external.exclude },
      },
      f.post,
    );
    expect(f.run.mock.calls.map(([args]) => args)).toEqual([statusArgs, statusArgs]);
  });

  it("hides old controls while a new settings read is pending", async () => {
    let endRead!: (result: { stdout: string }) => void;
    const pendingRead = new Promise<{ stdout: string }>((resolve) => {
      endRead = resolve;
    });
    const run = vi
      .fn()
      .mockResolvedValueOnce({ stdout: JSON.stringify(external) })
      .mockImplementationOnce(() => pendingRead);
    const handle = createTicketDispatch(run, vi.fn());
    const post = vi.fn();
    await handle({ type: "refreshTicketDispatch" }, post);
    const refresh = handle({ type: "refreshTicketDispatch" }, post);
    expect(post).toHaveBeenLastCalledWith({ state: "loading" });
    endRead({ stdout: JSON.stringify({ ...external, max: 12 }) });
    await refresh;
    expect(post).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: "ready",
        settings: expect.objectContaining({ max: 12 }),
      }),
    );
  });

  it("does not start if the current settings cannot be read", async () => {
    const error = new Error("status unavailable");
    const f = fixture([error]);
    await f.handle({ type: "configureTicketDispatch", change: { max: 3 } }, f.post);
    expect(f.run.mock.calls.map(([args]) => args)).toEqual([statusArgs]);
    expect(f.report).toHaveBeenCalledWith(error, "read ticket dispatch status", true);
    expect(f.post).toHaveBeenLastCalledWith({ state: "unknown" });
  });

  it("rejects invalid path elements and webview slider values outside its range", () => {
    for (const change of [{ max: 0 }, { max: 30 }, { include: ["../alpha"], exclude: [] }]) {
      expect(parseWebviewRequest({ type: "configureTicketDispatch", change })).toBeUndefined();
    }
  });
});
