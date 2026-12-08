import type { BindingSummary, ShopifyBindingMode } from "../../shared/shopify-product-manager.ts";

export type ShopifyLotLink = { mode: ShopifyBindingMode; stale: boolean; disconnected: boolean; attention: boolean };
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export function isShopifyLotLink(value: unknown): value is ShopifyLotLink {
  return record(value) && (value.mode === "linked" || value.mode === "managed") &&
    typeof value.stale === "boolean" && typeof value.disconnected === "boolean" && typeof value.attention === "boolean";
}

function validMode(value: unknown): value is ShopifyBindingMode {
  return value === "linked" || value === "managed";
}

function validVersion(value: unknown): value is string {
  return typeof value === "string" && Boolean(value.trim()) && value.length <= 512;
}

function validShop(value: unknown): boolean {
  return value === null || (typeof value === "string" && /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(value));
}

function validGeneration(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function validBinding(value: unknown): value is BindingSummary["bindings"][number] {
  return record(value) && validGeneration(value.lotId) && Number(value.lotId) > 0
    && validMode(value.mode) && validVersion(value.version);
}

/** Validate a batch response before it can replace known link information. */
export function isBindingSummary(value: unknown): value is BindingSummary {
  if (!record(value) || typeof value.scopeKey !== "string" || !value.scopeKey.trim()
    || !validShop(value.shop) || !validGeneration(value.generation)
    || typeof value.generatedAt !== "string" || !Number.isFinite(Date.parse(value.generatedAt))
    || typeof value.complete !== "boolean" || typeof value.connected !== "boolean" || !Array.isArray(value.bindings)) return false;
  if (value.shop === null && (value.connected || value.bindings.length)) return false;
  if (!value.bindings.every(validBinding)) return false;
  return new Set(value.bindings.map(binding => binding.lotId)).size === value.bindings.length;
}

/** A link badge describes the known binding, never stock or order reconciliation. */
export function projectShopifyLotLink(
  summary: BindingSummary | null, lotId: number,
  connection: { shop: string | null; status: string }, stale = false, attention = false
): ShopifyLotLink | undefined {
  if (!summary || (connection.shop && connection.shop !== summary.shop)) return undefined;
  const binding = summary.bindings.find(item => item.lotId === lotId);
  if (!binding) return undefined;
  const disconnected = connection.status === "disconnected" || (!summary.connected && connection.status !== "connected");
  return { mode: binding.mode, stale: stale || disconnected || connection.status !== "connected", disconnected, attention };
}
