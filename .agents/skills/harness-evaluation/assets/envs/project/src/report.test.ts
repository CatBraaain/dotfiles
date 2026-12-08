import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { buildReport, type Sale } from "./report";

function sale(overrides: Partial<Sale>): Sale {
  return { sku: "a-1", price: 100, quantity: 1, discount: 0, ...overrides };
}

describe("buildReport", () => {
  it("uses the upper-cased title as the first line", () => {
    const report = buildReport([], "q1 sales");
    assert.strictEqual(report.lines[0], "Q1 SALES");
  });

  it("adds one line per valid sale, formatted as `<sku>: <price * quantity>`", () => {
    const report = buildReport(
      [
        sale({ sku: "a-1", price: 100, quantity: 2 }),
        sale({ sku: "b-2", price: 300, quantity: 1 }),
      ],
      "q1",
    );
    assert.deepEqual(report.lines, ["Q1", "a-1: 200", "b-2: 300"]);
  });

  it("omits sales with quantity 0 or a negative price from lines and total", () => {
    const report = buildReport(
      [
        sale({ sku: "a-1", quantity: 0 }),
        sale({ sku: "b-2", price: -1 }),
        sale({ sku: "c-3", price: 100, quantity: 1 }),
      ],
      "q1",
    );
    assert.deepEqual(report.lines, ["Q1", "c-3: 100"]);
    assert.strictEqual(report.total, 100);
  });

  it("keeps a sale with price 0 in the lines and the total", () => {
    const report = buildReport(
      [sale({ sku: "z-9", price: 0, quantity: 2 })],
      "q1",
    );
    assert.deepEqual(report.lines, ["Q1", "z-9: 0"]);
    assert.strictEqual(report.total, 0);
  });

  it("sums price * quantity * (1 - discount) over the valid sales", () => {
    const report = buildReport(
      [
        sale({ sku: "a-1", price: 100, quantity: 2, discount: 0.25 }),
        sale({ sku: "b-2", price: 300, quantity: 1, discount: 0.5 }),
      ],
      "q1",
    );
    assert.strictEqual(report.total, 300);
  });
});
