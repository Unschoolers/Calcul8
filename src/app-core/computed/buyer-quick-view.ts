import type { Lot, Sale } from "../../types/app.ts";
import { DEFAULT_VALUES } from "../../constants.ts";
import { convertAmountToCad, normalizeUsdToCadRate } from "../../domain/currency.ts";

export interface BuyerLotPurchaseSummary {
  lotId: number;
  lotName: string;
  purchaseCount: number;
  totalSpent: number;
  lastPurchaseDate: string | null;
  isCurrentLot: boolean;
}

export interface BuyerQuickViewSummary {
  username: string;
  normalizedKey: string;
  currentLotId: number | null;
  totalSpentForCurrentLot: number;
  totalSpentAllLots: number;
  purchasesForCurrentLot: number;
  purchasesAllLots: number;
  lastPurchaseDate: string | null;
  groupedByLot: BuyerLotPurchaseSummary[];
}

export interface BuildBuyerQuickViewSummaryParams {
  buyerName: string;
  lots: Lot[];
  salesByLotId: Map<number, Sale[]>;
  currentLotId?: number | null;
}

export function normalizeBuyerKey(value: unknown): string {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase();
}

function normalizeDisplayName(value: unknown): string {
  return String(value ?? "").trim().replace(/\s+/g, " ");
}

export function saleGrossBuyerSpend(sale: Sale): number {
  const price = Math.max(0, Number(sale.price) || 0);
  if (sale.priceIsTotal) return price;
  return price * Math.max(1, Number(sale.quantity) || 1);
}

function latestDate(left: string | null, right: string): string {
  if (!left) return right;
  const leftTime = Date.parse(left);
  const rightTime = Date.parse(right);
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime)) {
    return rightTime > leftTime ? right : left;
  }
  return right > left ? right : left;
}

type PurchaseTotals = Pick<BuyerLotPurchaseSummary, "purchaseCount" | "totalSpent" | "lastPurchaseDate">;

function emptyPurchaseTotals(): PurchaseTotals {
  return { purchaseCount: 0, totalSpent: 0, lastPurchaseDate: null };
}

function recordPurchase(totals: PurchaseTotals, spend: number, date: string): void {
  totals.purchaseCount += 1;
  totals.totalSpent += spend;
  totals.lastPurchaseDate = latestDate(totals.lastPurchaseDate, date);
}

function createLotPurchaseSummary(lotId: number, lot: Lot | undefined, currentLotId: number | null): BuyerLotPurchaseSummary {
  return {
    ...emptyPurchaseTotals(), lotId,
    lotName: lot ? String(lot.name || "").trim() || `Lot ${lot.id}` : `Lot ${lotId}`,
    isCurrentLot: lotId === currentLotId
  };
}

function buyerSpendConverter(lot: Lot | undefined): (sale: Sale) => number {
  const rate = normalizeUsdToCadRate(lot?.exchangeRate, DEFAULT_VALUES.EXCHANGE_RATE);
  const currency = lot?.sellingCurrency === "USD" ? "USD" : "CAD";
  return sale => convertAmountToCad(saleGrossBuyerSpend(sale), currency, rate, DEFAULT_VALUES.EXCHANGE_RATE);
}

function compareBuyerLots(left: BuyerLotPurchaseSummary, right: BuyerLotPurchaseSummary): number {
  if (left.isCurrentLot !== right.isCurrentLot) return left.isCurrentLot ? -1 : 1;
  const leftDate = Date.parse(left.lastPurchaseDate ?? "");
  const rightDate = Date.parse(right.lastPurchaseDate ?? "");
  if (Number.isFinite(leftDate) && Number.isFinite(rightDate) && leftDate !== rightDate) return rightDate - leftDate;
  return right.totalSpent - left.totalSpent || left.lotName.localeCompare(right.lotName);
}

function positiveLotId(value: unknown): number | null {
  const id = Number(value);
  return Number.isFinite(id) && id > 0 ? id : null;
}

export function buildBuyerQuickViewSummary(params: BuildBuyerQuickViewSummaryParams): BuyerQuickViewSummary | null {
  const normalizedKey = normalizeBuyerKey(params.buyerName);
  if (!normalizedKey) return null;
  const currentLotId = positiveLotId(params.currentLotId);
  const lotsById = new Map((Array.isArray(params.lots) ? params.lots : []).map(lot => [Number(lot.id), lot] as const));
  const grouped = new Map<number, BuyerLotPurchaseSummary>();
  const totals = emptyPurchaseTotals();
  const salesByLot = params.salesByLotId instanceof Map ? params.salesByLotId : new Map<number, Sale[]>();

  for (const [rawLotId, rawSales] of salesByLot) {
    const lotId = Number(rawLotId);
    if (!Number.isFinite(lotId) || !Array.isArray(rawSales)) continue;
    const matches = rawSales.filter(sale => normalizeBuyerKey(sale.customer) === normalizedKey);
    if (!matches.length) continue;
    const lot = lotsById.get(lotId);
    const group = grouped.get(lotId) ?? createLotPurchaseSummary(lotId, lot, currentLotId);
    const convertSpend = buyerSpendConverter(lot);
    for (const sale of matches) {
      const spend = convertSpend(sale);
      recordPurchase(group, spend, sale.date);
      recordPurchase(totals, spend, sale.date);
    }
    grouped.set(lotId, group);
  }

  if (totals.purchaseCount <= 0) return null;
  const currentLot = currentLotId == null ? undefined : grouped.get(currentLotId);
  return {
    username: normalizeDisplayName(params.buyerName),
    normalizedKey,
    currentLotId,
    totalSpentForCurrentLot: currentLot?.totalSpent ?? 0,
    totalSpentAllLots: totals.totalSpent,
    purchasesForCurrentLot: currentLot?.purchaseCount ?? 0,
    purchasesAllLots: totals.purchaseCount,
    lastPurchaseDate: totals.lastPurchaseDate,
    groupedByLot: [...grouped.values()].sort(compareBuyerLots)
  };
}
