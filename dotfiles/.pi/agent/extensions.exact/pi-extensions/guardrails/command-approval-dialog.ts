import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  stripTerminalSequences,
  truncateToWidth,
  wrapTextWithAnsi,
  type Component,
  type KeybindingsManager,
  type TUI,
  type TuiAltScreen,
  type TuiMainScreen,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

const MAX_RESERVED_CHAT_ROWS = 8;
const SIDE_PADDING_COLUMNS = 1;
const SCROLLBAR_COLUMNS = 2;
const RESIZE_MESSAGE = "Enlarge the terminal to review this command.";
const KEY_LABELS: Readonly<Record<string, string>> = {
  up: "↑",
  down: "↓",
  enter: "Enter",
  escape: "Esc",
  pageUp: "PgUp",
  pageDown: "PgDn",
};

type ApprovalUI = Pick<ExtensionUIContext, "custom"> &
  Partial<Pick<ExtensionUIContext, "getToolsExpanded" | "setToolsExpanded">>;

export function showCommandApproval(
  ui: ApprovalUI,
  question: string,
  details: string,
  options: string[],
): Promise<string | undefined> {
  const dialogOptions = {
    overlay: false,
    blocked: { kind: "permission" as const, message: question },
  };
  return ui.custom<string | undefined>(
    (tui, theme, keybindings, done) =>
      new CommandApprovalDialog(
        tui,
        theme,
        keybindings,
        { question, details, options },
        {
          done,
          toggleTools: () => ui.setToolsExpanded?.(!ui.getToolsExpanded?.()),
        },
      ),
    dialogOptions,
  );
}

type ApprovalPrompt = { question: string; details: string; options: readonly string[] };
type ApprovalTui = Pick<TUI, "mode" | "requestRender"> & {
  terminal: Pick<TUI["terminal"], "rows">;
} & Partial<
    Pick<TuiAltScreen, "getScreenLines" | "renderNow"> & Pick<TuiMainScreen, "captureRenderState">
  >;
type ApprovalActions = {
  done(option: string | undefined): void;
  toggleTools(): void;
};
type TerminalSize = { width: number; rows: number };

export class CommandApprovalDialog implements Component {
  private selectionIndex = 0;
  private scrollTop = 0;
  private maxScrollTop = 0;
  private bodyStartRow = 0;
  private bodyHeight = 0;
  private reviewLines: string[] = [];
  private renderedSize: TerminalSize | undefined;
  private clippedSize: TerminalSize | undefined;

  constructor(
    private readonly tui: ApprovalTui,
    private readonly theme: Pick<Theme, "fg" | "bold">,
    private readonly keybindings: Pick<KeybindingsManager, "getKeys" | "matches">,
    private readonly prompt: ApprovalPrompt,
    private readonly actions: ApprovalActions,
  ) {}

  get capturesViewportInput(): boolean {
    return this.maxScrollTop > 0;
  }

  handleInput(key: string): void {
    if (this.keybindings.matches(key, "tui.select.cancel")) {
      this.actions.done(undefined);
      return;
    }
    if (this.keybindings.matches(key, "app.tools.expand")) {
      this.clippedSize = undefined;
      this.actions.toggleTools();
      this.tui.requestRender();
      return;
    }
    if (this.bodyHeight === 0) return;

    if (this.keybindings.matches(key, "tui.select.confirm") || key === "\n") {
      if (this.isDialogVisible()) {
        this.actions.done(this.prompt.options[this.selectionIndex]);
      } else {
        this.clippedSize = this.renderedSize;
        this.tui.requestRender();
      }
    } else if (this.keybindings.matches(key, "tui.select.up") || key === "k") {
      this.moveSelection(-1);
    } else if (this.keybindings.matches(key, "tui.select.down") || key === "j") {
      this.moveSelection(1);
    } else if (this.keybindings.matches(key, "tui.select.pageUp")) {
      if (this.scrollBy(-this.bodyHeight)) this.tui.requestRender();
    } else if (this.keybindings.matches(key, "tui.select.pageDown")) {
      if (this.scrollBy(this.bodyHeight)) this.tui.requestRender();
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const isOverBody =
      event.y >= this.bodyStartRow && event.y < this.bodyStartRow + this.bodyHeight;
    if (event.type !== "wheel" || !isOverBody || this.maxScrollTop === 0) return undefined;
    return { handled: true, render: this.scrollBy(event.wheelDelta ?? 0) };
  }

  render(width: number): string[] {
    const rows = this.tui.terminal.rows;
    this.renderedSize = { width, rows };
    const cancel = this.keyHint("tui.select.cancel");
    if (this.clippedSize?.width === width && this.clippedSize.rows === rows) {
      return this.renderResizeMessage(width, cancel);
    }
    this.clippedSize = undefined;

    const contentWidth = Math.max(1, width - SIDE_PADDING_COLUMNS * 2);
    const reservedRows = Math.min(MAX_RESERVED_CHAT_ROWS, Math.floor(rows / 3));
    const dialogRows = rows - reservedRows;
    const border = this.theme.fg("border", "─".repeat(width));
    const question = this.theme.fg("accent", this.theme.bold(this.prompt.question));
    const header = [border, ...padRows(wrapTextWithAnsi(question, contentWidth))];
    const options = this.prompt.options.flatMap((option, index) => {
      const selected = index === this.selectionIndex;
      const label = selected ? `→ ${option}` : `  ${option}`;
      return wrapTextWithAnsi(this.theme.fg(selected ? "accent" : "text", label), contentWidth);
    });
    const navigate = `${this.keyHint("tui.select.up", "k")}/${this.keyHint("tui.select.down", "j")}`;
    const confirm = this.keyHint("tui.select.confirm");
    const hints = wrapTextWithAnsi(
      `${navigate} navigate · ${confirm} select · ${cancel} cancel`,
      contentWidth,
    );
    const details = this.theme.fg("accent", this.prompt.details);
    let body = wrapTextWithAnsi(details, contentWidth);
    const availableRows = dialogRows - header.length - options.length - hints.length - 1;
    const needsScroll = body.length > availableRows;
    let availableBodyRows = availableRows;
    if (needsScroll) {
      const scrollKeys = [this.keyHint("tui.select.pageUp"), this.keyHint("tui.select.pageDown")];
      if (this.tui.mode === "fullscreen") scrollKeys.unshift("Wheel");
      const scrollHintRows = wrapTextWithAnsi(`${scrollKeys.join(" / ")} scroll`, contentWidth);
      hints.push(...scrollHintRows);
      availableBodyRows -= scrollHintRows.length + 1;
      body = wrapTextWithAnsi(details, Math.max(1, contentWidth - SCROLLBAR_COLUMNS));
    }
    this.bodyStartRow = header.length;
    this.bodyHeight = Math.max(0, Math.min(body.length, availableBodyRows));
    this.maxScrollTop = this.bodyHeight === 0 ? 0 : body.length - this.bodyHeight;
    this.scrollBy(0);

    if (this.bodyHeight === 0) return this.renderResizeMessage(width, cancel);

    const bodyLines = body.slice(this.scrollTop, this.scrollTop + this.bodyHeight);
    this.reviewLines = [
      ...header,
      ...padRows(needsScroll ? this.addScrollbar(bodyLines, contentWidth) : bodyLines),
      ...(needsScroll ? [border] : []),
      ...padRows(options),
      ...padRows(hints.map((hint) => this.theme.fg("dim", hint))),
    ];
    return [...this.reviewLines, border];
  }

  invalidate(): void {}

  private renderResizeMessage(width: number, cancel: string): string[] {
    this.bodyHeight = 0;
    this.maxScrollTop = 0;
    this.reviewLines = [];
    return [truncateToWidth(`${RESIZE_MESSAGE} ${cancel} cancels.`, width)];
  }

  private isDialogVisible(): boolean {
    this.tui.renderNow?.();
    if (this.bodyHeight === 0) return false;
    const visibleLines = this.visibleTerminalLines();
    if (!visibleLines) return true;
    const screen = visibleLines.map(comparableLine);
    const dialog = this.reviewLines.map(comparableLine);
    return screen.some((_, firstRow) =>
      dialog.every((line, row) => screen[firstRow + row] === line),
    );
  }

  private visibleTerminalLines(): string[] | undefined {
    if (this.tui.mode === "fullscreen") return this.tui.getScreenLines?.();
    const state = this.tui.captureRenderState?.();
    return state?.previousLines.slice(
      state.previousViewportTop,
      state.previousViewportTop + this.tui.terminal.rows,
    );
  }

  private keyHint(binding: Parameters<KeybindingsManager["getKeys"]>[0], fallback = "–"): string {
    const key = this.keybindings.getKeys(binding)[0];
    return key === undefined ? fallback : (KEY_LABELS[key] ?? key);
  }

  private addScrollbar(bodyLines: string[], contentWidth: number): string[] {
    const bodyWidth = Math.max(1, contentWidth - SCROLLBAR_COLUMNS);
    const thumbRow = Math.round((this.scrollTop / this.maxScrollTop) * (bodyLines.length - 1));
    return bodyLines.map((line, index) => {
      const thumb = index === thumbRow;
      const marker = this.theme.fg(thumb ? "scrollbarThumb" : "scrollbarTrack", thumb ? "█" : "│");
      return `${truncateToWidth(line, bodyWidth, "", true)} ${marker}`;
    });
  }

  private scrollBy(rows: number): boolean {
    const nextScrollTop = Math.max(0, Math.min(this.maxScrollTop, this.scrollTop + rows));
    if (nextScrollTop === this.scrollTop) return false;
    this.scrollTop = nextScrollTop;
    return true;
  }

  private moveSelection(steps: number): void {
    this.selectionIndex = Math.max(
      0,
      Math.min(this.prompt.options.length - 1, this.selectionIndex + steps),
    );
    this.tui.requestRender();
  }
}

function comparableLine(line: string): string {
  return stripTerminalSequences(line).trimEnd();
}

function padRows(lines: string[]): string[] {
  return lines.map((line) => " ".repeat(SIDE_PADDING_COLUMNS) + line);
}
