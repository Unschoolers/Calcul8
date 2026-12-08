import { createHash } from "node:crypto";
import type { SyncLotDto } from "../../../../../shared/sync-contracts";
import { calculateSealedBoxInventory } from "../../shared/box-inventory.cjs";
import type { ShopifyManagerListing } from "../../shared/shopify-product-manager";

export type ShopifyListing = ShopifyManagerListing;
export type ShopifyListingStore = {
  get(scopeKey: string, lotId: number): Promise<ShopifyListing | null>;
  put(listing: ShopifyListing): Promise<ShopifyListing>;
};
export type ShopifyListingClient = {
  upsertBoxProduct(input: {
    id?: string; variantId?: string; handle: string; title: string; sku: string;
    price: string; active: boolean; locationId?: string; beforeMutation?: () => Promise<void>;
  }): Promise<{ productId: string; variantId: string; inventoryItemId: string; locationId: string }>;
  activateProduct(productId: string, beforeMutation?: () => Promise<void>): Promise<void>;
  pauseProduct(productId: string, beforeMutation?: () => Promise<void>): Promise<void>;
  ensureOrderWebhooks(callbackUrl: string, beforeMutation?: () => Promise<void>): Promise<void>;
  setAvailable(input: { inventoryItemId: string; locationId: string; quantity: number; previousQuantity: number; beforeMutation?: () => Promise<void> }): Promise<void>;
};
export type InventorySale = { type: string; quantity: number; packsCount: number };

/** Old persisted records omit lifecycle; treat them as active during the additive migration. */
export function isActiveShopifyListing(listing: ShopifyListing | null): boolean {
  return Boolean(listing && listing.lifecycle !== "unlinked");
}

export function shopifyBoxHandle(scopeKey: string, lotId: number): string {
  return `calcul8-box-${createHash("sha256").update(`${scopeKey}:${lotId}`).digest("hex").slice(0, 24)}`;
}

type ReconcileResult = { status: "skipped" | "published" | "paused" | "linked"; sealedBoxes: number };
type ReconcileInput = {
  scopeKey: string; shop: string; lot: SyncLotDto; sales: readonly InventorySale[];
  store: ShopifyListingStore; client: ShopifyListingClient;
  beforeMutation?: () => Promise<void>;
};
type ManagedPlan = {
  kind: "managed";
  quantity: number;
  enabled: boolean;
  product: Parameters<ShopifyListingClient["upsertBoxProduct"]>[0];
  previousQuantity: number;
  previousUpdatedAt: string;
  version: ShopifyListing["version"];
};
type ReconcilePlan = ManagedPlan | { kind: "complete"; result: ReconcileResult };

function skipped(): ReconcilePlan {
  return { kind: "complete", result: { status: "skipped", sealedBoxes: 0 } };
}

function nonblank(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function managedPrice(value: unknown, enabled: boolean): string {
  const valid = typeof value === "number" && Number.isFinite(value) && value > 0;
  if (!valid && enabled) throw new Error("A positive box selling price is required");
  return valid ? value.toFixed(2) : "0.00";
}

/** The product's editable presentation is independent of stock and remote identity. */
function boxProductDetails(lot: SyncLotDto, enabled: boolean): Pick<ManagedPlan["product"], "title" | "sku" | "price"> {
  return {
    title: `${nonblank(lot.name) ?? `Lot ${lot.id}`} — sealed box`,
    sku: nonblank(lot.externalSku) ?? `CALCUL8-${lot.id}-BOX`,
    price: managedPrice(lot.boxPriceSell, enabled)
  };
}

/** Disabled listings always publish zero stock; enabled listings must have valid inventory. */
function managedQuantity(lot: SyncLotDto, sales: readonly InventorySale[], enabled: boolean): number {
  if (!enabled) return 0;
  const inventory = calculateSealedBoxInventory({ boxesPurchased: lot.boxesPurchased ?? NaN, packsPerBox: lot.packsPerBox ?? NaN }, sales);
  if (!inventory.valid) throw new Error(`Invalid sealed-box inventory: ${inventory.error}`);
  return inventory.sealedBoxes;
}

/** Decide whether reconciliation owns this product before issuing any provider mutations. */
function planBoxListing(input: ReconcileInput, previous: ShopifyListing | null): ReconcilePlan {
  const { scopeKey, shop, lot, sales } = input;
  // A tombstone suppresses delayed snapshots even if the store changed.
  if (previous?.lifecycle === "unlinked") return skipped();
  const existing = previous?.shop === shop ? previous : null;
  if (previous?.mode === "linked") return existing
    ? { kind: "complete", result: { status: "linked", sealedBoxes: existing.lastQuantity } }
    : skipped();

  const enabled = lot.shopifyEnabled === true && lot.lotType !== "singles";
  if (!enabled && !existing) return skipped();
  const quantity = managedQuantity(lot, sales, enabled);
  // A new listing has no remote product identity or stock history.
  const prior = existing ?? { productId: undefined, variantId: undefined, locationId: undefined, lastQuantity: 0, updatedAt: new Date(0).toISOString() };
  return {
    kind: "managed",
    enabled,
    quantity,
    product: {
      id: prior.productId,
      variantId: prior.variantId,
      handle: shopifyBoxHandle(scopeKey, lot.id),
      ...boxProductDetails(lot, enabled),
      active: enabled && Boolean(existing),
      locationId: prior.locationId
    },
    previousQuantity: prior.lastQuantity ?? 0,
    previousUpdatedAt: prior.updatedAt ?? new Date(0).toISOString(),
    version: previous?.version
  };
}

export async function reconcileBoxListing(input: ReconcileInput): Promise<ReconcileResult> {
  const { scopeKey, shop, lot, store, client } = input;
  const plan = planBoxListing(input, await store.get(scopeKey, lot.id));
  if (plan.kind === "complete") return plan.result;
  const ids = await client.upsertBoxProduct(plan.product);
  // The Shopify product identity is separate from the editable marketplace SKU.
  const listing: ShopifyListing = {
    scopeKey, lotId: lot.id, shop, productId: ids.productId, variantId: ids.variantId,
    inventoryItemId: ids.inventoryItemId, locationId: ids.locationId,
    lastQuantity: plan.previousQuantity, updatedAt: plan.previousUpdatedAt,
    version: plan.version, lifecycle: "active"
  };
  await input.beforeMutation?.();
  const stored = await store.put(listing);
  await client.setAvailable({ inventoryItemId: listing.inventoryItemId, locationId: listing.locationId, quantity: plan.quantity, previousQuantity: plan.previousQuantity });
  if (plan.enabled) await client.activateProduct(listing.productId);
  await input.beforeMutation?.();
  await store.put({ ...stored, lastQuantity: plan.quantity, updatedAt: new Date().toISOString() });
  return { status: plan.enabled ? "published" : "paused", sealedBoxes: plan.quantity };
}
