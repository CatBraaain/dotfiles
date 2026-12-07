import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { installTerminalLinks } from "./terminal-links.ts";

type Renderer = Pick<TUI, "mode" | "children"> & { openUrl?: ((url: string) => void) | null };

function fixture(initialRenderer: Renderer) {
  let renderer = initialRenderer;
  let widget: (Component & { dispose?(): void }) | undefined;
  const warnings: string[] = [];
  const tui = new Proxy({} as TUI, {
    get: (_target, key) => Reflect.get(renderer, key),
    set: (_target, key, value) => Reflect.set(renderer, key, value),
  });
  const ui: Parameters<typeof installTerminalLinks>[0] = {
    notify(message, type) {
      if (type === "warning") warnings.push(message);
    },
    setWidget(_key, content) {
      widget?.dispose?.();
      assert.ok(typeof content === "function" || content === undefined);
      widget = content?.(tui, {} as Theme);
    },
  };
  return {
    ui,
    warnings,
    render: () => widget?.render(80),
    switchRenderer(nextRenderer: Renderer) {
      renderer = nextRenderer;
    },
  };
}

function openUrl(_url: string): void {}

function fullscreen(): Renderer {
  return { mode: "fullscreen", children: [], openUrl };
}

describe("fullscreen terminal links", () => {
  it("clears the Pi opener without rendering a row", () => {
    const renderer = fullscreen();
    const { ui, render } = fixture(renderer);
    installTerminalLinks(ui);
    assert.equal(renderer.openUrl, null);
    assert.deepEqual(render(), []);
  });

  it("leaves regular mode alone and handles a replacement fullscreen renderer", () => {
    const regular: Renderer = { mode: "regular", children: [], openUrl };
    const { ui, render, switchRenderer } = fixture(regular);
    const dispose = installTerminalLinks(ui);
    assert.equal(regular.openUrl, openUrl);

    const replacement = fullscreen();
    switchRenderer(replacement);
    render();
    assert.equal(replacement.openUrl, null);
    dispose();
    assert.equal(replacement.openUrl, openUrl);
  });

  it("warns once if the fullscreen opener cannot be changed and keeps Pi's behavior", async () => {
    const renderer = Object.freeze(fullscreen());
    const { ui, render, warnings } = fixture(renderer);
    installTerminalLinks(ui);
    render();
    render();
    await Promise.resolve();

    assert.equal(renderer.openUrl, openUrl);
    assert.equal(warnings.length, 1);
  });

  it("does not add an opener to an incompatible replacement renderer", async () => {
    const replacements: Renderer[] = [
      { mode: "fullscreen", children: [] },
      { mode: "fullscreen", children: [], openUrl: null },
    ];
    for (const replacement of replacements) {
      const expected = { ...replacement };
      const { ui, render, switchRenderer, warnings } = fixture(fullscreen());
      const dispose = installTerminalLinks(ui);

      switchRenderer(replacement);
      render();
      await Promise.resolve();
      dispose();

      assert.equal(warnings.length, 1);
      assert.deepEqual(replacement, expected);
    }
  });
});
