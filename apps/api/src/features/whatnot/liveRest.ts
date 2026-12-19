import { HttpError } from "../../lib/auth/errors";
import { decryptWhatnotAccessToken } from "../../lib/whatnot";
import type { ApiConfig, WhatnotConnectionDocument } from "../../types";

export interface WhatnotLiveItem { itemId: string; productId: string; variantId: string; sku: string; title: string; quantity: number; totalCents: number; currency: string }
export interface WhatnotLiveOrderSummary { orderId: string; status: string; createdAt: string; updatedAt: string }
export interface WhatnotLiveOrder { orderId: string; status: string; createdAt: string; updatedAt: string; items: WhatnotLiveItem[] }

export function classifyLiveOrderStatus(status: string): "active" | "cancelled" | "hold" {
  if (status === "cancelled" || status === "failed") return "cancelled";
  if (status === "pending_fulfillment" || status === "completed") return "active";
  return "hold";
}
function invalid(): never { throw new HttpError(502, "Invalid Whatnot API response."); }
function obj(value: unknown): Record<string, unknown> { if (!value || typeof value !== "object" || Array.isArray(value)) return invalid(); return value as Record<string, unknown>; }
function str(value: unknown): string { if (typeof value !== "string" || !value.trim()) return invalid(); return value; }
function date(value: unknown): string { const result = str(value); if (!Number.isFinite(Date.parse(result))) return invalid(); return result; }
function optionalString(value: unknown): string { if (value == null) return ""; if (typeof value !== "string") return invalid(); return value; }
function normalizeItem(value: unknown, orderId: string): WhatnotLiveItem {
  const item = obj(value); const purchased = obj(item.purchased_item); const price = obj(item.unit_price);
  if (str(item.order_id) !== orderId || !Number.isSafeInteger(item.quantity) || (item.quantity as number) < 1) return invalid();
  const amount = str(price.amount); const currency = str(price.currency);
  if (!/^\d+(?:\.\d{1,2})?$/.test(amount) || !/^[A-Z]{3}$/.test(currency)) return invalid();
  const [whole, fraction = ""] = amount.split(".");
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  const total = cents * (item.quantity as number);
  if (!Number.isSafeInteger(total)) return invalid();
  return { itemId: str(item.id), productId: optionalString(item.product_id), variantId: optionalString(item.variant_id), sku: optionalString(purchased.sku), title: str(purchased.title), quantity: item.quantity as number, totalCents: total, currency };
}
async function get(config: ApiConfig, accessTokenCiphertext: string, path: string, query?: URLSearchParams): Promise<unknown> {
  const base = (config.whatnotApiBaseUrl || "https://api.whatnot.com").replace(/\/+$/, "");
  const response = await fetch(`${base}/seller-api/rest/v2${path}${query ? `?${query}` : ""}`, { headers: { Authorization: `Bearer ${decryptWhatnotAccessToken(config, accessTokenCiphertext)}` }, signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new HttpError(response.status >= 500 ? 502 : response.status, "Whatnot API request failed.");
  try { return await response.json(); } catch { return invalid(); }
}
export async function fetchLiveSellerIdentity(config: ApiConfig, accessTokenCiphertext: string): Promise<{ sellerId: string; displayName: string }> {
  const user = obj(await get(config, accessTokenCiphertext, "/users/me"));
  const sellerId = str(user.id);
  const displayName = typeof user.display_name === "string" && user.display_name.trim() ? user.display_name : str(user.username);
  return { sellerId, displayName };
}
async function pages(config: ApiConfig, connection: WhatnotConnectionDocument, path: string, onPage: (rows: unknown[]) => boolean | void): Promise<void> {
  let cursor: string | undefined; const seen = new Set<string>();
  for (let pageNumber = 1; pageNumber <= 200; pageNumber++) {
    const query = new URLSearchParams({ limit: "50", reverse: "true" }); if (cursor) query.set("cursor", cursor);
    const page = obj(await get(config, connection.accessTokenCiphertext, path, query));
    if (!Array.isArray(page.data)) return invalid();
    if (onPage(page.data)) return;
    if (page.next_cursor == null) return;
    cursor = str(page.next_cursor); if (seen.has(cursor)) return invalid(); seen.add(cursor);
  }
  throw new HttpError(502, "Whatnot API pagination exceeded 200 pages.");
}
export async function fetchLiveOrder(config: ApiConfig, connection: WhatnotConnectionDocument, orderId: string): Promise<WhatnotLiveOrder> {
  if (!orderId.trim()) throw new HttpError(400, "Whatnot order ID is required.");
  const path = `/orders/${encodeURIComponent(orderId)}`;
  const order = obj(await get(config, connection.accessTokenCiphertext, path));
  if (str(order.id) !== orderId) return invalid();
  const result: WhatnotLiveOrder = { orderId, status: str(order.status), createdAt: date(order.created_at), updatedAt: date(order.updated_at), items: [] };
  const itemIds = new Set<string>();
  await pages(config, connection, `${path}/items`, (rows) => {
    for (const row of rows) {
      const item = normalizeItem(row, orderId);
      if (itemIds.has(item.itemId)) throw new HttpError(502, "Whatnot API returned a duplicate item ID.");
      itemIds.add(item.itemId);
      result.items.push(item);
    }
  });
  return result;
}
export async function listRecentLiveOrders(config: ApiConfig, connection: WhatnotConnectionDocument, createdAtGte: string): Promise<WhatnotLiveOrderSummary[]> {
  const cutoff = Date.parse(createdAtGte); if (!Number.isFinite(cutoff)) throw new HttpError(400, "Invalid Whatnot order cutoff.");
  const orders: WhatnotLiveOrderSummary[] = [];
  const orderIds = new Set<string>();
  await pages(config, connection, "/orders", (rows) => {
    for (const value of rows) {
      const order = obj(value);
      const createdAt = order.created_at == null ? "" : date(order.created_at);
      if (createdAt && Date.parse(createdAt) < cutoff) return true;
      const orderId = str(order.id);
      if (orderIds.has(orderId)) throw new HttpError(502, "Whatnot API returned a duplicate order ID.");
      orderIds.add(orderId);
      orders.push({ orderId, createdAt, updatedAt: order.updated_at == null ? "" : date(order.updated_at), status: str(order.status) });
    }
    return false;
  });
  return orders;
}
export async function listRecentLiveOrderIds(config: ApiConfig, connection: WhatnotConnectionDocument, createdAtGte: string): Promise<string[]> {
  return (await listRecentLiveOrders(config, connection, createdAtGte)).map((order) => order.orderId);
}
