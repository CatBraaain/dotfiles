export function convert(value: string): number {
  return Number(value.replace(/s$/, ""));
}
