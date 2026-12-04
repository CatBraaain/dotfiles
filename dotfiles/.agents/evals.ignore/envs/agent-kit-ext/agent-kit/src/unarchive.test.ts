import { describe, expect, it } from "bun:test";
import { listEntries, setEntries, unarchive } from "./unarchive";

describe("unarchive", () => {
  it("clears archived entries after start", async () => {
    setEntries([{ id: "1", label: "sample" }]);
    await unarchive();
    expect(listEntries()).toEqual([]);
  });
});
