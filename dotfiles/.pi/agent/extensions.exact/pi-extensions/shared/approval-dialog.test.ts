import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import type {
  ExtensionUIContext,
  KeybindingsManager,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  stripTerminalSequences,
  TuiMainScreen,
  type Component,
} from "@earendil-works/pi-tui";
import { MemoryTerminal } from "../chat-renderer/test-terminal.ts";
import { showApproval } from "./approval-dialog.ts";

type DialogOptions = Parameters<ExtensionUIContext["custom"]>[1];
type SelectCall = { title: string; options: string[]; signal?: AbortSignal };
type ConfirmCall = { title: string; message: string; signal?: AbortSignal };

function recordingUi({
  custom,
  select,
  confirm,
  answer = "Yes",
}: {
  custom?: boolean;
  select?: boolean;
  confirm?: boolean;
  answer?: string;
} = {}) {
  const tui = new TuiMainScreen(new MemoryTerminal());
  const calls = {
    custom: [] as { overlay?: boolean; blocked?: { kind: string; message?: string } }[],
    rendered: [] as string[],
    selects: [] as SelectCall[],
    confirms: [] as ConfirmCall[],
  };
  const ui = {
    ...(custom
      ? {
          async custom<T>(
            factory: Parameters<ExtensionUIContext["custom"]>[0],
            options: DialogOptions,
          ): Promise<T> {
            calls.custom.push({
              overlay: options?.overlay,
              blocked: (options as { blocked?: { kind: string; message?: string } }).blocked,
            });
            const component = factory(
              tui,
              { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme,
              getKeybindings() as unknown as KeybindingsManager,
              () => {},
            ) as Component;
            calls.rendered.push(component.render(100).map(stripTerminalSequences).join("\n"));
            return answer as T;
          },
        }
      : {}),
    ...(select
      ? {
          async select(title: string, options: string[], dialogOptions?: { signal?: AbortSignal }) {
            calls.selects.push({ title, options, signal: dialogOptions?.signal });
            return answer;
          },
        }
      : {}),
    ...(confirm
      ? {
          async confirm(title: string, message: string, dialogOptions?: { signal?: AbortSignal }) {
            calls.confirms.push({ title, message, signal: dialogOptions?.signal });
            return true;
          },
        }
      : {}),
  };
  return { ui, calls, tui };
}

const request = {
  question: "Allow it?",
  details: "the details",
  options: ["Yes", "No"],
  placement: "inline" as const,
};

describe("showApproval", () => {
  it("opens the full-screen overlay in the TUI when the placement is overlay", async () => {
    const { ui, calls } = recordingUi({ custom: true, select: true });
    assert.equal(
      await showApproval(
        { ui, mode: "tui" },
        { ...request, placement: "overlay", fields: [{ label: "Reason", text: "because" }] },
      ),
      "Yes",
    );
    assert.deepEqual(calls.custom, [{ overlay: true, blocked: undefined }]);
    assert.match(calls.rendered[0]!, /┌─ Reason /);
    assert.match(calls.rendered[0]!, /because/);
    assert.match(calls.rendered[0]!, /→ Yes/);
    assert.equal(calls.selects.length, 0);
  });

  it("opens the inline dialog in the TUI when the placement is inline", async () => {
    const { ui, calls } = recordingUi({ custom: true, select: true });
    assert.equal(await showApproval({ ui, mode: "tui" }, request), "Yes");
    assert.deepEqual(calls.custom, [
      { overlay: false, blocked: { kind: "permission", message: "Allow it?" } },
    ]);
    assert.match(calls.rendered[0]!, /Allow it\?/);
    assert.match(calls.rendered[0]!, /the details/);
    assert.match(calls.rendered[0]!, /→ Yes/);
    assert.equal(calls.selects.length, 0);
  });

  it("falls back to select outside the TUI and passes the question, details and signal", async () => {
    const controller = new AbortController();
    const { ui, calls } = recordingUi({ custom: true, select: true });
    assert.equal(
      await showApproval(
        { ui, mode: "rpc" },
        { ...request, placement: "overlay", signal: controller.signal },
      ),
      "Yes",
    );
    assert.equal(calls.custom.length, 0);
    assert.deepEqual(calls.selects, [
      { title: "Allow it?\nthe details", options: ["Yes", "No"], signal: controller.signal },
    ]);
  });

  it("passes only the question to select when the details are empty", async () => {
    const { ui, calls } = recordingUi({ select: true });
    await showApproval({ ui, mode: "rpc" }, { ...request, details: "" });
    assert.equal(calls.selects[0]!.title, "Allow it?");
  });

  it("maps a confirm to the first option and passes the signal", async () => {
    const controller = new AbortController();
    const { ui, calls } = recordingUi({ confirm: true });
    assert.equal(
      await showApproval({ ui, mode: "rpc" }, { ...request, signal: controller.signal }),
      "Yes",
    );
    assert.deepEqual(calls.confirms, [
      { title: "Allow it?", message: "the details", signal: controller.signal },
    ]);
  });

  it("returns undefined when confirm is declined", async () => {
    const ui = { confirm: async () => false };
    assert.equal(await showApproval({ ui, mode: "rpc" }, request), undefined);
  });

  it("rejects when neither select nor confirm is available", async () => {
    await assert.rejects(
      showApproval({ ui: {}, mode: "rpc" }, request),
      /selection or confirmation/,
    );
  });

  it("rejects before opening a dialog when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { ui, calls } = recordingUi({ custom: true, select: true });
    await assert.rejects(
      showApproval({ ui, mode: "tui" }, { ...request, signal: controller.signal }),
      { name: "AbortError" },
    );
    assert.equal(calls.custom.length, 0);
    assert.equal(calls.selects.length, 0);
  });
});
