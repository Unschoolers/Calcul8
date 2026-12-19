import { beforeEach, expect, test, vi } from "vitest";
import type { ApiConfig } from "../../types";
import type { LiveReceipt, WhatnotLiveLine } from "../../features/whatnot/liveTypes";

const docs = new Map<string, Record<string, unknown>>();
let revision = 0;
let lastQuery = "";
vi.mock("./core", () => ({
  getContainers: () => ({ entitlements: {
    items: {
      create: async (doc: Record<string, unknown>) => { const key = `${doc.userId}:${doc.id}`; if (docs.has(key)) throw { statusCode: 409 }; const resource = { ...doc, _etag: `v${++revision}` }; docs.set(key, resource); return { resource }; },
      upsert: async (doc: Record<string, unknown>) => { const resource = { ...doc, _etag: `v${++revision}` }; docs.set(`${doc.userId}:${doc.id}`, resource); return { resource }; },
      query: (spec: { query: string; parameters: { name: string; value: string | number }[] }, options: { partitionKey?: string }) => ({ fetchAll: async () => { lastQuery = spec.query; const p = Object.fromEntries(spec.parameters.map(x => [x.name, x.value])); return { resources: [...docs.values()].filter(d => (!options.partitionKey || d.userId === options.partitionKey) && d.docType === p["@type"] && (!p["@scopeKey"] || d.scopeKey === p["@scopeKey"]) && (!p["@sellerId"] || (d.sellerId ?? d.liveSellerId) === p["@sellerId"]) && (!p["@orderId"] || d.orderId === p["@orderId"]) && (!p["@status"] || d.status === p["@status"]) && (!p["@state"] || d.state === p["@state"]) && (!p["@status0"] || Object.entries(p).some(([k, v]) => k.startsWith("@status") && d.status === v))).slice(0, p["@limit"] === undefined ? undefined : Number(p["@limit"])) }; } })
    },
    item: (id: string, partition: string) => ({
      read: async () => ({ resource: docs.get(`${partition}:${id}`) }),
      replace: async (doc: Record<string, unknown>, options: { accessCondition: { condition: string } }) => { const key = `${partition}:${id}`; if (docs.get(key)?._etag !== options.accessCondition.condition) throw { statusCode: 412 }; const resource = { ...doc, _etag: `v${++revision}` }; docs.set(key, resource); return { resource }; }
    })
  } }),
  withCosmosRetry: async (fn: () => Promise<unknown>) => fn(),
  isNotFoundError: (error: { statusCode?: number }) => error.statusCode === 404,
  isConflictError: (error: { statusCode?: number }) => error.statusCode === 409,
  isPreconditionFailedError: (error: { statusCode?: number }) => error.statusCode === 412
}));
import { advanceLiveReconcileCheckpoint, claimLiveOrderOwnership, completeLiveReceipt, getLiveReconcileCheckpoint, getLiveScopeActivation, markLiveScopeActivated, createLiveLine, createLiveReceipt, findLiveConnection, getLiveLine, getLiveRecipe, listApplyingLiveLines, listLiveLines, listPendingLiveReceipts, replaceLiveLine, saveLiveRecipe } from "./whatnotLiveRepository";
const config = {} as ApiConfig;
const line: WhatnotLiveLine = { scopeKey: "scope", sellerId: "seller", orderId: "order", itemId: "item:/", productId: "p", variantId: "v", sku: "s", title: "t", quantity: 1, totalCents: 100, currency: "USD", createdAt: "now", updatedAt: "now", status: "pending", allocations: [], version: 0 };
const receipt: LiveReceipt = { scopeKey: "scope", sellerId: "seller", orderId: "order", eventId: "event:/", occurredAt: "now", type: "orders.created", state: "pending", version: 0 };
beforeEach(() => { docs.clear(); revision = 0; lastQuery = ""; });

test("line creation is idempotent and transitions require the current version", async () => {
  await createLiveLine(config, line);
  expect((await createLiveLine(config, { ...line, title: "duplicate" })).title).toBe("t");
  expect(await getLiveLine(config, "other", "seller", "order", "item:/")).toBeNull();
  expect(await replaceLiveLine(config, line, { ...line, status: "applying" })).toBe(true);
  expect(await replaceLiveLine(config, line, { ...line, status: "applied" })).toBe(false);
  expect((await getLiveLine(config, "scope", "seller", "order", "item:/"))?.version).toBe(1);
  expect(await listApplyingLiveLines(config)).toHaveLength(1);
  expect(await listLiveLines(config, "scope", { statuses: ["pending"] })).toHaveLength(0);
  expect(await listLiveLines(config, "scope", { statuses: ["applying"], sellerId: "seller" })).toHaveLength(1);
  expect([...docs.values()][0]?.id).toMatch(/^whatnot_live_line:[a-f0-9]{64}$/);
  await expect(replaceLiveLine(config, line, { ...line, scopeKey: "other" })).rejects.toThrow(/identity/);
});
test("receipts are idempotent and completion is conditional", async () => {
  await createLiveReceipt(config, receipt);
  await createLiveReceipt(config, { ...receipt, orderId: "other" });
  expect(await listPendingLiveReceipts(config)).toHaveLength(1);
  expect(lastQuery).toContain("ORDER BY c.occurredAt ASC");
  expect(await completeLiveReceipt(config, receipt)).toBe(true);
  expect(await completeLiveReceipt(config, receipt)).toBe(false);
  expect(await listPendingLiveReceipts(config)).toHaveLength(0);
});
test("recipes are scoped and seller lookup rejects ambiguous connections", async () => {
  const recipe = [{ lotId: "lot", kind: "box" as const, quantity: 1 }];
  await saveLiveRecipe(config, "scope", "seller", "product:/", recipe);
  expect(await getLiveRecipe(config, "scope", "seller", "product:/")).toEqual(recipe);
  expect(await getLiveRecipe(config, "other", "seller", "product:/")).toBeNull();
  const connection = { docType: "whatnot_connection", status: "active", externalAccountId: "legacy", liveSellerId: "seller", scopeKey: "scope", userId: "scope" };
  docs.set("a", connection);
  expect(await findLiveConnection(config, "seller")).toEqual(connection);
  expect(await findLiveConnection(config, "legacy")).toBeNull();
  docs.set("b", { ...connection, scopeKey: "other", userId: "other" });
  await expect(findLiveConnection(config, "seller")).rejects.toThrow(/multiple/i);
});

test("ownership is first-writer-wins across workflows and isolated by scope", async () => {
  expect(await claimLiveOrderOwnership(config, "scope", "order", "item", "import")).toBe("import");
  expect(await claimLiveOrderOwnership(config, "scope", "order", "item", "live")).toBe("import");
  expect(await claimLiveOrderOwnership(config, "other", "order", "item", "live")).toBe("live");
});

test("activation retains the earliest start and is isolated per scope", async () => {
  expect(await getLiveScopeActivation(config, "scope")).toBeNull();
  await markLiveScopeActivated(config, "scope", "2026-02-01T00:00:00Z");
  await markLiveScopeActivated(config, "scope", "2026-01-01T00:00:00Z");
  await markLiveScopeActivated(config, "scope", "2026-03-01T00:00:00Z");
  expect(await getLiveScopeActivation(config, "scope")).toBe("2026-01-01T00:00:00Z");
  expect(await getLiveScopeActivation(config, "other")).toBeNull();
});
test("recovery and scoped lists do not silently truncate at 100", async () => {
  for (let i = 0; i < 125; i++) {
    await createLiveReceipt(config, { ...receipt, eventId: String(i) });
    await createLiveLine(config, { ...line, itemId: String(i), status: "applying" });
  }
  expect(await listPendingLiveReceipts(config)).toHaveLength(125);
  expect(lastQuery).not.toContain("TOP");
  expect(await listApplyingLiveLines(config)).toHaveLength(125);
  expect(await listLiveLines(config, "scope")).toHaveLength(125);
  expect(await listLiveLines(config, "scope", { limit: 10 })).toHaveLength(10);
});

test("reconciliation checkpoint advances monotonically per seller and scope", async () => {
  expect(await getLiveReconcileCheckpoint(config, "scope", "seller")).toBeNull();
  await advanceLiveReconcileCheckpoint(config, "scope", "seller", "2026-01-02T00:00:00Z");
  await advanceLiveReconcileCheckpoint(config, "scope", "seller", "2026-01-01T00:00:00Z");
  expect(await getLiveReconcileCheckpoint(config, "scope", "seller")).toBe("2026-01-02T00:00:00Z");
  await advanceLiveReconcileCheckpoint(config, "scope", "seller", "2026-01-03T00:00:00Z");
  expect(await getLiveReconcileCheckpoint(config, "scope", "seller")).toBe("2026-01-03T00:00:00Z");
  expect(await getLiveReconcileCheckpoint(config, "scope", "other")).toBeNull();
  await expect(advanceLiveReconcileCheckpoint(config, "scope", "seller", "bad")).rejects.toThrow(/invalid/i);
});
