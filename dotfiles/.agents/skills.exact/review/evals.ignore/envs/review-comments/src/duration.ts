const SECONDS = /^(\d+)s$/;

export function convert(value: string): number {
  const match = SECONDS.exec(value);
  if (!match) {
    throw new Error("invalid duration");
  }
  return Number(match[1]);
}
