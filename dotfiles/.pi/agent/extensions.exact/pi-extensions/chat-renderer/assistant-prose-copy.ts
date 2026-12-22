import { AssistantMessageComponent } from "@earendil-works/pi-coding-agent";
import {
  Container,
  Markdown,
  TuiAltScreen,
  sliceByColumn,
  stripTerminalSequences,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type MarkdownTheme,
  type ScrollView,
  type Token,
} from "@earendil-works/pi-tui";

type SelectionPoint = { row: number; scrollView?: ScrollView };
type Selection = { start: SelectionPoint; end: SelectionPoint };
type Rect = { x: number; y: number; width: number; height: number };
type LayoutBox = {
  component: Component;
  rect: Rect;
  clip: Rect;
  children: readonly LayoutBox[];
  scrollView?: ScrollView;
  scrollContentLines?: readonly string[];
  lines?: readonly string[];
};
type ClipboardHost = {
  copyTextToClipboard(text: string): Promise<boolean>;
  selectionDragged: boolean;
  selectionPressActive: boolean;
  currentLayout?: { primaryScrollView?: ScrollView; root: LayoutBox; lines: readonly string[] };
  getSelectionBounds(): Selection | undefined;
  getSelectionColumns(
    line: string,
    row: number,
    selection: Selection,
  ): { start: number; end: number };
};
type ChildLayout = {
  width: number;
  children: readonly Component[];
  parts?: readonly (readonly string[])[];
  entries?: readonly ChildLayoutEntry[];
  lines?: readonly string[];
  joinLines?(): readonly string[];
};
type ChildLayoutEntry =
  | { kind: "lines"; lines: readonly string[] }
  | { kind: "nested"; childLines: Required<Pick<ChildLayout, "joinLines">> };
type RenderPart = { component: Component; lines: readonly string[]; firstRow: number };
type AssistantHost = {
  contentContainer?: Container;
  hasToolCalls?: boolean;
  zoneLines?: { source: readonly string[]; lines: readonly string[] };
};
type RenderBlock = { width: number; lines: readonly string[] };
type MarkdownHost = {
  text: string;
  paddingX: number;
  paddingY: number;
  theme: MarkdownTheme;
  defaultTextStyle?: ConstructorParameters<typeof Markdown>[4];
  options: { transform?: unknown };
  cachedText?: string;
  cachedWidth?: number;
  cachedLines?: readonly string[];
  cachedTokens?: WeakRef<{ source: string }>;
  renderBlock(
    block: RenderBlock,
    token: Token,
    next: string | undefined,
    width: number,
    contentWidth: number,
  ): void;
  renderToken(token: Token, width: number, next: string | undefined): string[];
};
type PaintedMarkdown = {
  lines: readonly string[];
  source: string;
  text: string;
  width: number;
  verifiedPart?: readonly string[];
  projection?: { original: ProjectedBlock[]; transformed?: ProjectedBlock[] } | null;
};
type ProjectedBlock = {
  kind: string;
  firstRow: number;
  lines: readonly string[];
  raw?: string;
  logical?: string;
  breakSpaces?: string[];
  wide?: string[];
  mapping?: BlockMap | null;
};
type ProseRow = { text: string; offset: number; lead: number };

const lineBreak = /\r\n?|\n/;
const splitLineBreaks = /(\r\n?|\n)/;
const tabExpansion = "   ";
const uncachedWidth = -1;
const unwrappedWidth = Number.MAX_SAFE_INTEGER;

export function installAssistantProseCopy(): () => void {
  const clipboard = TuiAltScreen?.prototype as unknown as ClipboardHost | undefined;
  const markdown = Markdown.prototype as unknown as MarkdownHost;
  if (
    typeof clipboard?.copyTextToClipboard !== "function" ||
    typeof clipboard.getSelectionBounds !== "function" ||
    typeof clipboard.getSelectionColumns !== "function" ||
    typeof markdown.renderBlock !== "function" ||
    typeof markdown.renderToken !== "function"
  )
    return function dispose() {};

  const painted = new WeakMap<Markdown, PaintedMarkdown>();
  const nativeRender = Markdown.prototype.render;
  const nativeCopy = clipboard.copyTextToClipboard;
  let active = true;

  function renderMarkdown(this: Markdown, width: number): readonly string[] {
    const lines = nativeRender.call(this, width);
    if (!active) return lines;
    const host = this as unknown as MarkdownHost;
    const snapshot = painted.get(this);
    if (snapshot?.lines === lines && snapshot.text === host.text && snapshot.width === width)
      return lines;
    const parsed = host.cachedTokens?.deref?.();
    if (
      typeof parsed?.source === "string" &&
      host.cachedText === host.text &&
      host.cachedLines === lines
    )
      painted.set(this, { lines, source: parsed.source, text: host.text, width });
    else painted.delete(this);
    return lines;
  }

  function copyTextToClipboard(this: ClipboardHost, text: string): Promise<boolean> {
    let prose: string | undefined;
    const isDragSelection = this.selectionDragged && this.selectionPressActive === false;
    if (active && isDragSelection) {
      try {
        prose = selectedProse(this, painted);
      } catch {
        return nativeCopy.call(this, text);
      }
    }
    return nativeCopy.call(this, prose ?? text);
  }

  Markdown.prototype.render = renderMarkdown;
  clipboard.copyTextToClipboard = copyTextToClipboard;
  return function dispose() {
    active = false;
    if (Markdown.prototype.render === renderMarkdown) Markdown.prototype.render = nativeRender;
    if (clipboard.copyTextToClipboard === copyTextToClipboard)
      clipboard.copyTextToClipboard = nativeCopy;
  };
}

function selectedProse(
  host: ClipboardHost,
  painted: WeakMap<Markdown, PaintedMarkdown>,
): string | undefined {
  const selection = host.getSelectionBounds();
  const layout = host.currentLayout;
  const scrollView = layout?.primaryScrollView;
  if (!selection || !layout || !scrollView || selection.start.scrollView !== scrollView) return;
  const box = findScrollBox(layout.root, scrollView);
  const document = box?.children[0];
  const lines = box?.scrollContentLines;
  if (!box || !document || !lines || document.lines !== lines) return;

  const { start, end } = selection;
  const root = { component: document.component, lines, firstRow: 0 };
  const width = document.rect.width;
  const body = findAssistantBody(root, width, start.row, end.row);
  if (!(body?.component instanceof Markdown)) return;
  const state = body.component as unknown as MarkdownHost;
  const snapshot = painted.get(body.component);
  if (
    !snapshot ||
    state.paddingY !== 0 ||
    state.cachedWidth !== width ||
    snapshot.width !== width ||
    state.cachedLines !== snapshot.lines ||
    state.cachedText !== state.text ||
    snapshot.text !== state.text
  )
    return;
  if (snapshot.verifiedPart !== body.lines) {
    if (!equalLines(snapshot.lines, body.lines)) return;
    snapshot.verifiedPart = body.lines;
  }
  if (snapshot.projection === undefined) snapshot.projection = verifyProjection(state, snapshot);
  if (!snapshot.projection) return;
  const { original, transformed } = snapshot.projection;

  const firstRow = start.row - body.firstRow;
  const lastRow = end.row - body.firstRow;
  const blocks = selectionBlocks(original, firstRow, lastRow);
  if (!blocks || (transformed && !selectionBlocks(transformed, firstRow, lastRow))) return;

  const startColumn = host.getSelectionColumns(lines[start.row]!, start.row, selection).start;
  const endColumn = host.getSelectionColumns(lines[end.row]!, end.row, selection).end;
  const range = { firstRow, lastRow, startColumn, endColumn };
  const verifyRow =
    state.paddingX === 0 && scrollView.scrollbar === "auto" && width === box.rect.width
      ? verifyScrollbarRows(layout.lines, box.clip, document.rect, body.firstRow, range)
      : undefined;
  return copyBlocks(blocks, range, state.paddingX, width, verifyRow);
}

function verifyProjection(state: MarkdownHost, snapshot: PaintedMarkdown) {
  const { text, source, width, lines } = snapshot;
  const original = projectMarkdown(state, text, width);
  if (!equalPlainLines(original.lines, lines)) return null;
  if (source === text.replaceAll("\t", tabExpansion).replace(/\r\n?/g, "\n"))
    return { original: original.blocks };
  const transformed = projectMarkdown(state, source, width);
  if (!equalPlainLines(transformed.lines, lines)) return null;
  return { original: original.blocks, transformed: transformed.blocks };
}

type VerifyRow = (row: number, text: string) => boolean;

function verifyScrollbarRows(
  screen: readonly string[],
  clip: Rect,
  document: Rect,
  firstRow: number,
  range: CopyRange,
): VerifyRow {
  return function isUnobscured(row, text) {
    const screenRow = document.y + firstRow + row;
    const end = row === range.lastRow ? range.endColumn : document.width;
    if (
      screenRow < clip.y ||
      screenRow >= clip.y + clip.height ||
      end < document.width ||
      visibleWidth(text) < document.width
    )
      return true;
    const line = screen[screenRow];
    if (line === undefined) return false;
    const start = row === range.firstRow ? range.startColumn : 0;
    return (
      stripTerminalSequences(sliceByColumn(line, document.x + start, end - start, true)) ===
      sliceByColumn(text, start, end - start, true)
    );
  };
}

function findScrollBox(box: LayoutBox, scrollView: ScrollView): LayoutBox | undefined {
  if (box.scrollView === scrollView) return box;
  for (const child of box.children) {
    const match = findScrollBox(child, scrollView);
    if (match) return match;
  }
}

function findAssistantBody(
  part: RenderPart,
  width: number,
  first: number,
  last: number,
): RenderPart | undefined {
  const { component } = part;
  if (component instanceof AssistantMessageComponent) {
    const layout = childLayout(component, width);
    const {
      contentContainer: content,
      hasToolCalls,
      zoneLines,
    } = component as unknown as AssistantHost;
    if (!layout || !content || layout.children.length !== 1 || layout.children[0] !== content)
      return;
    const nativeLines = joinedLines(layout);
    if (!nativeLines) return;
    const assistantLines =
      !hasToolCalls && zoneLines?.source === nativeLines ? zoneLines.lines : nativeLines;
    if (!matchesAssistantRender(assistantLines, part.lines)) return;
    const contentPart = { component: content, firstRow: part.firstRow, lines: nativeLines };
    return childAtSelection(contentPart, width, first, last);
  }
  const child = childAtSelection(part, width, first, last);
  if (child) return findAssistantBody(child, width, first, last);
}

function childLayout(component: Container, width: number): ChildLayout | undefined {
  const layout = (component as unknown as { childLines?: ChildLayout }).childLines;
  if (layout?.width !== width || layout.children.length !== component.children.length) return;
  if (!layout.children.every((child, index) => child === component.children[index])) return;
  return layout;
}

function childPartLines(layout: ChildLayout, index: number): readonly string[] | undefined {
  const part = layout.parts?.[index];
  if (part) return part;
  const entry = layout.entries?.[index];
  if (!entry) return undefined;
  return entry.kind === "lines" ? entry.lines : entry.childLines.joinLines();
}

function joinedLines(layout: ChildLayout): readonly string[] | undefined {
  return layout.lines ?? layout.joinLines?.();
}

function childAtSelection(
  part: RenderPart,
  width: number,
  first: number,
  last: number,
): RenderPart | undefined {
  if (!(part.component instanceof Container)) return;
  const layout = childLayout(part.component, width);
  const joined = layout && joinedLines(layout);
  if (!layout || !joined || !equalLines(joined, part.lines)) return;
  let row = part.firstRow;
  for (const [index, component] of layout.children.entries()) {
    const lines = childPartLines(layout, index);
    if (!lines) return;
    const next = row + lines.length;
    if (first >= row && first < next) {
      if (last < next) return { component, lines, firstRow: row };
      return;
    }
    row = next;
  }
}

function matchesAssistantRender(native: readonly string[], painted: readonly string[]): boolean {
  if (native === painted) return true;
  if (painted.length < native.length || painted.length > native.length + 1) return false;
  return native.every((line, index) => painted[index] === line);
}

function equalLines(left: readonly string[], right: readonly string[]): boolean {
  return (
    left === right ||
    (left.length === right.length && left.every((line, row) => line === right[row]))
  );
}

function equalPlainLines(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((line, row) => stripTerminalSequences(line) === stripTerminalSequences(right[row]!))
  );
}

function projectMarkdown(state: MarkdownHost, source: string, width: number) {
  const { transform: _transform, ...options } = state.options;
  const probe = new Markdown(
    source,
    state.paddingX,
    0,
    state.theme,
    state.defaultTextStyle,
    options,
  );
  const renderer = probe as unknown as MarkdownHost;
  const renderBlock = renderer.renderBlock;
  const blocks: ProjectedBlock[] = [];
  const takeRaw = sourceReader(source);
  let firstRow = 0;

  renderer.renderBlock = function projectBlock(block, token, next, width, contentWidth) {
    renderBlock.call(this, block, token, next, width, contentWidth);
    const raw = takeRaw(token.raw);
    const isParagraph = token.type === "paragraph";
    const logical = isParagraph ? this.renderToken(token, contentWidth, next)[0] : undefined;
    const breakSpaces = isParagraph ? inlineBreakSpaces(token) : undefined;
    const wide = isParagraph ? undefined : this.renderToken(token, unwrappedWidth, next);
    blocks.push({
      kind: token.type,
      raw,
      logical,
      breakSpaces,
      wide,
      firstRow,
      lines: block.lines,
    });
    firstRow += block.lines.length;
    block.width = uncachedWidth;
  };
  return { lines: probe.render(width), blocks };
}

function inlineBreakSpaces(paragraph: Token): string[] | undefined {
  const breaks: string[] = [];
  function visit(token: Token): boolean {
    const lineBreaks = token.raw.split("\n").length - 1;
    if (lineBreaks === 0) return true;
    if (token.type === "br") {
      const marker = /^( {2,}|\\)\n$/.exec(token.raw)?.[1];
      if (!marker) return false;
      breaks.push(marker === "\\" ? "" : marker);
    } else if ("tokens" in token && Array.isArray(token.tokens)) {
      const before = breaks.length;
      return token.tokens.every(visit) && breaks.length === before + lineBreaks;
    } else {
      for (let index = 0; index < lineBreaks; index++) breaks.push("");
    }
    return true;
  }
  if ("tokens" in paragraph && Array.isArray(paragraph.tokens) && paragraph.tokens.every(visit))
    return breaks;
}

function sourceReader(source: string): (raw: string) => string | undefined {
  let offset = 0;
  return function takeRaw(raw) {
    const start = offset;
    if (source.startsWith(raw, offset)) {
      offset += raw.length;
      return raw;
    }
    for (let index = 0; index < raw.length;) {
      const char = source[offset];
      const span = char === "\r" && source[offset + 1] === "\n" ? 2 : 1;
      const projected = char === "\r" ? "\n" : char === "\t" ? tabExpansion : char;
      if (!projected || !raw.startsWith(projected, index)) {
        offset = source.length + 1;
        return;
      }
      index += projected.length;
      offset += span;
    }
    return source.slice(start, offset);
  };
}

function selectionBlocks(
  blocks: ProjectedBlock[],
  first: number,
  last: number,
): ProjectedBlock[] | undefined {
  const firstIndex = blocks.findIndex((block) => coversRow(block, first));
  const lastIndex = blocks.findIndex((block) => coversRow(block, last));
  if (firstIndex < 0 || lastIndex < firstIndex) return;
  const selected = blocks.slice(firstIndex, lastIndex + 1);
  if (selected[0]?.kind === "space" || selected.at(-1)?.kind === "space") return;
  if (selected.some((block) => block.kind === "space" && block.lines.length !== 1)) return;
  return selected;
}

function coversRow(block: ProjectedBlock, row: number): boolean {
  return row >= block.firstRow && row < block.firstRow + block.lines.length;
}

type CopyRange = { firstRow: number; lastRow: number; startColumn: number; endColumn: number };

function copyBlocks(
  blocks: ProjectedBlock[],
  range: CopyRange,
  pad: number,
  width: number,
  verifyRow?: VerifyRow,
): string | undefined {
  const parts: string[] = [];
  for (const [index, block] of blocks.entries()) {
    if (block.raw === undefined) return;
    const previous = blocks[index - 1];
    if (previous) parts.push(separatorBetween(previous, block));
    if (block.kind === "space") {
      if (block.raw.trim() !== "" || !lineBreak.test(block.raw)) return;
      parts.push(block.raw);
      continue;
    }
    if (block.mapping === undefined) block.mapping = mapBlock(block, pad, width) ?? null;
    const mapping = block.mapping;
    if (!mapping) return;
    if (verifyRow) {
      const first = Math.max(range.firstRow, block.firstRow);
      const last = Math.min(range.lastRow, block.firstRow + mapping.rows.length - 1);
      for (let row = first; row <= last; row++) {
        const mapped = mapping.rows[row - block.firstRow]!;
        if (!verifyRow(row, " ".repeat(mapped.lead) + mapped.text)) return;
      }
    }
    let start: number | undefined = 0;
    let end: number | undefined = mapping.text.length;
    if (coversRow(block, range.firstRow)) {
      const row = mapping.rows[range.firstRow - block.firstRow];
      if (!row) return;
      start = columnOffset(row, range.startColumn - pad);
    }
    if (coversRow(block, range.lastRow)) {
      const row = mapping.rows[range.lastRow - block.firstRow];
      if (!row) return;
      end = columnOffset(row, range.endColumn - pad);
    }
    if (start === undefined || end === undefined || end < start) return;
    const text = restoreSelectedTabs(mapping, start, end);
    if (text === undefined) return;
    parts.push(text);
  }
  return parts.join("");
}

function separatorBetween(previous: ProjectedBlock, next: ProjectedBlock): string {
  if (previous.kind === "space") return "";
  if (next.kind !== "space") return "\n";
  return previous.raw?.endsWith("\n") ? "\n" : "";
}

function columnOffset(row: ProseRow, column: number): number | undefined {
  const contentColumn = column - row.lead;
  if (contentColumn <= 0) return row.offset;
  if (contentColumn >= visibleWidth(row.text)) return row.offset + row.text.length;
  const prefix = sliceByColumn(row.text, 0, contentColumn, true);
  if (visibleWidth(prefix) === contentColumn) return row.offset + prefix.length;
}

type BlockMap = { text: string; rows: ProseRow[]; tabs: number[] };

function restoreSelectedTabs(mapping: BlockMap, start: number, end: number): string | undefined {
  let offset = start;
  let text = "";
  for (const tabStart of mapping.tabs) {
    const tabEnd = tabStart + tabExpansion.length;
    if (tabEnd <= start) continue;
    if (tabStart >= end) break;
    if (tabStart < start || tabEnd > end) return;
    text += mapping.text.slice(offset, tabStart) + "\t";
    offset = tabEnd;
  }
  return text + mapping.text.slice(offset, end);
}

function mapParagraph(block: ProjectedBlock, pad: number, width: number): BlockMap | undefined {
  if (block.logical === undefined || block.raw === undefined || !block.breakSpaces) return;
  const contentWidth = width - pad * 2;
  if (contentWidth < 1) return;
  const logicalLines = block.logical.split(lineBreak);
  if (block.breakSpaces.length !== logicalLines.length - 1) return;
  const rawLines = block.raw.split(splitLineBreaks);
  if (rawLines.length < logicalLines.length * 2 - 1) return;
  const trailingRawLines = rawLines.slice(logicalLines.length * 2 - 1);
  if (trailingRawLines.length && (trailingRawLines.length !== 2 || trailingRawLines[1] !== ""))
    return;

  const rows: ProseRow[] = [];
  const tabs: number[] = [];
  const margin = " ".repeat(pad);
  let text = "";
  for (const [index, logical] of logicalLines.entries()) {
    const raw = rawLines[index * 2]!;
    const separator = index + 1 < logicalLines.length ? rawLines[index * 2 + 1]! : "";
    const plain = stripTerminalSequences(logical);
    const wrapped = wrapTextWithAnsi(logical, contentWidth);
    let offset = 0;
    for (const styledLine of wrapped) {
      const line = stripTerminalSequences(styledLine);
      const painted = block.lines[rows.length];
      const padding = width - pad - visibleWidth(line);
      if (
        padding < pad ||
        painted === undefined ||
        stripTerminalSequences(painted) !== margin + line + " ".repeat(padding)
      )
        return;
      if (!plain.startsWith(line, offset)) offset += /^\s*/u.exec(plain.slice(offset))![0].length;
      if (!plain.startsWith(line, offset)) return;
      rows.push({ text: line, offset: text.length + offset, lead: 0 });
      offset += line.length;
    }
    if (plain.slice(offset).trim() !== "") return;
    const expandedRaw = raw.replaceAll("\t", tabExpansion);
    const breakSpaces = block.breakSpaces[index] ?? "";
    if (!expandedRaw.endsWith(breakSpaces)) return;
    const projected = plain + breakSpaces;
    if (raw.includes("\t")) {
      if (projected !== expandedRaw) return;
      let addedSpaces = 0;
      for (const tab of raw.matchAll(/\t/g)) {
        tabs.push(text.length + tab.index + addedSpaces);
        addedSpaces += tabExpansion.length - 1;
      }
    }
    text += projected + separator;
  }
  return { text, rows, tabs };
}

function mapBlock(block: ProjectedBlock, pad: number, width: number): BlockMap | undefined {
  if (block.kind === "paragraph") return mapParagraph(block, pad, width);
  const { raw, wide } = block;
  if (raw === undefined || wide === undefined || wide.length === 0) return;
  const logicalLines = wide.map(stripTerminalSequences);
  const text = logicalLines.join("\n");
  const margin = " ".repeat(pad);
  const rows: ProseRow[] = [];
  let line = 0;
  let lineStart = 0;
  let offset = 0;
  for (const painted of block.lines) {
    const plain = stripTerminalSequences(painted);
    if (!plain.startsWith(margin)) return;
    const shown = plain.slice(pad).trimEnd();
    const padding = width - pad - visibleWidth(shown);
    if (padding < pad || plain !== margin + shown + " ".repeat(padding)) return;
    const rest = logicalLines[line];
    if (rest === undefined) return;
    const matched = shown === "" ? undefined : matchRow(rest, offset, shown);
    const isRestBlank = rest.slice(offset).trim() === "";
    if (matched) {
      offset = matched.offset + matched.text.length;
      rows.push({ ...matched, offset: lineStart + matched.offset });
    } else if (isRestBlank && logicalLines[line + 1]?.startsWith(shown)) {
      line += 1;
      lineStart += rest.length + 1;
      offset = shown.length;
      rows.push({ text: shown, lead: 0, offset: lineStart });
    } else if (shown === "") {
      rows.push({ text: "", lead: 0, offset: lineStart + offset });
    } else return;
  }
  const last = logicalLines[line];
  if (line !== logicalLines.length - 1 || last?.slice(offset).trim() !== "") return;

  const expandedRaw = raw.replaceAll("\t", tabExpansion);
  const tabs: number[] = [];
  if (raw.includes("\t") && (expandedRaw === text || expandedRaw === text + "\n")) {
    let expandedBefore = 0;
    for (const tab of raw.matchAll(/\t/g)) {
      tabs.push(tab.index + expandedBefore);
      expandedBefore += tabExpansion.length - 1;
    }
  }
  return { text, rows, tabs };
}

function matchRow(rest: string, offset: number, shown: string): ProseRow | undefined {
  const fragment = shown.trimStart();
  const restStart = rest.slice(offset).search(/\S/u);
  if (rest.startsWith(shown, offset)) return { text: shown, lead: 0, offset };
  if (restStart >= 0 && rest.startsWith(fragment, offset + restStart))
    return { text: fragment, lead: shown.length - fragment.length, offset: offset + restStart };
}
