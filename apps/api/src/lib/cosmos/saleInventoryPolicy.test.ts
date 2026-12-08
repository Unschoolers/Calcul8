import assert from "node:assert/strict";
import { test } from "vitest";
import { validateSalesTransition } from "./saleInventoryPolicy";

type StoredRecord = Record<string, unknown>;
const ledger = (...sales: StoredRecord[]) => new Map(sales.map((sale, index) => [String(index), sale]));
const singles = { lotType: "singles", singlesPurchases: [{ id: 1, quantity: 2 }, { id: 2, quantity: 2 }] };
const pack = (quantity: number, singlesPurchaseEntryId?: number) => ({ type: "pack", quantity, packsCount: quantity, singlesPurchaseEntryId });

test("singles accounting enforces both linked and unlinked capacities", () => {
  assert.doesNotThrow(() => validateSalesTransition(singles, ledger(), ledger(pack(2, 1), pack(2))));
  assert.throws(() => validateSalesTransition(singles, ledger(), ledger(pack(3, 1))), /available singles inventory/);
  assert.throws(() => validateSalesTransition(singles, ledger(), ledger(pack(2, 1), pack(3))), /available singles inventory/);
  assert.throws(() => validateSalesTransition(singles, ledger(), ledger(pack(1, 9))), /does not exist/);
});

test("historically oversold singles may decrease but cannot move consumption between purchases", () => {
  const before = ledger(pack(3, 1));
  assert.doesNotThrow(() => validateSalesTransition(singles, before, ledger(pack(2, 1))));
  assert.throws(() => validateSalesTransition(singles, before, ledger(pack(2, 1), pack(1, 2))), /cannot increase historical/);
});

test("nonphysical wheel sales are excluded while physical prizes consume inventory", () => {
  assert.doesNotThrow(() => validateSalesTransition(singles, ledger(), ledger({ type: "wheel", quantity: 1, packsCount: 0 }, pack(2, 1), pack(2, 2))));
  assert.throws(() => validateSalesTransition(singles, ledger(), ledger({ type: "wheel", quantity: 1, packsCount: 1, singlesItems: [{ quantity: 0 }] })), /at least one unit/);
});

test("unsafe capacity and aggregated consumption fail closed", () => {
  const huge = { lotType: "singles", singlesPurchases: [{ id: 1, quantity: Number.MAX_SAFE_INTEGER }] };
  assert.throws(() => validateSalesTransition(huge, ledger(), ledger(pack(Number.MAX_SAFE_INTEGER), pack(1))), /invalid inventory consumption/);
  assert.throws(() => validateSalesTransition({ lotType: "singles", singlesPurchases: [{ id: 1, quantity: Number.MAX_SAFE_INTEGER }, { id: 2, quantity: 1 }] }, ledger(), ledger()), /configuration is invalid/);
});

test("bulk accounting preserves distinct sealed and opened capacity", () => {
  const bulk = { lotType: "bulk", boxesPurchased: 1, packsPerBox: 16 };
  const box = { type: "box", quantity: 1, packsCount: 16 };
  assert.doesNotThrow(() => validateSalesTransition(bulk, ledger(), ledger(pack(16))));
  assert.throws(() => validateSalesTransition(bulk, ledger(), ledger(box, pack(1))), /available lot inventory/);
});
