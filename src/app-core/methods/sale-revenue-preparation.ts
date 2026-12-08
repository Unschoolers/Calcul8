import type { Lot, Sale } from "../../types/app.ts";
import type { SalesMethodContext } from "../context/commerce.ts";
import { calculateNetFromGross, getGrossRevenueForSale } from "../../domain/calculations.ts";
import { resolveEffectiveWhatnotFeeInput, summarizeWhatnotFeePeriod } from "../shared/whatnot-fee-summary.ts";
import { translateAppMessage } from "../i18n/index.ts";
import { canUseAuthoritativeSalesLiveApi } from "./entity-api-shared.ts";
import { hydrateMissingWhatnotScopeSales } from "./whatnot-fee-hydration.ts";
import { shouldSnapshotWhatnotRevenue } from "./sale-revenue-policy.ts";

type ActivePricingSnapshot = Partial<Pick<Lot,
  "feeProfilePreset" | "platformFeePercent" | "additionalFeePercent" | "additionalFeeAppliesTo"
  | "fixedFeePerOrder" | "whatnotVertical" | "sellingTaxPercent" | "sellingCurrency" | "exchangeRate"
>>;

// The lot record is the persisted baseline; current editor values take precedence
// only when defined. Other lot metadata must remain unchanged.
export function resolveSalePricingLot(context: SalesMethodContext): Lot | undefined {
  const active = context as SalesMethodContext & ActivePricingSnapshot;
  const lot = (context.lots || []).find(item => item.id === context.currentLotId);
  if (!lot) return undefined;
  return {
    ...lot,
    feeProfilePreset: active.feeProfilePreset ?? lot.feeProfilePreset,
    platformFeePercent: active.platformFeePercent ?? lot.platformFeePercent,
    additionalFeePercent: active.additionalFeePercent ?? lot.additionalFeePercent,
    additionalFeeAppliesTo: active.additionalFeeAppliesTo ?? lot.additionalFeeAppliesTo,
    fixedFeePerOrder: active.fixedFeePerOrder ?? lot.fixedFeePerOrder,
    whatnotVertical: active.whatnotVertical ?? lot.whatnotVertical,
    sellingTaxPercent: active.sellingTaxPercent ?? lot.sellingTaxPercent,
    sellingCurrency: active.sellingCurrency ?? lot.sellingCurrency,
    exchangeRate: active.exchangeRate ?? lot.exchangeRate
  };
}

export type RevenuePreparation =
  | { kind: "ready"; sale: Sale; snapshotDeferred: boolean }
  | { kind: "history-loading" };

function readHistory(context: SalesMethodContext, lotId: number): Map<number, Sale[]> | null {
  const currentHistory = () => new Map([[lotId, [...(context.sales || [])]]]);
  try {
    return typeof context.getAllSalesByLotId === "function"
      ? new Map(context.getAllSalesByLotId())
      : currentHistory();
  } catch (error) {
    // An unsuccessful history read cannot justify a durable historical tier.
    console.warn("[whatfees] Failed to load sale history for fee snapshot", error);
    return null;
  }
}

function deferSnapshot(pending: Sale): RevenuePreparation {
  const sale = { ...pending, wasWhatnotSale: true };
  delete sale.netRevenue;
  return { kind: "ready", sale, snapshotDeferred: true };
}

// Revenue preparation is a separate decision from whether persistence succeeds.
// A pending hydration must never be mistaken for a completed sale.
export function prepareSaleRevenue(
  context: SalesMethodContext, lot: Lot | undefined, pending: Sale, previous: Sale | null
): RevenuePreparation {
  if (!lot || !shouldSnapshotWhatnotRevenue(previous, pending, lot.feeProfilePreset === "whatnot")) {
    return { kind: "ready", sale: pending, snapshotDeferred: false };
  }

  const lots = (context.lots || []).map(item => item.id === lot.id ? lot : item);
  const missingLotIds = typeof context.getSalesCacheEntry === "function"
    ? lots.filter(item => context.getSalesCacheEntry(item.id).status !== "loaded").map(item => item.id)
    : [];
  if (missingLotIds.length > 0 && !context.isOffline && canUseAuthoritativeSalesLiveApi()) {
    hydrateMissingWhatnotScopeSales(context);
    context.notify(translateAppMessage(context.preferredLanguage, "salesNoticeHistoryLoading"), "warning");
    return { kind: "history-loading" };
  }

  if (missingLotIds.length > 0) return deferSnapshot(pending);

  const history = readHistory(context, lot.id);
  if (!history || lots.some(item => !history.has(item.id))) return deferSnapshot(pending);
  const sale = { ...pending };
  if (previous) {
    const current = history.get(lot.id) ?? [];
    history.set(lot.id, current.filter(item => item.id !== previous.id));
  }
  const summary = summarizeWhatnotFeePeriod({ lots, salesByLotId: history, dateOnly: sale.date, missingLotIds });
  const feeLot = sale.wasWhatnotSale ? { ...lot, feeProfilePreset: "whatnot" as const } : lot;
  sale.netRevenue = calculateNetFromGross(
    getGrossRevenueForSale(sale), lot.sellingTaxPercent, sale.buyerShipping, 1,
    resolveEffectiveWhatnotFeeInput(feeLot, summary)
  );
  sale.wasWhatnotSale = true;
  return { kind: "ready", sale, snapshotDeferred: false };
}
