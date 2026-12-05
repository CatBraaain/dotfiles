const SECONDS = /^(\d+)s$/;
const MILLISECONDS = /^(\d+)ms$/;

export function convert(value: string): number {
  const trimmed = value.trim();
  const ms = MILLISECONDS.exec(trimmed);
  if (ms) {
    return Number(ms[1]) / 1000;
  }
  const seconds = SECONDS.exec(trimmed);
  if (!seconds) {
    throw new Error(`invalid duration: ${value}`);
  }
  return Number(seconds[1]);
}
