import { getWhatnotCommissionPercent, getWhatnotPeriod, getWhatnotTier, normalizeWhatnotVertical, type WhatnotTier } from "../../domain/whatnot-fees.ts";
import { getGrossRevenueForSale } from "../../domain/calculations-fees.ts";
import type { FeeProfileInput } from "../../domain/calculations-fees.ts";
import type { Lot, LotSetup, Sale, WhatnotVertical } from "../../types/app.ts";

const THRESHOLDS_CAD = [10_000, 20_000, 35_000, 50_000, 65_000, 85_000] as const;

export interface WhatnotFeePeriodSummary {
  currentTier: WhatnotTier;
  previousPeriodGrossCad: number;
  currentPeriodGrossCad: number;
  nextThresholdCad: number | null;
  isEstimate: boolean;
  missingLotIds: number[];
  periodStart: string | null;
  periodEndExclusive: string | null;
  previousPeriodStart: string | null;
  previousPeriodEndExclusive: string | null;
}

export function resolveEffectiveWhatnotFeeInput<T extends Pick<LotSetup, "feeProfilePreset" | "platformFeePercent" | "additionalFeePercent" | "additionalFeeAppliesTo" | "fixedFeePerOrder"> & { whatnotVertical?: WhatnotVertical | null }>(
  lotOrSetup: T,
  summary: Pick<WhatnotFeePeriodSummary, "currentTier" | "periodStart"> | null | undefined
): T | FeeProfileInput {
  const vertical = normalizeWhatnotVertical(lotOrSetup.whatnotVertical);
  if (
    lotOrSetup.feeProfilePreset !== "whatnot"
    || vertical == null
    || summary == null
    || summary.periodStart == null
  ) return lotOrSetup;
  return {
    platformFeePercent: getWhatnotCommissionPercent(vertical, summary.currentTier),
    additionalFeePercent: lotOrSetup.additionalFeePercent,
    additionalFeeAppliesTo: lotOrSetup.additionalFeeAppliesTo,
    fixedFeePerOrder: lotOrSetup.fixedFeePerOrder
  };
}

type FeePeriod = NonNullable<ReturnType<typeof getWhatnotPeriod>>;
type PeriodBucket = "previous" | "current";

function bucketForDate(date: string, period: FeePeriod): PeriodBucket | null {
  if (date >= period.previousStart && date < period.previousEndExclusive) return "previous";
  if (date >= period.start && date < period.endExclusive) return "current";
  return null;
}

function grossCadForSale(sale: Sale, lot: Lot): number | null {
  // Wheel quantity is prize inventory; price is the total for the spin.
  const gross = sale.type === "wheel" ? Math.max(0, Number(sale.price) || 0) : getGrossRevenueForSale(sale);
  if (!Number.isFinite(gross) || gross < 0) return null;
  if (lot.sellingCurrency === "CAD") return gross;
  if (lot.sellingCurrency !== "USD" || !isValidExchangeRate(lot.exchangeRate)) return null;
  const converted = gross * lot.exchangeRate;
  return Number.isFinite(converted) ? converted : null;
}

function accumulateFeePeriod(
  lots: readonly Lot[], salesByLotId: ReadonlyMap<number, readonly Sale[]>, period: FeePeriod | null
): Record<PeriodBucket, number> {
  const totals = { previous: 0, current: 0 };
  if (!period) return totals;
  for (const lot of lots) {
    for (const sale of salesByLotId.get(lot.id) ?? []) {
      if (!isWhatnotSale(sale, lot) || !isValidDateOnly(sale.date)) continue;
      const bucket = bucketForDate(sale.date, period);
      if (!bucket) continue;
      const gross = grossCadForSale(sale, lot);
      if (gross != null) totals[bucket] += gross;
    }
  }
  return totals;
}

export function summarizeWhatnotFeePeriod(params: {
  lots: readonly Lot[];
  salesByLotId: ReadonlyMap<number, readonly Sale[]>;
  dateOnly: string;
  missingLotIds: readonly number[];
}): WhatnotFeePeriodSummary {
  const period = getWhatnotPeriod(params.dateOnly);
  const missingLotIds = Array.from(new Set(params.missingLotIds.filter(id => Number.isFinite(id) && id > 0)));
  const totals = accumulateFeePeriod(params.lots, params.salesByLotId, period);
  return {
    currentTier: getWhatnotTier(totals.previous),
    previousPeriodGrossCad: totals.previous,
    currentPeriodGrossCad: totals.current,
    nextThresholdCad: THRESHOLDS_CAD.find(threshold => totals.current < threshold) ?? null,
    isEstimate: true,
    missingLotIds,
    periodStart: period?.start ?? null,
    periodEndExclusive: period?.endExclusive ?? null,
    previousPeriodStart: period?.previousStart ?? null,
    previousPeriodEndExclusive: period?.previousEndExclusive ?? null
  };
}

function isWhatnotSale(sale: Sale, lot: Lot): boolean {
  if (typeof sale.externalProvider === "string" && sale.externalProvider.trim()) {
    return sale.externalProvider.trim().toLowerCase() === "whatnot";
  }
  if (sale.externalTransactionRefs?.some((ref) => ref.provider.trim().toLowerCase() === "whatnot")) return true;
  if (sale.wasWhatnotSale === true) return true;
  if (sale.wasWhatnotSale === false) return false;
  return lot.feeProfilePreset === "whatnot";
}

function isValidExchangeRate(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function isValidDateOnly(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
