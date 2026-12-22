import {
  AssistantMessageComponent,
  ToolExecutionComponent,
  type Theme,
  type ThemeBg,
} from "@earendil-works/pi-coding-agent";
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
import { stampSuffix, stampTime } from "./stamp-time.ts";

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

type ExpandedRowOutput = {
  lines: readonly string[];
  headerRow: number;
  output: readonly string[];
};

type ChildLinesEntry = { readonly kind: "lines"; readonly lines: readonly string[] };

type ChildLinesLayout = {
  readonly width: number;
  readonly children: readonly Component[];
  readonly parts?: readonly (readonly string[])[];
  readonly entries: readonly ChildLinesEntry[];
  readonly lines: string[];
};

type ContainerWithChildLines = { childLines?: ChildLinesLayout };

type ToolComponentState = ToolRowState & { executionStarted: boolean };
type IndexedTool = { component: ToolExecutionComponent; index: number };

type ToolRowPlacement = {
  groupHeadingRow?: number;
  groupKey?: ToolExecutionComponent;
  toolOffset: number;
  toolHeight: number;
  lines: readonly string[];
};

const EMPTY_LINES: readonly string[] = [];
const RUNNING_LABEL_DELAY_MS = 1000;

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
  {
    transcript,
    getTuiMode = () => undefined,
    latestEventMs,
    executionStartedMs,
  }: {
    transcript?: Container;
    getTuiMode?: () => TUI["mode"] | undefined;
    latestEventMs?: (row: ToolRowState) => number | undefined;
    executionStartedMs?: (row: ToolRowState) => number | undefined;
  } = {},
): () => void {
  const prototype = ToolExecutionComponent.prototype;
  const originalRender = prototype.render;
  const originalUpdateResult = prototype.updateResult;
  const originalHandleMouse = prototype.handleMouse;
  const originalContainerRender = Container.prototype.render;
  const originalContainerHandleMouse = Container.prototype.handleMouse;
  const originalSpacerRender = Spacer.prototype.render;
  let transcriptLayout: ChildLinesLayout | undefined;
  const headerRows = new WeakMap<ToolExecutionComponent, number>();
  const rowPlacements = new WeakMap<ToolExecutionComponent, ToolRowPlacement>();
  const openGroups = new WeakSet<ToolExecutionComponent>();
  const summaries = new WeakMap<ToolExecutionComponent, SummaryCache>();
  const expandedRows = new WeakMap<ToolExecutionComponent, ExpandedRowOutput>();
  const positions = new WeakMap<Component, { parent: Container; index: number }>();
  const pendingRedraws = new Map<ToolRowState, { isPending(): boolean }>();
  let renderingTool: ToolRowState | undefined;
  let spinnerTimer: ReturnType<typeof setInterval> | undefined;
  let active = true;

  function requestRedrawWhilePending(row: ToolRowState, isPending: () => boolean): void {
    pendingRedraws.set(row, { isPending });
    spinnerTimer ??= spinnerTimers.set(redrawPendingRows, SPINNER_INTERVAL_MS);
  }

  function markSpinnerDrawn(isPending: () => boolean): void {
    const row = renderingTool;
    if (!row) return;
    const result = row.result;
    requestRedrawWhilePending(row, () => row.expanded && row.result === result && isPending());
  }

  function redrawPendingRows(): void {
    let ui: TUI | undefined;
    for (const [row, pending] of pendingRedraws) {
      if (!pending.isPending()) continue;
      ui = row.ui;
      break;
    }
    pendingRedraws.clear();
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
        ? renderToolEntries(this, width)
        : originalContainerRender.call(this, width);
    if (active && this === transcript) {
      transcriptLayout =
        getTuiMode() === "fullscreen" ? childLinesHost(this).childLines : undefined;
    }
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

  function handleContainerMouse(this: Container, event: TuiMouseEvent) {
    if (active && this === transcript && getTuiMode() === "fullscreen") {
      const layout = childLinesHost(this).childLines;
      const isCurrentLayout =
        layout &&
        layout === transcriptLayout &&
        layout.width === event.width &&
        layout.children.length === this.children.length &&
        layout.parts?.length === this.children.length &&
        this.children.every((child, index) => child === layout.children[index]);
      if (!isCurrentLayout) return undefined;
    }
    return originalContainerHandleMouse.call(this, event);
  }

  function renderToolEntries(container: Container, width: number): string[] {
    const canGroup = container === transcript && getTuiMode() === "fullscreen";
    const { children } = container;
    const parts = children.map((child) =>
      child instanceof ToolExecutionComponent ? EMPTY_LINES : child.render(width),
    );
    let run: IndexedTool[] = [];
    let precedingLine: string | undefined;
    let stepSizes: number[] = [];
    let currentStepSize = 0;

    function finishRun(followingLine: string | undefined): void {
      if (run.length === 0) return;
      const stepSizesInRun = [...stepSizes, currentStepSize];
      const stepCount = stepSizesInRun.findLastIndex((size) => size > 0) + 1;
      renderRun(run, parts, width, {
        group: canGroup,
        leading: needsSeparator(precedingLine),
        trailing: needsSeparator(followingLine),
        steps: stepCount,
        stepSizes: stepSizesInRun,
      });
      run = [];
      stepSizes = [];
      currentStepSize = 0;
    }

    for (const [index, child] of children.entries()) {
      if (child instanceof ToolExecutionComponent) {
        run.push({ component: child, index });
        currentStepSize++;
        continue;
      }
      const part = parts[index]!;
      if (part.length === 0) {
        if (run.length > 0 && child instanceof AssistantMessageComponent) {
          stepSizes.push(currentStepSize);
          currentStepSize = 0;
        }
        continue;
      }
      finishRun(part[0]);
      precedingLine = part.at(-1);
    }
    finishRun(undefined);
    return updateChildLines(container, width, parts);
  }

  function renderRun(
    run: IndexedTool[],
    parts: (readonly string[])[],
    width: number,
    {
      group,
      leading,
      trailing,
      steps,
      stepSizes,
    }: {
      group: boolean;
      leading: boolean;
      trailing: boolean;
      steps: number;
      stepSizes: number[];
    },
  ): void {
    const first = run[0]!;
    const isGroupOpen = group && openGroups.has(first.component);
    const groupLines = group ? renderGroupLines(run, width, isGroupOpen, steps) : EMPTY_LINES;
    const leadingLines = leading ? [""] : [];

    if (group && !isGroupOpen) {
      parts[first.index] = leadingLines.concat(groupLines, trailing ? [""] : []);
      rowPlacements.set(first.component, {
        groupHeadingRow: leadingLines.length,
        toolOffset: 0,
        toolHeight: 0,
        lines: EMPTY_LINES,
      });
      return;
    }

    const last = run.at(-1)!;
    const stepMarkers =
      group && stepSizes.some((size) => size > 1) ? stepMarkersFor(stepSizes) : undefined;
    for (const [toolIndex, tool] of run.entries()) {
      const row = toolRowState(tool.component);
      let lines = tool.component.render(width);
      if (stepMarkers) {
        const marker = stepMarkers[toolIndex]!;
        if (row.expanded) {
          const headerRow = headerRows.get(tool.component) ?? 0;
          if (headerRow < lines.length)
            lines = lines.map((line, index) =>
              index === headerRow ? addStepMarker(line, marker, width) : line,
            );
        } else {
          lines = renderSummary(row, width, marker);
        }
      }
      const prefix =
        tool === first && (group || !row.expanded) ? leadingLines.concat(groupLines) : EMPTY_LINES;
      const suffix = tool === last && trailing && !row.expanded ? [""] : EMPTY_LINES;
      parts[tool.index] = prefix.length || suffix.length ? prefix.concat(lines, suffix) : lines;
      rowPlacements.set(tool.component, {
        groupHeadingRow: group && tool === first ? leadingLines.length : undefined,
        groupKey: group ? first.component : undefined,
        toolOffset: prefix.length,
        toolHeight: lines.length,
        lines,
      });
    }
  }

  function renderGroupLines(
    run: IndexedTool[],
    width: number,
    isOpen: boolean,
    steps: number,
  ): readonly string[] {
    const running: ToolComponentState[] = [];
    let finishedCount = 0;
    for (const { component } of run) {
      const row = toolRowState(component);
      if (isFinished(row)) finishedCount++;
      else if (isRunning(row)) running.push(row);
    }
    const shownRunning = running.filter(isRunningLabelDue);
    for (const row of running) {
      if (!shownRunning.includes(row)) requestRedrawWhilePending(row, () => isRunning(row));
    }
    const count = run.length === 1 ? "1 tool" : `${run.length} tools`;
    const firstRunning = shownRunning[0];
    const stepsLabel = steps === 1 ? "1 step" : `${steps} steps`;
    const status = firstRunning
      ? ` · ${shownRunning.length} running`
      : finishedCount === run.length
        ? " · Done"
        : "";
    const heading = ` ${stepsLabel}${theme.fg("muted", ` · ${count}${status}`)}`;
    const padding = rowPadding(toolRowState(run[0]!.component), width);
    const marker = width === 0 ? "" : isOpen ? "▾" : "▸";
    const labelWidth = width - padding - visibleWidth(marker);
    const stamp = stampTime(latestEventMsOfRun(run));

    function runningLabel(row: ToolRowState): string {
      const name = row.toolName.replace(/[\r\n\t\u2028\u2029]/g, " ");
      return `${theme.fg("toolTitle", name)}  ${theme.fg("warning", "Running")}`;
    }

    function paintHeadingLine(label: string): string {
      return paintLine(
        marker + truncateToWidth(stampSuffix(label, stamp, labelWidth), labelWidth),
        width,
        padding,
        "toolPendingBg",
      );
    }

    if (!isOpen && firstRunning) {
      const firstRunningLabel = theme.fg("muted", "  ·  ") + runningLabel(firstRunning);
      return [paintHeadingLine(`${heading}${firstRunningLabel}`)];
    }

    return [paintHeadingLine(heading)];
  }

  function isFinished(row: ToolRowState): boolean {
    return Boolean(row.result) && !row.isPartial;
  }

  function isRunning(row: ToolComponentState): boolean {
    return !isFinished(row) && (row.executionStarted || row.result !== undefined);
  }

  function isRunningLabelDue(row: ToolRowState): boolean {
    const startedAtMs = executionStartedMs?.(row);
    return startedAtMs === undefined || spinnerTimers.now() - startedAtMs >= RUNNING_LABEL_DELAY_MS;
  }

  function latestEventMsOfRun(run: IndexedTool[]): number | undefined {
    let latestMs: number | undefined;
    for (const { component } of run) {
      const eventMs = latestEventMs?.(toolRowState(component));
      if (eventMs !== undefined && (latestMs === undefined || eventMs > latestMs))
        latestMs = eventMs;
    }
    return latestMs;
  }

  function updateChildLines(
    container: Container,
    width: number,
    parts: readonly (readonly string[])[],
  ): string[] {
    const host = childLinesHost(container);
    const { children } = container;
    const kept = keptLayout(host.childLines, width, children, parts);
    if (kept) {
      host.childLines = kept;
      return kept.lines;
    }
    const lines: string[] = [];
    for (const part of parts) {
      for (const line of part) lines.push(line);
    }
    host.childLines = {
      width,
      children: [...children],
      parts,
      entries: toChildLinesEntries(parts),
      lines,
    };
    return lines;
  }

  function keptLayout(
    previous: ChildLinesLayout | undefined,
    width: number,
    children: readonly Component[],
    parts: readonly (readonly string[])[],
  ): ChildLinesLayout | undefined {
    if (
      !previous?.parts ||
      previous.width !== width ||
      previous.children.length !== children.length
    )
      return undefined;
    const previousParts = previous.parts;
    let keptParts: (readonly string[])[] | undefined;
    for (const [index, child] of children.entries()) {
      if (child !== previous.children[index]) return undefined;
      const part = parts[index]!;
      const previousPart = previousParts[index]!;
      if (part === previousPart) continue;
      if (!hasSameLines(part, previousPart)) return undefined;
      keptParts ??= [...previousParts];
      keptParts[index] = part;
    }
    return keptParts
      ? { ...previous, parts: keptParts, entries: toChildLinesEntries(keptParts) }
      : previous;
  }

  function hasSameLines(lines: readonly string[], other: readonly string[]): boolean {
    return lines.length === other.length && lines.every((line, index) => line === other[index]);
  }

  function toChildLinesEntries(parts: readonly (readonly string[])[]): readonly ChildLinesEntry[] {
    return parts.map((lines) => ({ kind: "lines", lines }));
  }

  function childLinesHost(container: Container): ContainerWithChildLines {
    return container as unknown as ContainerWithChildLines;
  }

  function needsSeparator(line: string | undefined): boolean {
    return line !== undefined && !isUncoloredBlank(line);
  }

  function toolRowState(component: ToolExecutionComponent): ToolComponentState {
    return component as unknown as ToolComponentState;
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

  function renderSpacer(this: Spacer, width: number): readonly string[] {
    const position = positions.get(this);
    if (active && position) {
      const siblings = position.parent.children;
      if (
        siblings[position.index] === this &&
        messageRows.hidesLeadingSpacer(siblings[position.index + 1])
      )
        return EMPTY_LINES;
    }
    return originalSpacerRender.call(this, width);
  }

  function render(this: ToolExecutionComponent, width: number): readonly string[] {
    if (!active) return originalRender.call(this, width);
    const row = toolRowState(this);
    rowPlacements.delete(this);
    if (!row.expanded) {
      headerRows.set(this, 0);
      return foldedLines(this, row, width);
    }
    const previousTool = renderingTool;
    renderingTool = row;
    let lines: readonly string[];
    try {
      lines = originalRender.call(this, width);
    } finally {
      renderingTool = previousTool;
    }
    const cached = expandedRows.get(this);
    if (cached?.lines === lines) {
      headerRows.set(this, cached.headerRow);
      return cached.output;
    }
    const headerRow = lines.findIndex((line) => stripTerminalSequences(line).trim() !== "");
    if (headerRow < 0) {
      headerRows.set(this, 0);
      return renderSummary(row, width);
    }
    headerRows.set(this, headerRow);
    const output = lines.at(-1) === "" ? lines : [...lines, ""];
    expandedRows.set(this, { lines, headerRow, output });
    return output;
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

  function rowPadding(row: ToolRowState, width: number): number {
    return Math.min(row.outputPad, Math.max(0, width - 1));
  }

  function renderSummary(row: ToolRowState, width: number, stepMarker?: string): string[] {
    const padding = rowPadding(row, width);
    const gutterWidth = stepMarker === undefined ? 0 : 2;
    const contentWidth = Math.max(0, width - padding - gutterWidth);
    let content: string;
    try {
      content = compose(row, contentWidth);
    } catch {
      content = truncateToWidth(`${row.toolName} — [render error]`, contentWidth);
    }
    if (stepMarker !== undefined) content = `${stepMarker} ${content}`;
    const background: ThemeBg =
      !row.result || row.isPartial
        ? "toolPendingBg"
        : row.result.isError
          ? "toolErrorBg"
          : "toolSuccessBg";
    return [paintLine(content, width, padding, background)];
  }

  function stepMarkersFor(stepSizes: number[]): string[] {
    const markers: string[] = [];
    for (const size of stepSizes) {
      for (let index = 0; index < size; index++) {
        markers.push(size === 1 ? " " : index === 0 ? "┌" : index === size - 1 ? "└" : "├");
      }
    }
    return markers;
  }

  function addStepMarker(line: string, marker: string, width: number): string {
    const targetColumn = stripTerminalSequences(line).match(/^ */)![0].length;
    let visibleColumn = 0;
    let index = 0;
    while (index < line.length) {
      if (line.charCodeAt(index) === 27 && line[index + 1] === "[") {
        index += 2;
        while (index < line.length) {
          const code = line.charCodeAt(index++);
          if (code >= 0x40 && code <= 0x7e) break;
        }
        continue;
      }
      if (visibleColumn >= targetColumn) break;
      const character = String.fromCodePoint(line.codePointAt(index)!);
      visibleColumn += visibleWidth(character);
      index += character.length;
    }
    return truncateToWidth(`${line.slice(0, index)}${marker} ${line.slice(index)}`, width);
  }

  function paintLine(content: string, width: number, padding: number, background: ThemeBg): string {
    const line = `${" ".repeat(padding)}${content}`;
    const rightPadding = " ".repeat(Math.max(0, width - visibleWidth(line)));
    return theme
      .bg(background, line + rightPadding)
      .replaceAll("\x1b[0m", `\x1b[0m${theme.getBgAnsi(background)}`);
  }

  function handleMouse(
    this: ToolExecutionComponent,
    event: TuiMouseEvent,
  ): ReturnType<ToolExecutionComponent["handleMouse"]> {
    if (!active) return originalHandleMouse.call(this, event);
    const row = toolRowState(this);
    const placement = rowPlacements.get(this);
    const isLeftClick = event.type === "click" && event.button === "left";
    if (isLeftClick && event.y === placement?.groupHeadingRow && getTuiMode() === "fullscreen") {
      if (openGroups.has(this)) openGroups.delete(this);
      else openGroups.add(this);
      row.ui.requestRender();
      return handledClick(this, event);
    }
    const toolY = event.y - (placement?.toolOffset ?? 0);
    const toolHeight = placement?.toolHeight ?? event.height;
    if (toolY < 0 || toolY >= toolHeight) return undefined;

    if (isLeftClick) {
      if (placement === undefined) return undefined;
      const { groupKey, lines } = placement;
      if (groupKey === undefined || !openGroups.has(groupKey) || isUncoloredBlank(lines[toolY]!)) {
        return undefined;
      }
      openGroups.delete(groupKey);
      row.ui.requestRender();
      return handledClick(this, event);
    }
    if (row.expanded) {
      return originalHandleMouse.call(this, { ...event, y: toolY, height: toolHeight });
    }
  }

  function handledClick(component: ToolExecutionComponent, event: TuiMouseEvent) {
    return {
      handled: true as const,
      target: {
        component,
        originX: event.screenX - event.x,
        originY: event.screenY - event.y,
        width: event.width,
        height: event.height,
      },
    };
  }

  function updateResult(
    this: ToolExecutionComponent,
    result: Parameters<ToolExecutionComponent["updateResult"]>[0],
    isPartial = false,
  ): void {
    const row = toolRowState(this);
    const displayResult =
      active && !isPartial && !result.isError && isPermissionDenied(row.toolName, result.details)
        ? { ...result, isError: true }
        : result;
    originalUpdateResult.call(this, displayResult, isPartial);
  }

  Container.prototype.render = renderContainer;
  if (transcript) Container.prototype.handleMouse = handleContainerMouse;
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
    pendingRedraws.clear();
    messageRows.dispose();
    if (Spacer.prototype.render === renderSpacer) Spacer.prototype.render = originalSpacerRender;
    if (Container.prototype.render === renderContainer)
      Container.prototype.render = originalContainerRender;
    if (Container.prototype.handleMouse === handleContainerMouse)
      Container.prototype.handleMouse = originalContainerHandleMouse;
    if (prototype.render === render) prototype.render = originalRender;
    if (prototype.updateResult === updateResult) prototype.updateResult = originalUpdateResult;
    if (prototype.handleMouse === handleMouse) prototype.handleMouse = originalHandleMouse;
  };
}
