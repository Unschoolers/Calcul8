import assert from "node:assert/strict";
import { test } from "vitest";
import type { NewSaleDraft, Sale, SinglesPurchaseEntry } from "../src/types/app.ts";
import { buildSaleSaveResult, normalizeDraftSinglesSaleLines } from "../src/app-core/methods/sales-core.ts";
import { hasFinancialSaleChange, shouldSnapshotWhatnotRevenue } from "../src/app-core/methods/sale-revenue-policy.ts";

function makeDraft(overrides: Partial<NewSaleDraft> = {}): NewSaleDraft {
  return {
    type: "pack",
    quantity: 1,
    packsCount: null,
    singlesPurchaseEntryId: null,
    singlesItems: undefined,
    price: 10,
    customer: "",
    memo: "",
    buyerShipping: 0,
    date: "2026-02-21",
    ...overrides
  };
}

function makeSale(overrides: Partial<Sale> = {}): Sale {
  return {
    id: 1,
    type: "pack",
    quantity: 1,
    packsCount: 1,
    price: 10,
    buyerShipping: 0,
    date: "2026-02-21",
    ...overrides
  };
}

function makeSinglesEntry(overrides: Partial<SinglesPurchaseEntry> = {}): SinglesPurchaseEntry {
  return {
    id: 101,
    item: "Card A",
    cardNumber: "001",
    cost: 5,
    quantity: 3,
    marketValue: 7,
    currency: "CAD",
    ...overrides
  };
}

test("normalizeDraftSinglesSaleLines falls back to legacy single-line fields", () => {
  const lines = normalizeDraftSinglesSaleLines(makeDraft({
    quantity: 2,
    price: 40,
    singlesPurchaseEntryId: 55,
    singlesItems: undefined
  }));

  assert.deepEqual(lines, [
    {
      singlesPurchaseEntryId: 55,
      quantity: 2,
      price: 40
    }
  ]);
});

test("buildSaleSaveResult builds a bulk RTYH sale and normalizes invalid date", () => {
  const result = buildSaleSaveResult({
    canUsePaidActions: true,
    currentLotType: "bulk",
    sales: [],
    editingSale: null,
    newSale: makeDraft({
      type: "rtyh",
      quantity: 3,
      packsCount: 7,
      price: 15,
      date: "invalid-date"
    }),
    packsPerBox: 16,
    singlesPurchases: [],
    todayDate: "2026-02-22"
  });

  assert.equal(result.ok, true);
  if (!result.ok) {
    throw new Error("expected save result");
  }
  assert.equal(result.sale.type, "rtyh");
  assert.equal(result.sale.quantity, 1);
  assert.equal(result.sale.packsCount, 7);
  assert.equal(result.sale.date, "2026-02-22");
});

test("buildSaleSaveResult localizes controlled validation and keeps English as the default", () => {
  const base = {
    canUsePaidActions: true,
    currentLotType: "bulk" as const,
    sales: [] as Sale[],
    editingSale: null,
    packsPerBox: 16,
    singlesPurchases: [] as SinglesPurchaseEntry[]
  };
  const french = buildSaleSaveResult({
    ...base,
    preferredLanguage: "fr-CA",
    newSale: makeDraft({ price: -1 })
  });
  const english = buildSaleSaveResult({ ...base, newSale: makeDraft({ price: -1 }) });

  assert.deepEqual(french, { ok: false, color: "warning", field: "price", message: "Entrez un prix égal ou supérieur à 0." });
  assert.deepEqual(english, { ok: false, color: "warning", field: "price", message: "Please enter a valid price (0 or greater)" });
  const zero = buildSaleSaveResult({ ...base, preferredLanguage: "fr", newSale: makeDraft({ price: 0 }) });
  assert.equal(zero.ok, true);
});

test("buildSaleSaveResult localizes stock validation without changing available quantity", () => {
  const result = buildSaleSaveResult({
    canUsePaidActions: true,
    preferredLanguage: "fr-CA",
    currentLotType: "singles",
    sales: [],
    editingSale: null,
    newSale: makeDraft({ singlesItems: [{ lineId: 1, singlesPurchaseEntryId: 101, quantity: 4, price: 12 }] }),
    packsPerBox: 16,
    singlesPurchases: [makeSinglesEntry({ quantity: 2 })]
  });

  assert.deepEqual(result, {
    ok: false,
    color: "warning",
    field: "quantity",
    lineIndex: 0,
    message: "La quantité dépasse le stock de l’item sélectionné. Stock disponible : 2."
  });
});

test("buildSaleSaveResult keeps zero-price linked items valid and requires a positive unlinked total without mutation", () => {
  const linkedDraft = makeDraft({
    price: 0,
    singlesItems: [{ lineId: 1, singlesPurchaseEntryId: 101, quantity: 1, price: 0 }]
  });
  const linkedBefore = structuredClone(linkedDraft);
  const linked = buildSaleSaveResult({
    canUsePaidActions: true,
    preferredLanguage: "fr-CA",
    currentLotType: "singles",
    sales: [],
    editingSale: null,
    newSale: linkedDraft,
    packsPerBox: 16,
    singlesPurchases: [makeSinglesEntry({ quantity: 1 })]
  });
  assert.equal(linked.ok, true);
  assert.deepEqual(linkedDraft, linkedBefore);

  const unlinkedDraft = makeDraft({
    price: 0,
    singlesItems: [{ lineId: 2, singlesPurchaseEntryId: null, quantity: 1, price: 0 }]
  });
  const unlinkedBefore = structuredClone(unlinkedDraft);
  const unlinked = buildSaleSaveResult({
    canUsePaidActions: true,
    preferredLanguage: "fr-CA",
    currentLotType: "singles",
    sales: [],
    editingSale: null,
    newSale: unlinkedDraft,
    packsPerBox: 16,
    singlesPurchases: []
  });
  assert.deepEqual(unlinked, {
    ok: false,
    color: "warning",
    field: "price",
    lineIndex: 0,
    message: "Entrez un prix total supérieur à 0 lorsqu’aucun item n’est lié."
  });
  assert.deepEqual(unlinkedDraft, unlinkedBefore);
});

test("new manual Whatnot sales record provenance and edits preserve it", () => {
  const created = buildSaleSaveResult({
    canUsePaidActions: true, currentLotType: "bulk", sales: [], editingSale: null,
    newSale: makeDraft({}), packsPerBox: 16, singlesPurchases: [], todayDate: "2026-02-22",
    isWhatnotLot: true
  });
  assert.equal(created.ok, true);
  if (!created.ok) throw new Error("expected save result");
  assert.equal(created.sale.wasWhatnotSale, true);
  const edited = buildSaleSaveResult({
    canUsePaidActions: true, currentLotType: "bulk", sales: [created.sale], editingSale: created.sale,
    newSale: makeDraft({}), packsPerBox: 16, singlesPurchases: [], todayDate: "2026-02-22",
    isWhatnotLot: false
  });
  assert.equal(edited.ok, true);
  if (!edited.ok) throw new Error("expected edit result");
  assert.equal(edited.sale.wasWhatnotSale, true);
});

test("manual sale date edits invalidate revenue snapshots while descriptive edits preserve them", () => {
  const original = makeSale({ wasWhatnotSale: true, netRevenue: 8, date: "2026-02-21" });
  const base = {
    canUsePaidActions: true, currentLotType: "bulk" as const, sales: [original], editingSale: original,
    packsPerBox: 16, singlesPurchases: [], todayDate: "2026-02-22", isWhatnotLot: true
  };
  const movedDate = buildSaleSaveResult({ ...base, newSale: makeDraft({ date: "2026-03-21" }) });
  assert.equal(movedDate.ok, true);
  if (!movedDate.ok) throw new Error("expected date edit result");
  assert.equal(movedDate.sale.netRevenue, undefined);

  const descriptive = buildSaleSaveResult({ ...base, newSale: makeDraft({ memo: "updated note" }) });
  assert.equal(descriptive.ok, true);
  if (!descriptive.ok) throw new Error("expected descriptive edit result");
  assert.equal(descriptive.sale.netRevenue, 8);
});

test("editing an imported sale preserves its authoritative netRevenue", () => {
  const imported = makeSale({ externalProvider: "whatnot", netRevenue: 7.25, price: 10 });
  const result = buildSaleSaveResult({
    canUsePaidActions: true, currentLotType: "bulk", sales: [imported], editingSale: imported,
    newSale: makeDraft({ price: 20 }), packsPerBox: 16, singlesPurchases: [], todayDate: "2026-02-22",
    isWhatnotLot: true
  });
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error("expected edit result");
  assert.equal(result.sale.netRevenue, 7.25);
});

test("editing a sale with imported transaction references preserves authoritative netRevenue", () => {
  const imported = makeSale({ netRevenue: 7.25, externalTransactionRefs: [{
    provider: "whatnot", ledgerTransactionId: "ledger", orderId: "order", orderItemId: "line"
  }] });
  const result = buildSaleSaveResult({
    canUsePaidActions: true, currentLotType: "bulk", sales: [imported], editingSale: imported,
    newSale: makeDraft({ price: 20 }), packsPerBox: 16, singlesPurchases: [], todayDate: "2026-02-22",
    isWhatnotLot: true
  });
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error("expected edit result");
  assert.equal(result.sale.netRevenue, 7.25);
});

test("buildSaleSaveResult trims and persists customer notes separately from memo", () => {
  const result = buildSaleSaveResult({
    canUsePaidActions: true,
    currentLotType: "bulk",
    sales: [],
    editingSale: null,
    newSale: makeDraft({
      customer: "  Alex  ",
      memo: "  thank you  "
    }),
    packsPerBox: 16,
    singlesPurchases: [],
    todayDate: "2026-02-22"
  });

  assert.equal(result.ok, true);
  if (!result.ok) {
    throw new Error("expected save result");
  }
  assert.equal(result.sale.customer, "Alex");
  assert.equal(result.sale.memo, "thank you");
});

test("buildSaleSaveResult aggregates singles lines into a total-price sale", () => {
  const result = buildSaleSaveResult({
    canUsePaidActions: true,
    currentLotType: "singles",
    sales: [],
    editingSale: null,
    newSale: makeDraft({
      quantity: null,
      price: null,
      singlesItems: [
        { lineId: 1, singlesPurchaseEntryId: 71, quantity: 2, price: 40 },
        { lineId: 2, singlesPurchaseEntryId: 71, quantity: 1, price: 22 }
      ]
    }),
    packsPerBox: 16,
    singlesPurchases: [makeSinglesEntry({ id: 71, quantity: 3 })],
    todayDate: "2026-02-22"
  });

  assert.equal(result.ok, true);
  if (!result.ok) {
    throw new Error("expected save result");
  }
  assert.equal(result.sale.quantity, 3);
  assert.equal(result.sale.packsCount, 3);
  assert.equal(result.sale.price, 62);
  assert.equal(result.sale.priceIsTotal, true);
  assert.deepEqual(result.sale.singlesItems, [
    { singlesPurchaseEntryId: 71, quantity: 2, price: 40 },
    { singlesPurchaseEntryId: 71, quantity: 1, price: 22 }
  ]);
  assert.equal(result.sale.singlesPurchaseEntryId, undefined);
});

test("buildSaleSaveResult rejects singles quantity that exceeds remaining stock", () => {
  const result = buildSaleSaveResult({
    canUsePaidActions: true,
    currentLotType: "singles",
    sales: [],
    editingSale: null,
    newSale: makeDraft({
      quantity: null,
      price: null,
      singlesItems: [
        { lineId: 1, singlesPurchaseEntryId: 81, quantity: 2, price: 40 },
        { lineId: 2, singlesPurchaseEntryId: 81, quantity: 1, price: 22 }
      ]
    }),
    packsPerBox: 16,
    singlesPurchases: [makeSinglesEntry({ id: 81, quantity: 2 })],
    todayDate: "2026-02-22"
  });

  assert.deepEqual(result, {
    ok: false,
    color: "warning",
    field: "quantity",
    lineIndex: 0,
    message: "Quantity exceeds selected item stock (2 available)."
  });
});

test("buildSaleSaveResult returns an error when the edited sale no longer exists", () => {
  const editingSale = makeSale({ id: 42 });
  const result = buildSaleSaveResult({
    canUsePaidActions: true,
    currentLotType: "bulk",
    sales: [],
    editingSale,
    newSale: makeDraft({
      quantity: 2,
      price: 10
    }),
    packsPerBox: 16,
    singlesPurchases: [],
    todayDate: "2026-02-22"
  });

  assert.deepEqual(result, {
    ok: false,
    color: "error",
    message: "Could not find the sale to update. Please try again."
  });
});

test("memo edits preserve imported transaction links and wheel accounting metadata", () => {
  const existing = makeSale({ type: "wheel", quantity: 2, packsCount: 2, linkedWheelId: 5,
    winningTierId: "tier-1", costOfWinningTier: 3, netRevenue: 8,
    externalProvider: "whatnot", externalAccountId: "seller", externalSaleId: "s1",
    externalOrderId: "o1", externalOrderItemId: "i1",
    externalTransactionRefs: [{ provider: "whatnot", accountId: "seller", ledgerTransactionId: "tx1", orderId: "o1", orderItemId: "i1" }] });
  const result = buildSaleSaveResult({ canUsePaidActions: true, currentLotType: "bulk", sales: [existing], editingSale: existing,
    newSale: makeDraft({ type: "wheel", quantity: 2, packsCount: 2, memo: "Corrected memo" }), packsPerBox: 8, singlesPurchases: [] });
  assert.ok(result.ok);
  for (const key of ["linkedWheelId", "winningTierId", "costOfWinningTier", "netRevenue", "externalProvider", "externalAccountId", "externalSaleId", "externalOrderId", "externalOrderItemId", "externalTransactionRefs"] as const) {
    assert.deepEqual(result.sale[key], existing[key]);
  }
  assert.equal(result.sale.memo, "Corrected memo");
  assert.equal(result.sale.packsCount, 2);
  assert.equal(result.sale.priceIsTotal, true);
});

test("changing a wheel sale price invalidates stored revenue and keeps the spin price as a total", () => {
  const existing = makeSale({ type: "wheel", quantity: 2, packsCount: 2, linkedWheelId: 5, netRevenue: 8 });
  const result = buildSaleSaveResult({ canUsePaidActions: true, currentLotType: "bulk", sales: [existing], editingSale: existing,
    newSale: makeDraft({ type: "wheel", quantity: 2, packsCount: 2, price: 15 }), packsPerBox: 8, singlesPurchases: [] });
  assert.ok(result.ok);
  assert.equal(result.sale.netRevenue, undefined);
  assert.equal(result.sale.priceIsTotal, true);
  assert.equal(result.sale.linkedWheelId, 5);
});

test("editing a singles wheel prize preserves its wheel type and inventory link", () => {
  const existing = makeSale({ type: "wheel", singlesPurchaseEntryId: 101, linkedWheelId: 5, netRevenue: 8 });
  const result = buildSaleSaveResult({ canUsePaidActions: true, currentLotType: "singles", sales: [existing], editingSale: existing,
    newSale: makeDraft({ type: "wheel", packsCount: 1, singlesItems: [{ lineId: 1, singlesPurchaseEntryId: 101, quantity: 1, price: 10 }] }),
    packsPerBox: 8, singlesPurchases: [makeSinglesEntry()] });
  assert.ok(result.ok);
  assert.equal(result.sale.type, "wheel");
  assert.equal(result.sale.singlesPurchaseEntryId, 101);
  assert.equal(result.sale.netRevenue, 8);
});

test("manual Whatnot snapshot policy respects historical classification and imported ownership", () => {
  const next = makeSale({ price: 25 });
  assert.equal(shouldSnapshotWhatnotRevenue(null, next, true), true);
  assert.equal(shouldSnapshotWhatnotRevenue(null, next, false), false);
  assert.equal(shouldSnapshotWhatnotRevenue(makeSale({ wasWhatnotSale: false }), next, true), false);
  assert.equal(shouldSnapshotWhatnotRevenue(makeSale({ wasWhatnotSale: true }), next, false), true);
  assert.equal(shouldSnapshotWhatnotRevenue(makeSale(), next, true), true);
  assert.equal(shouldSnapshotWhatnotRevenue(makeSale({ externalSaleId: "remote" }), next, true), false);
  assert.equal(shouldSnapshotWhatnotRevenue(null, makeSale({ type: "wheel" }), true), false);
  assert.equal(shouldSnapshotWhatnotRevenue(makeSale({ wasWhatnotSale: true }), makeSale({ memo: "note" }), true), false);
});

test("financial changes distinguish wheel total-price normalization from ordinary sale edits", () => {
  assert.equal(hasFinancialSaleChange(makeSale(), makeSale({ priceIsTotal: true })), true);
  assert.equal(hasFinancialSaleChange(makeSale({ type: "wheel" }), makeSale({ type: "wheel", priceIsTotal: true })), false);
  assert.equal(hasFinancialSaleChange(makeSale(), makeSale({ customer: "New customer" })), false);
});

test("editing a singles sale releases its own previous quantity but not another sale's stock", () => {
  const previous = makeSale({ quantity: 2, singlesPurchaseEntryId: 101 });
  const other = makeSale({ id: 2, singlesPurchaseEntryId: 101 });
  const base = {
    canUsePaidActions: true, currentLotType: "singles" as const,
    sales: [previous, other], editingSale: previous, packsPerBox: 16,
    singlesPurchases: [makeSinglesEntry({ quantity: 3 })]
  };
  const draft = (quantity: number) => makeDraft({ singlesItems: [{ lineId: 1, singlesPurchaseEntryId: 101, quantity, price: 10 }] });
  assert.equal(buildSaleSaveResult({ ...base, newSale: draft(2) }).ok, true);
  assert.equal(buildSaleSaveResult({ ...base, newSale: draft(3) }).ok, false);
});

test("a Live draft rechecks current stock and lot at confirmation", () => {
  const params = {
    preferredLanguage: "en-CA",
    canUsePaidActions: true,
    currentLotType: "bulk" as const,
    sales: [makeSale({ quantity: 5, packsCount: 5 })],
    boxesPurchased: 2,
    editingSale: null,
    newSale: makeDraft({ type: "box", liveOrigin: { lotId: 1, scopeKey: "personal" } }),
    packsPerBox: 4,
    singlesPurchases: [],
    currentLotId: 1,
    scopeKey: "personal"
  };
  assert.deepEqual(buildSaleSaveResult(params), {
    ok: false,
    color: "warning",
    message: "Only 0 full boxes are available in this lot.",
    field: "quantity"
  });
  assert.equal(buildSaleSaveResult({ ...params, sales: [makeSale({ quantity: 4, packsCount: 4 })] }).ok, true);
  assert.equal(buildSaleSaveResult({ ...params, currentLotId: 2, sales: [makeSale({ quantity: 4, packsCount: 4 })] }).ok, false);
  assert.equal(buildSaleSaveResult({ ...params, scopeKey: "workspace:other", sales: [makeSale({ quantity: 4, packsCount: 4 })] }).ok, false);
});

test("a Live random hit requires the seller's actual items won", () => {
  const params = {
    preferredLanguage: "en-CA",
    canUsePaidActions: true,
    currentLotType: "bulk" as const,
    sales: [makeSale()],
    boxesPurchased: 1,
    editingSale: null,
    newSale: makeDraft({ type: "rtyh", liveOrigin: { lotId: 1, scopeKey: "personal" } }),
    packsPerBox: 4,
    singlesPurchases: [],
    currentLotId: 1,
    scopeKey: "personal"
  };
  assert.equal(buildSaleSaveResult(params).ok, false);
  assert.deepEqual(buildSaleSaveResult({ ...params, newSale: { ...params.newSale, packsCount: 4 } }), {
    ok: false,
    color: "warning",
    message: "Only 3 items are available in this lot.",
    field: "packsCount"
  });
  const result = buildSaleSaveResult({ ...params, newSale: { ...params.newSale, packsCount: 3 } });
  assert.ok(result.ok);
  assert.equal(result.sale.quantity, 1);
  assert.equal(result.sale.packsCount, 3);
});

test("Live uses current physical box sizes after a lot correction", () => {
  const params = {
    canUsePaidActions: true,
    currentLotType: "bulk" as const,
    boxesPurchased: 2,
    sales: [makeSale({ type: "box", packsCount: 20 })],
    editingSale: null,
    newSale: makeDraft({ type: "box", liveOrigin: { lotId: 1, scopeKey: "personal" } }),
    packsPerBox: 10,
    singlesPurchases: [],
    currentLotId: 1,
    scopeKey: "personal"
  };
  assert.equal(buildSaleSaveResult(params).ok, true);
  assert.equal(buildSaleSaveResult({
    ...params,
    packsPerBox: 20,
    sales: [makeSale({ type: "box", packsCount: 10 }), makeSale({ id: 2, packsCount: 1 })]
  }).ok, false);
});
