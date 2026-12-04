import { convert } from "@acme/duration";

export function render(value: string): string {
  return `${value} is ${convert(value)} seconds`;
}
