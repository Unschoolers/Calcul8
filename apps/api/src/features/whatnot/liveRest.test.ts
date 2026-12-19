import { afterEach, describe, expect, it, vi } from "vitest";
import { encryptWhatnotTokenPayload } from "../../lib/whatnot";
import type { ApiConfig, WhatnotConnectionDocument } from "../../types";
import { classifyLiveOrderStatus, fetchLiveOrder, fetchLiveSellerIdentity, listRecentLiveOrderIds, listRecentLiveOrders } from "./liveRest";

const config = { whatnotTokenEncryptionSecret: "test-secret" } as ApiConfig;
const connection = { accessTokenCiphertext: encryptWhatnotTokenPayload(config, { access_token: "token", refresh_token: "refresh" }).accessToken } as WhatnotConnectionDocument;
const order = { id: "123456", status: "pending_fulfillment", created_at: "2026-09-21T12:00:00.000Z", updated_at: "2026-09-21T13:00:00.000Z" };
const item = { id: "987654", order_id: "123456", product_id: "4321", variant_id: "variant", purchased_item: { sku: "CHAR", title: "Charizard" }, quantity: 2, unit_price: { amount: "42.50", currency: "USD" } };
afterEach(() => vi.unstubAllGlobals());
describe("Whatnot REST live orders", () => {
  it("retrieves the REST seller identity using the encrypted OAuth token", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ id: "1234567", username: "seller", display_name: "Seller Name", can_go_live: true })));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchLiveSellerIdentity(config, connection.accessTokenCiphertext)).resolves.toEqual({ sellerId: "1234567", displayName: "Seller Name" });
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://api.whatnot.com/seller-api/rest/v2/users/me");
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer token");
  });
  it("rejects seller responses without an ID", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ display_name: "Seller" }))));
    await expect(fetchLiveSellerIdentity(config, connection.accessTokenCiphertext)).rejects.toThrow("Invalid Whatnot API response");
  });
  it("fetches every item page and computes line totals", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(order))).mockResolvedValueOnce(new Response(JSON.stringify({ data: [item], next_cursor: "next" }))).mockResolvedValueOnce(new Response(JSON.stringify({ data: [], next_cursor: null })));
    vi.stubGlobal("fetch", fetchMock);
    const result = await fetchLiveOrder(config, connection, "123456");
    expect(result.items[0]).toEqual({ itemId: "987654", productId: "4321", variantId: "variant", sku: "CHAR", title: "Charizard", quantity: 2, totalCents: 8500, currency: "USD" });
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://api.whatnot.com/seller-api/rest/v2/orders/123456");
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer token");
    expect(String(fetchMock.mock.calls[2][0])).toContain("cursor=next");
  });
  it("rejects malformed monetary values and repeating pagination cursors", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(order))).mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ ...item, unit_price: { amount: "1.234", currency: "USD" } }], next_cursor: null }))));
    await expect(fetchLiveOrder(config, connection, "123456")).rejects.toThrow("Invalid Whatnot API response");
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(JSON.stringify({ data: [], next_cursor: "repeat" }))));
    await expect(listRecentLiveOrderIds(config, connection, "2026-09-20T00:00:00Z")).rejects.toThrow("Invalid Whatnot API response");
  });
  it("returns timestamps and stops at the cutoff with newest-first pagination and a timeout", async () => {
    const old = { ...order, id: "old", created_at: "2026-09-19T12:00:00.000Z" };
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ data: [order, old], next_cursor: "more" })));
    vi.stubGlobal("fetch", fetchMock);
    expect(await listRecentLiveOrders(config, connection, "2026-09-20T00:00:00Z")).toEqual([{ orderId: order.id, createdAt: order.created_at, updatedAt: order.updated_at, status: order.status }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain("reverse=true");
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });
  it("preserves orders with nullable timestamps and continues pagination", async () => {
    const noDates = { ...order, id: "no-dates", created_at: null, updated_at: null };
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ data: [noDates], next_cursor: "next" }))).mockResolvedValueOnce(new Response(JSON.stringify({ data: [order], next_cursor: null })));
    vi.stubGlobal("fetch", fetchMock);
    expect(await listRecentLiveOrders(config, connection, "2026-09-20T00:00:00Z")).toEqual([
      { orderId: "no-dates", createdAt: "", updatedAt: "", status: order.status },
      { orderId: order.id, createdAt: order.created_at, updatedAt: order.updated_at, status: order.status }
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it("rejects duplicate order and item IDs", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ data: [order, order], next_cursor: null }))));
    await expect(listRecentLiveOrders(config, connection, "2026-09-20T00:00:00Z")).rejects.toThrow("duplicate");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(order))).mockResolvedValueOnce(new Response(JSON.stringify({ data: [item, item], next_cursor: null }))));
    await expect(fetchLiveOrder(config, connection, "123456")).rejects.toThrow("duplicate");
  });
  it("fails instead of silently truncating at the page limit", async () => {
    let page = 0;
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(JSON.stringify({ data: [], next_cursor: String(++page) }))));
    await expect(listRecentLiveOrders(config, connection, "2026-09-20T00:00:00Z")).rejects.toThrow("200 pages");
    expect(page).toBe(200);
  });
  it("paginates recent orders and classifies statuses safely", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ data: [order], next_cursor: null }))));
    expect(await listRecentLiveOrderIds(config, connection, "2026-09-20T00:00:00Z")).toEqual(["123456"]);
    expect(["pending", "pending_fulfillment", "completed", "cancelled", "failed", "new"].map(classifyLiveOrderStatus)).toEqual(["hold", "active", "active", "cancelled", "cancelled", "hold"]);
  });
});
