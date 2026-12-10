import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

const WIDGET = "chat-renderer-terminal-links";
const OPENER = "openUrl";
const WARNING = "Could not delegate fullscreen links to the terminal. Pi will open links as usual.";

type LinkUI = Pick<ExtensionContext["ui"], "notify" | "setWidget">;

export function installTerminalLinks(ui: LinkUI, onTui?: (tui: TUI) => void): () => void {
  ui.setWidget(
    WIDGET,
    (tui) => {
      onTui?.(tui);
      return terminalLinkWidget(tui, ui);
    },
    { placement: "belowEditor" },
  );
  return () => ui.setWidget(WIDGET, undefined);
}

function terminalLinkWidget(tui: TUI, ui: LinkUI) {
  let suppression: { renderer: TUI["children"]; restore: () => void } | undefined;
  let warned = false;
  let disposed = false;

  function warnOnce(): void {
    if (warned) return;
    warned = true;
    queueMicrotask(() => {
      if (!disposed) ui.notify(WARNING, "warning");
    });
  }

  function suppressPiOpener(): void {
    if (tui.mode !== "fullscreen") {
      suppression = undefined;
      return;
    }
    try {
      const renderer = tui.children;
      const opener: unknown = Reflect.get(tui, OPENER);
      if (opener === null && suppression && suppression.renderer === renderer) return;
      suppression = undefined;
      if (
        !Array.isArray(renderer) ||
        typeof opener !== "function" ||
        !Reflect.set(tui, OPENER, null) ||
        Reflect.get(tui, OPENER) !== null
      ) {
        warnOnce();
        return;
      }
      suppression = {
        renderer,
        restore() {
          if (
            tui.mode === "fullscreen" &&
            tui.children === renderer &&
            Reflect.get(tui, OPENER) === null
          ) {
            Reflect.set(tui, OPENER, opener);
          }
        },
      };
    } catch {
      warnOnce();
    }
  }

  suppressPiOpener();
  return {
    invalidate() {},
    render(): string[] {
      suppressPiOpener();
      return [];
    },
    dispose() {
      disposed = true;
      suppression?.restore();
    },
  };
}
