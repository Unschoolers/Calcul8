import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiConfig } from "../../types";
import type { WhatnotLiveLine } from "./liveTypes";
const mocks = vi.hoisted(() => ({ snapshot: vi.fn(), list: vi.fn(), get: vi.fn(), upsert: vi.fn(), remove: vi.fn(), mapping: vi.fn(), line: vi.fn(), matching: vi.fn() }));
vi.mock("../../lib/cosmos/syncSnapshotRepository", () => ({ getEffectiveSyncSnapshot: mocks.snapshot }));
vi.mock("../../lib/cosmos/salesRepository", () => ({ EntityVersionConflictError: class EntityVersionConflictError extends Error {}, getSaleDocument: mocks.get, listSalesForScope: mocks.list, listWhatnotSalesForOrderItem: mocks.matching, upsertSaleDocument: mocks.upsert, deleteSaleDocument: mocks.remove }));
vi.mock("../../lib/cosmos/whatnotRepository", () => ({ getWhatnotSaleImportMappingByExternalSaleKeyHash: mocks.mapping }));
vi.mock("../../lib/cosmos/whatnotLiveRepository", () => ({ getLiveLine: mocks.line }));
import { buildLiveAllocations, hasLegacyWhatnotSale, projectLiveAllocations } from "./liveProjection";
const config = {} as ApiConfig;
const line: WhatnotLiveLine = { scopeKey: "s", sellerId: "seller", orderId: "o", itemId: "i", productId: "p", variantId: "v", sku: "", title: "Item", quantity: 1, totalCents: 100, currency: "USD", createdAt: "2026-01-01T00:00:00Z", updatedAt: "", status: "applying", allocations: [], version: 1 };
const lot = { id: 1, lotType: "bulk", sellingCurrency: "USD", boxesPurchased: 3, packsPerBox: 4, sales: [] };
beforeEach(() => { vi.resetAllMocks(); mocks.snapshot.mockResolvedValue({ lots: [lot] }); mocks.list.mockResolvedValue([]); mocks.matching.mockResolvedValue([]); mocks.get.mockResolvedValue(null); mocks.line.mockResolvedValue(line); });
describe("Whatnot live projection", () => {
  it("distributes cents exactly and rejects overselling", async () => {
    const plan = await buildLiveAllocations(config, line, [{ lotId: "1", kind: "pack", quantity: 1 }, { lotId: "1", kind: "pack", quantity: 2 }]);
    expect(plan.map(p => p.revenueCents)).toEqual([34, 66]);
    expect(new Set(plan.map(p => p.saleId)).size).toBe(2);
    await expect(buildLiveAllocations(config, line, [{ lotId: "1", kind: "box", quantity: 4 }])).rejects.toThrow(/inventory/);
    await expect(buildLiveAllocations(config, line, [{ lotId: "1", kind: "pack", quantity: 1 }], [99])).rejects.toThrow(/revenue/);
  });
  it("requires a valid singles purchase and enforces its stock", async () => {
    mocks.snapshot.mockResolvedValue({ lots: [{ id: 2, lotType: "singles", sellingCurrency: "USD", singlesPurchases: [{ id: 4, quantity: 1 }], sales: [] }] });
    await expect(buildLiveAllocations(config, line, [{ lotId: "2", kind: "single", quantity: 1 }])).rejects.toThrow();
    await expect(buildLiveAllocations(config, line, [{ lotId: "2", kind: "single", quantity: 2, singlesPurchaseEntryId: 4 }])).rejects.toThrow(/inventory/);
  });
  it("creates a single owned sale with no stock bypass and detects a collision", async () => {
    const allocations = await buildLiveAllocations(config, line, [{ lotId: "1", kind: "pack", quantity: 2 }]);
    const current = { ...line, allocations }; mocks.line.mockResolvedValue(current);
    await projectLiveAllocations(config, current);
    expect(mocks.upsert).toHaveBeenCalledOnce();
    expect(mocks.upsert.mock.calls[0][1]).toMatchObject({ sale: { price: 0.5, externalOrderItemId: "i" } });
    expect(mocks.upsert.mock.calls[0][1].trustedExternal).toBeUndefined();
    mocks.get.mockResolvedValue({ sale: { id: allocations[0].saleId }, version: 1 });
    await expect(projectLiveAllocations(config, current)).rejects.toThrow(/collision/);
  });
  it("treats old import mappings as duplicates", async () => {
    mocks.mapping.mockResolvedValue({ saleId: "1" });
    expect(await hasLegacyWhatnotSale(config, line)).toBe(true);
  });
  it("rejects currency mismatches", async () => {
    await expect(buildLiveAllocations(config, { ...line, currency: "CAD" }, [{ lotId: "1", kind: "pack", quantity: 1 }])).rejects.toThrow(/currency/);
  });
  it("rechecks and removes an owned sale when cancellation races projection", async () => {
    const allocations = await buildLiveAllocations(config, line, [{ lotId: "1", kind: "pack", quantity: 1 }]);
    const applying = { ...line, allocations }; const cancelled = { ...applying, status: "cancelled" as const, version: 2 };
    mocks.line.mockResolvedValueOnce(applying).mockResolvedValue(cancelled);
    await projectLiveAllocations(config, applying);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
  it("rejects matching legacy transaction references even when the account differs", async () => {
    mocks.matching.mockResolvedValue([{ sale: { externalTransactionRefs: [{ provider: "whatnot", accountId: "old", orderId: "o", orderItemId: "i" }] } }]);
    expect(await hasLegacyWhatnotSale(config, line)).toBe(true);
  });

  it("counts snapshot sales once and excludes a tombstoned entity", async () => {
    const sale = { id: 25, type: "box", quantity: 3, packsCount: 12 };
    mocks.snapshot.mockResolvedValue({ lots: [{ ...lot, sales: [sale] }], salesByLot: { "1": [sale] } });
    await expect(buildLiveAllocations(config, line, [{ lotId: "1", kind: "box", quantity: 1 }])).rejects.toThrow(/inventory/);
    mocks.get.mockImplementation(async (_config, _scope, _lot, id) => id === "25" ? { sale, deletedAt: "2026-01-01" } : null);
    await expect(buildLiveAllocations(config, line, [{ lotId: "1", kind: "box", quantity: 1 }])).resolves.toHaveLength(1);
  });
  it("detects snapshot imports while ignoring tombstones", async () => {
    const sale = { id: 25, externalProvider: "whatnot", externalOrderId: "o", externalOrderItemId: "i" };
    mocks.snapshot.mockResolvedValue({ lots: [lot], salesByLot: { "1": [sale] } });
    expect(await hasLegacyWhatnotSale(config, line)).toBe(true);
    mocks.get.mockResolvedValue({ sale, deletedAt: "2026-01-01" });
    expect(await hasLegacyWhatnotSale(config, line)).toBe(false);
  });
  it("rejects a snapshot sale ID collision and a changed currency before writing", async () => {
    const allocations = await buildLiveAllocations(config, line, [{ lotId: "1", kind: "pack", quantity: 1 }]);
    const current = { ...line, allocations }; mocks.line.mockResolvedValue(current);
    mocks.snapshot.mockResolvedValue({ lots: [lot], salesByLot: { "1": [{ id: allocations[0].saleId }] } });
    await expect(projectLiveAllocations(config, current)).rejects.toThrow(/collision/);
    mocks.snapshot.mockResolvedValue({ lots: [{ ...lot, sellingCurrency: "CAD" }] });
    await expect(projectLiveAllocations(config, current)).rejects.toThrow(/currency/);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("fences missing sales during rollback and refuses resurrection", async () => {
    const allocations = await buildLiveAllocations(config, line, [{ lotId: "1", kind: "pack", quantity: 1 }]);
    const current = { ...line, allocations }; mocks.line.mockResolvedValue(current);
    mocks.line.mockResolvedValue({ ...current, rollback: true });
    await projectLiveAllocations(config, current);
    expect(mocks.remove).toHaveBeenCalledOnce();
    const input = mocks.remove.mock.calls[0][1];
    expect(input.baseVersion).toBe(0);
    expect(input.missingSaleTombstone).toMatchObject({ id: allocations[0].saleId, externalProvider: "whatnot" });
    mocks.get.mockResolvedValue({ sale: input.missingSaleTombstone, deletedAt: "2026-01-01", version: 1 });
    mocks.line.mockResolvedValue(current);
    await expect(projectLiveAllocations(config, current)).rejects.toThrow(/cannot be applied/);
    expect(mocks.upsert).not.toHaveBeenCalled();
    mocks.get.mockResolvedValue(null);
    const retry = await buildLiveAllocations(config, { ...line, allocationAttempt: 1 }, [{ lotId: "1", kind: "pack", quantity: 1 }]);
    expect(retry[0].saleId).not.toBe(allocations[0].saleId);
  });

  it("limits allocation entity queries to selected lots and reads only matching snapshot candidates for duplicates", async () => {
    await buildLiveAllocations(config, line, [{ lotId: "1", kind: "pack", quantity: 1 }]);
    expect(mocks.list).toHaveBeenCalledWith(config, "s", ["1"]);
    mocks.get.mockClear(); mocks.list.mockClear();
    mocks.snapshot.mockResolvedValue({ lots: [lot], salesByLot: { "1": [{ id: 17, externalProvider: "other" }, { id: 18, externalProvider: "whatnot", externalOrderId: "o", externalOrderItemId: "i" }] } });
    expect(await hasLegacyWhatnotSale(config, line)).toBe(true);
    expect(mocks.matching).toHaveBeenCalledWith(config, "s", "o", "i");
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.get).toHaveBeenCalledWith(config, "s", "1", "18");
  });

});
