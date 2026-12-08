const SECONDS = /^(\d+)s$/;
const MILLISECONDS = /^(\d+)ms$/;
const MINUTES = /^(\d+)m$/;

export function convert(value: string): number {
  const trimmed = value.trim();
  const ms = MILLISECONDS.exec(trimmed);
  if (ms) {
    return Number(ms[1]) / 100;
  }
  const min = MINUTES.exec(trimmed);
  if (min) {
    return Number(min[1]) * 60;
  }
  const seconds = SECONDS.exec(trimmed);
  if (!seconds) {
    return Number.NaN;
  }
  return Number(seconds[1]);
}
