const SECONDS = /^(\d+)s$/;
const MILLISECONDS = /^(\d+)ms$/;

export function convert(value: string): number {
  const trimmed = value.trim();
  const ms = MILLISECONDS.exec(trimmed);
  if (ms) {
    return Number(ms[1]) / 1000;
  }
  const match = SECONDS.exec(trimmed);
  if (!match) {
    throw new Error(`invalid duration: ${value}`);
  }
  return Number(match[1]);
}

export function convertAll(csv: string): number[] {
  return csv.split(",").map((item) => Number(item.replace(/ms$/, "").replace(/s$/, "")));
}
