import { ToolExecutionComponent, type Theme, type ThemeBg } from "@earendil-works/pi-coding-agent";
import {
  Container,
  Spacer,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TUI,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { spinnerTimers } from "../shared/spinner-timers.ts";
import { SPINNER_INTERVAL_MS } from "../titlebar/extension.ts";
import { installMessageRowFolding } from "./message-rows.ts";

export type ToolRowState = {
  toolName: string;
  toolCallId: string;
  args: Record<string, unknown>;
  cwd: string;
  expanded: boolean;
  outputPad: number;
  isPartial: boolean;
  rendererState: Record<string, any>;
  result?: {
    content: Array<{ type: string; text?: string }>;
    details?: any;
    isError: boolean;
    durationMs?: number;
    timestamp?: number;
  };
  ui: TUI;
};

type SummaryCache = {
  width: number;
  outputPad: number;
  args: ToolRowState["args"];
  result: ToolRowState["result"];
  isPartial: boolean;
  stampGeneration: number;
  lines: string[];
};

type ChildLinesLayout = {
  readonly width: number;
  readonly children: readonly Component[];
  readonly parts: readonly (readonly string[])[];
  readonly lines: string[];
};

type ContainerWithChildLines = { childLines?: ChildLinesLayout };

let stampGeneration = 0;
let registerSpinner: ((isPending: () => boolean) => void) | undefined;

export function requestSpinnerFrame(isPending: () => boolean): void {
  registerSpinner?.(isPending);
}

export function invalidateCollapsedToolRowStamps(): void {
  stampGeneration++;
}

export function isPermissionDenied(toolName: string, details: unknown): boolean {
  return (
    toolName === "ask_permission" &&
    typeof details === "object" &&
    details !== null &&
    "status" in details &&
    details.status === "denied"
  );
}

export function installToolRowFolding(
  compose: (row: ToolRowState, width: number) => string,
  theme: Pick<Theme, "bg" | "fg" | "getBgAnsi">,
): () => void {
  const prototype = ToolExecutionComponent.prototype;
  const originalRender = prototype.render;
  const originalUpdateResult = prototype.updateResult;
  const originalHandleMouse = prototype.handleMouse;
  const originalContainerRender = Container.prototype.render;
  const originalSpacerRender = Spacer.prototype.render;
  const headerRows = new WeakMap<ToolExecutionComponent, number>();
  const summaries = new WeakMap<ToolExecutionComponent, SummaryCache>();
  const positions = new WeakMap<Component, { parent: Container; index: number }>();
  const drawnSpinners = new Map<
    ToolRowState,
    { result: ToolRowState["result"]; isPending(): boolean }
  >();
  let renderingTool: ToolRowState | undefined;
  let spinnerTimer: ReturnType<typeof setInterval> | undefined;
  let active = true;

  function markSpinnerDrawn(isPending: () => boolean): void {
    if (!renderingTool) return;
    drawnSpinners.set(renderingTool, { result: renderingTool.result, isPending });
    spinnerTimer ??= spinnerTimers.set(redrawSpinner, SPINNER_INTERVAL_MS);
  }

  function redrawSpinner(): void {
    let ui: TUI | undefined;
    for (const [row, spinner] of drawnSpinners) {
      if (!row.expanded || row.result !== spinner.result || !spinner.isPending()) continue;
      ui = row.ui;
      break;
    }
    drawnSpinners.clear();
    if (ui) ui.requestRender();
    else stopSpinnerTimer();
  }

  function stopSpinnerTimer(): void {
    if (spinnerTimer === undefined) return;
    spinnerTimers.clear(spinnerTimer);
    spinnerTimer = undefined;
  }

  function renderContainer(this: Container, width: number): readonly string[] {
    const containsTools = this.children.some((child) => child instanceof ToolExecutionComponent);
    if (active) {
      this.children.forEach((child, index) => {
        if (
          containsTools ||
          (child instanceof Spacer && messageRows.hidesLeadingSpacer(this.children[index + 1]))
        ) {
          positions.set(child, { parent: this, index });
        } else positions.delete(child);
      });
    }
    const lines =
      active && containsTools
        ? renderWithSeparators(this, width)
        : originalContainerRender.call(this, width);
    const position = positions.get(this);
    const isEntry = position?.parent.children[position.index] === this;
    if (
      active &&
      isEntry &&
      !(this instanceof ToolExecutionComponent) &&
      lines.every(isUncoloredBlank)
    ) {
      return [];
    }
    return lines;
  }

  function renderWithSeparators(container: Container, width: number): string[] {
    originalContainerRender.call(container, width);
    const previous = childLinesOf(container);
    const parts: string[][] = [];
    const lines: string[] = [];
    for (const [index, child] of container.children.entries()) {
      const part = [...(previous.parts[index] ?? [])];
      if (child instanceof ToolExecutionComponent && !(child as unknown as ToolRowState).expanded) {
        const leading = needsSeparator(previous, index, -1);
        const trailing = needsSeparator(previous, index, 1);
        headerRows.set(child, leading ? 1 : 0);
        if (leading) part.unshift("");
        if (trailing) part.push("");
      }
      parts.push(part);
      for (const line of part) lines.push(line);
    }
    setChildLines(container, { width, children: previous.children, parts, lines });
    return lines;
  }

  function childLinesOf(container: Container): ChildLinesLayout {
    return (container as unknown as ContainerWithChildLines).childLines!;
  }

  function setChildLines(container: Container, layout: ChildLinesLayout): void {
    (container as unknown as ContainerWithChildLines).childLines = layout;
  }

  function isUncoloredBlank(line: string): boolean {
    if (stripTerminalSequences(line).trim() !== "") return false;
    for (const sequence of line.split("\x1b[").slice(1)) {
      const end = sequence.indexOf("m");
      if (end < 0) continue;
      const codes = sequence.slice(0, end);
      if (!/^[\d;:]*$/.test(codes)) continue;
      const parameters = codes.split(";");
      for (let index = 0; index < parameters.length; index++) {
        const code = Number(parameters[index]!.split(":")[0]);
        if ((code >= 40 && code <= 48) || (code >= 100 && code <= 107) || code === 7) return false;
        if (code === 38 && !parameters[index]!.includes(":")) {
          index += parameters[index + 1] === "2" ? 4 : 2;
        }
      }
    }
    return true;
  }

  function renderSpacer(this: Spacer, width: number): string[] {
    const position = positions.get(this);
    if (active && position) {
      const siblings = position.parent.children;
      if (
        siblings[position.index] === this &&
        messageRows.hidesLeadingSpacer(siblings[position.index + 1])
      )
        return [];
    }
    return originalSpacerRender.call(this, width);
  }

  function render(this: ToolExecutionComponent, width: number): readonly string[] {
    if (!active) return originalRender.call(this, width);
    const row = this as unknown as ToolRowState;
    drawnSpinners.delete(row);
    if (!row.expanded) return foldedLines(this, row, width);
    const previousTool = renderingTool;
    renderingTool = row;
    let lines: readonly string[];
    try {
      lines = originalRender.call(this, width);
    } finally {
      renderingTool = previousTool;
    }
    const headerRow = lines.findIndex((line) => stripTerminalSequences(line).trim() !== "");
    headerRows.set(this, headerRow < 0 ? 0 : headerRow);
    if (headerRow < 0) return renderSummary(row, width);
    return lines.at(-1) === "" ? lines : [...lines, ""];
  }

  function foldedLines(
    component: ToolExecutionComponent,
    row: ToolRowState,
    width: number,
  ): string[] {
    const cached = summaries.get(component);
    if (
      cached &&
      cached.width === width &&
      cached.outputPad === row.outputPad &&
      cached.args === row.args &&
      cached.result === row.result &&
      cached.isPartial === row.isPartial &&
      cached.stampGeneration === stampGeneration
    ) {
      return cached.lines;
    }
    const lines = renderSummary(row, width);
    summaries.set(component, {
      width,
      outputPad: row.outputPad,
      args: row.args,
      result: row.result,
      isPartial: row.isPartial,
      stampGeneration,
      lines,
    });
    return lines;
  }

  function needsSeparator(layout: ChildLinesLayout, index: number, direction: -1 | 1): boolean {
    for (
      let cursor = index + direction;
      cursor >= 0 && cursor < layout.children.length;
      cursor += direction
    ) {
      if (layout.children[cursor] instanceof ToolExecutionComponent) return false;
      const part = layout.parts[cursor]!;
      if (part.length === 0) continue;
      const boundary = direction === -1 ? part.at(-1)! : part[0]!;
      return !isUncoloredBlank(boundary);
    }
    return false;
  }

  function renderSummary(row: ToolRowState, width: number): string[] {
    const padding = Math.min(row.outputPad, Math.max(0, width - 1));
    const contentWidth = width - padding;
    let content: string;
    try {
      content = compose(row, contentWidth);
    } catch {
      content = truncateToWidth(`${row.toolName} — [render error]`, contentWidth);
    }
    const background: ThemeBg =
      !row.result || row.isPartial
        ? "toolPendingBg"
        : row.result.isError
          ? "toolErrorBg"
          : "toolSuccessBg";
    const line = `${" ".repeat(padding)}${content}`;
    const rightPadding = " ".repeat(Math.max(0, width - visibleWidth(line)));
    return [
      theme
        .bg(background, line + rightPadding)
        .replaceAll("\x1b[0m", `\x1b[0m${theme.getBgAnsi(background)}`),
    ];
  }

  function handleMouse(
    this: ToolExecutionComponent,
    event: TuiMouseEvent,
  ): ReturnType<ToolExecutionComponent["handleMouse"]> {
    if (!active) return originalHandleMouse.call(this, event);
    const row = this as unknown as ToolRowState;
    const headerRow = headerRows.get(this) ?? 0;
    if (event.type === "click" && event.button === "left" && event.y === headerRow) {
      this.setExpanded(!row.expanded);
      row.ui.requestRender();
      return {
        handled: true,
        target: {
          component: this,
          originX: event.screenX - event.x,
          originY: event.screenY - event.y,
          width: event.width,
          height: event.height,
        },
      };
    }
    return row.expanded ? originalHandleMouse.call(this, event) : undefined;
  }

  function updateResult(
    this: ToolExecutionComponent,
    result: Parameters<ToolExecutionComponent["updateResult"]>[0],
    isPartial = false,
  ): void {
    const row = this as unknown as ToolRowState;
    const displayResult =
      active && !isPartial && !result.isError && isPermissionDenied(row.toolName, result.details)
        ? { ...result, isError: true }
        : result;
    originalUpdateResult.call(this, displayResult, isPartial);
  }

  Container.prototype.render = renderContainer;
  const messageRows = installMessageRowFolding(theme);
  Spacer.prototype.render = renderSpacer;
  prototype.render = render;
  prototype.updateResult = updateResult;
  prototype.handleMouse = handleMouse;
  registerSpinner = markSpinnerDrawn;
  return function dispose() {
    active = false;
    if (registerSpinner === markSpinnerDrawn) registerSpinner = undefined;
    stopSpinnerTimer();
    drawnSpinners.clear();
    messageRows.dispose();
    if (Spacer.prototype.render === renderSpacer) Spacer.prototype.render = originalSpacerRender;
    if (Container.prototype.render === renderContainer)
      Container.prototype.render = originalContainerRender;
    if (prototype.render === render) prototype.render = originalRender;
    if (prototype.updateResult === updateResult) prototype.updateResult = originalUpdateResult;
    if (prototype.handleMouse === handleMouse) prototype.handleMouse = originalHandleMouse;
  };
}
