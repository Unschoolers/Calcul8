import { calculateFirstInventoryEstimate } from "../shared/first-inventory-pricing.ts";
import type { CommerceComputedObject } from "../context/commerce.ts";

export const commerceProxyComputed: Pick<CommerceComputedObject, "lotNameDraft" | "newLotPriceEstimate"> = {
  newLotPriceEstimate() {
    if (!this.firstInventoryPurchaseDraft || !this.newLotWhatnotVertical) return null;
    return calculateFirstInventoryEstimate(this.firstInventoryPurchaseDraft, {
      ...this.systemPricingDefaults,
      whatnotVertical: this.newLotWhatnotVertical
    }, this.hasProAccess, this.whatnotFeeSummary)?.price ?? null;
  },

  lotNameDraft: {
    get() {
      return this.newLotName;
    },
    set(newValue) {
      this.newLotName = String(newValue ?? "");
    }
  }
};
