import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiConfig, WhatnotConnectionDocument } from "../../types";
import type { WhatnotLiveLine } from "./liveTypes";
const repo = vi.hoisted(() => ({
  findLiveConnection: vi.fn(), getLiveReceipt: vi.fn(), createLiveReceipt: vi.fn(), completeLiveReceipt: vi.fn(),
  getLiveLine: vi.fn(), createLiveLine: vi.fn(), replaceLiveLine: vi.fn(), listLiveLines: vi.fn(), getLiveRecipe: vi.fn(),
  saveLiveRecipe: vi.fn(), claimLiveOrderOwnership: vi.fn(), listPendingLiveReceipts: vi.fn(), listApplyingLiveLines: vi.fn(),
  listLiveConnections: vi.fn(), markLiveScopeActivated: vi.fn(), getLiveScopeActivation: vi.fn(async () => null), getLiveReconcileCheckpoint: vi.fn(), advanceLiveReconcileCheckpoint: vi.fn()
}));
const rest = vi.hoisted(() => ({ fetchLiveOrder: vi.fn(), listRecentLiveOrders: vi.fn(), classifyLiveOrderStatus: vi.fn() }));
const snapshots = vi.hoisted(() => ({ getEffectiveSyncSnapshot: vi.fn() }));
vi.mock("../../lib/cosmos/syncSnapshotRepository", () => snapshots);
const projection = vi.hoisted(() => ({ buildLiveAllocations: vi.fn(), projectLiveAllocations: vi.fn(), hasLegacyWhatnotSale: vi.fn() }));
vi.mock("../../lib/cosmos/whatnotLiveRepository", () => repo);
vi.mock("./liveRest", () => rest);
vi.mock("./liveProjection", () => projection);
vi.mock("./serviceCore", () => ({ ensureFreshWhatnotConnection: vi.fn(async (_: unknown, connection: unknown) => connection), resolveWhatnotScope: vi.fn(async () => ({ partitionKey: "scope" })) }));
vi.mock("../../lib/cosmos/whatnotRepository", () => ({ getWhatnotConnection: vi.fn(async () => null), replaceWhatnotConnectionIfUnchanged: vi.fn(), getWhatnotTargetMappingByMatchKeyHash: vi.fn(async () => null) }));
vi.mock("../shopify/reconcileService", () => ({ reconcileShopifyScope: vi.fn(async () => undefined) }));
import { receiveLiveEvent, processLiveReceipt, resolveLiveLineForActor, reconcileLiveOrders } from "./liveService";
const config = { whatnotWebhookSecret: "secret", whatnotLiveStartAt: "2026-12-01T00:00:00Z" } as ApiConfig;
const connection = { scopeKey: "scope", externalAccountId: "legacy", liveSellerId: "seller", scopes: ["read:orders"], status: "active" } as WhatnotConnectionDocument;
const receipt = { scopeKey: "scope", sellerId: "seller", orderId: "order", eventId: "event", occurredAt: "2026-12-19T01:00:00Z", type: "orders.created" as const, state: "pending" as const, version: 0 };
const item = { itemId: "item", productId: "product", variantId: "variant", sku: "sku", title: "Box", quantity: 2, totalCents: 1200, currency: "CAD" };
const order = { orderId: "order", status: "pending_fulfillment", createdAt: "2026-12-19T01:00:00Z", updatedAt: "2026-12-19T01:01:00Z", items: [item] };
let line: WhatnotLiveLine | null;
beforeEach(() => {
  vi.resetAllMocks(); line = null;
  repo.findLiveConnection.mockResolvedValue(connection);
  repo.createLiveReceipt.mockImplementation(async (_config, x) => x);
  repo.getLiveLine.mockImplementation(async () => line);
  repo.createLiveLine.mockImplementation(async (_config, value) => line ??= value);
  repo.replaceLiveLine.mockImplementation(async (_config, before, next) => { if (line?.version !== before.version) return false; line = { ...next, version: before.version + 1 }; return true; });
  repo.listLiveLines.mockImplementation(async () => line ? [line] : []);
  repo.claimLiveOrderOwnership.mockResolvedValue("live");
  repo.getLiveRecipe.mockResolvedValue(null);
  projection.hasLegacyWhatnotSale.mockResolvedValue(false);
  projection.buildLiveAllocations.mockImplementation(async (_config, _line, selection) => selection.map((p: object) => ({...p, revenueCents: 1200, saleId: 99})));
  rest.fetchLiveOrder.mockResolvedValue(order);
  snapshots.getEffectiveSyncSnapshot.mockResolvedValue(null);
  rest.classifyLiveOrderStatus.mockReturnValue("active");
});
describe("Whatnot live sales orchestration", () => {
  it("persists the signed event in the unique seller scope, never a submitted scope", async () => {
    await expect(receiveLiveEvent(config, receipt)).resolves.toEqual(receipt);
    expect(repo.createLiveReceipt).toHaveBeenCalledWith(config, receipt);
    repo.findLiveConnection.mockResolvedValue(null);
    await expect(receiveLiveEvent(config, receipt)).resolves.toBeNull();
  });
  it("unmatched sale stays pending; later manual resolve records an immutable plan and a per-unit recipe", async () => {
    await processLiveReceipt(config, receipt);
    expect(line?.status).toBe("pending");
    expect(projection.projectLiveAllocations).not.toHaveBeenCalled();
    const result = await resolveLiveLineForActor(config, "actor", { sellerId: "seller", orderId: "order", itemId: "item", version: line!.version, selection: [{ lotId: "42", kind: "box", quantity: 2 }], remember: true });
    expect(result.status).toBe("applied");
    expect(repo.saveLiveRecipe).toHaveBeenCalledWith(config, "scope", "seller", expect.any(String), [{lotId:"42",kind:"box",quantity:1}]);
  });
  it("applies remembered quantity once and reverses cancellation without reviving it", async () => {
    repo.getLiveRecipe.mockResolvedValue([{ lotId: "42", kind: "pack", quantity: 3 }]);
    await processLiveReceipt(config, receipt);
    expect(line?.status).toBe("applied");
    expect(projection.buildLiveAllocations).toHaveBeenCalledWith(config, expect.anything(), [{ lotId: "42", kind: "pack", quantity: 6 }], undefined);
    await processLiveReceipt(config, receipt);
    expect(projection.buildLiveAllocations).toHaveBeenCalledTimes(1);
    rest.classifyLiveOrderStatus.mockReturnValue("cancelled");
    await processLiveReceipt(config, receipt);
    expect(line?.status).toBe("cancelled");
    rest.classifyLiveOrderStatus.mockReturnValue("active");
    await processLiveReceipt(config, receipt);
    expect(line?.status).toBe("cancelled");
  });
  it("does not deduct when old import owns line or order predates activation", async () => {
    repo.claimLiveOrderOwnership.mockResolvedValue("import");
    await processLiveReceipt(config, receipt);
    expect(line?.status).toBe("ignored");
    expect(projection.projectLiveAllocations).not.toHaveBeenCalled();
    line = null;
    rest.fetchLiveOrder.mockResolvedValue({...order,createdAt:"2026-11-01T00:00:00Z"});
    await processLiveReceipt(config, receipt);
    expect(line).toBeNull();
  });
  it("matches a unique explicit SKU; an ambiguous SKU remains pending", async () => {
    snapshots.getEffectiveSyncSnapshot.mockResolvedValue({ lots: [{id: 1, lotType: "bulk", externalSku: "sku"}] });
    await processLiveReceipt(config, receipt);
    expect(line?.status).toBe("applied");
    expect(projection.buildLiveAllocations).toHaveBeenCalledWith(config, expect.anything(), [{ lotId: "1", kind: "box", quantity: 2 }], undefined);
    line = null;
    snapshots.getEffectiveSyncSnapshot.mockResolvedValue({lots: [{id:1,externalSku:"sku"}, {id:2,lotType:"singles",singlesPurchases:[{id:3,externalSku:"sku"}]}]});
    await processLiveReceipt(config, receipt);
    expect(line?.status).toBe("pending");
  });
  it("rolls back an interrupted allocation before a different selection can be made", async () => {
    await processLiveReceipt(config, receipt);
    const { HttpError } = await import("../../lib/auth");
    projection.projectLiveAllocations.mockRejectedValueOnce(new HttpError(409,"Insufficient inventory")).mockResolvedValueOnce(undefined);
    const result = await resolveLiveLineForActor(config,"actor",{sellerId:"seller",orderId:"order",itemId:"item",version:line!.version,selection:[{lotId:"42",kind:"box",quantity:2}],remember:false});
    expect(result.status).toBe("pending");
    expect(result.allocationAttempt).toBe(1);
    expect(result.allocations).toEqual([]);
    expect(projection.projectLiveAllocations).toHaveBeenLastCalledWith(config, expect.objectContaining({rollback:true}));
  });

  it("keeps unpaid order receipt pending until payment or cancellation", async () => {
    rest.classifyLiveOrderStatus.mockReturnValue("hold");
    await processLiveReceipt(config, receipt);
    expect(repo.completeLiveReceipt).not.toHaveBeenCalled();
    expect(line).toBeNull();
    rest.classifyLiveOrderStatus.mockReturnValue("active");
    await processLiveReceipt(config, receipt);
    expect(line?.status).toBe("pending");
    expect(repo.completeLiveReceipt).toHaveBeenCalledWith(config, receipt);
  });
  it("uses the durable catch-up checkpoint and revisits older unfulfilled orders", async () => {
    repo.listLiveConnections.mockResolvedValue([connection]);
    repo.getLiveReconcileCheckpoint.mockResolvedValue("2026-12-03T12:00:00Z");
    rest.listRecentLiveOrders.mockResolvedValue([]);
    line = {...item, scopeKey:"scope",sellerId:"seller",orderId:"order",createdAt:order.createdAt,updatedAt:order.updatedAt,status:"applied",allocations:[],version:0,sourceStatus:"pending_fulfillment"};
    rest.classifyLiveOrderStatus.mockReturnValue("cancelled");
    await reconcileLiveOrders(config,Date.parse("2026-12-19T12:00:00Z"));
    expect(rest.listRecentLiveOrders).toHaveBeenCalledWith(config,connection,"2026-12-03T11:00:00.000Z");
    expect(line?.status).toBe("cancelled");
    expect(repo.advanceLiveReconcileCheckpoint).toHaveBeenCalledWith(config,"scope","seller","2026-12-19T12:00:00.000Z");
  });

});
