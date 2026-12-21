import type { ProviderUsageState } from "./types";
import { summarizeProviderUsage, type UsageSummary } from "./summary";
import { sanitizeDisplayText } from "./util";

const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  "openai-codex": "Codex",
  openai: "OpenAI",
  commandcode: "Command",
  zai: "Z.AI",
};
const MIN_NAME_WIDTH = 7;
const PERCENT_WIDTH = 5;
const SHORT_RESET_WIDTH = "shortResetsAt".length;
const LONG_RESET_WIDTH = "longResetsAt".length;
const MILLISECONDS_PER_SECOND = 1000;

export function renderUsageTable(
  states: ProviderUsageState[],
  render: (state: ProviderUsageState, nameWidth: number) => string = renderProviderState,
): string {
  return renderTable(states, providerName, render);
}

export function renderUsageResults(results: UsageSummary[]): string {
  function nameFor(result: UsageSummary): string {
    return PROVIDER_NAMES[result.provider]!;
  }
  return renderTable(results, nameFor, (result, width) =>
    renderSummary(result, nameFor(result), width),
  );
}

function renderTable<T>(
  rows: T[],
  nameFor: (row: T) => string,
  render: (row: T, width: number) => string,
): string {
  if (rows.length === 0) return "";
  const nameWidth = Math.max(MIN_NAME_WIDTH, ...rows.map((row) => nameFor(row).length));
  const header = `${"".padEnd(nameWidth)}  short  shortResetsAt   long  longResetsAt`;
  return [header, ...rows.map((row) => render(row, nameWidth))].join("\n");
}

export function renderProviderState(state: ProviderUsageState, nameWidth = MIN_NAME_WIDTH): string {
  return renderSummary(summarizeProviderUsage(state), providerName(state), nameWidth);
}

function renderSummary(summary: UsageSummary, name: string, nameWidth: number): string {
  const short = formatRemaining(summary.short);
  const shortResetsAt = formatResetTime(summary.shortResetsAt);
  const long = formatRemaining(summary.long);
  const longResetsAt = formatResetTime(summary.longResetsAt);
  return `${name.padEnd(nameWidth)}  ${short.padStart(PERCENT_WIDTH)}  ${shortResetsAt.padStart(SHORT_RESET_WIDTH)}  ${long.padStart(PERCENT_WIDTH)}  ${longResetsAt.padStart(LONG_RESET_WIDTH)}`;
}

function formatResetTime(resetsAt: number | null): string {
  if (resetsAt === null) return "—";
  const date = new Date(resetsAt * MILLISECONDS_PER_SECOND);
  if (!Number.isFinite(date.getTime())) return "—";
  const [month, day, hour, minute] = [
    date.getMonth() + 1,
    date.getDate(),
    date.getHours(),
    date.getMinutes(),
  ].map((part) => String(part).padStart(2, "0"));
  return `${month}/${day} ${hour}:${minute}`;
}

function providerName(state: ProviderUsageState): string {
  return PROVIDER_NAMES[state.providerId] ?? sanitizeDisplayText(state.providerName, 80);
}

function formatRemaining(remaining: number | null): string {
  return remaining === null ? "—" : `${remaining}%`;
}
