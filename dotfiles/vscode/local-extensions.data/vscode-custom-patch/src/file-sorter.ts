const SORTER_DECLARATION =
  /\b(?:var|let|const)\s+([$A-Za-z_][$\w]*)\s*=\s*class\s*\{\s*constructor\([^{}]*\)\s*\{\s*this\.explorerService\s*=[^{}]*?\bthis\.contextService\s*=[^{}]*\}\s*compare\(\s*([$A-Za-z_][$\w]*)\s*,\s*[$A-Za-z_][$\w]*\s*\)\s*\{\s*if\s*\(\s*\2\.isRoot\s*\)/g;

export function findFileSorter(bundle: string): string | undefined {
  const matches = [...bundle.matchAll(SORTER_DECLARATION)];
  return matches.length === 1 ? matches[0]?.[1] : undefined;
}
