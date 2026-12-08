import { normalizeSyncLotImage } from "../../shared/sync-contracts.cjs";
import { createHash } from "node:crypto";
import type { SyncLotDto } from "../../../../../shared/sync-contracts";
import { calculateSealedBoxInventory } from "../../shared/box-inventory.cjs";
import type { InventorySale } from "./listingService";
import { ShopifyErrorCode } from "../../shared/shopify-errors.js";
import { normalizeDraftOverrides, type DraftOverrides } from "../../shared/shopify-product-manager";

export type DraftLocation = { id: string; name: string; isActive: boolean };
export type DraftPreviewInput = { scopeKey: string; shop: string; generation: number; lot: Partial<SyncLotDto> & { id: number }; sales: readonly InventorySale[]; locations: readonly DraftLocation[]; shopCurrency: string; price?: number; overrides?: DraftOverrides; variantTitle?: "Sealed box" | "Booster box"; bindingVersion?: string | null };
export type ShopifyDraftPreview = { title: string; variantTitle: "Sealed box" | "Booster box"; sku: string; price: string; currency: string; quantity: number; locations: { id: string; name: string }[]; previewToken: string };

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function shopifyDraftHandle(scopeKey: string, lotId: number): string {
  return `calcul8-created-${hash([scopeKey, lotId]).slice(0, 24)}`;
}

function invalidDraft(message: string, code: string): never {
  throw Object.assign(new Error(message), { code });
}

function validateDraftPricing(input: DraftPreviewInput, overrides: DraftOverrides | null | undefined) {
  const price = input.price ?? input.lot.boxPriceSell;
  const normalizedPrice = overrides?.price ?? (price == null || !Number.isFinite(price) ? "" : price.toFixed(2));
  if (!/^\d+\.\d{2}$/.test(normalizedPrice) || Number(normalizedPrice) <= 0) {
    invalidDraft("A positive box selling price is required", ShopifyErrorCode.PRICE_REQUIRED);
  }
  const currency = String(input.lot.sellingCurrency || "CAD").toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency) || input.shopCurrency.toUpperCase() !== currency) {
    invalidDraft("Shop currency must match the lot selling currency", ShopifyErrorCode.CURRENCY_MISMATCH);
  }
  return { price: normalizedPrice, currency };
}

function validateDraftInventory(input: DraftPreviewInput, overrides: DraftOverrides | null | undefined) {
  const inventory = calculateSealedBoxInventory({ boxesPurchased: input.lot.boxesPurchased ?? NaN, packsPerBox: input.lot.packsPerBox ?? NaN }, input.sales);
  if (!inventory.valid || !Number.isSafeInteger(inventory.sealedBoxes) || inventory.sealedBoxes < 0 || inventory.sealedBoxes > 2_147_483_647) {
    invalidDraft(`Invalid sealed-box inventory: ${inventory.error ?? "unsafe inventory"}`, ShopifyErrorCode.INVENTORY_INVALID);
  }
  const locations = input.locations
    .filter(location => location.isActive && /^gid:\/\/shopify\/Location\/\d+$/.test(location.id) && location.name.trim())
    .map(({ id, name }) => ({ id, name }))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (!locations.length) invalidDraft("Shopify needs an active inventory location", ShopifyErrorCode.LOCATION_REQUIRED);
  if (overrides && !locations.some(location => location.id === overrides.locationId)) {
    invalidDraft("Choose an active inventory location", ShopifyErrorCode.LOCATION_REQUIRED);
  }
  return { quantity: inventory.sealedBoxes, locations };
}

function nonblank(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function draftIdentity(input: DraftPreviewInput, overrides: DraftOverrides | null | undefined) {
  const { lot } = input;
  const variantTitle = input.variantTitle ?? "Booster box";
  const suffix = variantTitle === "Sealed box" ? "sealed box" : variantTitle;
  const title = overrides?.title ?? `${nonblank(lot.name) ?? `Lot ${lot.id}`} — ${suffix}`;
  if (title.length > 255) throw new Error("Shopify title cannot exceed 255 characters");
  const sku = nonblank(lot.externalSku) ?? `CALCUL8-${lot.id}-BOX`;
  const image = normalizeSyncLotImage(lot.image);
  if (lot.image && !image) throw new Error("Invalid lot image; upload a supported image and save the lot");
  return { title, variantTitle, sku, image };
}

export function buildShopifyDraftPreview(input: DraftPreviewInput): { preview: ShopifyDraftPreview; handle: string; ownershipHash: string; image?: string } {
  const { lot } = input;
  if (!Number.isSafeInteger(lot.id) || lot.id <= 0 || lot.lotType === "singles") {
    invalidDraft("A bulk lot is required", ShopifyErrorCode.LOT_UNAVAILABLE);
  }
  const overrides = input.overrides ? normalizeDraftOverrides(input.overrides) : undefined;
  if (input.overrides && !overrides) throw new Error("Invalid Shopify title, price or location");
  const pricing = validateDraftPricing(input, overrides);
  const inventory = validateDraftInventory(input, overrides);
  const { title, variantTitle, sku, image } = draftIdentity(input, overrides);
  const previewFields = { title, variantTitle, sku, ...pricing, ...inventory };
  // Preserve the preview-token field order: tokens are a contract with the client.
  const data = {
    ...(image ? { imageHash: hash(image) } : {}),
    scopeKey: input.scopeKey, shop: input.shop, generation: input.generation, lotId: lot.id,
    title, variantTitle, sku, price: pricing.price, currency: pricing.currency,
    quantity: inventory.quantity, locations: inventory.locations, locationId: overrides?.locationId,
    bindingVersion: input.bindingVersion
  };
  return {
    ...(image ? { image } : {}),
    preview: { ...previewFields, previewToken: hash(data) },
    handle: shopifyDraftHandle(input.scopeKey, lot.id),
    ownershipHash: hash([input.scopeKey, lot.id, "shopify-draft-v1"])
  };
}
