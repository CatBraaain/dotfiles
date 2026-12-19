import { findFileSorter } from "./file-sorter.ts";

const PRIORITY_NAMES = ["index.ts", "index.md", "index.mdx"];

export function prepareFileSort(bundle: string): string | undefined {
  const sorter = findFileSorter(bundle);
  if (!sorter) return;

  return `;(() => {
  if (typeof ${sorter} !== "function") return;
  const prototype = ${sorter}.prototype;
  const original = prototype.compare;
  if (typeof original !== "function") return;
  const priorityNames = new Set(${JSON.stringify(PRIORITY_NAMES)});
  prototype.compare = function (left, right) {
    if (!left.isRoot && !right.isRoot &&
        left.isDirectory === false && right.isDirectory === false &&
        this.explorerService.sortOrderConfiguration.sortOrder !== "mixed") {
      const leftPriority = priorityNames.has(left.name);
      const rightPriority = priorityNames.has(right.name);
      if (leftPriority !== rightPriority) return leftPriority ? -1 : 1;
    }
    return original.call(this, left, right);
  };
})();`;
}
