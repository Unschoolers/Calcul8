import type { FirstInventoryPurchaseDraft, Lot, LotSetup, SinglesCatalogSource, WhatnotVertical } from "../../types/app.ts";
import { calculateDefaultSellingPrices } from "../../domain/calculations.ts";
import { calculateFirstInventoryEstimate, getFirstInventoryCostBasis } from "../shared/first-inventory-pricing.ts";
import { resolveEffectiveWhatnotFeeInput } from "../shared/whatnot-fee-summary.ts";
import { translateAppMessage } from "../i18n/index.ts";
import { normalizeWhatnotVertical } from "../../domain/whatnot-fees.ts";
import type {
  ConfigLotMethodImplementation,
  LotConfigurationContext
} from "../context/commerce.ts";
import { replaceRootLotSales } from "../shared/sales-root-state.ts";
import { voidBackgroundPersistence } from "../shared/persistence-outcomes.ts";
import { getLotType, isSinglesLot, normalizeLotType } from "../shared/lot-types.ts";
import { normalizeSinglesCatalogSource } from "../shared/singles-catalog-source.ts";
import {
  getScopedLastLotStorageKey,
} from "../storageKeys.ts";
import { getActiveStorageScope } from "../workspace-scope.ts";
import {
  hydrateAuthoritativeLivePricingForLot,
  queueAuthoritativeLivePricingSave
} from "./config-live-pricing.ts";
import {
  createNewLotRecord,
  normalizeSelectedLotId
} from "./config-lot-crud.ts";
import { deleteCurrentLotWithPersistence } from "./config-lot-delete.ts";
import { configLotEditMethods } from "./config-lot-edit.ts";
import { applyHydratedLotState, buildHydratedLotState } from "./config-lot-loading.ts";
import {
  appendBlankSinglesPurchaseRow,
  beginSinglesCsvImport,
  confirmSinglesCsvImport,
  removeSinglesPurchaseRowById,
  syncSinglesPurchaseRows
} from "./config-lots-singles.ts";
import {
  resetSinglesCsvImportState
} from "./config-lots-state.ts";
import { getTodayDate } from "./config-shared.ts";
import {
  hydrateAuthoritativeLotSalesWithSyncMeta,
  refreshPersonalLotSalesIfStale
} from "./sales-freshness.ts";
import { canUseAuthoritativeSalesLiveApi } from "./entity-api-shared.ts";
import { fetchAuthoritativeSales } from "./lot-sales-api.ts";
import { normalizeExpectedReceiptDate } from "../../shared/lot-receipt.ts";
import { markLivePricingPollingBaseline } from "./ui/sync/lot-entity-polling.ts";
import {
  queueCloudConfigSyncPush,
  queueWorkspaceConfigSyncPush
} from "./ui/workspace/workspace-config-sync.ts";
type AuthoritativeLotHydrationContext = Pick<LotConfigurationContext, "getSalesCacheEntry"> & {
  activeScopeType?: string;
  activeWorkspaceId?: string | null;
};

function shouldHydrateAuthoritativeSales(
  context: AuthoritativeLotHydrationContext,
  lotId: number
): boolean {
  const isWorkspaceScope = context.activeScopeType === "workspace" && Boolean(context.activeWorkspaceId);
  if (isWorkspaceScope) {
    return true;
  }

  return context.getSalesCacheEntry(lotId).status !== "loaded";
}

function readFirstInventoryPurchase(context: LotConfigurationContext): {
  firstPurchase: FirstInventoryPurchaseDraft | null;
  firstItemName: string;
} | null {
  const purchase = context.firstInventoryPurchaseDraft;
  if (!purchase) return { firstPurchase: null, firstItemName: "" };
  if (context.activeScopeType !== "personal" || context.currentLotId || context.lots.length > 0
    || context.guidedOnboardingStatus !== "running" || purchase.lotType !== context.newLotType) {
    context.stopGuidedOnboarding();
    context.notify(context.t("onboardingPreviewStale"), "warning");
    return null;
  }
  const itemName = context.firstInventoryItemName.trim();
  if (purchase.lotType === "singles" && !itemName) {
    context.notify(context.t("onboardingPreviewItemNameRequired"), "warning");
    return null;
  }
  return { firstPurchase: purchase, firstItemName: itemName };
}

function setFirstBulkPrices(context: LotConfigurationContext, lot: Lot, purchase: FirstInventoryPurchaseDraft): void {
  const defaults = { ...context.systemPricingDefaults, whatnotVertical: lot.whatnotVertical };
  const feeSummary = context.whatnotFeeSummary;
  const prices = calculateDefaultSellingPrices({
    totalCaseCost: getFirstInventoryCostBasis(purchase),
    targetProfitPercent: context.hasProAccess ? defaults.targetProfitPercent : 0,
    boxesPurchased: 1,
    totalSpots: defaults.spotsPerBox,
    totalPacks: purchase.quantity,
    sellingTaxPercent: defaults.sellingTaxPercent,
    sellingShippingPerOrder: defaults.sellingShippingPerOrder,
    feeProfileInput: resolveEffectiveWhatnotFeeInput(defaults, feeSummary)
  });
  const estimate = calculateFirstInventoryEstimate(purchase, defaults, context.hasProAccess, feeSummary);
  Object.assign(lot, prices, { packPrice: estimate?.price ?? prices.packPrice });
}

export const configLotMethods = {
  getCurrentSetup(): LotSetup {
    return {
      whatnotVertical: this.whatnotVertical,
      boxPriceCost: this.boxPriceCost,
      boxesPurchased: this.boxesPurchased,
      packsPerBox: this.packsPerBox,
      spotsPerBox: this.spotsPerBox,
      costInputMode: this.costInputMode,
      currency: this.currency,
      sellingCurrency: this.sellingCurrency,
      exchangeRate: this.exchangeRate,
      purchaseDate: this.purchaseDate,
      purchaseShippingCost: this.purchaseShippingCost,
      purchaseTaxPercent: this.purchaseTaxPercent,
      sellingTaxPercent: this.sellingTaxPercent,
      sellingShippingPerOrder: this.sellingShippingPerOrder,
      feeProfilePreset: this.feeProfilePreset,
      platformFeePercent: this.platformFeePercent,
      additionalFeePercent: this.additionalFeePercent,
      additionalFeeAppliesTo: this.additionalFeeAppliesTo,
      fixedFeePerOrder: this.fixedFeePerOrder,
      includeTax: this.includeTax,
      externalSku: typeof this.externalSku === "string" ? this.externalSku.trim() : "",
      expectedReceiptDate: normalizeExpectedReceiptDate(this.expectedReceiptDate),
      shopifyEnabled: this.shopifyEnabled === true,
      spotPrice: this.spotPrice,
      boxPriceSell: this.boxPriceSell,
      packPrice: this.packPrice,
      targetProfitPercent: this.targetProfitPercent
    };
  },

  autoSaveSetup(): boolean | void {
    if (!this.currentLotId) return;
    const lot = this.lots.find((p) => p.id === this.currentLotId);
    if (!lot) return;

    Object.assign(lot, this.getCurrentSetup());
    const saved = this.saveLotsToStorage();
    queueWorkspaceConfigSyncPush(this);
    queueCloudConfigSyncPush(this);
    return saved;
  },

  setCurrentLotWhatnotVertical(value: WhatnotVertical | null): void {
    this.whatnotVertical = normalizeWhatnotVertical(value);
    this.autoSaveSetup();
  },
  setCurrentLotShopifyEnabled(enabled: boolean): void {
    this.shopifyEnabled = enabled === true;
    this.autoSaveSetup();
  },

  syncLivePricesFromDefaults(): void {
    this.liveSpotPrice = this.spotPrice;
    this.liveBoxPriceSell = this.boxPriceSell;
    this.livePackPrice = this.packPrice;
  },

  resetLivePrices(): void {
    if (this.currentLotType === "singles") {
      this.resetLiveSinglesPricing();
      return;
    }
    this.syncLivePricesFromDefaults();
    this.notify(translateAppMessage(this.preferredLanguage, "liveNoticePricesResetToDefaults"), "info");
  },

  applyLivePricesToDefaults(): void {
    if (!this.currentLotId) {
      this.notify(translateAppMessage(this.preferredLanguage, "liveNoticeSelectLotFirst"), "warning");
      return;
    }

    if (!canUseAuthoritativeSalesLiveApi()) {
      this.spotPrice = Number(this.liveSpotPrice) || 0;
      this.boxPriceSell = Number(this.liveBoxPriceSell) || 0;
      this.packPrice = Number(this.livePackPrice) || 0;
      this.currentLivePricingVersion = null;
      this.livePricingHydrationStatus = "idle";
      this.livePricingHydratedLotId = null;
      this.autoSaveSetup();
      voidBackgroundPersistence(this.pushCloudSync(), "Lot configuration sync");
      this.notify(translateAppMessage(this.preferredLanguage, "liveNoticePricesSavedToConfig"), "success");
      return;
    }

    const lotId = this.currentLotId;
    queueAuthoritativeLivePricingSave(this, lotId);
  },

  addSinglesPurchaseRow(): void {
    if (this.currentLotType !== "singles") return;
    this.singlesPurchases = appendBlankSinglesPurchaseRow(
      this.singlesPurchases,
      this.currency === "USD" ? "USD" : "CAD"
    );
    this.onSinglesPurchaseRowsChange();
  },

  removeSinglesPurchaseRow(rowId: number): void {
    if (this.currentLotType !== "singles") return;

    this.singlesPurchases = removeSinglesPurchaseRowById(this.singlesPurchases, rowId);
    this.onSinglesPurchaseRowsChange();
  },

  clearSinglesPurchases(): void {
    if (this.currentLotType !== "singles") return;
    if (this.singlesPurchases.length === 0) return;

    this.singlesPurchases = [];
    this.onSinglesPurchaseRowsChange();
    this.notify("Cleared singles purchase rows.", "info");
  },

  onSinglesPurchaseRowsChange(): boolean | void {
    return syncSinglesPurchaseRows(this);
  },

  importSinglesPurchasesCsv(): void {
    if (this.currentLotType !== "singles") return;

    const picker = document.createElement("input");
    picker.type = "file";
    picker.accept = ".csv,text/csv";
    picker.onchange = () => {
      const file = picker.files?.[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = () => {
        try {
          const raw = reader.result;
          if (typeof raw !== "string") {
            this.notify("Could not read CSV file.", "error");
            return;
          }

            if (!beginSinglesCsvImport(this, raw)) {
              this.notify("No valid rows found in CSV.", "warning");
            }
          } catch (error) {
            console.warn("Failed to import singles purchase CSV", error);
            this.notify("Could not import CSV. Check the file format.", "error");
        }
      };
      reader.onerror = () => {
        this.notify("Could not read CSV file.", "error");
      };
      reader.readAsText(file);
    };
    picker.click();
  },

  confirmSinglesPurchasesCsvImport(): void {
    if (this.currentLotType !== "singles") return;

    const result = confirmSinglesCsvImport(this);
    if (!result.ok) {
      if (result.message) {
        this.notify(result.message, "warning");
      }
      return;
    }

    this.notify(result.message ?? "Imported singles purchases from CSV.", "success");
  },

  cancelSinglesPurchasesCsvImport(): void {
    resetSinglesCsvImportState(this, this.currency === "USD" ? "USD" : "CAD");
  },

  createNewLot(): void {
    if (this.newLotImageBusy) return;
    const name = (this.newLotName || "").trim();
    if (!name) return this.notify("Please enter a lot name", "warning");
    if (this.lots.some((p) => p.name === name)) return this.notify("A lot with this name already exists", "warning");
    if (!normalizeWhatnotVertical(this.newLotWhatnotVertical)) {
      return this.notify(this.t("configWhatnotVerticalRequired"), "warning");
    }

    const firstPurchase = readFirstInventoryPurchase(this);
    if (!firstPurchase) return;

    let created: ReturnType<typeof createNewLotRecord>;
    try {
      created = createNewLotRecord({
        lots: this.lots,
        currentLotId: this.currentLotId,
        newLotName: name,
        newLotImage: this.newLotImage,
        newLotType: normalizeLotType(this.newLotType),
        newLotCatalogSource: this.newLotCatalogSource,
        newLotWhatnotVertical: this.newLotWhatnotVertical,
        newLotExpectedReceiptDate: this.newLotExpectedReceiptDate,
        purchaseUiMode: this.purchaseUiMode,
        ...firstPurchase,
        setup: this.getCurrentSetup(),
        systemPricingDefaults: this.systemPricingDefaults,
        todayDate: getTodayDate()
      });
    } catch (error) {
      if (error instanceof RangeError) return this.notify(this.t("lotReceiptInvalidDate"), "error");
      throw error;
    }
    const { lot: newLot, nextLotType, nextLotCatalogSource } = created;
    if (firstPurchase.firstPurchase?.lotType === "bulk") {
      setFirstBulkPrices(this, newLot, firstPurchase.firstPurchase);
    }
    this.lots.push(newLot);
    if (this.saveLotsToStorage() === false) {
      this.lots.pop();
      return;
    }

    this.currentLotId = newLot.id;
    this.loadLot();
    queueWorkspaceConfigSyncPush(this);
    this.newLotName = "";
    this.newLotExpectedReceiptDate = "";
    this.newLotImage = "";
    this.newLotType = nextLotType;
    this.newLotCatalogSource = nextLotCatalogSource;
    this.newLotWhatnotVertical = null;
    this.showNewLotModal = false;
    if (typeof this.handleGuidedOnboardingLotCreated === "function") {
      this.handleGuidedOnboardingLotCreated(getLotType(newLot), newLot.id);
    }
    this.notify("Lot created", "success");
  },

  selectLot(lotId: number | null): void {
    const nextLotId = normalizeSelectedLotId(lotId);

    if (nextLotId === this.currentLotId) return;

    if (this.currentLotId) {
      this.autoSaveSetup();
    }

    this.currentLotId = nextLotId;
    if (nextLotId) {
      this.loadLot();
    }
  },

  setCurrentLotCatalogSource(nextValue: SinglesCatalogSource): void {
    if (!this.currentLotId) return;

    const lot = this.lots.find((candidate) => candidate.id === this.currentLotId);
    if (!isSinglesLot(lot)) return;

    const normalizedSource = normalizeSinglesCatalogSource(
      nextValue,
      normalizeSinglesCatalogSource(lot.singlesCatalogSource)
    );
    if (lot.singlesCatalogSource === normalizedSource) return;

    const hadExistingItems = Array.isArray(lot.singlesPurchases) && lot.singlesPurchases.length > 0;
    lot.singlesCatalogSource = normalizedSource;
    this.saveLotsToStorage();
    queueWorkspaceConfigSyncPush(this);

    if (hadExistingItems) {
      this.notify(
        "Catalog source updated. This only affects future autocomplete suggestions; existing items stay unchanged.",
        "info"
      );
    }
  },

  ...configLotEditMethods,
  loadLot(): void {
    if (!this.currentLotId) return;

    const lot = this.lots.find((p) => p.id === this.currentLotId);
    if (!lot) return;
    if (isSinglesLot(lot)) {
      lot.singlesCatalogSource = normalizeSinglesCatalogSource(lot.singlesCatalogSource);
    }
    const todayDate = getTodayDate();
    const nextHydratedState = buildHydratedLotState(lot, {
      hasProAccess: this.hasProAccess,
      todayDate,
      currentNewLotCatalogSource: this.newLotCatalogSource,
      systemPricingDefaults: this.systemPricingDefaults
    });

    const hydrationRevision = (Number(this.lotHydrationRevision) || 0) + 1;
    this.lotHydrationRevision = hydrationRevision;
    this.isHydratingLotConfig = true;
    try {
      applyHydratedLotState(this, nextHydratedState);
    } finally {
      void this.$nextTick(() => {
        if (this.lotHydrationRevision === hydrationRevision) {
          this.isHydratingLotConfig = false;
        }
      });
    }

    this.currentLivePricingVersion = null;
    this.livePricingHydrationStatus = "idle";
    this.livePricingHydratedLotId = null;
    this.syncLivePricesFromDefaults();
    markLivePricingPollingBaseline(this as object, {
      liveSpotPrice: this.liveSpotPrice,
      liveBoxPriceSell: this.liveBoxPriceSell,
      livePackPrice: this.livePackPrice,
      currentLivePricingVersion: this.currentLivePricingVersion
    });
    this.loadSalesFromStorage();
    if (canUseAuthoritativeSalesLiveApi()) {
      const selectedLotId = lot.id;
      const shouldHydrateSales = shouldHydrateAuthoritativeSales(this, selectedLotId);
      const isWorkspaceScope = this.activeScopeType === "workspace" && Boolean(this.activeWorkspaceId);

      void hydrateAuthoritativeLivePricingForLot(this, selectedLotId).catch((error) => {
        console.warn("Failed to hydrate authoritative live pricing", error);
      });

      if (shouldHydrateSales) {
        void (async () => {
          try {
            const latestSales = isWorkspaceScope
              ? await fetchAuthoritativeSales(this, selectedLotId)
              : await hydrateAuthoritativeLotSalesWithSyncMeta(this, selectedLotId);
            if (this.currentLotId !== selectedLotId) return;
            if (latestSales) {
              replaceRootLotSales(this, selectedLotId, latestSales);
            }
          } catch (error) {
            console.warn("Failed to hydrate authoritative sales", error);
          }
        })();
      } else if (!isWorkspaceScope) {
        void refreshPersonalLotSalesIfStale(this, selectedLotId).catch((error) => {
          console.warn("Failed to refresh personal lot sales freshness", error);
        });
      }
    }
    void this.$nextTick(() => {
      if (this.currentTab === "sales") {
        this.initSalesChart();
        return;
      }
      if (this.currentTab === "portfolio") {
        this.initPortfolioChart();
      }
    });
  },

  deleteCurrentLot(): void {
    deleteCurrentLotWithPersistence(this, {
      getLastLotStorageKey: getScopedLastLotStorageKey,
      getStorageScope: getActiveStorageScope
    });
    if (typeof this.syncGuidedOnboarding === "function") {
      this.syncGuidedOnboarding();
    }
  }
} satisfies ConfigLotMethodImplementation;
