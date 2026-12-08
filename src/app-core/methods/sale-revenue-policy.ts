import type { Sale } from "../../types/app.ts";

// Imported transactions own their settled revenue, even when local fields change.
export function isImportedSale(sale: Sale | null | undefined): boolean {
  return Boolean(sale?.externalProvider || sale?.externalSaleId || sale?.externalOrderId
    || sale?.externalTransactionRefs?.length);
}

const financialFields = ["price", "quantity", "buyerShipping", "type", "date"] as const;

export function hasFinancialSaleChange(previous: Sale, next: Sale): boolean {
  if (financialFields.some(field => previous[field] !== next[field])) return true;
  return previous.type !== "wheel" && Boolean(previous.priceIsTotal) !== Boolean(next.priceIsTotal);
}

// An explicit historical classification wins over the current lot's fee profile.
export function shouldSnapshotWhatnotRevenue(previous: Sale | null, next: Sale, isWhatnotLot: boolean): boolean {
  if (isImportedSale(previous) || next.type === "wheel") return false;
  if (!previous) return isWhatnotLot;
  return hasFinancialSaleChange(previous, next) && (previous.wasWhatnotSale ?? isWhatnotLot);
}
