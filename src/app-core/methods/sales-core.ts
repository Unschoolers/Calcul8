import type {
    LotType,
    NewSaleDraft,
    Sale,
    SaleEditorValidation,
    SinglesPurchaseEntry,
    SinglesSaleDraftLine,
    SinglesSaleLine,
    UiColor
} from "../../types/app.ts";
import { calculateBulkSaleAvailability } from "../../domain/box-inventory.ts";
import { translateAppMessage } from "../i18n/index.ts";
import { toPositiveIntOrNull as normalizeSinglesPurchaseEntryId } from "../shared/singles-normalizers.ts";
import { getTodayDate, toDateOnly } from "./config-shared.ts";
import { hasFinancialSaleChange, isImportedSale } from "./sale-revenue-policy.ts";

export interface SaleSaveParams {
  preferredLanguage?: string;
  canUsePaidActions: boolean;
  currentLotType: LotType;
  sales: Sale[];
  editingSale: Sale | null;
  newSale: NewSaleDraft;
  currentLotId?: number | null;
  scopeKey?: string;
  boxesPurchased?: number;
  packsPerBox: number;
  singlesPurchases: SinglesPurchaseEntry[];
  singlesSoldCountByPurchaseId?: Record<number, number>;
  todayDate?: string;
  isWhatnotLot?: boolean;
}

type SaleValidationFailure = SaleEditorValidation & {
  ok: false;
  color: UiColor;
};

export type SaleSaveResult =
  | {
    ok: true;
    sale: Sale;
    editingIndex: number;
  }
  | SaleValidationFailure;

function normalizeWholeQuantity(value: unknown): number | null {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  const whole = Math.floor(parsed);
  return whole > 0 ? whole : null;
}

function normalizeNonNegativePrice(value: unknown): number | null {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

export function createEmptySinglesSaleDraftLine(): SinglesSaleDraftLine {
  return {
    lineId: Date.now() + Math.floor(Math.random() * 1000),
    singlesPurchaseEntryId: null,
    quantity: 1,
    price: null
  };
}

export function getDraftSinglesSaleLinesFromSale(sale: Sale | null | undefined): SinglesSaleDraftLine[] {
  if (!sale) return [createEmptySinglesSaleDraftLine()];

  if (Array.isArray(sale.singlesItems) && sale.singlesItems.length > 0) {
    return sale.singlesItems.map((line, index) => ({
      lineId: Date.now() + index,
      singlesPurchaseEntryId: normalizeSinglesPurchaseEntryId(line.singlesPurchaseEntryId),
      quantity: normalizeWholeQuantity(line.quantity) ?? 1,
      price: normalizeNonNegativePrice(line.price)
    }));
  }

  return [{
    lineId: Date.now(),
    singlesPurchaseEntryId: normalizeSinglesPurchaseEntryId(sale.singlesPurchaseEntryId),
    quantity: normalizeWholeQuantity(sale.quantity) ?? 1,
    price: normalizeNonNegativePrice(sale.price)
  }];
}

export function normalizeDraftSinglesSaleLines(draft: Pick<
  NewSaleDraft,
  "singlesItems" | "singlesPurchaseEntryId" | "quantity" | "price"
>): SinglesSaleLine[] {
  const seedLine = {
    lineId: 0,
    singlesPurchaseEntryId: normalizeSinglesPurchaseEntryId(draft.singlesPurchaseEntryId),
    quantity: normalizeWholeQuantity(draft.quantity) ?? 1,
    price: normalizeNonNegativePrice(draft.price)
  };
  const sourceLines = Array.isArray(draft.singlesItems) && draft.singlesItems.length > 0
    ? draft.singlesItems
    : [seedLine];

  return sourceLines
    .map((line) => {
      const quantity = normalizeWholeQuantity(line.quantity);
      const price = normalizeNonNegativePrice(line.price);
      if (!quantity || price == null) return null;
      return {
        singlesPurchaseEntryId: normalizeSinglesPurchaseEntryId(line.singlesPurchaseEntryId) ?? undefined,
        quantity,
        price
      } as SinglesSaleLine;
    })
    .filter((line): line is SinglesSaleLine => line != null);
}

export function getLinkedQuantityMapForSinglesLines(lines: SinglesSaleLine[]): Map<number, number> {
  const quantities = new Map<number, number>();
  for (const line of lines) {
    const entryId = normalizeSinglesPurchaseEntryId(line.singlesPurchaseEntryId);
    const quantity = normalizeWholeQuantity(line.quantity);
    if (!entryId || !quantity) continue;
    quantities.set(entryId, (quantities.get(entryId) || 0) + quantity);
  }
  return quantities;
}

export function getLinkedQuantityMapForSale(sale: Sale | null | undefined): Map<number, number> {
  if (!sale) return new Map<number, number>();
  if (Array.isArray(sale.singlesItems) && sale.singlesItems.length > 0) {
    return getLinkedQuantityMapForSinglesLines(sale.singlesItems);
  }

  const quantities = new Map<number, number>();
  const entryId = normalizeSinglesPurchaseEntryId(sale.singlesPurchaseEntryId);
  const quantity = normalizeWholeQuantity(sale.quantity);
  if (entryId && quantity) {
    quantities.set(entryId, quantity);
  }
  return quantities;
}

function getSinglesPurchaseEntryById(entries: SinglesPurchaseEntry[], entryId: number): SinglesPurchaseEntry | null {
  return entries.find((entry) => entry.id === entryId) ?? null;
}

export function getSinglesSoldQuantityForEntry(params: {
  entryId: number;
  sales: Sale[];
  singlesSoldCountByPurchaseId?: Record<number, number>;
}): number {
  const soldMapQuantity = Math.max(
    0,
    Math.floor(Number(params.singlesSoldCountByPurchaseId?.[params.entryId]) || 0)
  );
  if (soldMapQuantity > 0) return soldMapQuantity;

  return (params.sales || []).reduce((sum, sale) => {
    if (Array.isArray(sale.singlesItems) && sale.singlesItems.length > 0) {
      const lineSum = sale.singlesItems.reduce((lineTotal, line) => {
        const linkedEntryId = normalizeSinglesPurchaseEntryId(line.singlesPurchaseEntryId);
        if (linkedEntryId !== params.entryId) return lineTotal;
        const quantity = normalizeWholeQuantity(line.quantity) ?? 0;
        return lineTotal + quantity;
      }, 0);
      return sum + lineSum;
    }

    const linkedEntryId = normalizeSinglesPurchaseEntryId(sale.singlesPurchaseEntryId);
    if (linkedEntryId !== params.entryId) return sum;
    const quantity = Math.max(0, Math.floor(Number(sale.quantity) || 0));
    return sum + quantity;
  }, 0);
}

function fail(
  preferredLanguage: string | undefined,
  key: Parameters<typeof translateAppMessage>[1],
  params?: Parameters<typeof translateAppMessage>[2],
  color: UiColor = "warning"
): SaleValidationFailure {
  return {
    ok: false,
    color,
    message: translateAppMessage(preferredLanguage, key, params)
  };
}

// A validated draft has one inventory model, not a collection of optional flags.
type SaleContent = {
  type: Sale["type"];
  quantity: number;
  price: number;
  packsCount: number;
  singlesPurchaseEntryId?: number;
  singlesItems?: SinglesSaleLine[];
  priceIsTotal?: boolean;
};

type ValidatedContent = { ok: true; content: SaleContent } | SaleValidationFailure;

function validateSinglesStock(params: SaleSaveParams, lines: SinglesSaleLine[]): SaleValidationFailure | null {
  const previous = getLinkedQuantityMapForSale(params.editingSale);
  const requested = getLinkedQuantityMapForSinglesLines(lines);
  for (const [entryId, quantity] of requested) {
    const lineIndex = lines.findIndex((line) => line.singlesPurchaseEntryId === entryId);
    const entry = getSinglesPurchaseEntryById(params.singlesPurchases, entryId);
    if (!entry) {
      return { ...fail(params.preferredLanguage, "saleValidationItemUnavailable"), field: "singlesPurchaseEntryId", lineIndex };
    }
    const capacity = normalizeWholeQuantity(entry.quantity) ?? 0;
    const sold = getSinglesSoldQuantityForEntry({
      entryId, sales: params.sales, singlesSoldCountByPurchaseId: params.singlesSoldCountByPurchaseId
    });
    const available = Math.max(0, capacity - sold + (previous.get(entryId) || 0));
    if (quantity > available) {
      return { ...fail(params.preferredLanguage, "saleValidationStockExceeded", { count: available }), field: "quantity", lineIndex };
    }
  }
  return null;
}

function validateSinglesContent(params: SaleSaveParams): ValidatedContent {
  const draftLines = params.newSale.singlesItems;
  if (draftLines?.length) {
    for (const [lineIndex, line] of draftLines.entries()) {
      const quantity = Number(line.quantity);
      if (!Number.isInteger(quantity) || quantity <= 0) {
        return { ...fail(params.preferredLanguage, "saleValidationQuantityWholeNumber"), field: "quantity", lineIndex };
      }
      if (normalizeNonNegativePrice(line.price) == null) {
        return { ...fail(params.preferredLanguage, "saleValidationPriceNonNegative"), field: "price", lineIndex };
      }
    }
  }
  const lines = normalizeDraftSinglesSaleLines(params.newSale);
  if (lines.length === 0) {
    return { ...fail(params.preferredLanguage, "saleValidationSinglesLineRequired"), field: "price", lineIndex: 0 };
  }
  const unlinkedLineIndex = lines.findIndex(line => !line.singlesPurchaseEntryId && line.price <= 0);
  if (unlinkedLineIndex !== -1) {
    return { ...fail(params.preferredLanguage, "saleValidationUnlinkedTotalPrice"), field: "price", lineIndex: unlinkedLineIndex };
  }
  const stockFailure = validateSinglesStock(params, lines);
  if (stockFailure) return stockFailure;

  const quantity = lines.reduce((sum, line) => sum + line.quantity, 0);
  const price = lines.reduce((sum, line) => sum + line.price, 0);
  const wheel = params.newSale.type === "wheel";
  return {
    ok: true,
    content: {
      type: wheel ? "wheel" : "pack",
      quantity,
      price,
      packsCount: wheel ? (params.newSale.packsCount ?? 0) : quantity,
      singlesPurchaseEntryId: lines.length === 1 ? lines[0].singlesPurchaseEntryId : undefined,
      singlesItems: lines,
      priceIsTotal: true
    }
  };
}

function validateLiveBulkStock(params: SaleSaveParams, packsRequested: number): SaleValidationFailure | null {
  if (!Number.isInteger(packsRequested) || packsRequested <= 0) {
    return { ...fail(params.preferredLanguage, "saleValidationQuantityWholeNumber"), field: "quantity" };
  }
  const available = calculateBulkSaleAvailability({
    boxesPurchased: params.boxesPurchased ?? 0,
    packsPerBox: params.packsPerBox
  }, params.sales);
  const isBox = params.newSale.type === "box";
  const count = isBox ? available.boxes : available.packs;
  const requested = isBox ? packsRequested / params.packsPerBox : packsRequested;
  if (requested <= count) return null;
  const message = isBox ? "liveSaleBoxStockExceeded" : "liveSaleStockExceeded";
  return {
    ...fail(params.preferredLanguage, message, { count }),
    field: params.newSale.type === "rtyh" ? "packsCount" : "quantity"
  };
}

function validateBulkContent(params: SaleSaveParams): ValidatedContent {
  const draft = params.newSale;
  const rtyhPacks = Number(draft.packsCount);
  const manualRtyh = draft.type === "rtyh";
  if (manualRtyh && (!Number.isInteger(rtyhPacks) || rtyhPacks <= 0)) {
    return { ...fail(params.preferredLanguage, "saleValidationRtyhItems"), field: "packsCount" };
  }
  const quantity = manualRtyh ? 1 : Number(draft.quantity);
  const price = normalizeNonNegativePrice(draft.price);
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return { ...fail(params.preferredLanguage, "saleValidationQuantityPositive"), field: "quantity" };
  }
  if (!Number.isInteger(quantity)) {
    return { ...fail(params.preferredLanguage, "saleValidationQuantityWholeNumber"), field: "quantity" };
  }
  if (price == null) {
    return { ...fail(params.preferredLanguage, "saleValidationPriceNonNegative"), field: "price" };
  }
  const packCounts = {
    pack: quantity,
    box: quantity * params.packsPerBox,
    wheel: draft.packsCount ?? 0,
    rtyh: rtyhPacks
  };
  const packsCount = packCounts[draft.type];
  const stockFailure = draft.liveOrigin ? validateLiveBulkStock(params, packsCount) : null;
  if (stockFailure) return stockFailure;
  return {
    ok: true,
    content: {
      type: draft.type,
      quantity,
      price,
      packsCount,
      singlesPurchaseEntryId: undefined,
      singlesItems: undefined,
      priceIsTotal: draft.type === "wheel" ? true : params.editingSale?.priceIsTotal
    }
  };
}

function validateSaleContent(params: SaleSaveParams): ValidatedContent {
  const liveOrigin = params.newSale.liveOrigin;
  if (liveOrigin && (params.currentLotType !== "bulk"
    || liveOrigin.lotId !== params.currentLotId || liveOrigin.scopeKey !== params.scopeKey)) {
    return fail(params.preferredLanguage, "liveSaleLotChanged");
  }

  return params.currentLotType === "singles" ? validateSinglesContent(params) : validateBulkContent(params);
}

function optionalTrimmedText(value: unknown): string | undefined {
  return typeof value === "string" ? (value.trim() || undefined) : undefined;
}

export function buildSaleSaveResult(params: SaleSaveParams): SaleSaveResult {
  if (!params.canUsePaidActions) {
    return fail(params.preferredLanguage, "saleValidationPaidActions");
  }
  const buyerShipping = Number(params.newSale.buyerShipping);
  if (!Number.isFinite(buyerShipping) || buyerShipping < 0) {
    return { ...fail(params.preferredLanguage, "saleValidationBuyerShipping"), field: "buyerShipping" };
  }

  const previous = params.editingSale;
  const editingIndex = previous ? params.sales.findIndex(sale => sale.id === previous.id) : -1;
  if (previous && editingIndex === -1) {
    return fail(params.preferredLanguage, "saleValidationEditMissing", undefined, "error");
  }
  const validated = validateSaleContent(params);
  if (!validated.ok) return validated;

  const sale: Sale = {
    ...previous,
    ...validated.content,
    id: previous ? previous.id : Date.now(),
    packsCount: validated.content.packsCount || 0,
    customer: optionalTrimmedText(params.newSale.customer),
    memo: optionalTrimmedText(params.newSale.memo),
    buyerShipping,
    date: toDateOnly(params.newSale.date) ?? params.todayDate ?? getTodayDate(),
    createdAt: previous?.createdAt ?? new Date().toISOString(),
    wasWhatnotSale: previous ? previous.wasWhatnotSale : Boolean(params.isWhatnotLot)
  };
  if (previous && !isImportedSale(previous) && hasFinancialSaleChange(previous, sale)) {
    delete sale.netRevenue;
  }
  return { ok: true, sale, editingIndex };
}
