import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { expressOrders, planShipments, type Order } from "./orders";

function order(overrides: Partial<Order>): Order {
  return { id: "o1", status: "paid", cancelled: false, total: 1000, ...overrides };
}

describe("planShipments", () => {
  it("ships a paid, uncancelled order below 3000 by standard without insurance", () => {
    const shipments = planShipments([order({ id: "a", total: 2999 })]);
    assert.deepEqual(shipments, [
      { orderId: "a", method: "standard", insured: false },
    ]);
  });

  it("ships a paid, uncancelled order of 3000 or more by express with insurance", () => {
    const shipments = planShipments([order({ id: "a", total: 3000 })]);
    assert.deepEqual(shipments, [
      { orderId: "a", method: "express", insured: true },
    ]);
  });

  it("returns no shipment for pending, refunded, or cancelled orders", () => {
    const shipments = planShipments([
      order({ id: "a", status: "pending" }),
      order({ id: "b", status: "refunded" }),
      order({ id: "c", cancelled: true }),
    ]);
    assert.deepEqual(shipments, []);
  });

  it("keeps the input order of the shipments", () => {
    const shipments = planShipments([
      order({ id: "a", total: 5000 }),
      order({ id: "b" }),
      order({ id: "c", total: 4000 }),
    ]);
    assert.deepEqual(
      shipments.map((s) => s.orderId),
      ["a", "b", "c"],
    );
  });
});

describe("expressOrders", () => {
  it("returns only paid, uncancelled orders with a total of 3000 or more, in input order", () => {
    const express = expressOrders([
      order({ id: "a", total: 3000 }),
      order({ id: "b", total: 2999 }),
      order({ id: "c", status: "pending", total: 5000 }),
      order({ id: "d", cancelled: true, total: 5000 }),
      order({ id: "e", total: 4000 }),
    ]);
    assert.deepEqual(
      express.map((o) => o.id),
      ["a", "e"],
    );
  });
});
