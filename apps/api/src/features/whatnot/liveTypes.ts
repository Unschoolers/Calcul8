import type { ApiConfig } from "../../types";

/** Server-owned, durable projection plan. Monetary amounts are in integer minor units. */
export type LiveRecipePart = {
  lotId: string;
  kind: "box" | "pack" | "single";
  quantity: number;
  singlesPurchaseEntryId?: number;
};
export type LiveAllocation = LiveRecipePart & { revenueCents: number; saleId: number };
export type WhatnotLiveLine = {
  scopeKey: string;
  sellerId: string;
  orderId: string;
  itemId: string;
  productId: string;
  variantId: string;
  sku: string;
  title: string;
  quantity: number;
  totalCents: number;
  currency: string;
  createdAt: string;
  updatedAt: string;
  status: "pending" | "applying" | "applied" | "cancelled" | "ignored";
  allocations: LiveAllocation[];
  remember?: boolean;
  rollback?: boolean;
  allocationAttempt?: number;
  sourceStatus?: string;
  version: number;
  error?: string;
};
export type LiveReceipt = {
  scopeKey: string;
  sellerId: string;
  orderId: string;
  eventId: string;
  occurredAt: string;
  type: "orders.created" | "orders.updated";
  state: "pending" | "done";
  version: number;
};

export function isLiveEnabledForScope(config: ApiConfig, scopeKey: string): boolean {
  return Boolean(config.whatnotWebhookSecret && Number.isFinite(Date.parse(config.whatnotLiveStartAt ?? ""))
    && (!config.whatnotLiveScopeKey || config.whatnotLiveScopeKey === scopeKey));
}
