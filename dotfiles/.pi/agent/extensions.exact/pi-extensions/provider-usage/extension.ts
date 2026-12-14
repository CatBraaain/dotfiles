import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { isDeepStrictEqual } from "node:util";
import { subscribeUsage, type UsageEntry } from "./subscription.ts";

export { parseUsageJson, usageCliPath, usageEntrySchema, type UsageEntry } from "./subscription.ts";

const USAGE_WIDGET_KEY = "provider-usage";
const USAGE_WIDGET_PLACEMENT = "belowEditor" as const;
const COUNTDOWN_INTERVAL_MS = 1_000;
const RECONNECT_DELAY_MS = 1_000;

const PROVIDER_LABELS: Record<string, string> = {
  "openai-codex": "codex",
  commandcode: "command",
  zai: "zai",
};

const WINDOW_LABELS = ["short", "long"] as const;
const PERCENT_WIDTH = "100%".length;
const RESET_SEPARATOR = " ↻ ";

const UNAVAILABLE_MESSAGE = "usage-cli unavailable";

export function formatRelativeTime(resetsAt: string, now: number): string {
  const resetsAtMs = Date.parse(resetsAt);
  if (Number.isNaN(resetsAtMs)) return "?";
  const remainingMinutes = Math.ceil((resetsAtMs - now) / 60_000);
  if (remainingMinutes <= 0) return "0m";
  const minutes = remainingMinutes % 60;
  const hours = Math.floor(remainingMinutes / 60) % 24;
  const days = Math.floor(remainingMinutes / (60 * 24));
  const paddedMinutes = String(minutes).padStart(2, "0");
  if (days > 0) return `${days}d${String(hours).padStart(2, "0")}h${paddedMinutes}m`;
  return hours > 0 ? `${hours}h${paddedMinutes}m` : `${minutes}m`;
}

function formatWindow(
  label: (typeof WINDOW_LABELS)[number],
  percent: number | null,
  resetsAt: string | null,
  now: number,
  resetWidth: number,
): string {
  const remaining = (percent === null ? "—" : `${percent}%`).padStart(PERCENT_WIDTH);
  const countdownWidth = resetWidth > 0 ? RESET_SEPARATOR.length + resetWidth : 0;
  const countdown =
    percent === null || resetsAt === null
      ? " ".repeat(countdownWidth)
      : `${RESET_SEPARATOR}${formatRelativeTime(resetsAt, now).padStart(resetWidth)}`;
  return `${label} ${remaining}${countdown}`;
}

export function formatUsageLine(
  entry: UsageEntry,
  now: number,
  columnWidths = { provider: 0, shortReset: 0, longReset: 0 },
): string {
  const provider = PROVIDER_LABELS[entry.provider] ?? entry.provider;
  const providerPadding = " ".repeat(Math.max(0, columnWidths.provider - visibleWidth(provider)));
  const short = formatWindow(
    "short",
    entry.short,
    entry.shortResetsAt,
    now,
    columnWidths.shortReset,
  );
  const long = formatWindow("long", entry.long, entry.longResetsAt, now, columnWidths.longReset);
  return `${provider}${providerPadding} | ${short} | ${long}`.trimEnd();
}

export function buildUsageWidgetLines(entries: UsageEntry[], now: number): string[] | undefined {
  if (entries.length === 0) return undefined;
  const providerWidth = Math.max(
    ...entries.map((entry) => visibleWidth(PROVIDER_LABELS[entry.provider] ?? entry.provider)),
  );
  const columnWidths = {
    provider: providerWidth,
    shortReset: resetColumnWidth(entries, "short", now),
    longReset: resetColumnWidth(entries, "long", now),
  };
  return entries.map((entry) => formatUsageLine(entry, now, columnWidths));
}

function resetColumnWidth(
  entries: UsageEntry[],
  label: (typeof WINDOW_LABELS)[number],
  now: number,
): number {
  return Math.max(
    0,
    ...entries.map((entry) => {
      const resetsAt = entry[`${label}ResetsAt`];
      return entry[label] === null || resetsAt === null
        ? 0
        : formatRelativeTime(resetsAt, now).length;
    }),
  );
}

function setUsageWidget(ctx: ExtensionContext, lines: string[] | undefined): void {
  const options = { placement: USAGE_WIDGET_PLACEMENT };
  if (!lines || ctx.mode === "rpc") {
    ctx.ui.setWidget(USAGE_WIDGET_KEY, lines, options);
    return;
  }
  ctx.ui.setWidget(
    USAGE_WIDGET_KEY,
    (_ui, theme) => ({
      render: (width) => lines.map((line) => truncateToWidth(theme.fg("dim", line), width)),
      invalidate: () => {},
    }),
    options,
  );
}

function startUsageWidget(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  subscribe: typeof subscribeUsage,
): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  let entries: UsageEntry[] | undefined;
  let displayed: string[] | undefined | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function display(lines: string[] | undefined): void {
    if (signal.aborted || isDeepStrictEqual(lines, displayed)) return;
    try {
      setUsageWidget(ctx, lines);
      displayed = lines;
    } catch {
      return;
    }
  }

  function refreshCountdown(): void {
    if (entries && !signal.aborted) display(buildUsageWidgetLines(entries, Date.now()));
  }

  function receive(snapshot: UsageEntry[]): void {
    if (signal.aborted) return;
    entries = snapshot;
    refreshCountdown();
  }

  function disconnected(): void {
    if (signal.aborted) return;
    entries = undefined;
    display([UNAVAILABLE_MESSAGE]);
    retry = setTimeout(connect, RECONNECT_DELAY_MS);
  }

  function connect(): void {
    if (!signal.aborted) void subscribe(pi, signal, receive).then(disconnected, disconnected);
  }

  connect();
  const countdown = setInterval(refreshCountdown, COUNTDOWN_INTERVAL_MS);
  return () => {
    controller.abort();
    clearInterval(countdown);
    clearTimeout(retry);
  };
}

export default function providerUsageExtension(pi: ExtensionAPI, subscribe = subscribeUsage): void {
  let stop: (() => void) | undefined;
  pi.on("session_start", (event, ctx) => {
    if (event.reason !== "startup" && event.reason !== "reload") return;
    stop?.();
    stop = ctx.hasUI ? startUsageWidget(pi, ctx, subscribe) : undefined;
  });
  pi.on("session_shutdown", () => {
    stop?.();
    stop = undefined;
  });
}
