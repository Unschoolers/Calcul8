import { normalizeSyncLotImage } from "./ui/sync/sync-contracts.ts";
import { DEFAULT_VALUES } from "../../constants.ts";
import type { FirstInventoryPurchaseDraft, Lot, LotSetup, LotType, SinglesCatalogSource, SinglesPurchaseEntry, SystemPricingDefaults, WhatnotVertical } from "../../types/app.ts";
import { normalizeWhatnotVertical } from "../../domain/whatnot-fees.ts";
import { isSinglesLot, normalizeLotType } from "../shared/lot-types.ts";
import { pickSystemPricingFieldsForLot } from "../shared/system-pricing-defaults.ts";
import { normalizeSinglesCatalogSource } from "../shared/singles-catalog-source.ts";
import { normalizeExpectedReceiptDate } from "../../shared/lot-receipt.ts";

export type CreateNewLotOptions = {
  lots: Lot[];
  currentLotId: number | null;
  newLotName: string;
  newLotImage?: string;
  newLotType: LotType;
  newLotCatalogSource: SinglesCatalogSource;
  newLotWhatnotVertical: WhatnotVertical | null;
  newLotExpectedReceiptDate: string;
  purchaseUiMode: "simple" | "expert";
  setup: LotSetup;
  systemPricingDefaults?: SystemPricingDefaults | null;
  todayDate: string;
  firstPurchase?: FirstInventoryPurchaseDraft | null;
  firstItemName?: string;
  generatedId?: number;
};

export type RenameLotValidationResult =
  | { ok: true; nextName: string; changed: boolean }
  | { ok: false; message: string };

function inheritedSellingTax(selected: Lot | null | undefined, previous: Lot | undefined): number {
  const rate = Number(selected?.sellingTaxPercent ?? previous?.sellingTaxPercent ?? DEFAULT_VALUES.SELLING_TAX_RATE_PERCENT);
  return Number.isFinite(rate) && rate >= 0 ? rate : DEFAULT_VALUES.SELLING_TAX_RATE_PERCENT;
}

/** Singles are initialized as individual inventory, never as sealed bulk stock. */
function purchaseSetupOverrides(lotType: LotType, mode: CreateNewLotOptions["purchaseUiMode"]): Partial<LotSetup> {
  if (lotType === "singles") {
    return {
      costInputMode: "total", boxPriceCost: 0, boxesPurchased: 0, packsPerBox: 1,
      purchaseShippingCost: 0, purchaseTaxPercent: 0, includeTax: false,
      spotPrice: 0, boxPriceSell: 0, packPrice: 0
    };
  }
  return mode === "simple" ? { purchaseShippingCost: 0, purchaseTaxPercent: 0 } : {};
}

function firstPurchaseSetup(initialPurchase: FirstInventoryPurchaseDraft | null): Partial<LotSetup> {
  if (!initialPurchase) return {};
  if (initialPurchase.lotType === "singles") return { currency: initialPurchase.currency };
  return {
    currency: initialPurchase.currency,
    costInputMode: "total",
    boxPriceCost: initialPurchase.totalCost,
    boxesPurchased: 1,
    packsPerBox: initialPurchase.quantity,
    purchaseShippingCost: 0,
    purchaseTaxPercent: 0,
    includeTax: false
  };
}

function createInitialSinglesRows(
  lotType: LotType,
  initialPurchase: FirstInventoryPurchaseDraft | null,
  firstItemName?: string
): SinglesPurchaseEntry[] | undefined {
  if (lotType !== "singles") return undefined;
  if (!initialPurchase || !firstItemName) return [];
  return [{
    id: 1,
    item: firstItemName,
    cost: initialPurchase.totalCost / initialPurchase.quantity,
    currency: initialPurchase.currency,
    quantity: initialPurchase.quantity,
    marketValue: 0
  }];
}

export function createNewLotRecord({
  lots,
  currentLotId,
  newLotName,
  newLotImage,
  newLotType,
  newLotCatalogSource,
  newLotWhatnotVertical,
  newLotExpectedReceiptDate,
  purchaseUiMode,
  setup,
  systemPricingDefaults,
  todayDate,
  firstPurchase,
  firstItemName,
  generatedId = Date.now()
}: CreateNewLotOptions): {
  lot: Lot;
  nextLotType: LotType;
  nextLotCatalogSource: SinglesCatalogSource;
} {
  const whatnotVertical = normalizeWhatnotVertical(newLotWhatnotVertical);
  if (!whatnotVertical) throw new Error("Select a valid Whatnot vertical before creating a lot");
  const selectedLot = currentLotId ? lots.find((lot) => lot.id === currentLotId) : null;
  const selectedLotCatalogSource = normalizeSinglesCatalogSource(
    isSinglesLot(selectedLot) ? selectedLot.singlesCatalogSource : undefined
  );
  const nextLotType: LotType = normalizeLotType(newLotType);
  const initialPurchase = firstPurchase?.lotType === nextLotType ? firstPurchase : null;
  const nextLotCatalogSource = nextLotType === "singles"
    ? normalizeSinglesCatalogSource(initialPurchase ? "none" : newLotCatalogSource, selectedLotCatalogSource)
    : "none";
  const systemPricingFields = systemPricingDefaults
    ? pickSystemPricingFieldsForLot({ lotType: nextLotType }, systemPricingDefaults)
    : null;
  const nextSetup: LotSetup = {
    ...setup,
    expectedReceiptDate: normalizeExpectedReceiptDate(initialPurchase ? "" : newLotExpectedReceiptDate),
    ...(systemPricingFields ?? {}),
    externalSku: "",
    sellingTaxPercent: systemPricingFields
      ? systemPricingFields.sellingTaxPercent
      : inheritedSellingTax(selectedLot, lots[lots.length - 1]),
    purchaseDate: todayDate,
    ...purchaseSetupOverrides(nextLotType, purchaseUiMode),
    ...firstPurchaseSetup(initialPurchase)
  };

  return {
    lot: {
      id: generatedId,
      name: newLotName.trim(),
      image: initialPurchase ? undefined : normalizeSyncLotImage(newLotImage),
      createdAt: todayDate,
      lotType: nextLotType,
      usesSystemPricingDefaults: systemPricingFields ? true : undefined,
      singlesCatalogSource: nextLotType === "singles" ? nextLotCatalogSource : undefined,
      singlesPurchases: createInitialSinglesRows(nextLotType, initialPurchase, firstItemName),
      ...nextSetup,
      whatnotVertical
    },
    nextLotType,
    nextLotCatalogSource
  };
}

export function normalizeSelectedLotId(lotId: number | null): number | null {
  const parsedLotId = Number(lotId);
  return Number.isFinite(parsedLotId) && parsedLotId > 0
    ? parsedLotId
    : null;
}

export function validateRenameLotName(lots: Lot[], lot: Lot, renameLotName: string): RenameLotValidationResult {
  const nextName = String(renameLotName || "").trim();
  if (!nextName) {
    return { ok: false, message: "Please enter a lot name" };
  }

  const nextNameKey = nextName.toLocaleLowerCase();
  const hasDuplicate = lots.some(
    (candidate) => candidate.id !== lot.id && String(candidate.name || "").trim().toLocaleLowerCase() === nextNameKey
  );
  if (hasDuplicate) {
    return { ok: false, message: "A lot with this name already exists" };
  }

  return {
    ok: true,
    nextName,
    changed: lot.name !== nextName
  };
}

export function getDeleteLotConfirmationText(lotName: string, linkedSalesCount: number): string {
  return linkedSalesCount > 0
    ? `Delete "${lotName}" and ${linkedSalesCount} linked sale${linkedSalesCount === 1 ? "" : "s"} permanently?`
    : `Delete "${lotName}" permanently?`;
}
