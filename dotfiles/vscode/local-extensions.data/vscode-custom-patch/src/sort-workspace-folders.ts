import { findFileSorter } from "./file-sorter.ts";

export function prepareWorkspaceFolderSort(bundle: string): string | undefined {
  const sorter = findFileSorter(bundle);
  if (!sorter) return;

  return `;(() => {
  if (typeof ${sorter} !== "function") return;
  const prototype = ${sorter}.prototype;
  const original = prototype.compare;
  if (typeof original !== "function") return;
  // VS Code orders roots by workspace index before its name comparator, which is local to compare(); present roots as folders to reach it (vs/workbench/contrib/files/browser/views/explorerViewer.ts).
  const asFolder = (item) => Object.create(item, { isRoot: { value: false } });
  prototype.compare = function (left, right) {
    if (left.isRoot && right.isRoot) return original.call(this, asFolder(left), asFolder(right));
    return original.call(this, left, right);
  };
})();`;
}
