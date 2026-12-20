import { calculateExactPriceForUnits, calculateNetFromGross, calculateTotalCaseCost } from "../../domain/calculations.ts";
import type { FirstInventoryPurchaseDraft, SystemPricingDefaults, WhatnotVertical } from "../../types/app.ts";

import { resolveEffectiveWhatnotFeeInput, type WhatnotFeePeriodSummary } from "./whatnot-fee-summary.ts";

export function getFirstInventoryCostBasis(purchase: FirstInventoryPurchaseDraft): number {
  const { totalCost, currency, lotType } = purchase;
  return lotType === "bulk" ? calculateTotalCaseCost({
    boxesPurchased: 1,
    pricePerBoxCad: totalCost,
    purchaseShippingCad: 0,
    purchaseTaxPercent: 0,
    includeTax: false,
    currency
  }) : totalCost;
}

export function calculateFirstInventoryEstimate(
  purchase: FirstInventoryPurchaseDraft,
  defaults: SystemPricingDefaults & { whatnotVertical?: WhatnotVertical | null },
  hasProAccess: boolean,
  summary?: WhatnotFeePeriodSummary
) {
  const costPerItem = getFirstInventoryCostBasis(purchase) / purchase.quantity;
  const target = hasProAccess ? defaults.targetProfitPercent : 0;
  const tax = defaults.sellingTaxPercent;
  const shipping = defaults.sellingShippingPerOrder;
  const feeInput = resolveEffectiveWhatnotFeeInput(defaults, summary);
  const exactPrice = calculateExactPriceForUnits(1, costPerItem * (1 + target / 100), tax, shipping, feeInput);
  if (!Number.isFinite(exactPrice) || exactPrice <= 0) return null;
  const cents = exactPrice * 100;
  if (cents > Number.MAX_SAFE_INTEGER) return null;
  const price = Math.ceil(cents - Number.EPSILON * cents) / 100;
  const fees = price - calculateNetFromGross(price, tax, shipping, 1, feeInput);
  return { price, fees, target, costPerItem };
}
