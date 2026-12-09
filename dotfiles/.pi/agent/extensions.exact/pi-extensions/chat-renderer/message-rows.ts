import {
  CompactionSummaryMessageComponent,
  CustomMessageComponent,
  SkillInvocationMessageComponent,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  Markdown,
  Spacer,
  Text,
  stripTerminalSequences,
  truncateToWidth,
  type Component,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";

type SummaryBox = CompactionSummaryMessageComponent | SkillInvocationMessageComponent;
type MessageRow = SummaryBox | CustomMessageComponent;
type RowTheme = Pick<Theme, "bg" | "fg">;

function isSummaryBox(component: Component | undefined): component is SummaryBox {
  return (
    component instanceof CompactionSummaryMessageComponent ||
    component instanceof SkillInvocationMessageComponent
  );
}

function isStandardNotification(
  row: CustomMessageComponent,
  lines: readonly string[],
  width: number,
  theme: RowTheme,
): boolean {
  const box = row.children.at(-1);
  const padding = " ".repeat(width);
  const painted = theme.bg("customMessageBg", padding);
  return (
    box instanceof Box &&
    box.children[0] instanceof Text &&
    box.children[1] instanceof Spacer &&
    box.children[2] instanceof Markdown &&
    painted !== padding &&
    lines[1] === painted
  );
}

function compactLine(lines: readonly string[], width: number, theme: RowTheme): string {
  const parts: string[] = [];
  for (const line of lines) {
    const plain = stripTerminalSequences(line).trimEnd();
    if (!plain) continue;
    const text = plain.trimStart();
    if (parts.length) {
      parts.push(text);
      break;
    }
    const pad = Math.min(plain.length - text.length, Math.max(0, width - 1));
    parts.push(" ".repeat(pad) + text);
  }
  const summary = truncateToWidth(parts.join(" "), width, "…", true);
  return theme.bg("customMessageBg", theme.fg("customMessageText", summary));
}

export function installMessageRowFolding(theme: RowTheme) {
  const expanded = new WeakSet<MessageRow>();
  const headers = new WeakMap<MessageRow, number>();
  let active = true;

  function install(prototype: MessageRow) {
    const renderDescriptor = Object.getOwnPropertyDescriptor(prototype, "render");
    const mouseDescriptor = Object.getOwnPropertyDescriptor(prototype, "handleMouse");
    const originalRender = prototype.render;
    const originalMouse = prototype.handleMouse;
    const originalSetExpanded = prototype.setExpanded;

    function setExpanded(this: MessageRow, value: boolean) {
      if (value) expanded.add(this);
      else expanded.delete(this);
      originalSetExpanded.call(this, value);
    }

    function render(this: MessageRow, width: number): readonly string[] {
      const lines = originalRender.call(this, width);
      if (!active) return lines;
      if (
        this instanceof CustomMessageComponent &&
        !isStandardNotification(this, lines, width, theme)
      ) {
        headers.delete(this);
        return lines;
      }
      if (expanded.has(this)) {
        headers.set(
          this,
          lines.findIndex((line) => stripTerminalSequences(line).trim() !== ""),
        );
        return lines;
      }
      headers.set(this, 0);
      return [compactLine(lines, width, theme)];
    }

    function handleMouse(this: MessageRow, event: TuiMouseEvent) {
      if (
        active &&
        event.type === "click" &&
        event.button === "left" &&
        event.y === headers.get(this)
      ) {
        this.setExpanded(!expanded.has(this));
        return {
          handled: true as const,
          render: true,
          target: {
            component: this,
            originX: event.screenX - event.x,
            originY: event.screenY - event.y,
            width: event.width,
            height: event.height,
          },
        };
      }
      if (active && headers.has(this) && !expanded.has(this)) return undefined;
      return originalMouse.call(this, event);
    }

    prototype.setExpanded = setExpanded;
    prototype.render = render;
    prototype.handleMouse = handleMouse;
    return () => {
      if (prototype.setExpanded === setExpanded) prototype.setExpanded = originalSetExpanded;
      if (prototype.render === render) {
        if (renderDescriptor) Object.defineProperty(prototype, "render", renderDescriptor);
        else Reflect.deleteProperty(prototype, "render");
      }
      if (prototype.handleMouse === handleMouse) {
        if (mouseDescriptor) Object.defineProperty(prototype, "handleMouse", mouseDescriptor);
        else Reflect.deleteProperty(prototype, "handleMouse");
      }
    };
  }

  const restores = [
    install(SkillInvocationMessageComponent.prototype),
    install(CompactionSummaryMessageComponent.prototype),
    install(CustomMessageComponent.prototype),
  ];
  return {
    hidesLeadingSpacer: (component: Component | undefined) =>
      isSummaryBox(component) && !expanded.has(component),
    dispose() {
      active = false;
      for (const restore of restores) restore();
    },
  };
}
