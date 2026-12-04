export function convert(value: string): number {
  return Number(value.replace(/s$/, ""));
}

export function describe(value: string): string {
  return `${value} is ${convert(value)} seconds`;
}
