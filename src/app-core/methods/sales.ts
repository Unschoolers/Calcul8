import type {
    NewSaleDraft,
    Sale,
    SaleEditorConflict,
    SaleType,
    SinglesSaleLine,
    WheelConfig
} from "../../types/app.ts";
import type { SalesMethodContext, SalesMethodImplementation } from "../context/commerce.ts";
import type { PersistenceOutcome } from "../shared/persistence-outcomes.ts";
import { getScopedWheelConfigsStorageKey } from "../storageKeys.ts";
import { captureWorkspaceScopeGuard, getActiveStorageScope, resolveWorkspaceScopeContext } from "../workspace-scope.ts";
import { getTodayDate } from "./config-shared.ts";
import { translateAppMessage } from "../i18n/index.ts";
import { confirmSaleReceipt, requiresSaleReceiptConfirmation } from "./sale-receipt-policy.ts";
import { prepareSaleRevenue, resolveSalePricingLot } from "./sale-revenue-preparation.ts";
import { initPortfolioCharts, initSalesChartDisplay } from "./sales-charts.ts";
import { buildSaleSaveResult } from "./sales-core.ts";
import {
    addSinglesSaleDraftLine,
    applySinglesSaleLineCardSelection,
    applySinglesSaleLineQuantityChange,
    changeNewSaleType,
    computeSinglesSaleLineMaxQuantity,
    editSaleDraft,
    openAddSaleDraft,
    openConvertedLiveSinglesSaleDraft,
    removeSinglesSaleDraftLine,
    resetSaleDraft,
    syncSinglesSaleDraftSummary
} from "./sales-draft.ts";
import {
    cacheAuthoritativeSales,
    fetchAuthoritativeSales,
    saveAuthoritativeSale
} from "./lot-sales-api.ts";
import { canUseAuthoritativeSalesLiveApi } from "./entity-api-shared.ts";
import {
    deleteSaleWithPersistence,
    recoverSaleConflict,
    saveSaleWithPersistence
} from "./sales-persistence.ts";
import {
    refreshChartsForCurrentTab
} from "./sales-ui-helpers.ts";
import { normalizeWheelConfigs } from "../shared/normalize-wheel-config.ts";
import { restoreStoredWheelConfigSelection } from "../shared/wheel-config-selection.ts";
import { upsertById } from "../shared/collection-updaters.ts";
import { persistSalesCacheToStorage } from "../shared/sales-cache-storage.ts";
import { cacheRootLotSales, replaceRootLotSales } from "../shared/sales-root-state.ts";
import {
  clearStorageReadFailure,
  clearStorageWriteFailure,
  markStorageReadFailure,
  markStorageWriteFailure
} from "../storage-health.ts";

const saleDraftScopes = new WeakMap<NewSaleDraft, () => boolean>();
const newSaleIds = new WeakMap<NewSaleDraft, number>();

function captureSaleEditorScope(context: SalesMethodContext): () => boolean {
  const lotId = context.currentLotId;
  const isCurrentScope = captureWorkspaceScopeGuard(context);
  return () => isCurrentScope() && context.currentLotId === lotId;
}

function startSaleEditorSession(context: SalesMethodContext): void {
  context.saleEditorConflict = null;
  context.saleEditorValidation = null;
  saleDraftScopes.set(context.newSale, captureSaleEditorScope(context));
}

function updateSaleConflict(
  context: SalesMethodContext,
  outcome: Extract<PersistenceOutcome, { kind: "conflict" }>,
  pendingSaleId: number
): void {
  const latest = outcome.latestState === "loaded"
    ? context.sales.find((sale) => sale.id === pendingSaleId) ?? null
    : null;
  const state: SaleEditorConflict["state"] = outcome.latestState === "unavailable" ? "unavailable"
    : context.editingSale ? latest ? "review" : "deleted"
    : latest ? "existing" : "review";
  context.saleEditorConflict = {
    state,
    pendingSaleId,
    latest: latest ? { ...latest, singlesItems: latest.singlesItems?.map((line) => ({ ...line })) } : null,
    cacheFailed: outcome.cacheFailure !== undefined
  };
}

function salesConflictMessageKey(outcome: Extract<PersistenceOutcome, { kind: "conflict" }>, action: "save" | "delete"): string {
  if (action === "save") {
    if (outcome.cacheFailure !== undefined) return "salesNoticeSaveConflictCacheFailed";
    return outcome.latestState === "loaded" ? "salesNoticeSaveConflictLoaded" : "salesNoticeSaveConflictLoadFailed";
  }
  if (outcome.cacheFailure !== undefined) return "salesNoticeDeleteConflictCacheFailed";
  return outcome.latestState === "loaded" ? "salesNoticeDeleteConflictLoaded" : "salesNoticeDeleteConflictLoadFailed";
}

async function saveWheelSaleAuthoritatively(context: SalesMethodContext, lotId: number, sale: Sale, isCurrentScope: () => boolean): Promise<boolean> {
  let savedSale: Sale;
  try {
    savedSale = await saveAuthoritativeSale(context, lotId, sale, 0);
  } catch (error) {
    if (!isCurrentScope()) return false;
    // A previous write may have succeeded while its response was lost.
    const latest = await fetchAuthoritativeSales(context, lotId).catch(() => null);
    if (!isCurrentScope()) return false;
    const existing = latest?.find(entry => entry.id === sale.id && entry.mutationId === `wheel-sale:${sale.id}`);
    if (!existing) throw error;
    savedSale = existing;
  }
  if (!isCurrentScope()) return false;
  const sales = upsertById(
    context.currentLotId === lotId ? context.sales : context.loadSalesForLotId(lotId), savedSale
  );
  replaceRootLotSales(context, lotId, sales);
  try {
    cacheAuthoritativeSales(context, lotId, sales);
  } catch {
    // The authoritative write succeeded; a cache failure must not cause another sale.
    context.notify(translateAppMessage(context.preferredLanguage, "salesNoticeWheelCloudCacheFailed"), "warning");
  }
  return true;
}

function notifySalesPersistenceOutcome(
  context: { preferredLanguage?: string; notify(message: string, color?: string): void },
  outcome: PersistenceOutcome,
  action: "save" | "delete"
): void {
  if (outcome.kind === "conflict") {
    const key = salesConflictMessageKey(outcome, action);
    context.notify(translateAppMessage(context.preferredLanguage, key), "warning");
    return;
  }
  if (outcome.kind !== "failure") return;
  const message = outcome.cloudConfirmed
    ? translateAppMessage(context.preferredLanguage, action === "save"
      ? "salesNoticeSaveCloudConfirmedCacheFailed"
      : "salesNoticeDeleteCloudConfirmedCacheFailed")
    : outcome.error instanceof Error && outcome.error.message.trim()
      ? outcome.error.message
      : translateAppMessage(context.preferredLanguage, action === "save" ? "salesNoticeSaveFailed" : "salesNoticeDeleteFailed");
  context.notify(message, "error");
}

function applySaleEditorOutcome(
  context: SalesMethodContext,
  outcome: PersistenceOutcome,
  saleId: number,
  isOriginatingDraft: () => boolean
): void {
  if (outcome.kind === "conflict" && isOriginatingDraft()) {
    updateSaleConflict(context, outcome, saleId);
    if (context.showAddSaleModal) return;
  }
  if (outcome.kind === "skipped" && outcome.reason === "unavailable" && isOriginatingDraft()) {
    context.saleEditorValidation = {
      message: translateAppMessage(context.preferredLanguage, "saleEditorConflictOffline")
    };
  }
  notifySalesPersistenceOutcome(context, outcome, "save");
}

function ensureStableNewSaleId(draft: NewSaleDraft, sale: Sale): void {
  const id = newSaleIds.get(draft) ?? sale.id;
  newSaleIds.set(draft, id);
  sale.id = id;
}

async function persistSaleEditorDraft(
  context: SalesMethodContext,
  previousSale: Sale | null,
  isOriginatingDraft: () => boolean,
  isCurrentScope: () => boolean
): Promise<PersistenceOutcome> {
  const currentLot = resolveSalePricingLot(context);
  const saveResult = buildSaleSaveResult({
    canUsePaidActions: context.canUsePaidActions,
    currentLotType: context.currentLotType,
    isWhatnotLot: currentLot?.feeProfilePreset === "whatnot",
    currentLotId: context.currentLotId,
    scopeKey: resolveWorkspaceScopeContext(context).scopeKey,
    boxesPurchased: context.boxesPurchased,
    sales: context.sales,
    editingSale: previousSale,
    newSale: context.newSale,
    packsPerBox: context.packsPerBox,
    singlesPurchases: context.singlesPurchases,
    singlesSoldCountByPurchaseId: context.singlesSoldCountByPurchaseId,
    preferredLanguage: context.preferredLanguage,
    todayDate: getTodayDate()
  });
  if (saveResult.ok === false) {
    context.saleEditorValidation = saveResult;
    if (!context.showAddSaleModal) context.notify(saveResult.message, saveResult.color);
    return { kind: "failure", error: new Error(saveResult.message), stage: "local" };
  }

  saleDraftScopes.set(context.newSale, isCurrentScope);
  if (requiresSaleReceiptConfirmation(currentLot, saveResult.sale, previousSale)) {
    const skipped = await confirmSaleReceipt(context, currentLot);
    if (skipped) return skipped;
  }

  if (!isOriginatingDraft()) return { kind: "skipped", reason: "stale-scope" };
  if (!previousSale) ensureStableNewSaleId(context.newSale, saveResult.sale);

  const revenue = prepareSaleRevenue(context, currentLot, saveResult.sale, previousSale);
  if (revenue.kind === "history-loading") return { kind: "skipped", reason: "not-ready" };
  const pendingSale = revenue.sale;

  const outcome = await saveSaleWithPersistence(context, {
    lotId: context.currentLotId,
    pendingSale,
    editingSaleId: previousSale?.id ?? null,
    editingIndex: saveResult.editingIndex,
    baseVersion: previousSale?.version ?? 0,
    requireAuthoritative: Boolean(context.saleEditorConflict)
  });
  applySaleEditorOutcome(context, outcome, pendingSale.id, isOriginatingDraft);
  if (isCurrentScope() && revenue.snapshotDeferred && (outcome.kind === "confirmed" || (outcome.kind === "failure" && outcome.cloudConfirmed === true))) {
    context.notify(translateAppMessage(context.preferredLanguage, "salesNoticeWhatnotHistoryIncomplete"), "warning");
  }
  return outcome;
}

export const salesMethods = {
  loadSalesFromStorage(): void {
    if (!this.currentLotId) return;

    try {
      this.sales = this.loadSalesForLotId(this.currentLotId);
    } catch (error) {
      console.error("Failed to load sales:", error);
      this.sales = [];
    }
  },

  getAllSalesByLotId(lotIds: number[] | null = null): Map<number, Sale[]> {
    const targetLotIds = Array.isArray(lotIds) && lotIds.length > 0
      ? lotIds
      : this.lots.map((lot) => lot.id);
    const uniqueLotIds = Array.from(new Set(
      targetLotIds
        .map((lotId) => Number(lotId))
        .filter((lotId) => Number.isFinite(lotId) && lotId > 0)
    ));

    return new Map(
      uniqueLotIds.map((lotId) => [
        lotId,
        this.currentLotId === lotId
          ? [...this.sales]
          : this.loadSalesForLotId(lotId)
      ] as const)
    );
  },

  saveSalesToStorage(): Promise<PersistenceOutcome> {
    if (!this.currentLotId) return Promise.resolve({ kind: "skipped", reason: "no-lot" });

    const scope = getActiveStorageScope(this);
    const storageKey = this.getSalesStorageKey(this.currentLotId);
    try {
      persistSalesCacheToStorage(this, this.currentLotId, this.sales);
      // Keep the root cache in sync without reassigning `sales` from inside the `sales` watcher.
      cacheRootLotSales(this, this.currentLotId, this.sales);
      clearStorageWriteFailure(this, scope, storageKey);
      return Promise.resolve({ kind: "confirmed", persistence: "local", cache: "saved", cloud: "unavailable" });
    } catch (error) {
      console.error("Failed to save sales:", error);
      if (markStorageWriteFailure(this, scope, storageKey)) {
        this.notify(translateAppMessage(this.preferredLanguage, "salesNoticeStorageWriteFailed"), "error");
      }
      return Promise.resolve({ kind: "failure", error, stage: "local" });
    }
  },

  openAddSaleModal(saleType: SaleType = "pack", options?: { liveUnitPrice: number }): void {
    if (options) {
      if (!this.currentLotId || this.currentLotType !== "bulk" || !this.canUsePaidActions
        || !Number.isFinite(options.liveUnitPrice) || options.liveUnitPrice < 0) return;
      openAddSaleDraft(this, saleType, {
        origin: { lotId: this.currentLotId, scopeKey: resolveWorkspaceScopeContext(this).scopeKey },
        unitPrice: options.liveUnitPrice
      });
    } else {
      openAddSaleDraft(this, saleType);
    }
    startSaleEditorSession(this);
  },

  openConvertLiveSinglesSaleModal(
    lines: SinglesSaleLine[],
    options?: { buyerShipping?: number; memo?: string; date?: string }
  ): void {
    const draft = this.newSale;
    openConvertedLiveSinglesSaleDraft(this, lines, options);
    if (this.newSale !== draft) startSaleEditorSession(this);
  },

  onNewSaleTypeChange(type: SaleType): void {
    changeNewSaleType(this, type);
  },

  onSinglesSaleCardSelectionChange(value: number | null): void {
    if (this.currentLotType !== "singles") return;
    applySinglesSaleLineCardSelection(this, 0, value);
  },

  addSinglesSaleLine(): void {
    if (this.currentLotType !== "singles") return;
    addSinglesSaleDraftLine(this);
  },

  removeSinglesSaleLine(lineIndex: number): void {
    if (this.currentLotType !== "singles") return;
    removeSinglesSaleDraftLine(this, lineIndex);
  },

  getSinglesSaleLineMaxQuantity(lineIndex: number): number | null {
    if (this.currentLotType !== "singles") return null;
    return computeSinglesSaleLineMaxQuantity(this, lineIndex);
  },

  onSinglesSaleLineCardSelectionChange(lineIndex: number, value: number | null): void {
    if (this.currentLotType !== "singles") return;
    applySinglesSaleLineCardSelection(this, lineIndex, value);
  },

  onSinglesSaleLineQuantityChange(lineIndex: number, value?: number | string | null): void {
    if (this.currentLotType !== "singles") return;
    applySinglesSaleLineQuantityChange(this, lineIndex, value);
  },

  onSinglesSaleLinePriceChange(): void {
    if (this.currentLotType !== "singles") return;
    syncSinglesSaleDraftSummary(this);
  },

  async saveSale(reviewedConflict = false): Promise<PersistenceOutcome> {
    if (this.saleEditorBusy) return { kind: "skipped", reason: "duplicate" };
    const conflict = this.saleEditorConflict;
    if (reviewedConflict !== Boolean(conflict) || (conflict && conflict.state !== "review")) {
      return { kind: "skipped", reason: "not-ready" };
    }
    const draft = this.newSale;
    const isCurrentScope = saleDraftScopes.get(draft) ?? captureSaleEditorScope(this);
    const isOriginatingDraft = () => isCurrentScope() && this.newSale === draft;
    if (!isCurrentScope()) {
      this.saleEditorValidation = {
        message: translateAppMessage(this.preferredLanguage, "saleEditorDraftScopeChanged")
      };
      return { kind: "skipped", reason: "stale-scope" };
    }

    this.saleEditorBusy = true;
    this.saleEditorValidation = null;
    try {
      return await persistSaleEditorDraft(this, conflict ? conflict.latest : this.editingSale, isOriginatingDraft, isCurrentScope);
    } finally {
      this.saleEditorBusy = false;
    }
  },

  async refreshSaleConflict(): Promise<void> {
    const conflict = this.saleEditorConflict;
    const lotId = this.currentLotId;
    if (this.saleEditorBusy || !lotId || !conflict || conflict.state !== "unavailable") return;
    const draft = this.newSale;
    const isCurrentScope = saleDraftScopes.get(draft) ?? captureSaleEditorScope(this);
    if (!isCurrentScope()) {
      this.saleEditorValidation = {
        message: translateAppMessage(this.preferredLanguage, "saleEditorDraftScopeChanged")
      };
      return;
    }
    const isOriginatingDraft = () => isCurrentScope() && this.newSale === draft;
    this.saleEditorBusy = true;
    try {
      const outcome = await recoverSaleConflict(this, lotId, {
        fetchSales: fetchAuthoritativeSales,
        cacheSales: cacheAuthoritativeSales
      }, isCurrentScope);
      if (!isOriginatingDraft() || outcome.kind !== "conflict") return;
      updateSaleConflict(this, outcome, conflict.pendingSaleId);
      if (outcome.latestState === "loaded") refreshChartsForCurrentTab(this);
    } finally {
      this.saleEditorBusy = false;
    }
  },

  editSale(sale: Sale): void {
    editSaleDraft(this, sale);
    startSaleEditorSession(this);
  },

  async deleteSale(id: number): Promise<PersistenceOutcome> {
    const outcome = await deleteSaleWithPersistence(this, id);
    if (outcome.kind === "confirmed") this.notify(translateAppMessage(this.preferredLanguage, "salesNoticeSaleDeleted"), "info");
    else notifySalesPersistenceOutcome(this, outcome, "delete");
    return outcome;
  },

  cancelSale(): void {
    resetSaleDraft(this);
    this.saleEditorConflict = null;
    this.saleEditorValidation = null;
  },

  initSalesChart(): void {
    initSalesChartDisplay(this);
  },

  initPortfolioChart(): void {
    initPortfolioCharts(this);
  },

  async addWheelSaleToLot(lotId: number, sale: Sale): Promise<boolean> {
    const isCurrentScope = captureWorkspaceScopeGuard(this);
    try {
      if (canUseAuthoritativeSalesLiveApi()) {
        if (!await saveWheelSaleAuthoritatively(this, lotId, sale, isCurrentScope)) return false;
      } else {
        const sales = upsertById(
          this.currentLotId === lotId ? this.sales : this.loadSalesForLotId(lotId), sale
        );
        persistSalesCacheToStorage(this, lotId, sales);
        replaceRootLotSales(this, lotId, sales);
      }
      if (this.currentLotId === lotId) refreshChartsForCurrentTab(this);
      this.notify(translateAppMessage(this.preferredLanguage, "salesNoticeWheelSaleRecorded"), "success");
      return true;
    } catch (error) {
      console.warn("[whatfees] Failed to record wheel sale", error);
      if (isCurrentScope()) this.notify(translateAppMessage(this.preferredLanguage, "salesNoticeWheelSaleFailed"), "error");
      return false;
    }
  },

  loadWheelFromStorage(): void {
    this.wheelConfigs = [];
    this.activeWheelConfigId = null;

    const storageScope = getActiveStorageScope(this);
    const configsStorageKey = getScopedWheelConfigsStorageKey(storageScope);
    try {
      const raw = localStorage.getItem(configsStorageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as WheelConfig[];
        if (!Array.isArray(parsed)) {
          throw new Error("Stored wheel configuration must be an array.");
        }
        if (parsed.length > 0) {
          this.wheelConfigs = normalizeWheelConfigs(parsed, this.lots);
          this.activeWheelConfigId = restoreStoredWheelConfigSelection(localStorage, storageScope, this.wheelConfigs);
        }
      }
      clearStorageReadFailure(this, storageScope, configsStorageKey);
    } catch {
      if (markStorageReadFailure(this, storageScope, configsStorageKey)) {
        this.notify(translateAppMessage(this.preferredLanguage, "salesNoticeWheelConfigDamaged"), "warning");
      }
    }

  },

  saveWheelConfigsToStorage(): void {
    const storageScope = getActiveStorageScope(this);
    const storageKey = getScopedWheelConfigsStorageKey(storageScope);
    try {
      localStorage.setItem(
        storageKey,
        JSON.stringify(this.wheelConfigs)
      );
      clearStorageWriteFailure(this, storageScope, storageKey);
    } catch {
      if (markStorageWriteFailure(this, storageScope, storageKey)) {
        this.notify(translateAppMessage(this.preferredLanguage, "salesNoticeWheelStorageWriteFailed"), "error");
      }
    }
  }
} satisfies SalesMethodImplementation;
