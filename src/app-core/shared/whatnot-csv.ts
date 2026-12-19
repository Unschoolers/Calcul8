import type {
  WhatnotImportDecisionKind,
  WhatnotImportReviewRow,
  WhatnotManualDuplicateCandidate,
  WhatnotMappedSaleType,
  WhatnotReviewImportAction,
  WhatnotSaleImportAction
} from "../../types/app.ts";

const CSV_TITLE_ALIASES = [
  "listingtitle",
  "title",
  "item",
  "product",
  "name",
  "description",
  "listing",
  "transactionmessage",
  "orderitemtitle",
  "order item",
  "product title"
];

const CSV_LISTING_TITLE_ALIASES = ["listingtitle", "listing name", "listing"];
const CSV_BUYER_NAME_ALIASES = ["buyername", "buyer", "customer", "customername", "username", "buyerusername"];
const CSV_SKU_ALIASES = ["sku", "productsku", "itemsku", "listingsku", "variantsku"];
const CSV_PRODUCT_CATEGORY_ALIASES = ["productcategory", "category", "producttype"];
const CSV_QUANTITY_ALIASES = ["quantitysold", "quantity", "qty", "count", "units", "itemcount"];
const CSV_PRICE_ALIASES = [
  "postcouponprice",
  "itemsubtotal",
  "lineitemtotal",
  "saleprice",
  "subtotal",
  "price",
  "amount",
  "total",
  "gross",
  "revenue",
  "buyerpaid",
  "transactionamount"
];
const CSV_ORIGINAL_ITEM_PRICE_ALIASES = ["originalitemprice", "itemprice", "original price", "item price"];
const CSV_SHIPPING_ALIASES = [
  "buyershipping",
  "buyer shipping",
  "buyershippingpaid",
  "shippingamount",
  "shippingprice",
  "shipping",
  "shippingfee"
];
const CSV_DATE_ALIASES = [
  "transactioncompletedatutc",
  "transactioncompletedat",
  "soldat",
  "createdat",
  "orderdate",
  "date"
];
const CSV_ORDER_PLACED_AT_ALIASES = ["orderplacedatutc", "orderplacedat", "placedat"];
const CSV_STATUS_ALIASES = ["orderstatus", "status", "orderstate", "transactiontype"];
const CSV_EXTERNAL_SALE_ID_ALIASES = ["ledgertransactionid", "salesid", "saleid", "externalsaleid", "transactionid"];
const CSV_EXTERNAL_ORDER_ID_ALIASES = ["orderid", "externalorderid"];
const CSV_EXTERNAL_ORDER_ITEM_ID_ALIASES = ["orderitemid", "externalorderitemid", "lineitemid", "itemid"];
const CSV_EXTERNAL_ACCOUNT_ID_ALIASES = ["accountid", "sellerid", "externalaccountid"];
const CSV_SALE_TYPE_ALIASES = ["saletype", "sale type", "type", "mode"];
const CSV_PACKS_COUNT_ALIASES = ["packscount", "packs", "packssold", "itemsold"];
const WHATNOT_RTYH_TOKENS = ["rtyh", "spot", "roulette", "wheel", "pick"];
const WHATNOT_BOX_TOKENS = [" box", " sealed box", " booster box"];
const WHATNOT_PACK_TOKENS = [" pack", " packs", " single", " singles"];

export interface WhatnotCsvImportDraft {
  headers: string[];
  rows: string[][];
  mapping: WhatnotCsvColumnMapping;
}

export interface WhatnotWeeklyReportPreflight {
  detected: boolean;
  totalRows: number;
  importableRows: number;
  skippedRows: number;
  grossAmount: number;
  feeAmount: number;
  netAmount: number;
  buyerPaidAmount: number;
  issueCount: number;
  duplicateOrderCount: number;
  skipReasons: Record<string, number>;
}

export interface WhatnotCsvColumnMapping {
  title: number | null;
  listingTitle: number | null;
  buyerName: number | null;
  orderPlacedAt: number | null;
  originalItemPrice: number | null;
  sku: number | null;
  productCategory: number | null;
  quantity: number | null;
  price: number | null;
  buyerShipping: number | null;
  date: number | null;
  orderStatus: number | null;
  externalSaleId: number | null;
  externalOrderId: number | null;
  externalOrderItemId: number | null;
  externalAccountId: number | null;
  saleType: number | null;
  packsCount: number | null;
}

export interface ParsedWhatnotCsvRowsResult {
  entries: WhatnotImportReviewRow[];
  skippedCount: number;
}

function normalizeCsvToken(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

function parseCsvRows(raw: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  const finishCell = () => {
    row.push(cell.trim());
    cell = "";
  };
  const finishRow = () => {
    finishCell();
    if (row.some(part => part.length > 0)) rows.push(row);
    row = [];
  };

  const consumeUnquotedCharacter = (current: string, index: number): number => {
    switch (current) {
      case ",":
        finishCell();
        break;
      case "\r":
        if (raw[index + 1] === "\n") index += 1;
        finishRow();
        break;
      case "\n":
        finishRow();
        break;
      default:
        cell += current;
    }
    return index;
  };

  for (let index = 0; index < raw.length; index += 1) {
    const current = raw[index];
    if (current === '"') {
      if (inQuotes && raw[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (inQuotes) {
      cell += current;
      continue;
    }
    index = consumeUnquotedCharacter(current, index);
  }
  if (cell.length > 0 || row.length > 0) finishRow();
  return rows;
}

function resolveCsvColumnIndex(headers: string[], aliases: string[]): number {
  const normalizedHeaders = headers.map((header) => normalizeCsvToken(header));
  for (const alias of aliases) {
    const normalizedAlias = normalizeCsvToken(alias);
    const index = normalizedHeaders.findIndex((header) => header === normalizedAlias);
    if (index >= 0) {
      return index;
    }
  }
  return -1;
}

function normalizeCsvHeaders(headers: string[], totalColumns: number): string[] {
  return Array.from(Array(totalColumns).keys(), index => {
    const raw = headers[index] ?? "";
    return raw.trim() || `Column ${index + 1}`;
  });
}

function isValidCsvColumnIndex(index: number | null, headersLength: number): index is number {
  return Number.isInteger(index) && Number(index) >= 0 && Number(index) < headersLength;
}

export function isValidWhatnotCsvColumnIndex(index: number | null, headersLength: number): index is number {
  return isValidCsvColumnIndex(index, headersLength);
}

function parseCurrencyLikeNumber(value: string): number {
  const cleaned = value
    .replace(/[$,]/g, "")
    .replace(/[^\d.-]/g, "")
    .trim();
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return parsed;
}

function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function readCsvCell(row: string[], index: number): string {
  return index >= 0 ? String(row[index] ?? "").trim() : "";
}

function parsePositiveIntegerOrNull(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  const rounded = Math.floor(parsed);
  if (rounded <= 0) return null;
  return rounded;
}

function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function buildUtcDateFromParts(
  date: [number, number, number],
  time: [number, number, number]
): Date | null {
  if (!date.every(Number.isFinite)) return null;
  const [year, month, day] = date;
  const [hour, minute, second] = time;
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second));
}

function parseUtcTimestamp(value: string): Date | null {
  const isoLikeMatch = value.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{1,2})(?::(\d{2}))?(?::(\d{2}))?)?(?:\.\d+)?(?:\s*(Z|UTC))?$/i
  );
  const slashMatch = value.match(
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?)?(?:\s*(Z|UTC))?$/i
  );
  const match = isoLikeMatch ?? slashMatch;
  if (!match) return null;
  const date: [number, number, number] = isoLikeMatch
    ? [Number(match[1]), Number(match[2]), Number(match[3])]
    : [Number(match[3]), Number(match[1]), Number(match[2])];
  const time: [number, number, number] = [Number(match[4] ?? 0), Number(match[5] ?? 0), Number(match[6] ?? 0)];
  return buildUtcDateFromParts(date, time);
}

function normalizeDateOnly(value: string): string | null {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return null;
  const explicitDateOnly = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (explicitDateOnly) {
    return trimmed;
  }

  const parsedUtc = parseUtcTimestamp(trimmed);
  if (parsedUtc && !Number.isNaN(parsedUtc.getTime())) {
    return formatLocalDate(parsedUtc);
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return formatLocalDate(parsed);
}

function inferWhatnotSaleType(rawType: unknown, title: string): WhatnotMappedSaleType | null {
  const candidate = String(rawType ?? "").trim().toLowerCase();
  if (candidate === "pack" || candidate === "box" || candidate === "rtyh") {
    return candidate;
  }
  if (candidate === "item" || candidate === "single" || candidate === "singles") {
    return "pack";
  }

  const normalizedTitle = normalizeCsvToken(title);
  if (!normalizedTitle) return null;
  if (WHATNOT_RTYH_TOKENS.some((token) => normalizedTitle.includes(token))) {
    return "rtyh";
  }
  const humanTitle = ` ${String(title ?? "").trim().toLowerCase()} `;
  if (WHATNOT_BOX_TOKENS.some((token) => humanTitle.includes(token))) {
    return "box";
  }
  if (WHATNOT_PACK_TOKENS.some((token) => humanTitle.includes(token))) {
    return "pack";
  }
  return null;
}

function buildRowId(row: Record<string, unknown>, index: number): string {
  const candidates = [
    row.externalSaleId,
    row.externalOrderItemId,
    row.externalOrderId,
    row.externalAccountId,
    row.rowId
  ];
  for (const candidate of candidates) {
    const value = String(candidate ?? "").trim();
    if (value.length > 0) return value;
  }
  return `whatnot-csv:${index + 1}`;
}

function buildValueOrFallback(row: Record<string, unknown>, keys: string[], fallback: string): string {
  for (const key of keys) {
    const value = String(row[key] ?? "").trim();
    if (value.length > 0) return value;
  }
  return fallback;
}

function buildMapping(headers: string[]): WhatnotCsvColumnMapping {
  return {
    title: resolveCsvColumnIndex(headers, CSV_TITLE_ALIASES),
    listingTitle: resolveCsvColumnIndex(headers, CSV_LISTING_TITLE_ALIASES),
    buyerName: resolveCsvColumnIndex(headers, CSV_BUYER_NAME_ALIASES),
    orderPlacedAt: resolveCsvColumnIndex(headers, CSV_ORDER_PLACED_AT_ALIASES),
    originalItemPrice: resolveCsvColumnIndex(headers, CSV_ORIGINAL_ITEM_PRICE_ALIASES),
    sku: resolveCsvColumnIndex(headers, CSV_SKU_ALIASES),
    productCategory: resolveCsvColumnIndex(headers, CSV_PRODUCT_CATEGORY_ALIASES),
    quantity: resolveCsvColumnIndex(headers, CSV_QUANTITY_ALIASES),
    price: resolveCsvColumnIndex(headers, CSV_PRICE_ALIASES),
    buyerShipping: resolveCsvColumnIndex(headers, CSV_SHIPPING_ALIASES),
    date: resolveCsvColumnIndex(headers, CSV_DATE_ALIASES),
    orderStatus: resolveCsvColumnIndex(headers, CSV_STATUS_ALIASES),
    externalSaleId: resolveCsvColumnIndex(headers, CSV_EXTERNAL_SALE_ID_ALIASES),
    externalOrderId: resolveCsvColumnIndex(headers, CSV_EXTERNAL_ORDER_ID_ALIASES),
    externalOrderItemId: resolveCsvColumnIndex(headers, CSV_EXTERNAL_ORDER_ITEM_ID_ALIASES),
    externalAccountId: resolveCsvColumnIndex(headers, CSV_EXTERNAL_ACCOUNT_ID_ALIASES),
    saleType: resolveCsvColumnIndex(headers, CSV_SALE_TYPE_ALIASES),
    packsCount: resolveCsvColumnIndex(headers, CSV_PACKS_COUNT_ALIASES)
  };
}

function resolveRequiredWeeklyColumn(headers: string[], headerName: string): number {
  const normalizedHeaderName = normalizeCsvToken(headerName);
  return headers.findIndex((header) => normalizeCsvToken(header) === normalizedHeaderName);
}

function incrementReason(reasons: Record<string, number>, reason: string): void {
  const key = reason || "UNKNOWN";
  reasons[key] = (reasons[key] ?? 0) + 1;
}

const weeklyColumns = {
  orderPlacedAt: "ORDER_PLACED_AT_UTC",
  transactionType: "TRANSACTION_TYPE",
  orderId: "ORDER_ID",
  title: "LISTING_TITLE",
  buyerName: "BUYER_NAME",
  quantity: "QUANTITY_SOLD",
  gross: "POST_COUPON_PRICE",
  net: "TRANSACTION_AMOUNT",
  buyerPaid: "BUYER_PAID",
  commissionFee: "COMMISSION_FEE",
  paymentFee: "PAYMENT_PROCESSING_FEE",
  taxCommissionFee: "TAX_ON_COMMISSION_FEE",
  taxPaymentFee: "TAX_ON_PAYMENT_PROCESSING_FEE",
  transactionId: "LEDGER_TRANSACTION_ID"
} as const;
type WeeklyColumn = keyof typeof weeklyColumns;
type WeeklyColumnMap = Record<WeeklyColumn, number>;
const optionalWeeklyColumns = new Set<WeeklyColumn>(["buyerName", "taxCommissionFee", "taxPaymentFee"]);
const weeklyFeeColumns: WeeklyColumn[] = ["commissionFee", "paymentFee", "taxCommissionFee", "taxPaymentFee"];

function mapWeeklyColumns(headers: string[]): WeeklyColumnMap {
  return Object.fromEntries(Object.entries(weeklyColumns).map(([key, header]) =>
    [key, resolveRequiredWeeklyColumn(headers, header)]
  )) as WeeklyColumnMap;
}

function hasWeeklyColumns(mapping: WeeklyColumnMap): boolean {
  return (Object.keys(mapping) as WeeklyColumn[]).every(key => optionalWeeklyColumns.has(key) || mapping[key] >= 0);
}

function nonemptyRow(row: string[]): boolean {
  return row.some(cell => String(cell || "").trim().length > 0);
}

function readWeeklyEarning(row: string[], mapping: WeeklyColumnMap) {
  const read = (key: WeeklyColumn) => readCsvCell(row, mapping[key]);
  const money = (key: WeeklyColumn) => parseCurrencyLikeNumber(read(key));
  const orderId = read("orderId");
  const gross = money("gross");
  const missingRequiredText = (["orderId", "title", "buyerName", "orderPlacedAt"] as const).some(key => !read(key));
  return {
    orderId,
    issue: missingRequiredText || parsePositiveIntegerOrNull(read("quantity")) == null || gross <= 0,
    gross, net: money("net"), buyerPaid: money("buyerPaid"),
    fees: weeklyFeeColumns.reduce((sum, key) => sum + money(key), 0)
  };
}

export function buildWhatnotWeeklyReportPreflight(
  draft: WhatnotCsvImportDraft | null | undefined
): WhatnotWeeklyReportPreflight {
  const result: WhatnotWeeklyReportPreflight = {
    detected: false, totalRows: 0, importableRows: 0, skippedRows: 0,
    grossAmount: 0, feeAmount: 0, netAmount: 0, buyerPaidAmount: 0,
    issueCount: 0, duplicateOrderCount: 0, skipReasons: {}
  };
  if (!draft) return result;
  const headers = Array.isArray(draft.headers) ? draft.headers : [];
  const rows = Array.isArray(draft.rows) ? draft.rows.filter(nonemptyRow) : [];
  result.totalRows = rows.length;
  const mapping = mapWeeklyColumns(headers);
  if (!hasWeeklyColumns(mapping)) return result;
  result.detected = true;

  const seenOrderIds = new Set<string>();
  const duplicateOrderIds = new Set<string>();
  for (const row of rows) {
    const transactionType = readCsvCell(row, mapping.transactionType).toUpperCase() || "UNKNOWN";
    if (transactionType !== "ORDER_EARNINGS") {
      result.skippedRows += 1;
      incrementReason(result.skipReasons, transactionType);
      continue;
    }
    result.importableRows += 1;
    const earning = readWeeklyEarning(row, mapping);
    if (earning.orderId) {
      if (seenOrderIds.has(earning.orderId)) duplicateOrderIds.add(earning.orderId);
      seenOrderIds.add(earning.orderId);
    }
    if (earning.issue) result.issueCount += 1;
    result.grossAmount += earning.gross;
    result.netAmount += earning.net;
    result.buyerPaidAmount += earning.buyerPaid;
    result.feeAmount += earning.fees;
  }
  result.duplicateOrderCount = duplicateOrderIds.size;
  result.issueCount += result.duplicateOrderCount;
  for (const field of ["grossAmount", "feeAmount", "netAmount", "buyerPaidAmount"] as const) {
    result[field] = roundCurrency(result[field]);
  }
  return result;
}

export function buildWhatnotCsvImportDraft(raw: string): WhatnotCsvImportDraft | null {
  const rows = parseCsvRows(raw);
  if (rows.length === 0) return null;

  const firstRow = rows[0];
  const headerMatches = Object.values(buildMapping(firstRow));
  const hasHeaderMatch = headerMatches.some((index) => isValidCsvColumnIndex(index, firstRow.length));

  const dataRows = hasHeaderMatch ? rows.slice(1) : rows;
  if (dataRows.length === 0) return null;

  const maxColumns = Math.max(
    hasHeaderMatch ? firstRow.length : 0,
    ...dataRows.map((row) => row.length)
  );
  if (maxColumns <= 0) return null;

  const headers = hasHeaderMatch
    ? normalizeCsvHeaders(firstRow, maxColumns)
    : normalizeCsvHeaders([], maxColumns);

  return {
    headers,
    rows: dataRows,
    mapping: buildMapping(headers)
  };
}

type RawReviewRow = Record<string, unknown>;
type MappedCsvRow = Record<keyof WhatnotCsvColumnMapping, string>;
const mappedFields = Object.keys(buildMapping([])) as Array<keyof WhatnotCsvColumnMapping>;

function decodeMappedRow(row: string[], headersLength: number, mapping: WhatnotCsvColumnMapping): MappedCsvRow {
  const result = {} as MappedCsvRow;
  for (const field of mappedFields) {
    const index = mapping[field];
    result[field] = isValidCsvColumnIndex(index, headersLength) ? (row[index] ?? "") : "";
  }
  return result;
}

function text(value: unknown): string {
  return String(value ?? "").trim();
}

function optionalText(value: unknown): string | undefined {
  return text(value) || undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return Number(value) || undefined;
}

function atLeastOne(value: unknown): number {
  return Math.max(1, Math.floor(Number(value) || 1));
}

function numericOrZero(value: unknown): number {
  return Number(value) || 0;
}

function firstDefined(row: RawReviewRow, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = row[key];
    if (value != null) return value;
  }
  return undefined;
}

function positiveCount(row: RawReviewRow, ...keys: string[]): number | null {
  return parsePositiveIntegerOrNull(text(firstDefined(row, ...keys)));
}

function explicitSaleType(value: unknown): WhatnotMappedSaleType | null {
  const normalized = text(value).toLowerCase();
  return normalized === "pack" || normalized === "box" || normalized === "rtyh" ? normalized : null;
}

function importIdentity(row: RawReviewRow, index: number) {
  const externalSaleId = buildValueOrFallback(row, ["externalSaleId", "saleId"], buildRowId(row, index));
  const externalOrderId = buildValueOrFallback(row, ["externalOrderId", "orderId"], externalSaleId);
  const externalOrderItemId = buildValueOrFallback(row, ["externalOrderItemId", "orderItemId", "itemId"], externalSaleId);
  const externalAccountId = buildValueOrFallback(row, ["externalAccountId", "accountId", "sellerId"], "");
  const rowId = buildValueOrFallback(row, ["rowId"], externalSaleId || externalOrderItemId || `whatnot-row:${index + 1}`);
  return { rowId, externalSaleId, externalOrderId, externalOrderItemId, externalAccountId };
}

function csvIdentity(row: MappedCsvRow, index: number, fallbackAccount: string) {
  const rowId = buildRowId(row, index);
  const externalSaleId = buildValueOrFallback(row, ["externalSaleId"], rowId);
  return {
    rowId, externalSaleId,
    externalOrderId: buildValueOrFallback(row, ["externalOrderId"], rowId),
    externalOrderItemId: buildValueOrFallback(row, ["externalOrderItemId", "externalSaleId"], rowId),
    externalAccountId: text(row.externalAccountId) || text(fallbackAccount)
  };
}

function createCsvReviewRow(row: MappedCsvRow, index: number, fallbackAccount: string): WhatnotImportReviewRow {
  const title = text(row.title);
  const placedDate = normalizeDateOnly(row.orderPlacedAt);
  const date = placedDate ?? normalizeDateOnly(row.date);
  return {
    ...csvIdentity(row, index, fallbackAccount),
    title,
    listingTitle: text(row.listingTitle) || title,
    sku: optionalText(row.sku),
    productCategory: optionalText(row.productCategory),
    buyerName: optionalText(row.buyerName),
    quantity: parsePositiveIntegerOrNull(row.quantity) ?? 1,
    price: parseCurrencyLikeNumber(row.price),
    originalItemPrice: optionalNumber(parseCurrencyLikeNumber(row.originalItemPrice)),
    buyerShipping: parseCurrencyLikeNumber(row.buyerShipping),
    date: date ?? text(row.date),
    orderPlacedAt: optionalText(placedDate ?? row.orderPlacedAt),
    orderPlacedAtRaw: optionalText(row.orderPlacedAt),
    orderStatus: text(row.orderStatus),
    action: "create",
    suggestedSaleType: inferWhatnotSaleType(row.saleType, title) ?? undefined,
    suggestedPacksCount: parsePositiveIntegerOrNull(row.packsCount) ?? undefined,
    matchSource: "none",
    requiresManualReview: true,
    selectedLotId: null,
    selectedSaleType: null,
    selectedPacksCount: null,
    skipImport: false
  };
}

export function parseWhatnotCsvRowsWithMapping(
  rows: string[][],
  headersLength: number,
  mapping: WhatnotCsvColumnMapping,
  fallbackExternalAccountId = ""
): ParsedWhatnotCsvRowsResult {
  const entries: WhatnotImportReviewRow[] = [];
  let skippedCount = 0;

  for (const [index, raw] of rows.entries()) {
    if (!raw.some(cell => String(cell || "").trim().length > 0)) continue;
    const row = decodeMappedRow(raw, headersLength, mapping);
    if (!text(row.title) || text(row.orderStatus).toUpperCase() === "TIP") {
      skippedCount += 1;
      continue;
    }
    entries.push(createCsvReviewRow(row, index, fallbackExternalAccountId));
  }
  return { entries, skippedCount };
}

function normalizeReviewSelection(row: RawReviewRow, title: string) {
  const rawType = firstDefined(row, "saleType", "type", "mode");
  const suggestedSaleType = explicitSaleType(firstDefined(row, "suggestedSaleType", "saleType", "type", "mode"))
    ?? inferWhatnotSaleType(rawType, title) ?? undefined;
  return {
    suggestedSaleType,
    selectedSaleType: explicitSaleType(firstDefined(row, "selectedSaleType", "suggestedSaleType")),
    suggestedPacksCount: positiveCount(row, "suggestedPacksCount", "packsCount", "packs") ?? undefined,
    selectedPacksCount: positiveCount(row, "selectedPacksCount", "suggestedPacksCount", "packsCount", "packs"),
    suggestedLotId: positiveCount(row, "suggestedLotId", "lotId") ?? undefined,
    selectedLotId: positiveCount(row, "selectedLotId", "suggestedLotId", "lotId")
  };
}

function inferTargetKind(action: WhatnotReviewImportAction, candidate: WhatnotManualDuplicateCandidate | null, existingSaleId: string): WhatnotImportDecisionKind | null {
  if (action === "create") return "new";
  if (action !== "update_existing") return null;
  if (candidate) return "manual_candidate";
  return existingSaleId ? "whatnot_mapping" : null;
}

function normalizeReviewDecision(row: RawReviewRow) {
  const action: WhatnotSaleImportAction = row.action === "update" || row.action === "skip" ? row.action : "create";
  const manualDuplicateCandidate = normalizeWhatnotManualDuplicateCandidate(row.manualDuplicateCandidate);
  const selectedImportAction = normalizeWhatnotReviewImportAction(row.selectedImportAction, action);
  const existingSaleId = text(row.existingSaleId);
  const targetKind = normalizeWhatnotImportDecisionKind(row.targetKind)
    ?? inferTargetKind(selectedImportAction, manualDuplicateCandidate, existingSaleId);
  const inferredTarget = selectedImportAction === "update_existing"
    ? manualDuplicateCandidate?.saleId || existingSaleId : "";
  const targetSaleId = text(row.targetSaleId) || inferredTarget;
  return {
    action, manualDuplicateCandidate, selectedImportAction, targetKind,
    existingSaleId: optionalText(existingSaleId),
    targetSaleId: optionalText(targetSaleId),
    skipImport: row.skipImport === true || action === "skip" || selectedImportAction === "skip"
  };
}

function normalizeReviewDetails(row: RawReviewRow) {
  return {
    listingTitle: optionalText(firstDefined(row, "listingTitle", "title", "name")),
    sku: optionalText(row.sku),
    productCategory: optionalText(row.productCategory),
    buyerName: optionalText(firstDefined(row, "buyerName", "customer")),
    quantity: atLeastOne(row.quantity),
    price: numericOrZero(row.price),
    originalItemPrice: optionalNumber(row.originalItemPrice),
    buyerShipping: numericOrZero(row.buyerShipping),
    date: text(row.date),
    orderPlacedAt: optionalText(row.orderPlacedAt),
    orderPlacedAtRaw: optionalText(row.orderPlacedAtRaw),
    orderStatus: text(row.orderStatus),
    listingId: optionalText(row.listingId),
    productId: optionalText(row.productId),
    variantId: optionalText(row.variantId)
  };
}

export function normalizeWhatnotReviewRows(rows: unknown[]): WhatnotImportReviewRow[] {
  return rows.flatMap((rawRow, index): WhatnotImportReviewRow[] => {
    if (!rawRow || typeof rawRow !== "object" || Array.isArray(rawRow)) return [];
    const row = rawRow as RawReviewRow;
    const title = buildValueOrFallback(row, ["title", "name", "product", "item", "description"], `Whatnot row ${index + 1}`);
    return [{
      ...importIdentity(row, index),
      title,
      ...normalizeReviewDetails(row),
      ...normalizeReviewSelection(row, title),
      ...normalizeReviewDecision(row),
      matchSource: row.matchSource === "remembered" || row.matchSource === "title" ? row.matchSource : "none",
      requiresManualReview: row.requiresManualReview !== false
    }];
  });
}

function normalizeWhatnotReviewImportAction(
  value: unknown,
  fallbackAction: WhatnotSaleImportAction
): WhatnotReviewImportAction {
  const explicit = String(value ?? "").trim().toLowerCase();
  if (explicit === "create" || explicit === "update_existing" || explicit === "skip") {
    return explicit;
  }
  if (fallbackAction === "update") return "update_existing";
  if (fallbackAction === "skip") return "skip";
  return "create";
}

function normalizeWhatnotImportDecisionKind(value: unknown): WhatnotImportDecisionKind | null {
  const explicit = String(value ?? "").trim();
  if (explicit === "new" || explicit === "whatnot_mapping" || explicit === "manual_candidate") {
    return explicit;
  }
  return null;
}

function normalizeWhatnotManualDuplicateCandidate(value: unknown): WhatnotManualDuplicateCandidate | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as RawReviewRow;
  const summary = candidate.saleSummary;
  const saleSummarySource = summary && typeof summary === "object" && !Array.isArray(summary)
    ? summary as RawReviewRow : {};
  const saleId = text(firstDefined(candidate, "saleId", "id"));
  const reasonSummary = text(firstDefined(candidate, "reasonSummary", "reason"));
  if (!saleId || !reasonSummary) return null;
  return {
    saleId,
    confidence: text(candidate.confidence).toLowerCase() === "high" ? "high" : "medium",
    reasonSummary,
    saleSummary: {
      date: text(saleSummarySource.date),
      price: numericOrZero(saleSummarySource.price),
      quantity: atLeastOne(saleSummarySource.quantity),
      packsCount: atLeastOne(saleSummarySource.packsCount),
      customer: optionalText(saleSummarySource.customer),
      memo: optionalText(saleSummarySource.memo)
    }
  };
}
