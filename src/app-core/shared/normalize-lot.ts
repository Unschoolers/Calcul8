import { normalizeSyncLotImage } from "../methods/ui/sync/sync-contracts.ts";
import { DEFAULT_VALUES } from "../../constants.ts";
import type { Lot } from "../../types/app.ts";
import { resolveLotBusinessDate, resolveLotCreatedDate } from "../../shared/lot-dates.ts";
import { resolveStoredFeeProfile } from "./fee-profile-presets.ts";
import { getLotType } from "./lot-types.ts";
import { resolveDefaultSinglesMarketValueCurrency } from "./singles-market-value-currency.ts";
import { normalizeSinglesCatalogSource } from "./singles-catalog-source.ts";
import { normalizeSinglesPurchaseEntries } from "../methods/config-lots-state.ts";
import { normalizeWhatnotVertical } from "../../domain/whatnot-fees.ts";
import { normalizeExpectedReceiptDate } from "../../shared/lot-receipt.ts";

const storedLotDefaults = {
  boxPriceCost: DEFAULT_VALUES.BOX_PRICE,
  boxesPurchased: DEFAULT_VALUES.BOXES_PURCHASED,
  packsPerBox: DEFAULT_VALUES.PACKS_PER_BOX,
  spotsPerBox: DEFAULT_VALUES.SPOTS_PER_BOX,
  costInputMode: "perBox",
  sellingCurrency: "CAD",
  exchangeRate: DEFAULT_VALUES.EXCHANGE_RATE,
  purchaseShippingCost: DEFAULT_VALUES.PURCHASE_SHIPPING_COST,
  sellingShippingPerOrder: DEFAULT_VALUES.SELLING_SHIPPING_PER_ORDER,
  includeTax: true,
  spotPrice: DEFAULT_VALUES.SPOT_PRICE,
  boxPriceSell: DEFAULT_VALUES.BOX_PRICE_SELL,
  packPrice: DEFAULT_VALUES.PACK_PRICE,
  purchaseTaxPercent: DEFAULT_VALUES.PURCHASE_TAX_RATE_PERCENT,
  sellingTaxPercent: DEFAULT_VALUES.SELLING_TAX_RATE_PERCENT
} satisfies Partial<Lot>;

// Apply only missing values; false and zero are legitimate saved choices.
function applyStoredLotDefaults(lot: Lot): Lot {
  const result = { ...lot };
  for (const key of Object.keys(storedLotDefaults) as Array<keyof typeof storedLotDefaults>) {
    if (result[key] == null) Object.assign(result, { [key]: storedLotDefaults[key] });
  }
  return result;
}

export function normalizeStoredLot(lot: Lot, todayDate: string): Lot {
  const lotType = getLotType(lot);
  const normalizedSinglesCatalogSource = lotType === "singles"
    ? normalizeSinglesCatalogSource(lot.singlesCatalogSource)
    : undefined;
  const normalizedCurrency = lot.currency === "USD" ? "USD" : "CAD";
  const feeProfile = resolveStoredFeeProfile(lot);
  return {
    ...applyStoredLotDefaults(lot),
    image: normalizeSyncLotImage(lot.image),
    whatnotVertical: normalizeWhatnotVertical(lot.whatnotVertical),
    isComplete: lot.isComplete === true,
    lotType,
    currency: normalizedCurrency,
    feeProfilePreset: feeProfile.feeProfilePreset,
    platformFeePercent: feeProfile.platformFeePercent,
    additionalFeePercent: feeProfile.additionalFeePercent,
    additionalFeeAppliesTo: feeProfile.additionalFeeAppliesTo,
    fixedFeePerOrder: feeProfile.fixedFeePerOrder,
    externalSku: typeof lot.externalSku === "string" ? lot.externalSku.trim() : "",
    shopifyEnabled: lot.shopifyEnabled === true,
    targetProfitPercent: Number.isFinite(Number(lot.targetProfitPercent))
      ? Math.max(0, Number(lot.targetProfitPercent))
      : 0,
    singlesCatalogSource: normalizedSinglesCatalogSource,
    singlesPurchases: lotType === "singles"
      ? normalizeSinglesPurchaseEntries(
        lot.singlesPurchases,
        normalizedCurrency,
        resolveDefaultSinglesMarketValueCurrency(normalizedSinglesCatalogSource, normalizedCurrency)
      )
      : lot.singlesPurchases,
    purchaseDate: resolveLotBusinessDate({
      purchaseDate: lot.purchaseDate,
      createdAt: lot.createdAt,
      lotId: lot.id,
      fallbackDate: todayDate
    }) ?? todayDate,
    expectedReceiptDate: normalizeExpectedReceiptDate(lot.expectedReceiptDate),
    createdAt: resolveLotCreatedDate({
      createdAt: lot.createdAt,
      purchaseDate: lot.purchaseDate,
      lotId: lot.id,
      fallbackDate: todayDate
    }) ?? todayDate
  };
}
