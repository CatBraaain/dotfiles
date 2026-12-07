import { expect, it, vi } from "vitest";
import { SessionScmSelection } from "../../src/session-scm";
import type { ExecFile } from "../../src/git-worktrees";

vi.mock("node:path", async (importOriginal) => {
  const { win32 } = await importOriginal<typeof import("node:path")>();
  return win32;
});

it("selects the owned worktree when Git and Windows metadata use different separators", async () => {
  const main = "C:/repo";
  const linked = "C:/worktree";
  const owned = "C:\\worktree";
  const common = "C:/repo/.git\n";
  const selectRepositories = vi.fn<(paths: string[]) => Promise<unknown>>(async () => "applied");
  const execFile: ExecFile = async (_command, args) => {
    if (args[0] === "worktree") {
      return { stdout: `worktree ${main}\0HEAD 123\0\0worktree ${linked}\0HEAD 123\0\0` };
    }
    if (args.includes("--show-toplevel")) return { stdout: `${main}\n` };
    return { stdout: args.includes("--show-prefix") ? `${common}\n` : common };
  };
  const selection = new SessionScmSelection({
    sessionWorktrees: async () => [owned],
    isSessionUnsaved: async () => false,
    execFile,
    detectedRoots: () => [main, owned],
    selectRepositories,
    log: vi.fn(),
  });

  selection.track({ sessionId: "s1", cwd: main });
  await selection.refresh();

  expect(selectRepositories.mock.calls).toEqual([[[main, owned]]]);
});
