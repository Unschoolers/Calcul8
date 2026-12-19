import { reportRecoverableError } from "../../../shared/recoverable-error.ts";
import type { ShopifyEditListing, ShopifyVariantSearchResult } from "../../../../types/app.ts";
import { isShopifyDraftPreview, type ShopifyDraftPreview } from "../../../../domain/shopify-draft.ts";
import { ShopifyErrorCode, ShopifyUiError, shopifyResponseUiError, shopifyUiErrorMessage, shopifyUiErrorRecovery, shopifySavedLotFieldsMatch } from "../../../../domain/shopify-ui-error.ts";
import { isShopifyStockObservation, type ShopifyStockObservation } from "../../../../../shared/shopify-stock.ts";
import { normalizeBindingMutation, normalizeDraftCreateMutation, normalizeDraftOverrides, normalizeProductDetailsMutation, type BindingAction, type BindingMutation, type BindingResult, type DraftCreateMutation, type DraftOverrides, type ProductDetailsDraft, type ProductDetailsMutation, type ProductDetailsResult } from "../../../../../shared/shopify-product-manager.ts";
import type { ConfigLotMethodImplementation, LotConfigurationContext } from "../../../context/commerce.ts";
import { fetchAuthenticatedApiResponse, isApiRequestAborted } from "../common/api-client.ts";

const shopifyEditSearchTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();
const shopifyDraftPreviewCache = new WeakMap<object, ShopifyDraftPreview>();

function shopifyVariantLabel(result: ShopifyVariantSearchResult, noSku: string): string {
  return `${result.title}${result.variantTitle && result.variantTitle !== "Default Title" ? ` · ${result.variantTitle}` : ""} · ${result.sku || noSku} · ${result.price}`;
}
function cancelShopifyEditSearchTimer(context: object): void {
  const timer = shopifyEditSearchTimers.get(context);
  if (timer) clearTimeout(timer);
  shopifyEditSearchTimers.delete(context);
}

type ShopifyEditApiScope = { activeScopeType: string; activeWorkspaceId: string | null };
function shopifyEditScopeBody(context: ShopifyEditApiScope): { workspaceId?: string } {
  return context.activeScopeType === "workspace" && context.activeWorkspaceId ? { workspaceId: context.activeWorkspaceId } : {};
}
type ShopifyEditRequestContext = { googleAuthEpoch: number; activeScopeType: string; activeWorkspaceId: string | null; currentLotId: number | null; showRenameLotModal: boolean; shopifyEditRequestRevision: number; shopifyEditSessionAuthEpoch: number | null; shopifyEditSessionScope: string; shopifyEditSessionLotId: number | null; shopifyConnectionStatus: string; shopifyConnectionShop: string | null };
function shopifyEditRequestIsOwned(context: ShopifyEditRequestContext, captured: { auth: number; scope: string; lotId: number | null; revision: number }): boolean {
  return context.showRenameLotModal && context.googleAuthEpoch === captured.auth &&
    JSON.stringify(shopifyEditScopeBody(context)) === captured.scope && context.currentLotId === captured.lotId &&
    context.shopifyEditRequestRevision === captured.revision && context.shopifyEditSessionAuthEpoch === captured.auth &&
    context.shopifyEditSessionScope === captured.scope && context.shopifyEditSessionLotId === captured.lotId;
}
function shopifyEditRequestIsCurrent(context: ShopifyEditRequestContext, captured: { auth: number; scope: string; lotId: number | null; revision: number; shop: string | null }): boolean {
  return shopifyEditRequestIsOwned(context, captured) && context.shopifyConnectionStatus === "connected" && context.shopifyConnectionShop === captured.shop;
}
function shopifyEditSessionIsCurrent(context: ShopifyEditRequestContext): boolean {
  return context.shopifyEditSessionAuthEpoch === context.googleAuthEpoch &&
    context.shopifyEditSessionScope === JSON.stringify(shopifyEditScopeBody(context)) &&
    context.shopifyEditSessionLotId === context.currentLotId;
}
export function closeShopifyEditState(context: { shopifyEditRequestRevision: number; shopifyEditLoading: boolean; shopifyEditSaving: boolean; shopifyEditSearchResults: ShopifyVariantSearchResult[]; shopifyEditSearchCompleted: boolean; shopifyEditSelectedVariantId: string | null; shopifyEditSelectedLocationId: string | null; shopifyEditError: string | null; shopifyEditRecovery: "retry" | "refresh" | "reconnect" | "none"; shopifyEditErrorOperation: "listing" | "search" | "link" | "binding" | "details" | "create" | null; shopifyEditListingStatus: "idle" | "loading" | "loaded" | "error"; shopifyEditManagerOpen: boolean; showRenameLotModal: boolean }): void {
  context.shopifyEditRequestRevision += 1;
  context.shopifyEditLoading = false;
  context.shopifyEditSaving = false;
  context.shopifyEditSearchResults = [];
  context.shopifyEditSearchCompleted = false;
  context.shopifyEditSelectedVariantId = null;
  context.shopifyEditSelectedLocationId = null;
  context.shopifyEditError = null;
  context.shopifyEditRecovery = "none";
  context.shopifyEditErrorOperation = null;
  context.shopifyEditListingStatus = "idle";
  context.shopifyEditManagerOpen = false;
  context.showRenameLotModal = false;
}
function shopifyEditErrorText(error: unknown, t: (key: string) => string, fallback: string): string { return shopifyUiErrorMessage(error, t, fallback); }

function shopifyEditOwnerScope(context: ShopifyEditRequestContext): string {
  return JSON.stringify({ auth: context.googleAuthEpoch, scope: JSON.stringify(shopifyEditScopeBody(context)), lotId: context.currentLotId, shop: context.shopifyConnectionShop });
}
function newShopifyOperationId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `shopify-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isBindingResult(value: unknown): value is BindingResult {
  if (!isRecord(value) || !("listing" in value) || (value.bindingVersion !== null && typeof value.bindingVersion !== "string")) return false;
  if (value.shop != null && typeof value.shop !== "string") return false;
  if (value.generation != null && (!Number.isSafeInteger(value.generation) || Number(value.generation) < 0)) return false;
  if (value.listing === null) return true;
  if (!isRecord(value.listing)) return false;
  return (value.listing.mode === "linked" || value.listing.mode === "managed") &&
    typeof value.listing.productId === "string" && typeof value.listing.variantId === "string" &&
    typeof value.listing.inventoryItemId === "string" && typeof value.listing.locationId === "string";
}
function scopedResult(payload: unknown, context: { shopifyEditBindingVersion: string | null; shopifyEditGeneration: number | null }, allowLegacy = false): BindingResult {
  if (isBindingResult(payload) && typeof payload.bindingVersion === "string" && payload.bindingVersion.length > 0 &&
    typeof payload.shop === "string" && Number.isSafeInteger(payload.generation)) return payload;
  if (allowLegacy && isRecord(payload) && "listing" in payload) {
    return {
      listing: (payload.listing ?? null) as BindingResult["listing"],
      bindingVersion: typeof payload.bindingVersion === "string" ? payload.bindingVersion : context.shopifyEditBindingVersion,
      ...(typeof payload.shop === "string" || payload.shop === null ? { shop: payload.shop } : {}),
      ...(Number.isSafeInteger(payload.generation) ? { generation: Number(payload.generation) } : context.shopifyEditGeneration !== null ? { generation: context.shopifyEditGeneration } : {})
    };
  }
  throw new Error("configShopifyInvalidResponse");
}
async function refreshSummaryAfterSuccess(context: { refreshShopifyBindings(): Promise<void> }): Promise<void> {
  try { await context.refreshShopifyBindings(); } catch (error) {
    reportRecoverableError("shopify.bindings.refresh-after-confirmation", error);
  }
}
function clearPendingShopifyAttempts(context: { shopifyEditPendingOwnerScope: string | null; shopifyEditPendingBindingMutation: BindingMutation | null; shopifyEditPendingDetailsMutation: ProductDetailsMutation | null; shopifyEditPendingCreateMutation: DraftCreateMutation | null; shopifyEditOperationId: string | null }, ownerScope: string): void {
  if (context.shopifyEditPendingOwnerScope && context.shopifyEditPendingOwnerScope !== ownerScope) {
    context.shopifyEditPendingBindingMutation = null;
    context.shopifyEditPendingDetailsMutation = null;
    context.shopifyEditPendingCreateMutation = null;
    context.shopifyEditOperationId = null;
    context.shopifyEditPendingOwnerScope = null;
  }
}

type ShopifyDraftEligibilityContext = ShopifyEditRequestContext & {
  activeScopeType: string;
  activeWorkspaceId: string | null;
  isCurrentWorkspaceOwner: boolean;
  isOffline: boolean;
  currentLotType: string;
  lots: Array<{ id: number; name: string; externalSku?: string; image?: string }>;
  renameLotName: string;
  renameLotExternalSku: string;
  renameLotImage: string;
  renameLotImageBusy: boolean;
  shopifyEditListing: ShopifyEditListing | null;
  shopifyEditListingStatus: "idle" | "loading" | "loaded" | "error";
  shopifyEditSaving: boolean;
};

function canCreateShopifyDraft(context: ShopifyDraftEligibilityContext): boolean {
  const lot = context.lots.find(candidate => candidate.id === context.currentLotId);
  return Boolean(lot && context.currentLotType === "bulk" && context.shopifyConnectionStatus === "connected" &&
    !context.isOffline && !context.renameLotImageBusy && !context.shopifyEditSaving && context.showRenameLotModal &&
    context.shopifyEditListingStatus === "loaded" && !context.shopifyEditListing && shopifyEditSessionIsCurrent(context) &&
    (context.activeScopeType !== "workspace" || (context.activeWorkspaceId && context.isCurrentWorkspaceOwner)) &&
    shopifySavedLotFieldsMatch({ name: lot.name, externalSku: lot.externalSku, image: lot.image }, { name: context.renameLotName, externalSku: context.renameLotExternalSku, image: context.renameLotImage }));
}

function canRecoverDraftCreate(context: LotConfigurationContext): boolean {
  const recoverableLot = context.lots.find(candidate => candidate.id === context.currentLotId);
  const canRecoverAttempt = Boolean(recoverableLot && context.currentLotType === "bulk" && context.shopifyConnectionStatus === "connected" &&
    !context.isOffline && context.showRenameLotModal && shopifyEditSessionIsCurrent(context) &&
    (context.activeScopeType !== "workspace" || (context.activeWorkspaceId && context.isCurrentWorkspaceOwner)));
  return canRecoverAttempt;
}

function prepareDraftCreateMutation(context: LotConfigurationContext, input: DraftOverrides | string, previewToken: string, ownerScope: string, legacyCall: boolean): DraftCreateMutation {
  let mutation = context.shopifyEditPendingCreateMutation;
  if (!mutation) {
    const effectiveOverrides = legacyCall
      ? { title: shopifyDraftPreviewCache.get(context)?.title ?? "", price: shopifyDraftPreviewCache.get(context)?.price ?? "", locationId: input }
      : input;
    const normalizedOverrides = normalizeDraftOverrides(effectiveOverrides);
    if (!normalizedOverrides || !/^[a-f0-9]{64}$/.test(previewToken) || !canCreateShopifyDraft(context)) {
      throw new ShopifyUiError(ShopifyErrorCode.PREVIEW_STALE, "refresh", "configShopifyDraftStalePreview");
    }
    const savedLot = context.lots.find(candidate => candidate.id === context.currentLotId);
    if (!savedLot || !shopifySavedLotFieldsMatch({ name: savedLot.name, externalSku: savedLot.externalSku, image: savedLot.image }, { name: context.renameLotName, externalSku: context.renameLotExternalSku, image: context.renameLotImage })) {
      throw new ShopifyUiError(ShopifyErrorCode.PREVIEW_STALE, "refresh", "configShopifyDraftStalePreview");
    }
    const normalized = normalizeDraftCreateMutation({
      lotId: context.currentLotId, operationId: newShopifyOperationId(), expectedVersion: context.shopifyEditBindingVersion,
      generation: context.shopifyEditGeneration ?? 0, overrides: normalizedOverrides, previewToken
    });
    if (!normalized) throw new ShopifyUiError(ShopifyErrorCode.PREVIEW_STALE, "refresh", "configShopifyDraftStalePreview");
    mutation = normalized;
    context.shopifyEditPendingCreateMutation = mutation;
    context.shopifyEditPendingOwnerScope = ownerScope;
  } else if (mutation.lotId !== context.currentLotId || context.shopifyEditPendingOwnerScope !== ownerScope) {
    throw new ShopifyUiError(ShopifyErrorCode.BINDING_CHANGED, "refresh", "configShopifyConflictError");
  }
  if (!canRecoverDraftCreate(context)) throw new ShopifyUiError(ShopifyErrorCode.PREVIEW_STALE, "refresh", "configShopifyDraftStalePreview");

  return mutation;
}

function validateDraftCreateResult(context: LotConfigurationContext, result: BindingResult, mutation: DraftCreateMutation, shop: string | null, legacyCall: boolean): NonNullable<BindingResult["listing"]> {
  const listing = result.listing;
  const resultIdentityMatches = legacyCall
    ? (result.shop == null || result.shop === shop) && (result.generation == null || result.generation === mutation.generation)
    : result.shop === shop && result.generation === mutation.generation;
  const listingShopMatches = legacyCall ? (!listing?.shop || listing.shop === shop) : listing?.shop === shop;
  if (!listing || listing.mode !== "linked" || !resultIdentityMatches || !listingShopMatches || listing.locationId !== mutation.overrides.locationId ||
    !/^gid:\/\/shopify\/Product\/\d+$/.test(listing.productId) || !/^gid:\/\/shopify\/ProductVariant\/\d+$/.test(listing.variantId) ||
    !/^gid:\/\/shopify\/InventoryItem\/\d+$/.test(String(listing.inventoryItemId ?? ""))) {
    throw new Error(context.t("configShopifyDraftInvalidResponse"));
  }
  return listing;
}

function handleDraftCreateError(context: LotConfigurationContext, captured: Parameters<typeof shopifyEditRequestIsCurrent>[1], error: unknown, definitivePreClaimFailure: boolean): void {
  if (definitivePreClaimFailure && shopifyEditRequestIsCurrent(context, captured)) {
    context.shopifyEditPendingCreateMutation = null;
    if (!context.shopifyEditPendingBindingMutation && !context.shopifyEditPendingDetailsMutation) {
      context.shopifyEditPendingOwnerScope = null;
      context.shopifyEditOperationId = null;
    }
  }
  if (shopifyEditRequestIsCurrent(context, captured)) {
    context.shopifyEditError = shopifyUiErrorMessage(error, context.t, "configShopifyDraftCreateError");
    context.shopifyEditRecovery = shopifyUiErrorRecovery(error);
    context.shopifyEditErrorOperation = "create";
  }
}

async function createShopifyDraft(this: LotConfigurationContext, overrides: DraftOverrides, previewToken: string): Promise<BindingResult>;
async function createShopifyDraft(this: LotConfigurationContext, locationId: string, previewToken: string): Promise<void>;
async function createShopifyDraft(this: LotConfigurationContext, input: DraftOverrides | string, previewToken: string): Promise<BindingResult | void> {
  if (this.shopifyEditSaving) throw new ShopifyUiError(null, "retry", "configShopifyErrorRateLimited");
  const ownerScope = shopifyEditOwnerScope(this);
  clearPendingShopifyAttempts(this, ownerScope);
  const legacyCall = typeof input === "string";
  const mutation = prepareDraftCreateMutation(this, input, previewToken, ownerScope, legacyCall);
  cancelShopifyEditSearchTimer(this);
  this.shopifyEditRequestRevision += 1;
  this.shopifyEditLoading = false;
  this.shopifyEditError = null;
  this.shopifyEditRecovery = "none";
  this.shopifyEditErrorOperation = null;
  this.shopifyEditSaving = true;
  this.shopifyEditOperationId = mutation.operationId;
  const captured = { auth: this.googleAuthEpoch, scope: JSON.stringify(shopifyEditScopeBody(this)), lotId: this.currentLotId,
    revision: this.shopifyEditRequestRevision, shop: this.shopifyConnectionShop };
  let definitivePreClaimFailure = false;
  try {
    const response = await fetchAuthenticatedApiResponse(this, "/integrations/shopify/products/create", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...shopifyEditScopeBody(this), ...mutation })
    }, { retryUnsafeMethods: true });
    if (!response.ok) {
      const error = await shopifyResponseUiError(response, this.t, "configShopifyDraftCreateError", "configShopifyDraftStalePreview");
      definitivePreClaimFailure = response.status === 400 || error.code === ShopifyErrorCode.PREVIEW_STALE;
      throw error;
    }
    const payload = await response.json() as unknown;
    const result = scopedResult(payload, this, legacyCall);
    if (!shopifyEditRequestIsCurrent(this, captured)) return legacyCall ? undefined : result;
    const listing = validateDraftCreateResult(this, result, mutation, captured.shop, legacyCall);
    this.shopifyEditListing = listing as ShopifyEditListing;
    this.shopifyEditBindingVersion = result.bindingVersion ?? listing.version ?? null;
    this.shopifyEditGeneration = result.generation ?? this.shopifyEditGeneration;
    this.shopifyEditListingStatus = "loaded";
    this.shopifyEditPendingCreateMutation = null;
    this.shopifyEditDetailsOutcome = null;
    this.shopifyEditOperationId = this.shopifyEditPendingBindingMutation?.mutationId ?? this.shopifyEditPendingDetailsMutation?.operationId ?? null;
    if (!this.shopifyEditPendingBindingMutation && !this.shopifyEditPendingDetailsMutation) this.shopifyEditPendingOwnerScope = null;
    this.shopifyEditSelectedVariantId = null;
    this.shopifyEditSelectedLocationId = null;
    this.shopifyEditSearchQuery = "";
    this.shopifyEditSearchResults = [];
    this.shopifyEditSearchCursor = null;
    this.shopifyEditSearchHasMore = false;
    this.shopifyEditSearchCompleted = false;
    await refreshSummaryAfterSuccess(this);
    return legacyCall ? undefined : result;
  } catch (error) {
    if (isApiRequestAborted(error)) throw error;
    handleDraftCreateError(this, captured, error, definitivePreClaimFailure);
    throw error;
  } finally {
    if (shopifyEditRequestIsOwned(this, captured)) this.shopifyEditSaving = false;
  }
}

function canSearchShopifyProducts(context: LotConfigurationContext): boolean {
  return !context.shopifyEditLoading && context.shopifyEditListingStatus === "loaded" && !context.shopifyEditListing &&
    context.shopifyConnectionStatus === "connected" && shopifyEditSessionIsCurrent(context);
}

function markShopifySearchEligibility(context: LotConfigurationContext, page: { matchedVariantCount?: number; excludedVariantCount?: number }): void {
  if (!context.shopifyEditSearchResults.length && (page.matchedVariantCount ?? 0) > 0 && page.excludedVariantCount === page.matchedVariantCount) {
    context.shopifyEditError = context.t("configShopifyNoEligibleResults");
    context.shopifyEditRecovery = "none";
    context.shopifyEditErrorOperation = "search";
  }
}

function validateDraftPreviewInput(context: LotConfigurationContext, overrides?: Partial<DraftOverrides>): ReturnType<typeof normalizeDraftOverrides> | null {
  if (context.shopifyEditPendingCreateMutation) {
    throw new ShopifyUiError(ShopifyErrorCode.BINDING_CHANGED, "refresh", "configShopifyConflictError");
  }
  const normalizedOverrides = overrides == null ? null : normalizeDraftOverrides(overrides);
  if (overrides != null && !normalizedOverrides) throw new ShopifyUiError(ShopifyErrorCode.PREVIEW_STALE, "refresh", "configShopifyDraftStalePreview");
  const savedLot = context.lots.find(candidate => candidate.id === context.currentLotId);
  if (savedLot && context.currentLotType === "bulk" && !shopifySavedLotFieldsMatch({ name: savedLot.name, externalSku: savedLot.externalSku, image: savedLot.image }, { name: context.renameLotName, externalSku: context.renameLotExternalSku, image: context.renameLotImage })) {
    throw new ShopifyUiError(ShopifyErrorCode.PREVIEW_STALE, "refresh", "configShopifyDraftStalePreview");
  }
  if (!canCreateShopifyDraft(context)) throw new ShopifyUiError(null, "none", "configShopifyDraftNotAvailable");
  return normalizedOverrides;
}

function handleShopifySearchError(context: LotConfigurationContext, captured: Parameters<typeof shopifyEditRequestIsCurrent>[1], error: unknown): void {
  if (isApiRequestAborted(error)) return;
  if (!shopifyEditRequestIsCurrent(context, captured)) return;
  context.shopifyEditError = shopifyEditErrorText(error, context.t, "configShopifySearchError");
  context.shopifyEditRecovery = shopifyUiErrorRecovery(error);
  context.shopifyEditErrorOperation = "search";
}

function prepareBindingMutation(context: LotConfigurationContext, request: BindingMutation): BindingMutation {
  const normalized = normalizeBindingMutation(request);
  if (!normalized || normalized.lotId !== context.currentLotId || !shopifyEditSessionIsCurrent(context) || context.shopifyConnectionStatus !== "connected") {
    throw new ShopifyUiError(ShopifyErrorCode.BINDING_CHANGED, "refresh", "configShopifyConflictError");
  }
  const pending = context.shopifyEditPendingBindingMutation;
  if (pending && JSON.stringify(pending) !== JSON.stringify(normalized)) {
    throw new ShopifyUiError(ShopifyErrorCode.BINDING_CHANGED, "refresh", "configShopifyConflictError");
  }
  if (!pending && (normalized.generation !== (context.shopifyEditGeneration ?? 0) || normalized.expectedVersion !== context.shopifyEditBindingVersion)) {
    throw new ShopifyUiError(ShopifyErrorCode.BINDING_CHANGED, "refresh", "configShopifyConflictError");
  }
  const mutation = pending ?? normalized;
  return mutation;
}

function handleBindingSaveError(context: LotConfigurationContext, captured: Parameters<typeof shopifyEditRequestIsCurrent>[1], error: unknown, definitiveNoWrite: boolean): void {
  if (shopifyEditRequestIsCurrent(context, captured)) {
    if (definitiveNoWrite) {
      context.shopifyEditPendingBindingMutation = null;
      if (!context.shopifyEditPendingDetailsMutation && !context.shopifyEditPendingCreateMutation) {
        context.shopifyEditPendingOwnerScope = null;
        context.shopifyEditOperationId = null;
      }
    }
    context.shopifyEditError = shopifyEditErrorText(error, context.t, "configShopifyLinkError");
    context.shopifyEditRecovery = shopifyUiErrorRecovery(error);
    context.shopifyEditErrorOperation = "binding";
  }
}

function applyBindingResult(context: LotConfigurationContext, result: BindingResult): void {
  context.shopifyEditListing = result.listing as ShopifyEditListing | null;
  context.shopifyEditBindingVersion = result.bindingVersion ?? result.listing?.version ?? null;
  context.shopifyEditGeneration = result.generation ?? context.shopifyEditGeneration;
  context.shopifyEditListingStatus = "loaded";
  context.shopifyEditPendingBindingMutation = null;
  context.shopifyEditOperationId = context.shopifyEditPendingDetailsMutation?.operationId ?? context.shopifyEditPendingCreateMutation?.operationId ?? null;
  if (!context.shopifyEditPendingDetailsMutation && !context.shopifyEditPendingCreateMutation) context.shopifyEditPendingOwnerScope = null;
  context.shopifyEditSelectedVariantId = null;
  context.shopifyEditSelectedLocationId = null;
  context.shopifyEditSearchResults = [];
  context.shopifyEditSearchCursor = null;
  context.shopifyEditSearchHasMore = false;
  context.shopifyEditSearchCompleted = false;
}

function prepareDetailsMutation(context: LotConfigurationContext, draft: ProductDetailsDraft, ownerScope: string): ProductDetailsMutation {
  let mutation = context.shopifyEditPendingDetailsMutation;
  if (!mutation) {
    const listing = context.shopifyEditListing;
    const expectedVersion = context.shopifyEditBindingVersion ?? listing?.version;
    if (!listing || listing.mode !== "linked" || !expectedVersion || !listing.productTitle || !listing.price || !listing.currency ||
      context.shopifyEditListingStatus !== "loaded" || context.shopifyConnectionStatus !== "connected" || !shopifyEditSessionIsCurrent(context)) {
      throw new ShopifyUiError(ShopifyErrorCode.BINDING_CHANGED, "refresh", "configShopifyConflictError");
    }
    mutation = normalizeProductDetailsMutation({
      lotId: context.currentLotId, operationId: newShopifyOperationId(), expectedVersion,
      generation: context.shopifyEditGeneration ?? 0, currency: listing.currency,
      expected: { title: listing.productTitle, price: listing.price }, draft
    });
    if (!mutation) throw new ShopifyUiError(null, "none", "configShopifyDetailsValidationError");
    context.shopifyEditPendingDetailsMutation = mutation;
    context.shopifyEditPendingOwnerScope = ownerScope;
  } else if (mutation.lotId !== context.currentLotId || context.shopifyEditPendingOwnerScope !== ownerScope) {
    throw new ShopifyUiError(ShopifyErrorCode.BINDING_CHANGED, "refresh", "configShopifyConflictError");
  }
  return mutation;
}

function parseDetailsResult(context: LotConfigurationContext, payload: unknown): ProductDetailsResult {
  if (!isRecord(payload) || !isRecord(payload.outcome) || !["confirmed", "pending", "unknown"].includes(String(payload.outcome.title)) ||
    !["confirmed", "pending", "unknown"].includes(String(payload.outcome.price))) throw new Error(context.t("configShopifyDetailsSaveError"));
  const result = scopedResult(payload, context) as ProductDetailsResult;
  result.outcome = { title: payload.outcome.title as ProductDetailsResult["outcome"]["title"], price: payload.outcome.price as ProductDetailsResult["outcome"]["price"] };
  return result;
}

function completeDetailsAttempt(context: LotConfigurationContext, captured: Parameters<typeof shopifyEditRequestIsOwned>[1], mutation: ProductDetailsMutation, result: ProductDetailsResult): void {
  if (result.outcome.title === "confirmed" && result.outcome.price === "confirmed") {
    const stillOwnsAttempt = shopifyEditRequestIsOwned(context, captured) && context.shopifyEditPendingDetailsMutation?.operationId === mutation.operationId;
    if (stillOwnsAttempt) {
      context.shopifyEditPendingDetailsMutation = null;
      context.shopifyEditOperationId = context.shopifyEditPendingBindingMutation?.mutationId ?? context.shopifyEditPendingCreateMutation?.operationId ?? null;
      if (!context.shopifyEditPendingBindingMutation && !context.shopifyEditPendingCreateMutation) context.shopifyEditPendingOwnerScope = null;
    }
  }
}

function handleDetailsSaveError(context: LotConfigurationContext, captured: Parameters<typeof shopifyEditRequestIsCurrent>[1], error: unknown): boolean {
  const detailsChanged = error instanceof ShopifyUiError && error.code === ShopifyErrorCode.DETAILS_CHANGED;
  if (detailsChanged && shopifyEditRequestIsCurrent(context, captured)) {
    context.shopifyEditPendingDetailsMutation = null;
    context.shopifyEditDetailsOutcome = null;
    context.shopifyEditOperationId = context.shopifyEditPendingBindingMutation?.mutationId ?? context.shopifyEditPendingCreateMutation?.operationId ?? null;
    if (!context.shopifyEditPendingBindingMutation && !context.shopifyEditPendingCreateMutation) context.shopifyEditPendingOwnerScope = null;
    context.shopifyEditSaving = false;
  }
  if (shopifyEditRequestIsCurrent(context, captured)) {
    context.shopifyEditError = shopifyEditErrorText(error, context.t, "configShopifyDetailsSaveError");
    context.shopifyEditRecovery = shopifyUiErrorRecovery(error);
    context.shopifyEditErrorOperation = "details";
  }
  return detailsChanged && shopifyEditRequestIsCurrent(context, captured);
}

type RefreshedShopifyListing = { listing?: ShopifyEditListing | null; bindingVersion?: string | null; generation?: number; shop?: string | null; pendingCreateMutation?: unknown; pendingDetailsMutation?: unknown; detailsOutcome?: ProductDetailsResult["outcome"] };
function applyRefreshedShopifyListing(context: LotConfigurationContext, captured: Parameters<typeof shopifyEditRequestIsCurrent>[1], payload: RefreshedShopifyListing): void {
  if (payload.shop != null && payload.shop !== captured.shop) throw new ShopifyUiError(ShopifyErrorCode.CONNECTION_CHANGED, "reconnect", "configShopifyErrorConnectionChanged");
  if (Number.isSafeInteger(payload.generation) && context.shopifyEditGeneration != null && payload.generation !== context.shopifyEditGeneration) {
    throw new ShopifyUiError(ShopifyErrorCode.CONNECTION_CHANGED, "reconnect", "configShopifyErrorConnectionChanged");
  }
  if (shopifyEditRequestIsCurrent(context, captured)) {
    context.shopifyEditListing = payload.listing ?? null;
    context.shopifyEditBindingVersion = typeof payload.bindingVersion === "string" || payload.bindingVersion === null ? payload.bindingVersion : context.shopifyEditBindingVersion;
    context.shopifyEditGeneration = Number.isSafeInteger(payload.generation) ? Number(payload.generation) : context.shopifyEditGeneration;
    restorePendingShopifyMutations(context, captured, payload);
    context.shopifyEditListingStatus = "loaded";
    if (context.shopifyEditListing) {
      context.shopifyEditSelectedVariantId = null;
      context.shopifyEditSelectedLocationId = null;
      context.shopifyEditSearchQuery = "";
      context.shopifyEditSearchResults = [];
      context.shopifyEditSearchCursor = null;
      context.shopifyEditSearchHasMore = false;
      context.shopifyEditSearchCompleted = false;
    }
  }
}

function restorePendingShopifyMutations(context: LotConfigurationContext, captured: Parameters<typeof shopifyEditRequestIsCurrent>[1], payload: RefreshedShopifyListing): void {
  const pendingCreate = normalizeDraftCreateMutation(payload.pendingCreateMutation);
  const pendingDetails = normalizeProductDetailsMutation(payload.pendingDetailsMutation);
  if (pendingCreate && pendingCreate.lotId === captured.lotId && pendingCreate.generation === context.shopifyEditGeneration &&
    pendingCreate.expectedVersion === context.shopifyEditBindingVersion && !context.shopifyEditPendingCreateMutation) {
    context.shopifyEditPendingCreateMutation = pendingCreate;
    context.shopifyEditPendingOwnerScope = shopifyEditOwnerScope(context);
    context.shopifyEditOperationId = pendingCreate.operationId;
  }
  if (pendingDetails && pendingDetails.lotId === captured.lotId && pendingDetails.generation === context.shopifyEditGeneration &&
    pendingDetails.expectedVersion === context.shopifyEditBindingVersion && !context.shopifyEditPendingDetailsMutation) {
    context.shopifyEditPendingDetailsMutation = pendingDetails;
    context.shopifyEditDetailsOutcome = payload.detailsOutcome ?? null;
    context.shopifyEditPendingOwnerScope = shopifyEditOwnerScope(context);
    context.shopifyEditOperationId = pendingDetails.operationId;
  }
}

export const shopifyEditorMethods = {
  async loadShopifyDraftPreview(overrides?: Partial<DraftOverrides>): Promise<ShopifyDraftPreview> {
    const ownerScope = shopifyEditOwnerScope(this);
    clearPendingShopifyAttempts(this, ownerScope);
    const normalizedOverrides = validateDraftPreviewInput(this, overrides);
    cancelShopifyEditSearchTimer(this);
    this.shopifyEditRequestRevision += 1;
    this.shopifyEditLoading = true;
    this.shopifyEditError = null;
    this.shopifyEditRecovery = "none";
    this.shopifyEditErrorOperation = null;
    const captured = { auth: this.googleAuthEpoch, scope: JSON.stringify(shopifyEditScopeBody(this)), lotId: this.currentLotId,
      revision: this.shopifyEditRequestRevision, shop: this.shopifyConnectionShop };
    try {
      const response = await fetchAuthenticatedApiResponse(this, "/integrations/shopify/products/create-preview", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...shopifyEditScopeBody(this), lotId: captured.lotId, manager: true,
          expectedVersion: this.shopifyEditBindingVersion, generation: this.shopifyEditGeneration ?? 0,
          ...(normalizedOverrides ? { overrides: normalizedOverrides } : {}) })
      }, { retryUnsafeMethods: true });
      if (!shopifyEditRequestIsCurrent(this, captured)) throw new ShopifyUiError(ShopifyErrorCode.PREVIEW_STALE, "refresh", "configShopifyDraftStalePreview");
      if (!response.ok) throw await shopifyResponseUiError(response, this.t, "configShopifyDraftPreviewError", "configShopifyDraftStalePreview");
      const payload = await response.json() as { preview?: unknown };
      if (!shopifyEditRequestIsCurrent(this, captured)) throw new ShopifyUiError(ShopifyErrorCode.PREVIEW_STALE, "refresh", "configShopifyDraftStalePreview");
      if (!isShopifyDraftPreview(payload.preview)) throw new Error(this.t("configShopifyDraftPreviewError"));
      if (normalizedOverrides && (payload.preview.title !== normalizedOverrides.title || payload.preview.price !== normalizedOverrides.price || !payload.preview.locations.some(location => location.id === normalizedOverrides.locationId))) {
        throw new ShopifyUiError(ShopifyErrorCode.PREVIEW_STALE, "refresh", "configShopifyDraftStalePreview");
      }
      shopifyDraftPreviewCache.set(this, payload.preview);
      return payload.preview;
    } catch (error) {
      if (isApiRequestAborted(error)) throw error;
      if (shopifyEditRequestIsCurrent(this, captured)) {
        this.shopifyEditError = shopifyEditErrorText(error, this.t, "configShopifyDraftPreviewError");
        this.shopifyEditRecovery = shopifyUiErrorRecovery(error);
        this.shopifyEditErrorOperation = "create";
      }
      throw error;
    } finally {
      if (shopifyEditRequestIsOwned(this, captured)) this.shopifyEditLoading = false;
    }
  },

  createShopifyDraft,

  async saveShopifyBinding(request: BindingMutation): Promise<BindingResult> {
    if (this.shopifyEditSaving) throw new ShopifyUiError(null, "retry", "configShopifyErrorRateLimited");
    const ownerScope = shopifyEditOwnerScope(this);
    clearPendingShopifyAttempts(this, ownerScope);
    const mutation = prepareBindingMutation(this, request);
    this.shopifyEditPendingBindingMutation = mutation;
    this.shopifyEditPendingOwnerScope = ownerScope;
    this.shopifyEditOperationId = mutation.mutationId;
    cancelShopifyEditSearchTimer(this);
    this.shopifyEditRequestRevision += 1;
    this.shopifyEditLoading = false;
    this.shopifyEditSaving = true;
    this.shopifyEditError = null;
    this.shopifyEditRecovery = "none";
    this.shopifyEditErrorOperation = null;
    const captured = { auth: this.googleAuthEpoch, scope: JSON.stringify(shopifyEditScopeBody(this)), lotId: this.currentLotId,
      revision: this.shopifyEditRequestRevision, shop: this.shopifyConnectionShop };
    let definitiveNoWrite = false;
    try {
      const response = await fetchAuthenticatedApiResponse(this, "/integrations/shopify/products/binding", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...shopifyEditScopeBody(this), ...mutation })
      }, { retryUnsafeMethods: true });
      if (!response.ok) {
        const error = await shopifyResponseUiError(response, this.t, "configShopifyLinkError");
        definitiveNoWrite = response.status === 400 || error.code === ShopifyErrorCode.VARIANT_ALREADY_BOUND || error.code === ShopifyErrorCode.LOCATION_REQUIRED;
        throw error;
      }
      const result = scopedResult(await response.json() as unknown, this);
      if (!shopifyEditRequestIsCurrent(this, captured)) return result;
      if (result.shop !== captured.shop || result.generation !== mutation.generation) throw new ShopifyUiError(ShopifyErrorCode.CONNECTION_CHANGED, "reconnect", "configShopifyErrorConnectionChanged");
      applyBindingResult(this, result);
      await refreshSummaryAfterSuccess(this);
      return result;
    } catch (error) {
      if (isApiRequestAborted(error)) throw error;
      handleBindingSaveError(this, captured, error, definitiveNoWrite);
      throw error;
    } finally {
      if (shopifyEditRequestIsOwned(this, captured)) this.shopifyEditSaving = false;
    }
  },

  async applyShopifyBinding(action: BindingAction, selection?: { variantId?: string; locationId?: string; confirmTransfer?: boolean }): Promise<BindingResult> {
    const ownerScope = shopifyEditOwnerScope(this);
    clearPendingShopifyAttempts(this, ownerScope);
    const pending = this.shopifyEditPendingBindingMutation;
    if (pending) {
      const sameSelection = pending.action === action && pending.variantId === selection?.variantId && pending.locationId === selection?.locationId &&
        Boolean(pending.confirmTransfer) === Boolean(selection?.confirmTransfer);
      if (!sameSelection) throw new ShopifyUiError(ShopifyErrorCode.BINDING_CHANGED, "refresh", "configShopifyConflictError");
      return shopifyEditorMethods.saveShopifyBinding.call(this, pending);
    }
    const request = normalizeBindingMutation({
      lotId: this.currentLotId, mutationId: newShopifyOperationId(), expectedVersion: this.shopifyEditBindingVersion,
      generation: this.shopifyEditGeneration ?? 0, action, ...selection
    });
    if (!request) {
      this.shopifyEditError = this.t("configShopifyChooseLocation");
      this.shopifyEditRecovery = "none";
      this.shopifyEditErrorOperation = "binding";
      throw new ShopifyUiError(null, "none", "configShopifyChooseLocation");
    }
    return shopifyEditorMethods.saveShopifyBinding.call(this, request);
  },

  async saveShopifyProductDetails(draft: ProductDetailsDraft): Promise<ProductDetailsResult> {
    if (this.shopifyEditSaving) throw new ShopifyUiError(null, "retry", "configShopifyErrorRateLimited");
    const ownerScope = shopifyEditOwnerScope(this);
    clearPendingShopifyAttempts(this, ownerScope);
    const mutation = prepareDetailsMutation(this, draft, ownerScope);
    cancelShopifyEditSearchTimer(this);
    this.shopifyEditRequestRevision += 1;
    this.shopifyEditLoading = false;
    this.shopifyEditSaving = true;
    this.shopifyEditError = null;
    this.shopifyEditRecovery = "none";
    this.shopifyEditErrorOperation = null;
    this.shopifyEditOperationId = mutation.operationId;
    const captured = { auth: this.googleAuthEpoch, scope: JSON.stringify(shopifyEditScopeBody(this)), lotId: this.currentLotId,
      revision: this.shopifyEditRequestRevision, shop: this.shopifyConnectionShop };
    try {
      const response = await fetchAuthenticatedApiResponse(this, "/integrations/shopify/products/details", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...shopifyEditScopeBody(this), ...mutation })
      }, { retryUnsafeMethods: true });
      if (!response.ok) throw await shopifyResponseUiError(response, this.t, "configShopifyDetailsSaveError");
      const payload = await response.json() as unknown;
      const result = parseDetailsResult(this, payload);
      if (!shopifyEditRequestIsCurrent(this, captured)) return result;
      if (result.shop !== captured.shop || result.generation !== mutation.generation) throw new ShopifyUiError(ShopifyErrorCode.CONNECTION_CHANGED, "reconnect", "configShopifyErrorConnectionChanged");
      if (!result.listing || result.listing.mode !== "linked") throw new Error(this.t("configShopifyDetailsSaveError"));
      this.shopifyEditListing = result.listing as ShopifyEditListing | null;
      this.shopifyEditBindingVersion = result.bindingVersion ?? result.listing?.version ?? this.shopifyEditBindingVersion;
      this.shopifyEditGeneration = result.generation ?? this.shopifyEditGeneration;
      this.shopifyEditDetailsOutcome = result.outcome;
      await refreshSummaryAfterSuccess(this);
      completeDetailsAttempt(this, captured, mutation, result);
      return result;
    } catch (error) {
      if (isApiRequestAborted(error)) throw error;
      if (handleDetailsSaveError(this, captured, error)) await this.refreshShopifyEditListing();
      throw error;
    } finally {
      if (shopifyEditRequestIsOwned(this, captured)) this.shopifyEditSaving = false;
    }
  },

  resetShopifyEditor(): void {
    cancelShopifyEditSearchTimer(this);
    const ownerScope = shopifyEditOwnerScope(this);
    clearPendingShopifyAttempts(this, ownerScope);
    this.shopifyEditRequestRevision += 1;
    this.shopifyEditListing = null;
    this.shopifyEditSearchQuery = "";
    this.shopifyEditSearchResults = [];
    this.shopifyEditSearchCursor = null;
    this.shopifyEditSearchHasMore = false;
    this.shopifyEditSearchCompleted = false;
    this.shopifyEditSelectedVariantId = null;
    this.shopifyEditSelectedLocationId = null;
    this.shopifyEditLoading = false;
    this.shopifyEditSaving = false;
    this.shopifyEditError = null;
    this.shopifyEditRecovery = "none";
    this.shopifyEditErrorOperation = null;
    this.shopifyEditListingStatus = "idle";
    this.shopifyEditManagerOpen = false;
    if (!this.shopifyEditPendingDetailsMutation) this.shopifyEditDetailsOutcome = null;
    this.shopifyEditOperationId = this.shopifyEditPendingBindingMutation?.mutationId ?? this.shopifyEditPendingDetailsMutation?.operationId ?? this.shopifyEditPendingCreateMutation?.operationId ?? null;
  },

  async loadShopifyLinkedStock(): Promise<ShopifyStockObservation> {
      const listing = this.shopifyEditListing;
      if (!this.showRenameLotModal || !shopifyEditSessionIsCurrent(this) || this.shopifyConnectionStatus !== "connected" || listing?.mode !== "linked") {
        throw new ShopifyUiError(null, "refresh", "configShopifyStockStaleRequest");
      }
      const captured = { auth: this.googleAuthEpoch, scope: JSON.stringify(shopifyEditScopeBody(this)), lotId: this.currentLotId,
        revision: this.shopifyEditRequestRevision, shop: this.shopifyConnectionShop };
      const response = await fetchAuthenticatedApiResponse(this, "/integrations/shopify/products/stock", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...shopifyEditScopeBody(this), lotId: this.currentLotId })
      }, { retryUnsafeMethods: true });
      if (!shopifyEditRequestIsCurrent(this, captured) || this.shopifyEditListing?.variantId !== listing.variantId || this.shopifyEditListing.locationId !== listing.locationId) {
        throw new ShopifyUiError(null, "refresh", "configShopifyStockStaleRequest");
      }
      if (!response.ok) throw await shopifyResponseUiError(response, this.t, "configShopifyStockRefreshError");
      const payload = await response.json() as { observation?: unknown };
      if (!shopifyEditRequestIsCurrent(this, captured)) throw new ShopifyUiError(null, "refresh", "configShopifyStockStaleRequest");
      if (!isShopifyStockObservation(payload.observation) || payload.observation.shop !== captured.shop || payload.observation.variantId !== listing.variantId ||
        payload.observation.inventoryItemId !== listing.inventoryItemId || payload.observation.locationId !== listing.locationId) {
        throw new Error(this.t("configShopifyStockRefreshError"));
      }
      return payload.observation;
    },

  async refreshShopifyEditListing(): Promise<void> {
    if (this.shopifyEditListingStatus === "loading" || this.shopifyConnectionStatus !== "connected" ||
      !shopifyEditSessionIsCurrent(this) || this.currentLotType === "singles") return;
    clearPendingShopifyAttempts(this, shopifyEditOwnerScope(this));
    const previousListingStatus = this.shopifyEditListingStatus;
    const previousErrorState = {
      error: this.shopifyEditError,
      recovery: this.shopifyEditRecovery,
      operation: this.shopifyEditErrorOperation
    };
    this.shopifyEditListingStatus = "loading";
    this.shopifyEditError = null;
    this.shopifyEditRecovery = "none";
    this.shopifyEditErrorOperation = null;
    this.shopifyEditRequestRevision += 1;
    const captured = { auth: this.googleAuthEpoch, scope: JSON.stringify(shopifyEditScopeBody(this)), lotId: this.currentLotId, revision: this.shopifyEditRequestRevision, shop: this.shopifyConnectionShop };
    try {
      const response = await fetchAuthenticatedApiResponse(this, "/integrations/shopify/products/listing", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...shopifyEditScopeBody(this), lotId: this.currentLotId, manager: true })
      }, { retryUnsafeMethods: true });
      if (!response.ok) throw await shopifyResponseUiError(response, this.t, "configShopifyListingLoadError");
      const payload = await response.json() as { listing?: ShopifyEditListing | null; bindingVersion?: string | null; generation?: number; shop?: string | null;
        pendingCreateMutation?: unknown; pendingDetailsMutation?: unknown; detailsOutcome?: ProductDetailsResult["outcome"] };
      applyRefreshedShopifyListing(this, captured, payload);
      } catch (error) {
        if (isApiRequestAborted(error)) {
          if (shopifyEditRequestIsCurrent(this, captured)) {
            this.shopifyEditListingStatus = previousListingStatus;
            this.shopifyEditError = previousErrorState.error;
            this.shopifyEditRecovery = previousErrorState.recovery;
            this.shopifyEditErrorOperation = previousErrorState.operation;
          }
          return;
        }
        if (shopifyEditRequestIsCurrent(this, captured)) {
          this.shopifyEditListingStatus = "error";
          this.shopifyEditError = shopifyEditErrorText(error, this.t, "configShopifyListingLoadError"); this.shopifyEditRecovery = shopifyUiErrorRecovery(error); this.shopifyEditErrorOperation = "listing";
        }
      } finally {
        if (shopifyEditRequestIsOwned(this, captured) && !shopifyEditRequestIsCurrent(this, captured)) {
          this.shopifyEditListingStatus = "error";
          this.shopifyEditError = this.t("configShopifyErrorConnectionChanged"); this.shopifyEditRecovery = "refresh"; this.shopifyEditErrorOperation = "listing";
        }
      }
    },

  onShopifyEditQueryChange(value: string): void {
      if (this.shopifyEditSearchResults.some((result) => value === shopifyVariantLabel(result, this.t("configShopifyNoSku")))) return;
      cancelShopifyEditSearchTimer(this);
      this.shopifyEditSearchQuery = value;
      this.shopifyEditError = null;
      this.shopifyEditRecovery = "none";
      this.shopifyEditErrorOperation = null;
      this.shopifyEditRequestRevision += 1;
      this.shopifyEditLoading = false;
      this.shopifyEditSearchResults = [];
      this.shopifyEditSearchCursor = null;
      this.shopifyEditSearchHasMore = false;
      this.shopifyEditSearchCompleted = false;
      this.shopifyEditSelectedVariantId = null;
      this.shopifyEditSelectedLocationId = null;
      if (value.trim().length >= 2) {
        const scheduledRevision = this.shopifyEditRequestRevision;
        shopifyEditSearchTimers.set(this, setTimeout(() => {
          shopifyEditSearchTimers.delete(this);
          if (this.showRenameLotModal && this.shopifyEditRequestRevision === scheduledRevision) {
            void shopifyEditorMethods.searchShopifyEditProducts.call(this, false);
          }
        }, 300));
      }
    },

  restoreShopifyEditSelection(selection: { query: string; variantId: string | null; locationId: string | null; product: ShopifyVariantSearchResult | null }): void {
      if (this.shopifyEditSaving || !this.showRenameLotModal || !shopifyEditSessionIsCurrent(this)) return;
      cancelShopifyEditSearchTimer(this);
      this.shopifyEditRequestRevision += 1;
      this.shopifyEditLoading = false;
      this.shopifyEditSearchQuery = selection.query;
      this.shopifyEditSearchResults = selection.product ? [selection.product] : [];
      this.shopifyEditSearchCursor = null;
      this.shopifyEditSearchHasMore = false;
      this.shopifyEditSearchCompleted = Boolean(selection.product);
      this.shopifyEditSelectedVariantId = selection.variantId;
      this.shopifyEditSelectedLocationId = selection.locationId;
      this.shopifyEditError = null;
      this.shopifyEditRecovery = "none";
      this.shopifyEditErrorOperation = null;
    },

  selectShopifyEditVariant(variantId: string): void {
      if (!variantId) {
        this.shopifyEditSelectedVariantId = null;
        this.shopifyEditSelectedLocationId = null;
        cancelShopifyEditSearchTimer(this);
        this.shopifyEditSearchQuery = "";
        this.shopifyEditSearchResults = [];
        this.shopifyEditSearchCursor = null;
        this.shopifyEditSearchHasMore = false;
        this.shopifyEditSearchCompleted = false;
        this.shopifyEditRequestRevision += 1;
        this.shopifyEditLoading = false;
        return;
      }
      const selected = this.shopifyEditSearchResults.find((result) => result.variantId === variantId);
      this.shopifyEditSelectedVariantId = selected?.variantId ?? null;
      this.shopifyEditSelectedLocationId = selected?.locations.length === 1 ? selected.locations[0]!.id : null;
    },

  selectShopifyEditLocation(locationId: string): void {
      const selected = this.shopifyEditSearchResults.find((result) => result.variantId === this.shopifyEditSelectedVariantId);
      this.shopifyEditSelectedLocationId = selected?.locations.some((location) => location.id === locationId) ? locationId : null;
    },

  async searchShopifyEditProducts(loadMore = false): Promise<void> {
      if (!canSearchShopifyProducts(this)) return;
      const query = this.shopifyEditSearchQuery.trim();
      if (query.length < 2) return;
      if (loadMore && (!this.shopifyEditSearchHasMore || !this.shopifyEditSearchCursor)) return;
      if (!loadMore) {
        this.shopifyEditSearchResults = [];
        this.shopifyEditSearchCursor = null;
        this.shopifyEditSearchHasMore = false;
        this.shopifyEditSelectedVariantId = null;
        this.shopifyEditSelectedLocationId = null;
      }
      this.shopifyEditError = null;
      this.shopifyEditRecovery = "none";
      this.shopifyEditErrorOperation = null;
      this.shopifyEditLoading = true;
      this.shopifyEditRequestRevision += 1;
      const captured = { auth: this.googleAuthEpoch, scope: JSON.stringify(shopifyEditScopeBody(this)), lotId: this.currentLotId, revision: this.shopifyEditRequestRevision, shop: this.shopifyConnectionShop };
      try {
        const response = await fetchAuthenticatedApiResponse(this, "/integrations/shopify/products/search", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...shopifyEditScopeBody(this), query, ...(loadMore && this.shopifyEditSearchCursor ? { after: this.shopifyEditSearchCursor } : {}) })
        }, { retryUnsafeMethods: true });
        if (!response.ok) throw await shopifyResponseUiError(response, this.t, "configShopifySearchError");
        const page = await response.json() as { variants: ShopifyVariantSearchResult[]; matchedVariantCount?: number; excludedVariantCount?: number; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
        if (!shopifyEditRequestIsCurrent(this, captured)) return;
        this.shopifyEditSearchResults = loadMore ? [...this.shopifyEditSearchResults, ...page.variants] : page.variants;
        this.shopifyEditSearchHasMore = page.pageInfo.hasNextPage;
        this.shopifyEditSearchCursor = page.pageInfo.endCursor;
        this.shopifyEditSearchCompleted = true;
        markShopifySearchEligibility(this, page);
      } catch (error) {
        handleShopifySearchError(this, captured, error);
      } finally {
        if (shopifyEditRequestIsOwned(this, captured)) this.shopifyEditLoading = false;
      }
    }
} satisfies Pick<ConfigLotMethodImplementation,
  | "loadShopifyDraftPreview" | "createShopifyDraft" | "refreshShopifyEditListing" | "loadShopifyLinkedStock"
  | "onShopifyEditQueryChange" | "restoreShopifyEditSelection" | "selectShopifyEditVariant"
  | "selectShopifyEditLocation" | "searchShopifyEditProducts" | "saveShopifyBinding"
  | "applyShopifyBinding" | "saveShopifyProductDetails" | "resetShopifyEditor"
> & ThisType<LotConfigurationContext>;
