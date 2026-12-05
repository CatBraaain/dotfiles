const SECONDS = /^(\d+)s$/;

export function convert(value: string): number {
  const match = SECONDS.exec(value.trim());
  if (!match) {
    throw new Error(`invalid duration: ${value}`);
  }
  return Number(match[1]);
}
