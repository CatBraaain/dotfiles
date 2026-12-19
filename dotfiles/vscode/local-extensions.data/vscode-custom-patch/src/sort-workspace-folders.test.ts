import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { it } from "bun:test";
import { prepareWorkspaceFolderSort } from "./sort-workspace-folders.ts";

const source = `
var $sorter = class {
  constructor(explorerService, contextService) {
    this.explorerService = explorerService;
    this.contextService = contextService;
  }
  compare(left, right) {
    if (left.isRoot) {
      if (right.isRoot) return this.contextService.index(left) - this.contextService.index(right);
      return -1;
    }
    if (right.isRoot) return 1;
    if (this.explorerService.sortOrderConfiguration.reverse) [left, right] = [right, left];
    return left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
  }
};
globalThis.Sorter = $sorter;
`;

class Root {
  constructor(name: string, index: number) {
    this._name = name;
    this._index = index;
  }
  get name(): string {
    return this._name;
  }
  get isRoot(): boolean {
    return true;
  }
  get isDirectory(): boolean {
    return true;
  }
}

const entry = (name: string) => ({ name, isRoot: false, isDirectory: false });

const items = [
  new Root("zeta", 0),
  entry("b.ts"),
  new Root("alpha", 1),
  entry("c.md"),
  new Root("Beta", 2),
  entry("a.ts"),
];

it("orders workspace folders by name instead of workspace order", () => {
  const withoutPatch = namesAfterSort({ patched: false });
  const withPatch = namesAfterSort();

  assert.deepEqual(withoutPatch, ["zeta", "alpha", "Beta", "a.ts", "b.ts", "c.md"]);
  assert.deepEqual(withPatch, ["alpha", "Beta", "zeta", "a.ts", "b.ts", "c.md"]);
});

it("keeps the reversed order for workspace folders like files", () => {
  assert.deepEqual(namesAfterSort({ reverse: true }), [
    "zeta",
    "Beta",
    "alpha",
    "c.md",
    "b.ts",
    "a.ts",
  ]);
});

it("leaves the workspace order when the sorter is missing", () => {
  assert.equal(
    prepareWorkspaceFolderSort(source.replace("this.contextService =", "this.otherService =")),
    undefined,
  );
});

function namesAfterSort({ reverse = false, patched = true } = {}): string[] {
  const patch = prepareWorkspaceFolderSort(source);
  assert.ok(patch);
  const { Sorter } = runInNewContext(`${source}\n${patched ? patch : ""}\n({ Sorter });`);
  const sorter = new Sorter(
    { sortOrderConfiguration: { reverse } },
    { index: (root: Root) => root._index },
  );
  return items.toSorted((left, right) => sorter.compare(left, right)).map(({ name }) => name);
}
