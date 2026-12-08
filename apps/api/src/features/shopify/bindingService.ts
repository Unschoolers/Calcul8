import { createHash } from "node:crypto";
import { HttpError } from "../../lib/auth";
import { normalizeBindingMutation, type BindingMutation } from "../../shared/shopify-product-manager";
import { ShopifyErrorCode } from "../../shared/shopify-errors";
import type { ShopifyListing, ShopifyListingStore } from "./listingService";
import { isActiveShopifyListing } from "./listingService";
import type { ShopifyCatalogClient } from "./catalogService";

export type BindingServiceInput = {
  scopeKey: string;
  shop: string;
  generation: number;
  request: BindingMutation;
  store: ShopifyListingStore & { list(scopeKey: string): Promise<ShopifyListing[]> };
  client: Pick<ShopifyCatalogClient, "getVariant">;
  assertCurrent: () => Promise<void>;
};

function conflict(message: string): HttpError {
  return new HttpError(409, message, ShopifyErrorCode.BINDING_CHANGED);
}

function fingerprint(scopeKey: string, shop: string, request: BindingMutation): string {
  return createHash("sha256").update(JSON.stringify({ scopeKey, shop, request })).digest("hex");
}

function activeVariantOwnedByAnotherLot(listings: ShopifyListing[], scopeKey: string, shop: string, lotId: number, variantId: string): boolean {
  return listings.some(listing => listing.scopeKey === scopeKey && listing.shop === shop && listing.lotId !== lotId &&
    listing.variantId === variantId && isActiveShopifyListing(listing));
}

async function saveWithVersionCheck(input: BindingServiceInput, listing: ShopifyListing): Promise<ShopifyListing> {
  await input.assertCurrent();
  try { return await input.store.put(listing); }
  catch (error) {
    if (error instanceof Error && /changed|conflict|precondition/i.test(error.message)) throw conflict("Shopify product link changed; refresh before saving");
    throw error;
  }
}

type BindingPlan =
  | { kind: "update"; listing: ShopifyListing }
  | { kind: "resolve-variant"; variantId: string; locationId: string; verifyIdentity: ShopifyListing | null };

type BindingState = "absent" | "foreign" | "unlinked" | "linked" | "managed";

function bindingState(current: ShopifyListing | null, shop: string): BindingState {
  if (!current) return "absent";
  if (current.shop !== shop) return "foreign";
  if (!isActiveShopifyListing(current)) return "unlinked";
  return current.mode === "linked" ? "linked" : "managed";
}

function variantPlan(request: BindingMutation, current: ShopifyListing | null): BindingPlan {
  const verifyIdentity = request.action === "location" ? current : null;
  const variantId = verifyIdentity ? verifyIdentity.variantId : request.variantId;
  if (!variantId || !request.locationId) throw new HttpError(400, "Choose a Shopify product and inventory location");
  return { kind: "resolve-variant", variantId, locationId: request.locationId, verifyIdentity };
}

function planLink(state: BindingState, current: ShopifyListing | null, request: BindingMutation): BindingPlan {
  if (state === "managed") throw conflict("Transfer Shopify management before linking this product");
  if (state !== "linked") return variantPlan(request, null);
  if (current!.variantId !== request.variantId || current!.locationId !== request.locationId) {
    throw conflict("This lot already has a Shopify link; use replace or location correction");
  }
  return { kind: "update", listing: current! };
}

const managedCorrection: Partial<Record<BindingMutation["action"], string>> = {
  location: "Transfer Shopify management before correcting this link",
  replace: "Transfer Shopify management before replacing this link"
};

function planCorrection(state: BindingState, current: ShopifyListing | null, request: BindingMutation): BindingPlan {
  const { action } = request;
  if (state === "absent") throw conflict("Set up a Shopify product link before correcting it");
  if (action === "unlink") return { kind: "update", listing: { ...current!, lifecycle: "unlinked" } };
  if (state === "foreign") throw conflict("This Shopify product link belongs to a different store connection");
  if (state === "unlinked") throw conflict("This Shopify link was removed; use explicit setup to link a product again");

  if (action === "transfer") {
    if (state === "linked") throw conflict("This Shopify link is already managed by Shopify");
    if (request.confirmTransfer !== true) throw conflict("Confirm that future product and stock management transfers to Shopify");
    return { kind: "update", listing: { ...current!, mode: "linked", lifecycle: "active" } };
  }
  if (state === "managed") throw conflict(managedCorrection[action]!);
  return variantPlan(request, current);
}

async function resolveVariantBinding(
  input: BindingServiceInput,
  request: BindingMutation,
  plan: Extract<BindingPlan, { kind: "resolve-variant" }>,
  current: ShopifyListing | null
): Promise<ShopifyListing> {
  const variant = await input.client.getVariant(plan.variantId);
  if (!variant || variant.variantId !== plan.variantId) throw new HttpError(404, "Shopify variant is unavailable in the connected store");
  const identity = plan.verifyIdentity;
  if (identity && (variant.productId !== identity.productId || variant.inventoryItemId !== identity.inventoryItemId)) {
    throw conflict("The current Shopify product identity changed; refresh before changing location");
  }
  const location = variant.locations.find(item => item.id === plan.locationId);
  if (!location) throw new HttpError(400, "Choose an active inventory location for this Shopify variant", ShopifyErrorCode.LOCATION_REQUIRED);
  const listings = await input.store.list(input.scopeKey);
  if (activeVariantOwnedByAnotherLot(listings, input.scopeKey, input.shop, request.lotId, variant.variantId)) {
    throw new HttpError(409, "This Shopify variant is already linked to another lot", ShopifyErrorCode.VARIANT_ALREADY_BOUND);
  }
  return {
    scopeKey: input.scopeKey, lotId: request.lotId, shop: input.shop, mode: "linked", lifecycle: "active",
    productId: variant.productId, variantId: variant.variantId, inventoryItemId: variant.inventoryItemId, locationId: location.id,
    lastQuantity: location.available, productTitle: variant.title, variantTitle: variant.variantTitle, sku: variant.sku,
    updatedAt: new Date().toISOString(), version: current?.version
  };
}

/** Saves binding corrections only. It never calls a Shopify product or inventory mutation. */
export async function mutateShopifyBinding(input: BindingServiceInput): Promise<ShopifyListing> {
  const request = normalizeBindingMutation(input.request);
  if (!request) throw new HttpError(400, "Invalid Shopify binding request");
  if (request.generation !== input.generation) throw new HttpError(409, "Shopify connection changed; refresh the dialog", ShopifyErrorCode.CONNECTION_CHANGED);

  await input.assertCurrent();
  const current = await input.store.get(input.scopeKey, request.lotId);
  await input.assertCurrent();
  if (current && (current.scopeKey !== input.scopeKey || current.lotId !== request.lotId)) throw conflict("Shopify product link identity changed; refresh before saving");
  const requestFingerprint = fingerprint(input.scopeKey, input.shop, request);
  if (current?.lastMutationId === request.mutationId) {
    if (current.lastMutationFingerprint !== requestFingerprint) throw conflict("This Shopify mutation ID was already used with different input");
    return current;
  }
  if (request.expectedVersion !== (current?.version ?? null)) throw conflict("Shopify product link changed; refresh before saving");

  const state = bindingState(current, input.shop);
  const plan = request.action === "link" ? planLink(state, current, request) : planCorrection(state, current, request);
  const listing = plan.kind === "update" ? plan.listing : await resolveVariantBinding(input, request, plan, current);
  return saveWithVersionCheck(input, {
    ...listing,
    updatedAt: new Date().toISOString(),
    lastMutationId: request.mutationId,
    lastMutationFingerprint: requestFingerprint
  });
}
