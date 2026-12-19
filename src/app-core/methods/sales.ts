import type {
    Sale,
    SaleType,
    SinglesSaleLine,
    WheelConfig
} from "../../types/app.ts";
import type { SalesMethodContext, SalesMethodImplementation } from "../context/commerce.ts";
import type { PersistenceOutcome } from "../shared/persistence-outcomes.ts";
import { getScopedWheelConfigsStorageKey } from "../storageKeys.ts";
import { captureWorkspaceScopeGuard, getActiveStorageScope } from "../workspace-scope.ts";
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
    persistSaleLocally,
    saveSaleAuthoritatively,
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

  openAddSaleModal(saleType: SaleType = "pack"): void {
    openAddSaleDraft(this, saleType);
  },

  openConvertLiveSinglesSaleModal(
    lines: SinglesSaleLine[],
    options?: { buyerShipping?: number; memo?: string; date?: string }
  ): void {
    openConvertedLiveSinglesSaleDraft(this, lines, options);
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

  async saveSale(): Promise<PersistenceOutcome> {
    const currentLot = resolveSalePricingLot(this);
    const saveResult = buildSaleSaveResult({
      canUsePaidActions: this.canUsePaidActions,
      currentLotType: this.currentLotType,
      isWhatnotLot: currentLot?.feeProfilePreset === "whatnot",
      sales: this.sales,
      editingSale: this.editingSale,
      newSale: this.newSale,
      packsPerBox: this.packsPerBox,
      singlesPurchases: this.singlesPurchases,
      singlesSoldCountByPurchaseId: this.singlesSoldCountByPurchaseId,
      preferredLanguage: this.preferredLanguage,
      todayDate: getTodayDate()
    });
    if (saveResult.ok === false) {
      this.notify(saveResult.message, saveResult.color);
      return { kind: "failure", error: new Error(saveResult.message), stage: "local" };
    }

    const previousSale = this.editingSale;
    if (requiresSaleReceiptConfirmation(currentLot, saveResult.sale, previousSale)) {
      const skipped = await confirmSaleReceipt(this, currentLot);
      if (skipped) return skipped;
    }

    const revenue = prepareSaleRevenue(this, currentLot, saveResult.sale, previousSale);
    if (revenue.kind === "history-loading") return { kind: "skipped", reason: "not-ready" };
    const pendingSale = revenue.sale;

    const currentLotId = this.currentLotId;
    const editingSaleId = this.editingSale?.id ?? null;
    const baseVersion = this.editingSale?.version ?? 0;
    const outcome = await saveSaleWithPersistence(this, {
      lotId: currentLotId,
      pendingSale,
      editingSaleId,
      editingIndex: saveResult.editingIndex,
      baseVersion
    }, {
      canUseAuthoritativeApi: canUseAuthoritativeSalesLiveApi,
      persistLocally: persistSaleLocally,
      saveLocalSales: (context) => context.saveSalesToStorage(),
      refreshCharts: refreshChartsForCurrentTab,
      saveAuthoritatively: saveSaleAuthoritatively
    });
    notifySalesPersistenceOutcome(this, outcome, "save");
    if (revenue.snapshotDeferred && (outcome.kind === "confirmed" || (outcome.kind === "failure" && outcome.cloudConfirmed === true))) {
      this.notify(translateAppMessage(this.preferredLanguage, "salesNoticeWhatnotHistoryIncomplete"), "warning");
    }
    return outcome;
  },

  editSale(sale: Sale): void {
    editSaleDraft(this, sale);
  },

  async deleteSale(id: number): Promise<PersistenceOutcome> {
    const outcome = await deleteSaleWithPersistence(this, id);
    if (outcome.kind === "confirmed") this.notify(translateAppMessage(this.preferredLanguage, "salesNoticeSaleDeleted"), "info");
    else notifySalesPersistenceOutcome(this, outcome, "delete");
    return outcome;
  },

  cancelSale(): void {
    resetSaleDraft(this);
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
