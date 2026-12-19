import { listSalesForLot } from "../../lib/cosmos/salesRepository";
import {
    getWhatnotSaleImportMappingByExternalSaleKeyHash,
    getWhatnotTargetMappingByMatchKeyHash
} from "../../lib/cosmos/whatnotRepository";
import {
    buildWhatnotRememberedMatchKeys,
    hashWhatnotMatchKey,
    isWhatnotRowLikelyRtyh
} from "../../lib/whatnot";
import type {
    ApiConfig,
    WhatnotImportRowDocument,
    WhatnotManualDuplicateCandidate,
    WhatnotManualDuplicateSaleSummary,
    WhatnotMappedSaleType
} from "../../types";
import { normalizeId, type LotSnapshot } from "./serviceCore";

function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function normalizeTitle(raw: unknown): string {
  return normalizeId(raw).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function rowTitleCanBelongToLot(rowTitle: string, lotTitle: string): boolean {
  return lotTitle.length >= 4 && (rowTitle === lotTitle || rowTitle.startsWith(`${lotTitle} `));
}

function applySuggestedTarget(
  row: WhatnotImportRowDocument,
  target: { lotId: string; saleType: WhatnotMappedSaleType; source: "remembered" | "title" }
): WhatnotImportRowDocument {
  const nextRow: WhatnotImportRowDocument = {
    ...row,
    suggestedLotId: Number(target.lotId),
    suggestedSaleType: target.saleType,
    matchSource: target.source,
    requiresManualReview: target.saleType === "rtyh",
    targetKind: row.targetKind ?? "new"
  };
  if (target.saleType === "rtyh") {
    nextRow.suggestedPacksCount = undefined;
  }
  return nextRow;
}

export async function resolveSuggestedTarget(
  config: ApiConfig,
  scopeKey: string,
  lots: LotSnapshot[],
  row: WhatnotImportRowDocument
): Promise<WhatnotImportRowDocument> {
  for (const key of buildWhatnotRememberedMatchKeys(row)) {
    const mapping = await getWhatnotTargetMappingByMatchKeyHash(config, scopeKey, hashWhatnotMatchKey(key));
    if (mapping) {
      return applySuggestedTarget(row, {
        lotId: mapping.lotId,
        saleType: mapping.saleType,
        source: "remembered"
      });
    }
  }

  const normalizedTitle = normalizeTitle(row.title);
  if (!normalizedTitle) return row;

  const exactLot = lots.find((lot) => normalizeTitle(lot.name) === normalizedTitle);
  const titleMatchedLot = exactLot ?? lots.find((lot) => rowTitleCanBelongToLot(normalizedTitle, normalizeTitle(lot.name)));
  if (!titleMatchedLot) return row;

  const saleType: WhatnotMappedSaleType = titleMatchedLot.lotType === "singles"
    ? "pack"
    : (isWhatnotRowLikelyRtyh(row) ? "rtyh" : "pack");

  return applySuggestedTarget(row, {
    lotId: titleMatchedLot.id,
    saleType,
    source: "title"
  });
}

export function decorateDuplicateState(
  row: WhatnotImportRowDocument,
  existingMapping: Awaited<ReturnType<typeof getWhatnotSaleImportMappingByExternalSaleKeyHash>>
): WhatnotImportRowDocument {
  if (!existingMapping) {
    return row;
  }

  if (existingMapping.payloadFingerprint === row.payloadFingerprint) {
    return {
      ...row,
      action: "skip",
      existingSaleId: existingMapping.saleId,
      targetKind: "whatnot_mapping",
      targetSaleId: existingMapping.saleId,
      requiresManualReview: false
    };
  }

  return {
    ...row,
    action: "update",
    existingSaleId: existingMapping.saleId,
    suggestedLotId: Number(existingMapping.lotId),
    matchSource: "remembered",
    targetKind: "whatnot_mapping",
    targetSaleId: existingMapping.saleId,
    requiresManualReview: false
  };
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return !!raw && typeof raw === "object" && !Array.isArray(raw);
}

function normalizeDateStamp(raw: unknown): string {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return value;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value.slice(0, 10);
  }
  return formatLocalDate(parsed);
}

function normalizePersonName(raw: unknown): string {
  return normalizeTitle(raw).replace(/\s+/g, " ");
}

function moneyClose(left: number, right: number): boolean {
  return Math.abs(left - right) < 0.01;
}

function getSaleRecordValue(sale: Record<string, unknown>, key: string): unknown {
  return sale[key];
}

function getSaleQuantity(sale: Record<string, unknown>): number {
  const quantity = Math.max(1, Math.floor(Number(getSaleRecordValue(sale, "quantity")) || 1));
  return quantity;
}

function getSalePacksCount(sale: Record<string, unknown>, quantity: number): number {
  const raw = Number(getSaleRecordValue(sale, "packsCount"));
  return Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.floor(raw)) : quantity;
}

function getSalePrice(sale: Record<string, unknown>): number {
  const price = Number(getSaleRecordValue(sale, "price"));
  return Number.isFinite(price) && price >= 0 ? price : 0;
}

function getSaleEffectiveTotal(sale: Record<string, unknown>): number {
  const quantity = getSaleQuantity(sale);
  const price = getSalePrice(sale);
  const priceIsTotal = getSaleRecordValue(sale, "priceIsTotal") === true;
  return priceIsTotal ? price : price * quantity;
}

function getSaleCustomer(sale: Record<string, unknown>): string {
  const customer = normalizeId(getSaleRecordValue(sale, "customer"));
  if (customer) return customer;
  return normalizeId(getSaleRecordValue(sale, "memo"));
}

function getSaleMemo(sale: Record<string, unknown>): string {
  return normalizeId(getSaleRecordValue(sale, "memo"));
}

function buildSaleSummary(sale: Record<string, unknown>): WhatnotManualDuplicateSaleSummary {
  const quantity = getSaleQuantity(sale);
  const packsCount = getSalePacksCount(sale, quantity);
  return {
    date: normalizeDateStamp(getSaleRecordValue(sale, "date")),
    price: getSalePrice(sale),
    quantity,
    packsCount,
    customer: normalizeId(getSaleRecordValue(sale, "customer")) || undefined,
    memo: getSaleMemo(sale) || undefined
  };
}

type DuplicateRow = Pick<
    WhatnotImportRowDocument,
    "externalAccountId" | "buyerName" | "quantity" | "price" | "date" | "orderPlacedAt" | "originalItemPrice" | "title" | "listingTitle"
  >;
type DuplicateSale = Awaited<ReturnType<typeof listSalesForLot>>[number];
type ScoredCandidate = { candidate: WhatnotManualDuplicateCandidate; score: number };
type DuplicateMatchContext = { row: DuplicateRow; lot: LotSnapshot; date: string; quantity: number; totalPrice: number; buyerName: string };

export function buildWhatnotManualDuplicateCandidate(
  row: DuplicateRow,
  lot: LotSnapshot,
  sales: Awaited<ReturnType<typeof listSalesForLot>>
): WhatnotManualDuplicateCandidate | null {
  const normalizedRowDate = normalizeDateStamp(row.orderPlacedAt ?? row.date);
  if (!normalizedRowDate) return null;

  const rowQuantity = Math.max(1, Math.floor(Number(row.quantity) || 1));
  const rowTotalPrice = Number(row.price);
  if (!Number.isFinite(rowTotalPrice) || rowTotalPrice < 0) return null;
  const normalizedBuyerName = normalizePersonName(row.buyerName);

  const context: DuplicateMatchContext = {
    row, lot, date: normalizedRowDate, quantity: rowQuantity, totalPrice: rowTotalPrice, buyerName: normalizedBuyerName
  };
  let bestCandidate: ScoredCandidate | null = null;
  for (const saleDocument of sales) {
    const candidate = scoreDuplicateSale(context, saleDocument);
    if (!candidate) continue;
    if (!bestCandidate || candidate.score > bestCandidate.score ||
      (candidate.score === bestCandidate.score && candidate.candidate.confidence === "high" && bestCandidate.candidate.confidence !== "high")) {
      bestCandidate = candidate;
    }
  }

  return bestCandidate?.candidate ?? null;
}

function matchesDuplicateSale(context: DuplicateMatchContext, document: DuplicateSale, sale: Record<string, unknown>): boolean {
  const { row, lot, date, quantity, totalPrice } = context;
  if (normalizeId(document.lotId) !== normalizeId(lot.id)) return false;
  const saleDate = normalizeDateStamp(getSaleRecordValue(sale, "date"));
  if (!saleDate || saleDate !== date) return false;
  const saleQuantity = getSaleQuantity(sale);
  if (saleQuantity !== quantity || !moneyClose(getSaleEffectiveTotal(sale), totalPrice)) return false;
  const saleAccount = normalizeId(getSaleRecordValue(sale, "externalAccountId"));
  if (row.externalAccountId && saleAccount && saleAccount !== normalizeId(row.externalAccountId)) return false;
  const saleType = normalizeId(getSaleRecordValue(sale, "type")).toLowerCase();
  const salePacksCount = getSalePacksCount(sale, saleQuantity);
  if (lot.lotType === "singles") return !saleType || saleType === "pack";
  return saleType !== "box" || salePacksCount > saleQuantity;
}

function scoreDuplicateSale(context: DuplicateMatchContext, document: DuplicateSale): ScoredCandidate | null {
  const sale = isRecord(document.sale) ? document.sale : null;
  if (!sale || !matchesDuplicateSale(context, document, sale)) return null;
  const { row, buyerName } = context;
  const saleQuantity = getSaleQuantity(sale);
  const saleTotalPrice = getSaleEffectiveTotal(sale);
  const saleAccount = normalizeId(getSaleRecordValue(sale, "externalAccountId"));
  let score = 60;
  const reasons = ["Exact date, amount, and quantity match"];
  if (row.originalItemPrice != null) {
    const originalPrice = Number(row.originalItemPrice);
    const unitPrice = saleQuantity > 0 ? saleTotalPrice / saleQuantity : saleTotalPrice;
    if (Number.isFinite(originalPrice) && moneyClose(originalPrice, unitPrice)) {
      score += 5;
      reasons.push("unit price aligns");
    }
  }
  if (row.externalAccountId && saleAccount && saleAccount === normalizeId(row.externalAccountId)) {
    score += 10;
    reasons.push("seller matches");
  }
  const buyerScore = scoreBuyerMatch(sale, buyerName);
  score += buyerScore.score;
  if (buyerScore.reason) reasons.push(buyerScore.reason);
  const confidence: WhatnotManualDuplicateCandidate["confidence"] = score >= 80 ? "high" : "medium";
  return { score, candidate: {
    saleId: normalizeId(document.saleId),
    confidence,
    reasonSummary: reasons.join("; "),
    saleSummary: buildSaleSummary(sale)
  } };
}

function scoreBuyerMatch(sale: Record<string, unknown>, buyerName: string): { score: number; reason: string } {
  const customer = normalizePersonName(getSaleCustomer(sale));
  const memo = normalizePersonName(getSaleMemo(sale));
  if (buyerName && customer && customer === buyerName) return { score: 25, reason: "customer matches buyer name" };
  if (buyerName && memo && memo.includes(buyerName)) return { score: 15, reason: "memo matches buyer name" };
  return { score: 0, reason: buyerName ? "buyer name available" : "" };
}

export async function buildWhatnotManualDuplicateCandidateForRow(
  config: ApiConfig,
  scopeKey: string,
  row: WhatnotImportRowDocument,
  lot: LotSnapshot
): Promise<WhatnotImportRowDocument> {
  const sales = await listSalesForLot(config, scopeKey, lot.id);
  const manualDuplicateCandidate = buildWhatnotManualDuplicateCandidate(row, lot, sales);
  if (!manualDuplicateCandidate) {
    return row;
  }

  return {
    ...row,
    manualDuplicateCandidate,
    targetKind: row.targetKind ?? "manual_candidate",
    targetSaleId: row.targetSaleId ?? manualDuplicateCandidate.saleId
  };
}
