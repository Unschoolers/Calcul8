import { DEFAULT_VALUES } from "../../constants.ts";
import {
  createForecastProjectionFromUnitPrice,
  createForecastScenarioFromProjection,
  calculatePriceForUnits as calculateUnitPrice,
  calculateTotalSpots
} from "../../domain/calculations.ts";
import type { Lot } from "../../types/app.ts";
import type { WhatnotFeePeriodSummary } from "../shared/whatnot-fee-summary.ts";
import { resolveEffectiveWhatnotFeeInput } from "../shared/whatnot-fee-summary.ts";
import { getLotType } from "../shared/lot-types.ts";
import {
  type ForecastScenario,
  type ForecastScenarioUnitLabel
} from "./forecast-scenarios.ts";

export type PortfolioForecastModeId = "item" | "box" | "rtyh";

export type PortfolioModeProjection = {
  units: number;
  gross: number;
  estimatedNetRemaining: number;
};

export type PortfolioModeProjections = {
  item: PortfolioModeProjection | null;
  box: PortfolioModeProjection | null;
  rtyh: PortfolioModeProjection | null;
};

type PortfolioForecastLotInput = Pick<
  Lot,
  "id" |
  "lotType" |
  "boxesPurchased" |
  "packsPerBox" |
  "spotsPerBox" |
  "sellingTaxPercent" |
  "sellingShippingPerOrder" |
  "packPrice" |
  "boxPriceSell" |
  "spotPrice" |
  "targetProfitPercent" |
  "feeProfilePreset" |
  "whatnotVertical" |
  "platformFeePercent" |
  "additionalFeePercent" |
  "additionalFeeAppliesTo" |
  "fixedFeePerOrder"
>;

type ForecastInput = {
  lot: PortfolioForecastLotInput;
  summary: {
    soldPacks: number;
    totalPacks: number;
    totalCost: number;
  };
  isCurrentLot: boolean;
  hasProAccess: boolean;
  livePackPrice: number;
  liveBoxPriceSell: number;
  liveSpotPrice: number;
  whatnotFeeSummary?: Pick<WhatnotFeePeriodSummary, "currentTier" | "periodStart"> | null;
};

function nonnegative(value: unknown): number {
  return Math.max(0, Number(value) || 0);
}

function createPricingProjection(payload: ForecastInput) {
  const sellingTaxPercent = nonnegative(payload.lot.sellingTaxPercent);
  const shippingPerOrder = nonnegative(payload.lot.sellingShippingPerOrder);
  const feeProfileInput = resolveEffectiveWhatnotFeeInput(payload.lot, payload.whatnotFeeSummary);
  const project = (units: number, unitPrice: number) => createForecastProjectionFromUnitPrice({
    units, unitPrice, sellingTaxPercent, shippingPerOrder, feeProfileInput
  });
  const effectivePrice = (live: number, stored: number | undefined) => nonnegative(payload.isCurrentLot ? live : stored);
  const singlePrice = (totalPacks: number) => {
    const averageCost = nonnegative(payload.summary.totalCost) / totalPacks;
    const targetProfit = payload.hasProAccess ? nonnegative(payload.lot.targetProfitPercent) : 0;
    return Math.max(0, calculateUnitPrice(1, averageCost * (1 + targetProfit / 100), sellingTaxPercent, shippingPerOrder, feeProfileInput));
  };
  return { project, effectivePrice, singlePrice };
}

export function computeLotModeProjections(payload: ForecastInput): PortfolioModeProjections {
  const totalPacks = nonnegative(payload.summary.totalPacks);
  const remainingItems = Math.max(0, totalPacks - nonnegative(payload.summary.soldPacks));
  if (remainingItems <= 0) return { item: null, box: null, rtyh: null };

  const pricing = createPricingProjection(payload);
  if (getLotType(payload.lot) === "singles") {
    return { item: pricing.project(remainingItems, pricing.singlePrice(totalPacks)), box: null, rtyh: null };
  }

  const item = pricing.project(remainingItems, pricing.effectivePrice(payload.livePackPrice, payload.lot.packPrice));
  const packsPerBox = nonnegative(payload.lot.packsPerBox);
  const box = packsPerBox > 0
    ? pricing.project(remainingItems / packsPerBox, pricing.effectivePrice(payload.liveBoxPriceSell, payload.lot.boxPriceSell))
    : null;
  const totalSpots = calculateTotalSpots(payload.lot.boxesPurchased, payload.lot.spotsPerBox || DEFAULT_VALUES.SPOTS_PER_BOX);
  const spotUnits = remainingItems / totalPacks * totalSpots;
  const rtyh = spotUnits > 0
    ? pricing.project(spotUnits, pricing.effectivePrice(payload.liveSpotPrice, payload.lot.spotPrice))
    : null;
  return { item, box, rtyh };
}

export function buildScenarioFromProjection<Id extends PortfolioForecastModeId>(payload: {
  id: Id;
  label: string;
  unitLabel: ForecastScenarioUnitLabel;
  projection: PortfolioModeProjection | null;
  baseRevenue: number;
  baseCost: number;
}): ForecastScenario<Id> | null {
  return createForecastScenarioFromProjection(payload);
}

export function summarizeForecastAverage(payload: {
  projections: Array<PortfolioModeProjection | null>;
  baseRevenue: number;
  baseCost: number;
}): {
  forecastScenarioCount: number;
  forecastRevenueAverage: number | null;
  forecastProfitAverage: number | null;
} {
  const validProjections = payload.projections.filter(
    (projection): projection is PortfolioModeProjection => !!projection && projection.units > 0
  );
  const forecastScenarioCount = validProjections.length;
  if (forecastScenarioCount === 0) {
    return {
      forecastScenarioCount: 0,
      forecastRevenueAverage: null,
      forecastProfitAverage: null
    };
  }

  const forecastRevenues = validProjections.map((projection) => {
    return (Number(payload.baseRevenue) || 0) + projection.estimatedNetRemaining;
  });
  const forecastProfits = forecastRevenues.map((forecastRevenue) => {
    return forecastRevenue - (Number(payload.baseCost) || 0);
  });

  const forecastRevenueAverage = forecastRevenues.reduce((sum, value) => sum + value, 0) / forecastScenarioCount;
  const forecastProfitAverage = forecastProfits.reduce((sum, value) => sum + value, 0) / forecastScenarioCount;
  return {
    forecastScenarioCount,
    forecastRevenueAverage,
    forecastProfitAverage
  };
}
