import { computed, ref, shallowRef, watch, type ComputedRef } from "vue";
import { getSaleSinglesLines } from "../../../app-core/computed/singles-helpers.ts";
import { shopifyBindingsScopeKey } from "../../../app-core/methods/ui/shopify/shopify-bindings.ts";
import type { CurrencyCode, Sale, SinglesPurchaseEntry } from "../../../types/app.ts";
import type { SinglesConfigPorts, SinglesPurchasingPorts } from "./singlesConfigPorts.ts";

type RowSnapshot = { row: SinglesPurchaseEntry; sold: number; priceCurrency: CurrencyCode };
type UndoBatch = { previous: SinglesPurchaseEntry[]; applied: RowSnapshot[] };

function parsePrice(input: string): number | null {
  const value = input.trim().replace(",", ".");
  if (!/^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(value)) return null;
  const amount = Number(value);
  return Number.isSafeInteger(Math.round(amount * 100)) ? amount : null;
}

function parseQuantity(input: string): number | null {
  const value = input.trim();
  const amount = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(amount) ? amount : null;
}

function isLinkedLot(config: SinglesConfigPorts, scope: string) {
  const summary = config.shopifyBindingsSummary;
  return config.shopifyBindingsScope === scope
    && Boolean(summary && (!config.shopifyConnectionShop || summary.shop === config.shopifyConnectionShop)
      && summary.bindings.some((binding) => binding.lotId === config.currentLotId));
}

function countPhysicalSinglesSold(sales: Sale[]): number {
  return sales.reduce((sum, sale) => {
    if (sale.type === "wheel" && !sale.packsCount && sale.singlesPurchaseEntryId == null && !sale.singlesItems?.length) {
      return sum;
    }
    return getSaleSinglesLines(sale).reduce((total, line) => total + line.quantity, sum);
  }, 0);
}

function createQuantityGuard(config: SinglesConfigPorts) {
  const sold = computed(() => countPhysicalSinglesSold(config.sales));
  return (updates: Array<Pick<SinglesPurchaseEntry, "id" | "quantity">>) => {
    const quantities = new Map(updates.map(({ id, quantity }) => [id, quantity]));
    const capacity = config.singlesPurchases.reduce((total, row) => total + (quantities.get(row.id) ?? row.quantity), 0);
    return Number.isSafeInteger(capacity) && Number.isSafeInteger(sold.value) && capacity >= sold.value;
  };
}

function validateQuantity(
  reviewed: RowSnapshot[],
  quantity: number | null,
  canReplaceQuantities: ReturnType<typeof createQuantityGuard>
) {
  if (quantity === null) return "singlesBatchQuantityInvalid";
  if (reviewed.some(({ sold }) => quantity < sold)) return "singlesBatchSoldError";
  if (reviewed.some(({ row }) => row.quantity !== quantity)
    && !canReplaceQuantities(reviewed.map(({ row }) => ({ id: row.id, quantity })))) return "singlesBatchLotSoldError";
  return "";
}

function useSinglesMobileBatch(
  config: SinglesConfigPorts,
  purchasing: SinglesPurchasingPorts,
  selectedRows: ComputedRef<SinglesPurchaseEntry[]>,
  afterApply: () => void
) {
  const batchReview = shallowRef<RowSnapshot[] | null>(null);
  const batchUndo = shallowRef<UndoBatch | null>(null);
  const batchPrice = ref("");
  const batchQuantity = ref("");
  const scope = computed(() => shopifyBindingsScopeKey(config));
  const linkedLot = computed(() => isLinkedLot(config, scope.value));
  const canReplaceQuantities = createQuantityGuard(config);

  function snapshot(row: SinglesPurchaseEntry): RowSnapshot {
    return {
      row: { ...row },
      sold: purchasing.getSinglesSoldQuantity(row.id),
      priceCurrency: purchasing.getSinglesEntryMarketValueCurrency(row)
    };
  }

  const rowsById = computed(() => new Map(config.singlesPurchases.map((row) => [row.id, row])));
  function matchesCurrent(expected: RowSnapshot) {
    const row = rowsById.value.get(expected.row.id);
    return Boolean(row
      && Object.keys(row).length === Object.keys(expected.row).length
      && Object.entries(row).every(([key, value]) => expected.row[key as keyof SinglesPurchaseEntry] === value)
      && expected.sold === purchasing.getSinglesSoldQuantity(row.id)
      && expected.priceCurrency === purchasing.getSinglesEntryMarketValueCurrency(row));
  }

  function openBatchReview() {
    if (config.currentLotId == null || selectedRows.value.length === 0) return;
    batchPrice.value = "";
    batchQuantity.value = "";
    batchReview.value = selectedRows.value.map(snapshot);
  }

  const batchPriceCurrency = computed(() => {
    const currencies = new Set(batchReview.value?.map(({ priceCurrency }) => priceCurrency));
    return currencies.size === 1 ? currencies.values().next().value : undefined;
  });

  const priceValue = computed(() => parsePrice(batchPrice.value));
  const quantityValue = computed(() => parseQuantity(batchQuantity.value));
  const batchError = computed(() => {
    const reviewed = batchReview.value;
    if (!reviewed) return "";
    if (linkedLot.value) return "singlesBatchLinkedError";
    if (purchasing.isSinglesMarketRefreshBusy) return "singlesBatchRefreshError";
    if (!reviewed.every(matchesCurrent)) return "singlesBatchStaleError";
    if (batchPrice.value.trim() && (!batchPriceCurrency.value || priceValue.value === null)) {
      return "singlesBatchPriceInvalid";
    }
    return batchQuantity.value.trim() ? validateQuantity(reviewed, quantityValue.value, canReplaceQuantities) : "";
  });

  const pendingChanges = computed(() => (batchReview.value ?? []).flatMap(({ row }) => {
    const marketValue = priceValue.value ?? row.marketValue;
    const quantity = quantityValue.value ?? row.quantity;
    if (row.marketValue === marketValue && row.quantity === quantity) return [];
    return [{ before: row, after: { ...row, marketValue, quantity } }];
  }));

  function writeRows(rows: SinglesPurchaseEntry[]) {
    const previous = config.singlesPurchases;
    const byId = new Map(rows.map((row) => [row.id, row]));
    config.singlesPurchases = config.singlesPurchases.map((row) => byId.get(row.id) ?? row);
    if (config.onSinglesPurchaseRowsChange() !== false) return true;
    config.singlesPurchases = previous;
    return false;
  }

  function applyBatchChanges() {
    const changes = pendingChanges.value;
    if (batchError.value || !changes.length) return;

    const lotId = config.currentLotId;
    const currentScope = scope.value;
    if (!writeRows(changes.map(({ after }) => after))) return;
    if (scope.value !== currentScope || config.currentLotId !== lotId) return;

    const applied = changes.flatMap(({ after }) => {
      const row = rowsById.value.get(after.id);
      return row ? [snapshot(row)] : [];
    });
    batchUndo.value = applied.length === changes.length
      ? { previous: changes.map(({ before }) => before), applied }
      : null;
    afterApply();
  }

  const canUndoBatch = computed(() => Boolean(batchUndo.value
    && !linkedLot.value
    && !purchasing.isSinglesMarketRefreshBusy
    && batchUndo.value.applied.every(matchesCurrent)
    && (!batchUndo.value.previous.some((row) => row.quantity !== rowsById.value.get(row.id)?.quantity)
      || canReplaceQuantities(batchUndo.value.previous))));

  function undoBatchChanges() {
    if (!canUndoBatch.value || !batchUndo.value) return;
    if (!writeRows(batchUndo.value.previous)) return;
    batchUndo.value = null;
    config.notify(config.t("singlesBatchUndone"), "info");
  }

  return {
    batchReview, openBatchReview, closeBatchReview: () => { batchReview.value = null; },
    batchPrice, batchQuantity, batchPriceCurrency, batchError, pendingChanges,
    applyBatchChanges, batchUndo, canUndoBatch, undoBatchChanges
  };
}

export function useSinglesMobileSelection(config: SinglesConfigPorts, purchasing: SinglesPurchasingPorts) {
  const mobileSelectMode = ref(false);
  const mobileSelectedIds = ref<number[]>([]);
  const selectedRows = computed(() => {
    const selected = new Set(mobileSelectedIds.value);
    return purchasing.visibleSinglesPurchases.filter((row) => selected.has(row.id));
  });

  const batch = useSinglesMobileBatch(config, purchasing, selectedRows, () => {
    clearSelection();
    mobileSelectMode.value = false;
  });

  function clearSelection() {
    batch.closeBatchReview();
    mobileSelectedIds.value = [];
  }

  watch([() => shopifyBindingsScopeKey(config), () => config.currentLotId], () => {
    clearSelection();
    mobileSelectMode.value = false;
    batch.batchUndo.value = null;
  }, { flush: "sync" });

  watch([() => purchasing.singlesSearchQuery, () => purchasing.showFullySoldSingles], clearSelection, { flush: "sync" });

  function toggleMobileSelectMode() {
    mobileSelectMode.value = !mobileSelectMode.value;
    clearSelection();
  }

  function toggleMobileRow(id: number) {
    mobileSelectedIds.value = mobileSelectedIds.value.includes(id)
      ? mobileSelectedIds.value.filter((selectedId) => selectedId !== id)
      : [...mobileSelectedIds.value, id];
  }

  return {
    ...batch,
    mobileSelectMode, selectedRows, toggleMobileSelectMode, toggleMobileRow,
    isMobileRowSelected: (id: number) => mobileSelectedIds.value.includes(id)
  };
}
