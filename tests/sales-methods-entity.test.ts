import assert from "node:assert/strict";
import { beforeEach, test, vi } from "vitest";

const {
  canUseAuthoritativeSalesLiveApiMock,
  saveAuthoritativeSaleMock,
  deleteAuthoritativeSaleMock,
  fetchAuthoritativeAllSalesMock,
  fetchAuthoritativeSalesMock,
  cacheAuthoritativeSalesMock
} = vi.hoisted(() => ({
  canUseAuthoritativeSalesLiveApiMock: vi.fn(),
  saveAuthoritativeSaleMock: vi.fn(),
  deleteAuthoritativeSaleMock: vi.fn(),
  fetchAuthoritativeAllSalesMock: vi.fn(),
  fetchAuthoritativeSalesMock: vi.fn(),
  cacheAuthoritativeSalesMock: vi.fn()
}));

vi.mock("chart.js/auto", () => ({
  default: class MockChart {
    static getChart = vi.fn(() => null);
  }
}));

vi.mock("../src/app-core/methods/config-shared.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/app-core/methods/config-shared.ts")>(
    "../src/app-core/methods/config-shared.ts"
  );
  return {
    ...actual,
    getTodayDate: () => "2026-03-17"
  };
});

vi.mock("../src/app-core/methods/entity-api-shared.ts", () => {
  class SalesLiveApiError extends Error {
    status: number;

    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  }

  return {
    SalesLiveApiError,
    canUseAuthoritativeSalesLiveApi: canUseAuthoritativeSalesLiveApiMock
  };
});

vi.mock("../src/app-core/methods/lot-sales-api.ts", () => ({
    saveAuthoritativeSale: saveAuthoritativeSaleMock,
    deleteAuthoritativeSale: deleteAuthoritativeSaleMock,
    fetchAuthoritativeAllSales: fetchAuthoritativeAllSalesMock,
    fetchAuthoritativeSales: fetchAuthoritativeSalesMock,
    cacheAuthoritativeSales: cacheAuthoritativeSalesMock
}));

import { salesMethods } from "../src/app-core/methods/sales.ts";
import { SalesLiveApiError } from "../src/app-core/methods/entity-api-shared.ts";

class MockHtmlCanvasElement {
  getContext = vi.fn(() => ({ id: "ctx" }));
}

function createContext(overrides: Record<string, unknown> = {}) {
  const context = {
    currentLotId: 1,
    currentLotType: "bulk",
    activeScopeType: "personal",
    activeWorkspaceId: null as string | null,
    googleAuthEpoch: 0,
    currentTab: "sales",
    isOffline: false,
    canUsePaidActions: true,
    packsPerBox: 16,
    singlesPurchases: [] as Array<Record<string, unknown>>,
    singlesSoldCountByPurchaseId: {},
    sales: [] as Array<Record<string, unknown>>,
    salesByLotId: new Map(),
    lots: [] as Array<Record<string, unknown>>,
    portfolioSelectedLotIds: [] as number[],
    portfolioChartView: "trend",
    allLotPerformance: [] as Array<Record<string, unknown>>,
    salesCacheEpoch: 0,
    editingSale: null,
    newSale: {
      type: "pack",
      quantity: 1,
      packsCount: null,
      price: 10,
      buyerShipping: 0,
      date: "2026-03-17"
    },
    notify: vi.fn(),
    askConfirmation: vi.fn((_payload: unknown, action: () => void) => action()),
    cancelSale: vi.fn(),
    initSalesChart: vi.fn(),
    initPortfolioChart: vi.fn(),
    loadSalesForLotId: vi.fn(() => []),
    getSalesStorageKey: (lotId: number) => `sales_${lotId}`,
    getSalesCacheEntry(lotId: number) {
      const raw = globalThis.localStorage?.getItem?.(`sales_${lotId}`) ?? null;
      if (!raw) {
        return { status: "missing" as const, sales: [] };
      }
      try {
        const parsed = JSON.parse(raw);
        const sales = Array.isArray(parsed) ? parsed : [];
        const hasExplicitLoadedState = globalThis.localStorage?.getItem?.(`sales_status_${lotId}`) === "loaded";
        return {
          status: hasExplicitLoadedState || sales.length > 0 ? "loaded" as const : "missing" as const,
          sales
        };
      } catch {
        return { status: "missing" as const, sales: [] };
      }
    },
    getAllSalesByLotId(lotIds?: number[] | null) {
      return salesMethods.getAllSalesByLotId.call(this as never, lotIds ?? null);
    },
    formatCurrency: (value: number) => `$${value.toFixed(2)}`,
    formatDate: (value: string) => value,
    netFromGross: vi.fn((gross: number) => gross),
    $nextTick: (callback: () => void) => callback(),
    ...overrides
  };
  return context;
}

beforeEach(() => {
  vi.clearAllMocks();
  cacheAuthoritativeSalesMock.mockReset();
  cacheAuthoritativeSalesMock.mockImplementation(() => undefined);
  canUseAuthoritativeSalesLiveApiMock.mockReturnValue(true);
  vi.stubGlobal("HTMLCanvasElement", MockHtmlCanvasElement as unknown as typeof HTMLCanvasElement);
  vi.stubGlobal("localStorage", {
    getItem: vi.fn(() => null),
    setItem: vi.fn(),
    removeItem: vi.fn()
  });
});

test("manual preorder sale waits for confirmation and saves once without changing the receipt date", async () => {
  let confirm: (() => void) | undefined;
  const lot = { id: 1, expectedReceiptDate: "2026-11-12" };
  const ctx = createContext({
    lots: [lot],
    askConfirmation: vi.fn((_payload: unknown, action: () => void) => { confirm = action; })
  });
  saveAuthoritativeSaleMock.mockResolvedValue({
    id: 1,
    type: "pack",
    quantity: 1,
    packsCount: 1,
    price: 10,
    buyerShipping: 0,
    date: "2026-03-17",
    version: 1
  });

  const pending = salesMethods.saveSale.call(ctx as never);
  await Promise.resolve();
  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 0);
  assert.deepEqual(ctx.sales, []);
  assert.equal(lot.expectedReceiptDate, "2026-11-12");
  assert.equal((ctx.askConfirmation as ReturnType<typeof vi.fn>).mock.calls[0]?.[0].title, "Sell before receipt?");
  confirm?.();

  const outcome = await pending;
  assert.equal(outcome.kind, "confirmed");
  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 1);
  assert.equal(lot.expectedReceiptDate, "2026-11-12");
});

test("canceling a preorder sale leaves sale, inventory, and receipt date untouched", async () => {
  let cancel: (() => void) | undefined;
  const lot = { id: 1, expectedReceiptDate: "2026-11-12" };
  const ctx = createContext({
    lots: [lot],
    askConfirmation: vi.fn((_payload: unknown, _action: () => void, onCancel?: () => void) => { cancel = onCancel; })
  });

  const pending = salesMethods.saveSale.call(ctx as never);
  await Promise.resolve();
  cancel?.();

  assert.deepEqual(await pending, { kind: "skipped", reason: "cancelled" });
  assert.deepEqual(ctx.sales, []);
  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 0);
  assert.equal(lot.expectedReceiptDate, "2026-11-12");
});

test("an imported preorder sale price-only edit does not prompt", async () => {
  const existing = {
    id: 7, type: "pack", quantity: 1, packsCount: 1, price: 10, buyerShipping: 0,
    date: "2026-03-17", externalProvider: "whatnot", externalSaleId: "ext-7"
  };
  const lot = { id: 1, expectedReceiptDate: "2026-11-12" };
  const ctx = createContext({
    lots: [lot],
    sales: [existing],
    editingSale: existing,
    newSale: { type: "pack", quantity: 1, packsCount: null, price: 12, buyerShipping: 0, date: "2026-03-17" }
  });
  saveAuthoritativeSaleMock.mockResolvedValue({ ...existing, price: 12, version: 2 });

  await salesMethods.saveSale.call(ctx as never);

  assert.equal((ctx.askConfirmation as ReturnType<typeof vi.fn>).mock.calls.length, 0);
  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 1);
});

test("manually increasing an imported preorder sale still requires confirmation", async () => {
  let confirm: (() => void) | undefined;
  const existing = {
    id: 7, type: "pack", quantity: 1, packsCount: 1, price: 10, buyerShipping: 0,
    date: "2026-03-17", externalProvider: "whatnot", externalSaleId: "ext-7"
  };
  const lot = { id: 1, expectedReceiptDate: "2026-11-12" };
  const ctx = createContext({
    lots: [lot],
    sales: [existing],
    editingSale: existing,
    newSale: { type: "pack", quantity: 2, packsCount: 2, price: 12, buyerShipping: 0, date: "2026-03-17" },
    askConfirmation: vi.fn((_payload: unknown, action: () => void) => { confirm = action; })
  });
  saveAuthoritativeSaleMock.mockResolvedValue({ ...existing, quantity: 2, packsCount: 2, version: 2 });

  const pending = salesMethods.saveSale.call(ctx as never);
  await Promise.resolve();
  assert.equal((ctx.askConfirmation as ReturnType<typeof vi.fn>).mock.calls.length, 1);
  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 0);
  confirm?.();
  await pending;

  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 1);
  assert.equal(lot.expectedReceiptDate, "2026-11-12");
});

test("increasing an edited preorder sale waits for confirmation and rejects a changed receipt source", async () => {
  let confirm: (() => void) | undefined;
  const existing = { id: 7, type: "pack", quantity: 1, packsCount: 1, price: 10, buyerShipping: 0, date: "2026-03-17" };
  const lot = { id: 1, expectedReceiptDate: "2026-11-12" };
  const ctx = createContext({
    lots: [lot],
    sales: [existing],
    editingSale: existing,
    newSale: { type: "pack", quantity: 2, packsCount: 2, price: 12, buyerShipping: 0, date: "2026-03-17" },
    askConfirmation: vi.fn((_payload: unknown, action: () => void) => { confirm = action; })
  });

  const pending = salesMethods.saveSale.call(ctx as never);
  await Promise.resolve();
  assert.equal((ctx.askConfirmation as ReturnType<typeof vi.fn>).mock.calls.length, 1);
  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 0);
  lot.expectedReceiptDate = "2026-11-13";
  confirm?.();

  assert.deepEqual(await pending, { kind: "skipped", reason: "cancelled" });
  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 0);
  assert.equal((ctx.sales as unknown[]).length, 1);
});

test("an accepted preorder edit cannot be written after the active lot changes", async () => {
  let confirm: (() => void) | undefined;
  const existing = { id: 7, type: "pack", quantity: 1, packsCount: 1, price: 10, buyerShipping: 0, date: "2026-03-17" };
  const ctx = createContext({
    lots: [{ id: 1, expectedReceiptDate: "2026-11-12" }, { id: 2 }],
    sales: [existing],
    editingSale: existing,
    newSale: { type: "pack", quantity: 2, packsCount: 2, price: 12, buyerShipping: 0, date: "2026-03-17" },
    askConfirmation: vi.fn((_payload: unknown, action: () => void) => { confirm = action; })
  });

  const pending = salesMethods.saveSale.call(ctx as never);
  await Promise.resolve();
  ctx.currentLotId = 2;
  confirm?.();

  assert.deepEqual(await pending, { kind: "skipped", reason: "stale-scope" });
  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 0);
});

test("saveSale uses authoritative API and appends the saved sale metadata", async () => {
  const cancelSale = vi.fn();
  const ctx = createContext({
    cancelSale
  });
  saveAuthoritativeSaleMock.mockResolvedValue({
    id: 1,
    type: "pack",
    quantity: 1,
    packsCount: 1,
    price: 10,
    buyerShipping: 0,
    date: "2026-03-17",
    version: 2
  });

  salesMethods.saveSale.call(ctx as never);
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 1);
  assert.equal((ctx.sales as Array<{ version?: number }>).length, 1);
  assert.equal((ctx.sales as Array<{ version?: number }>)[0]?.version, 2);
  assert.equal(cancelSale.mock.calls.length, 1);
  assert.equal(cacheAuthoritativeSalesMock.mock.calls.length, 1);
});

test("getAllSalesByLotId prefers in-memory current lot sales and loads the rest by lot id", () => {
  const loadSalesForLotId = vi.fn((lotId: number) => {
    if (lotId === 2) {
      return [{
        id: 22,
        type: "pack",
        quantity: 1,
        packsCount: 1,
        price: 20,
        buyerShipping: 0,
        date: "2026-03-17"
      }];
    }
    return [];
  });
  const ctx = createContext({
    currentLotId: 1,
    lots: [{ id: 1 }, { id: 2 }, { id: 3 }],
    sales: [{
      id: 11,
      type: "pack",
      quantity: 1,
      packsCount: 1,
      price: 10,
      buyerShipping: 0,
      date: "2026-03-17"
    }],
    loadSalesForLotId
  });

  const allSalesByLotId = salesMethods.getAllSalesByLotId.call(ctx as never, [1, 2]);

  assert.deepEqual([...allSalesByLotId.keys()], [1, 2]);
  assert.equal(allSalesByLotId.get(1)?.[0]?.id, 11);
  assert.equal(allSalesByLotId.get(2)?.[0]?.id, 22);
  assert.deepEqual(loadSalesForLotId.mock.calls, [[2]]);
});

test("addWheelSaleToLot uses authoritative persistence for non-current lots too", async () => {
  const notify = vi.fn();
  const loadSalesForLotId = vi.fn(() => []);
  const ctx = createContext({
    currentLotId: 1,
    notify,
    loadSalesForLotId
  });
  saveAuthoritativeSaleMock.mockResolvedValue({
    id: 77,
    type: "wheel",
    quantity: 1,
    packsCount: 1,
    price: 10,
    buyerShipping: 0,
    date: "2026-03-17",
    version: 1
  });

  salesMethods.addWheelSaleToLot.call(ctx as never, 2, {
    id: 77,
    type: "wheel",
    quantity: 1,
    packsCount: 1,
    price: 10,
    buyerShipping: 0,
    date: "2026-03-17"
  });
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 1);
  assert.deepEqual(saveAuthoritativeSaleMock.mock.calls[0]?.slice(1), [2, {
    id: 77,
    type: "wheel",
    quantity: 1,
    packsCount: 1,
    price: 10,
    buyerShipping: 0,
    date: "2026-03-17"
  }, 0]);
  assert.equal(cacheAuthoritativeSalesMock.mock.calls.length, 1);
  assert.equal(loadSalesForLotId.mock.calls.length, 1);
  assert.deepEqual(notify.mock.calls.at(-1), ["Wheel sale recorded", "success"]);
});

test("wheel sale notifications use the preferred French language", async () => {
  const ctx = createContext({ preferredLanguage: "fr-CA" });
  saveAuthoritativeSaleMock.mockResolvedValue({
    id: 77, type: "wheel", quantity: 1, packsCount: 1, price: 10,
    buyerShipping: 0, date: "2026-03-17", version: 1
  });

  const saved = await salesMethods.addWheelSaleToLot.call(ctx as never, 1, {
    id: 77, type: "wheel", quantity: 1, packsCount: 1, price: 10,
    buyerShipping: 0, date: "2026-03-17"
  });

  assert.equal(saved, true);
  assert.deepEqual(ctx.notify.mock.calls.at(-1), ["Vente de roue enregistrée", "success"]);
});

test("wheel cache failure and save failure notices are French", async () => {
  const cacheFailureContext = createContext({ preferredLanguage: "fr-CA" });
  saveAuthoritativeSaleMock.mockResolvedValue({
    id: 77, type: "wheel", quantity: 1, packsCount: 1, price: 10,
    buyerShipping: 0, date: "2026-03-17", version: 1
  });
  cacheAuthoritativeSalesMock.mockImplementation(() => { throw new Error("quota exceeded"); });

  const saved = await salesMethods.addWheelSaleToLot.call(cacheFailureContext as never, 1, {
    id: 77, type: "wheel", quantity: 1, packsCount: 1, price: 10,
    buyerShipping: 0, date: "2026-03-17"
  });

  assert.equal(saved, true);
  assert.deepEqual(cacheFailureContext.notify.mock.calls, [
    ["La vente de la roue a été enregistrée dans le cloud, mais le cache local n’a pas pu être mis à jour.", "warning"],
    ["Vente de roue enregistrée", "success"]
  ]);

  const failedSaveContext = createContext({ preferredLanguage: "fr-CA" });
  saveAuthoritativeSaleMock.mockRejectedValue(new Error("network unavailable"));
  fetchAuthoritativeSalesMock.mockResolvedValue(null);

  const failed = await salesMethods.addWheelSaleToLot.call(failedSaveContext as never, 1, {
    id: 78, type: "wheel", quantity: 1, packsCount: 1, price: 10,
    buyerShipping: 0, date: "2026-03-17"
  });

  assert.equal(failed, false);
  assert.deepEqual(failedSaveContext.notify.mock.calls, [["Impossible d’enregistrer la vente de roue", "error"]]);
});

test("Whatnot history-loading notice is localized and prevents saving the draft", async () => {
  const ctx = createContext({
    preferredLanguage: "fr-CA",
    lots: [{ id: 1, feeProfilePreset: "whatnot" }]
  });
  fetchAuthoritativeAllSalesMock.mockResolvedValue(null);

  const outcome = await salesMethods.saveSale.call(ctx as never);

  assert.deepEqual(outcome, { kind: "skipped", reason: "not-ready" });
  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 0);
  assert.deepEqual(ctx.notify.mock.calls, [[
    "L’historique des ventes est en cours de chargement. La vente n’a pas été enregistrée; réessayez lorsque le chargement sera terminé.",
    "warning"
  ]]);
});

test("saveSale ignores duplicate submit clicks while the authoritative save is in flight", async () => {
  let resolveSave: (value: unknown) => void = () => {
    throw new Error("Save resolver was not initialized.");
  };
  const savePromise = new Promise((resolve) => {
    resolveSave = resolve;
  });
  const ctx = createContext();
  saveAuthoritativeSaleMock.mockReturnValue(savePromise);

  salesMethods.saveSale.call(ctx as never);
  salesMethods.saveSale.call(ctx as never);
  await Promise.resolve();

  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 1);

  resolveSave({
    id: 1,
    type: "pack",
    quantity: 1,
    packsCount: 1,
    price: 10,
    buyerShipping: 0,
    date: "2026-03-17",
    version: 2
  });
  await Promise.resolve();
  await Promise.resolve();
});

test("saveSale does not duplicate a sale already inserted by realtime before the save resolves", async () => {
  let resolveSave: (value: unknown) => void = () => {
    throw new Error("Save resolver was not initialized.");
  };
  const savePromise = new Promise((resolve) => {
    resolveSave = resolve;
  });
  const ctx = createContext();
  saveAuthoritativeSaleMock.mockReturnValue(savePromise);

  salesMethods.saveSale.call(ctx as never);
  await Promise.resolve();

  ctx.sales = [{
    id: 1,
    type: "box",
    quantity: 2,
    packsCount: 2,
    price: 82,
    buyerShipping: 0,
    date: "2026-03-19",
    version: 3
  }];

  resolveSave({
    id: 1,
    type: "box",
    quantity: 2,
    packsCount: 2,
    price: 82,
    buyerShipping: 0,
    date: "2026-03-19",
    version: 3
  });
  await Promise.resolve();
  await Promise.resolve();

  assert.equal((ctx.sales as Array<{ id: number }>).length, 1);
  assert.equal((ctx.sales as Array<{ id: number }>)[0]?.id, 1);
});

test("saveSale keeps the draft open and requires explicit review before retrying an authoritative conflict", async () => {
  const cancelSale = vi.fn();
  const initSalesChart = vi.fn();
  const latestSales = [
    {
      id: 11,
      type: "box",
      quantity: 4,
      packsCount: 4,
      price: 85,
      buyerShipping: 0,
      date: "2026-03-08",
      version: 12
    }
  ];
  const ctx = createContext({
    editingSale: {
      id: 11,
      type: "box",
      quantity: 4,
      packsCount: 4,
      price: 82,
      buyerShipping: 0,
      date: "2026-03-08",
      version: 3
    },
    sales: [{
      id: 11,
      type: "box",
      quantity: 4,
      packsCount: 4,
      price: 82,
      buyerShipping: 0,
      date: "2026-03-08",
      version: 3
    }],
    cancelSale,
    initSalesChart
  });
  saveAuthoritativeSaleMock.mockRejectedValue(new SalesLiveApiError(409, "stale"));
  fetchAuthoritativeSalesMock.mockResolvedValue(latestSales);

  assert.deepEqual(await salesMethods.saveSale.call(ctx as never, true), { kind: "skipped", reason: "not-ready" });
  await salesMethods.saveSale.call(ctx as never);

  assert.deepEqual(ctx.sales, latestSales);
  assert.equal(cancelSale.mock.calls.length, 0);
  assert.equal(ctx.newSale.price, 10);
  assert.equal(initSalesChart.mock.calls.length, 1);
  assert.deepEqual(await salesMethods.saveSale.call(ctx as never), { kind: "skipped", reason: "not-ready" });
  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 1);
  saveAuthoritativeSaleMock.mockResolvedValueOnce({ ...latestSales[0], price: 10, version: 13 });
  assert.equal((await salesMethods.saveSale.call(ctx as never, true)).kind, "confirmed");
  assert.equal(saveAuthoritativeSaleMock.mock.calls[1]?.[3], 12);
  assert.equal(saveAuthoritativeSaleMock.mock.calls[1]?.[2].price, 10);
  assert.equal(cancelSale.mock.calls.length, 1);
});

test("unavailable sale recovery uses a fetch-only refresh and blocks an edit of a deleted sale", async () => {
  const existing = { id: 11, type: "pack", quantity: 1, packsCount: 1, buyerShipping: 0, price: 10, date: "2026-03-08", version: 1 };
  const ctx = createContext({ editingSale: existing, sales: [existing] }) as ReturnType<typeof createContext> & {
    saleEditorConflict: { state: string };
  };
  saveAuthoritativeSaleMock.mockRejectedValue(new SalesLiveApiError(409, "stale"));
  fetchAuthoritativeSalesMock.mockResolvedValueOnce(null).mockResolvedValueOnce([]);

  await salesMethods.saveSale.call(ctx as never);
  assert.equal(ctx.saleEditorConflict.state, "unavailable");
  assert.deepEqual(await salesMethods.saveSale.call(ctx as never, true), { kind: "skipped", reason: "not-ready" });
  await salesMethods.refreshSaleConflict.call(ctx as never);

  assert.equal(ctx.saleEditorConflict.state, "deleted");
  assert.deepEqual(await salesMethods.saveSale.call(ctx as never, true), { kind: "skipped", reason: "not-ready" });
  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 1);
  assert.equal(fetchAuthoritativeSalesMock.mock.calls.length, 2);
  assert.equal(ctx.newSale.price, 10);
  assert.equal(ctx.cancelSale.mock.calls.length, 0);
});

test("create conflict with an existing ID blocks retry to prevent a duplicate sale", async () => {
  const ctx = createContext() as ReturnType<typeof createContext> & { saleEditorConflict: { state: string } };
  saveAuthoritativeSaleMock.mockRejectedValue(new SalesLiveApiError(409, "already exists"));
  fetchAuthoritativeSalesMock.mockImplementationOnce(async () => [saveAuthoritativeSaleMock.mock.calls[0]?.[2]]);

  await salesMethods.saveSale.call(ctx as never);
  assert.equal(ctx.saleEditorConflict.state, "existing");
  assert.deepEqual(await salesMethods.saveSale.call(ctx as never, true), { kind: "skipped", reason: "not-ready" });
  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 1);
  assert.equal(ctx.cancelSale.mock.calls.length, 0);
});

test("a reviewed conflict cannot save while unavailable", async () => {
  const ctx = createContext();
  saveAuthoritativeSaleMock.mockRejectedValue(new SalesLiveApiError(409, "stale"));
  fetchAuthoritativeSalesMock.mockResolvedValueOnce([]);

  await salesMethods.saveSale.call(ctx as never);
  canUseAuthoritativeSalesLiveApiMock.mockReturnValueOnce(false);
  assert.deepEqual(await salesMethods.saveSale.call(ctx as never, true), { kind: "skipped", reason: "unavailable" });
  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 1);
});

test("an explicit retry cannot write an originating draft in a different workspace", async () => {
  const existing = { id: 11, type: "pack", quantity: 1, packsCount: 1, buyerShipping: 0, price: 10, date: "2026-03-08", version: 1 };
  const ctx = createContext({ editingSale: existing, sales: [existing] });
  salesMethods.editSale.call(ctx as never, existing as never);
  saveAuthoritativeSaleMock.mockRejectedValue(new SalesLiveApiError(409, "stale"));
  fetchAuthoritativeSalesMock.mockResolvedValueOnce([{ ...existing, version: 2 }]);

  await salesMethods.saveSale.call(ctx as never);
  ctx.activeScopeType = "workspace";
  ctx.activeWorkspaceId = "different-workspace";
  assert.deepEqual(await salesMethods.saveSale.call(ctx as never, true), { kind: "skipped", reason: "stale-scope" });
  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 1);
});

test("duplicate sale submissions remain blocked while resolving an authoritative conflict", async () => {
  let finishFetch: ((sales: []) => void) | undefined;
  const ctx = createContext();
  saveAuthoritativeSaleMock.mockRejectedValue(new SalesLiveApiError(409, "stale"));
  fetchAuthoritativeSalesMock.mockImplementationOnce(() => new Promise<[]>((resolve) => { finishFetch = resolve; }));

  const first = salesMethods.saveSale.call(ctx as never);
  await Promise.resolve();
  assert.deepEqual(await salesMethods.saveSale.call(ctx as never), { kind: "skipped", reason: "duplicate" });
  finishFetch?.([]);
  assert.equal((await first).kind, "conflict");
  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 1);
});

test("save conflict does not claim latest sales loaded when recovery fetch is unavailable", async () => {
  const existing = { id: 11, type: "box", quantity: 1, packsCount: 1, buyerShipping: 0, price: 10, date: "2026-03-08", version: 1 };
  const ctx = createContext({ editingSale: existing, sales: [existing] });
  saveAuthoritativeSaleMock.mockRejectedValue(new SalesLiveApiError(409, "stale"));
  fetchAuthoritativeSalesMock.mockResolvedValue(null);

  const outcome = await salesMethods.saveSale.call(ctx as never);

  assert.deepEqual(outcome, { kind: "conflict", latestState: "unavailable" });
  assert.deepEqual((ctx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1), [
    "Sales changed in the cloud, but latest sales could not be loaded. Your save was not applied.",
    "warning"
  ]);
});

test("save conflicts keep warning severity and localized save-canceled meaning", async () => {
  const ctx = createContext({ preferredLanguage: "fr-CA" });
  saveAuthoritativeSaleMock.mockRejectedValue(new SalesLiveApiError(409, "conflict"));
  fetchAuthoritativeSalesMock.mockResolvedValue([]);

  await salesMethods.saveSale.call(ctx as never);

  assert.deepEqual(ctx.notify.mock.calls.at(-1), [
    "Les ventes ont changé dans le cloud. Les dernières ventes ont été chargées et l’enregistrement a été annulé.",
    "warning"
  ]);
});

test("save conflict with unavailable latest state keeps the French failure warning", async () => {
  const existing = { id: 11, type: "box", quantity: 1, packsCount: 1, buyerShipping: 0, price: 10, date: "2026-03-08", version: 1 };
  const ctx = createContext({ preferredLanguage: "fr-CA", editingSale: existing, sales: [existing] });
  saveAuthoritativeSaleMock.mockRejectedValue(new SalesLiveApiError(409, "stale"));
  fetchAuthoritativeSalesMock.mockResolvedValue(null);

  await salesMethods.saveSale.call(ctx as never);

  assert.deepEqual(ctx.notify.mock.calls.at(-1), [
    "Les ventes ont changé dans le cloud, mais les dernières ventes n’ont pas pu être chargées. La vente n’a pas été enregistrée.",
    "warning"
  ]);
});

test("save conflict reports cache failure without claiming the cloud mutation succeeded", async () => {
  const existing = { id: 11, type: "box", quantity: 1, packsCount: 1, buyerShipping: 0, price: 10, date: "2026-03-08", version: 1 };
  const ctx = createContext({ editingSale: existing, sales: [existing] });
  saveAuthoritativeSaleMock.mockRejectedValue(new SalesLiveApiError(409, "stale"));
  fetchAuthoritativeSalesMock.mockResolvedValue([{ id: 11, type: "box", quantity: 1, price: 12, date: "2026-03-08" }]);
  cacheAuthoritativeSalesMock.mockImplementation(() => { throw new Error("quota exceeded"); });

  const outcome = await salesMethods.saveSale.call(ctx as never);

  assert.equal(outcome.kind, "conflict");
  assert.equal(outcome.kind === "conflict" && outcome.cacheFailure instanceof Error, true);
  assert.equal("cloudConfirmed" in outcome, false);
  assert.deepEqual((ctx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1), [
    "Sales changed in the cloud and latest sales were loaded, but the local cache could not be updated. Your save was canceled.",
    "warning"
  ]);
});

test("cloud-confirmed save with a failed cache reports the confirmed mutation in French", async () => {
  const ctx = createContext({ preferredLanguage: "fr-CA" });
  saveAuthoritativeSaleMock.mockResolvedValue({
    id: 1, type: "pack", quantity: 1, packsCount: 1, price: 10, buyerShipping: 0,
    date: "2026-03-17", version: 1
  });
  cacheAuthoritativeSalesMock.mockImplementation(() => { throw new Error("quota exceeded"); });

  const outcome = await salesMethods.saveSale.call(ctx as never);

  assert.equal(outcome.kind, "failure");
  assert.equal(outcome.kind === "failure" && outcome.cloudConfirmed, true);
  assert.deepEqual(ctx.notify.mock.calls.at(-1), [
    "La vente a été enregistrée dans le cloud, mais le cache local n’a pas pu être mis à jour. Actualisez les ventes pour mettre cette vue à jour.",
    "error"
  ]);
});

test("save failure preserves arbitrary external error messages in French mode", async () => {
  const ctx = createContext({ preferredLanguage: "fr-CA" });
  saveAuthoritativeSaleMock.mockRejectedValue(new Error("External service says: retry via their portal."));

  const outcome = await salesMethods.saveSale.call(ctx as never);

  assert.equal(outcome.kind, "failure");
  assert.deepEqual(ctx.notify.mock.calls.at(-1), ["External service says: retry via their portal.", "error"]);
});

test("deleteSale reloads latest sales on authoritative conflict", async () => {
  const latestSales = [
    {
      id: 7,
      type: "pack",
      quantity: 1,
      packsCount: 1,
      price: 15,
      buyerShipping: 0,
      date: "2026-03-17",
      version: 3
    }
  ];
  const ctx = createContext({
    sales: [{
      id: 1,
      type: "pack",
      quantity: 1,
      packsCount: 1,
      price: 10,
      buyerShipping: 0,
      date: "2026-03-17",
      version: 2
    }],
    askConfirmation: vi.fn((_opts, onConfirm: () => void) => onConfirm())
  });
  deleteAuthoritativeSaleMock.mockRejectedValue(new SalesLiveApiError(409, "stale"));
  fetchAuthoritativeSalesMock.mockResolvedValue(latestSales);

  const outcome = await salesMethods.deleteSale.call(ctx as never, 1);

  assert.equal(outcome.kind, "conflict");
  assert.equal(deleteAuthoritativeSaleMock.mock.calls.length, 1);
  assert.deepEqual(ctx.sales, latestSales);
  assert.deepEqual((ctx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1), [
    "Sales changed in the cloud. Latest sales were loaded instead of deleting.",
    "warning"
  ]);
});

test("delete conflict remains a French warning that the sale was not removed", async () => {
  const ctx = createContext({
    preferredLanguage: "fr-CA",
    sales: [{ id: 1, type: "pack", quantity: 1, packsCount: 1, price: 10, buyerShipping: 0, date: "2026-03-17", version: 1 }],
    askConfirmation: vi.fn((_opts, onConfirm: () => void) => onConfirm())
  });
  deleteAuthoritativeSaleMock.mockRejectedValue(new SalesLiveApiError(409, "stale"));
  fetchAuthoritativeSalesMock.mockResolvedValue([]);

  const outcome = await salesMethods.deleteSale.call(ctx as never, 1);

  assert.equal(outcome.kind, "conflict");
  assert.equal(deleteAuthoritativeSaleMock.mock.calls.length, 1);
  assert.deepEqual(ctx.notify.mock.calls.at(-1), [
    "Les ventes ont changé dans le cloud. Les dernières ventes ont été chargées au lieu de supprimer la vente.",
    "warning"
  ]);
});

test("confirmed delete removes the sale and emits the exact French info notice", async () => {
  const ctx = createContext({
    preferredLanguage: "fr-CA",
    sales: [{ id: 1, type: "pack", quantity: 1, packsCount: 1, price: 10, buyerShipping: 0, date: "2026-03-17", version: 1 }],
    askConfirmation: vi.fn((_opts, onConfirm: () => void) => onConfirm())
  });
  deleteAuthoritativeSaleMock.mockResolvedValue(undefined);

  const outcome = await salesMethods.deleteSale.call(ctx as never, 1);

  assert.equal(outcome.kind, "confirmed");
  assert.deepEqual(ctx.sales, []);
  assert.deepEqual(ctx.notify.mock.calls, [["Vente supprimée.", "info"]]);
});

test("cloud-confirmed delete with a failed cache preserves the French confirmation and cache error", async () => {
  const ctx = createContext({
    preferredLanguage: "fr-CA",
    sales: [{ id: 1, type: "pack", quantity: 1, packsCount: 1, price: 10, buyerShipping: 0, date: "2026-03-17", version: 1 }],
    askConfirmation: vi.fn((_opts, onConfirm: () => void) => onConfirm())
  });
  deleteAuthoritativeSaleMock.mockResolvedValue(undefined);
  cacheAuthoritativeSalesMock.mockImplementation(() => { throw new Error("quota exceeded"); });

  const outcome = await salesMethods.deleteSale.call(ctx as never, 1);

  assert.equal(outcome.kind, "failure");
  assert.equal(outcome.kind === "failure" && outcome.cloudConfirmed, true);
  assert.deepEqual(ctx.notify.mock.calls, [[
    "La vente a été supprimée dans le cloud, mais le cache local n’a pas pu être mis à jour. Actualisez les ventes pour mettre cette vue à jour.",
    "error"
  ]]);
});

test("French delete conflict with a failed cache keeps the sale and reports the cache failure", async () => {
  const existing = { id: 1, type: "pack", quantity: 1, packsCount: 1, price: 10, buyerShipping: 0, date: "2026-03-17", version: 1 };
  const latest = [{ ...existing, price: 12, version: 2 }];
  const ctx = createContext({
    preferredLanguage: "fr-CA",
    sales: [existing],
    askConfirmation: vi.fn((_opts, onConfirm: () => void) => onConfirm())
  });
  deleteAuthoritativeSaleMock.mockRejectedValue(new SalesLiveApiError(409, "stale"));
  fetchAuthoritativeSalesMock.mockResolvedValue(latest);
  cacheAuthoritativeSalesMock.mockImplementation(() => { throw new Error("quota exceeded"); });

  const outcome = await salesMethods.deleteSale.call(ctx as never, 1);

  assert.equal(outcome.kind, "conflict");
  assert.equal(outcome.kind === "conflict" && outcome.latestState, "loaded");
  assert.equal(outcome.kind === "conflict" && outcome.cacheFailure instanceof Error, true);
  assert.deepEqual(ctx.sales, latest);
  assert.deepEqual(ctx.notify.mock.calls, [[
    "Les ventes ont changé dans le cloud et les dernières ventes ont été chargées, mais le cache local n’a pas pu être mis à jour. La vente n’a pas été supprimée.",
    "warning"
  ]]);
});

test("deleteSale stays stable if realtime already removed the sale before delete resolves", async () => {
  let resolveDelete: () => void = () => {
    throw new Error("Delete resolver was not initialized.");
  };
  const deletePromise = new Promise<void>((resolve) => {
    resolveDelete = resolve;
  });
  const ctx = createContext({
    sales: [{
      id: 1,
      type: "box",
      quantity: 2,
      packsCount: 2,
      price: 82,
      buyerShipping: 0,
      date: "2026-03-19",
      version: 3
    }],
    askConfirmation: vi.fn((_opts, onConfirm: () => void) => onConfirm())
  });
  deleteAuthoritativeSaleMock.mockReturnValue(deletePromise);

  salesMethods.deleteSale.call(ctx as never, 1);
  await Promise.resolve();

  ctx.sales = [];

  resolveDelete();
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(ctx.sales, []);
  assert.equal(cacheAuthoritativeSalesMock.mock.calls.length, 1);
  assert.deepEqual((ctx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1), [
    "Sale deleted",
    "info"
  ]);
});
test("initPortfolioChart hydrates missing authoritative sales for selected non-current lots", async () => {
  vi.useFakeTimers();
  const portfolioCanvas = new MockHtmlCanvasElement();
  const localStorageMock = globalThis.localStorage as unknown as {
    getItem: ReturnType<typeof vi.fn>;
    setItem: ReturnType<typeof vi.fn>;
  };
  localStorageMock.getItem.mockImplementation((key: string) => {
    if (key === "sales_2") return null;
    return "[]";
  });
  const hydratedSales = [{
    id: 21,
    type: "pack",
    quantity: 1,
    packsCount: 1,
    price: 12,
    buyerShipping: 0,
    date: "2026-03-17",
    version: 1
  }];
  fetchAuthoritativeAllSalesMock.mockResolvedValue(new Map([[2, hydratedSales]]));

  const ctx = createContext({
    currentTab: "portfolio",
    currentLotId: 1,
    lots: [
      {
        id: 1,
        name: "Lot 1",
        purchaseDate: "2026-03-01",
        createdAt: "2026-03-01",
        sellingTaxPercent: 15
      },
      {
        id: 2,
        name: "Lot 2",
        purchaseDate: "2026-03-02",
        createdAt: "2026-03-02",
        sellingTaxPercent: 15
      }
    ],
    portfolioSelectedLotIds: [1, 2],
    sales: [],
    allLotPerformance: [
      {
        lotId: 1,
        lotName: "Lot 1",
        totalRevenue: 0,
        totalCost: 100
      },
      {
        lotId: 2,
        lotName: "Lot 2",
        totalRevenue: 12,
        totalCost: 90
      }
    ],
    $refs: {
      portfolioWindow: {
        $refs: {
          portfolioChartCanvas: portfolioCanvas
        }
      }
    }
  });

  salesMethods.initPortfolioChart.call(ctx as never);
  assert.deepEqual(fetchAuthoritativeAllSalesMock.mock.calls, []);

  vi.runAllTimers();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(fetchAuthoritativeAllSalesMock.mock.calls, [[ctx, [2]]]);
  assert.deepEqual(cacheAuthoritativeSalesMock.mock.calls, [[ctx, 2, hydratedSales]]);
  assert.equal(ctx.salesCacheEpoch, 1);
  assert.equal((ctx.initPortfolioChart as ReturnType<typeof vi.fn>).mock.calls.length, 0,
    "chart refresh follows the reactive performance watcher in the mounted app");
  vi.useRealTimers();
});

test.each(["workspace", "auth", "return"])('cross-lot wheel save ignores a stale %s response', async change => {
  const { setActiveWorkspaceScope } = await import("../src/app-core/workspace-scope.ts");
  const ctx = Object.assign(createContext(), { activeScopeType: "workspace" as const, activeWorkspaceId: "a", googleAuthEpoch: 1 });
  const sale = { id: 77, type: "wheel" as const, quantity: 1, packsCount: 1, price: 10, buyerShipping: 0, date: "2026-03-17" };
  const deferred = createDeferred<typeof sale>();
  saveAuthoritativeSaleMock.mockReturnValue(deferred.promise);
  salesMethods.addWheelSaleToLot.call(ctx as never, 2, sale);
  if (change === "auth") ctx.googleAuthEpoch++;
  else {
    setActiveWorkspaceScope(ctx, "workspace", "b");
    if (change === "return") setActiveWorkspaceScope(ctx, "workspace", "a");
  }
  deferred.resolve(sale);
  await deferred.promise;
  await Promise.resolve();
  assert.equal(cacheAuthoritativeSalesMock.mock.calls.length, 0);
  assert.equal(ctx.loadSalesForLotId.mock.calls.length, 0);
  assert.equal(ctx.notify.mock.calls.length, 0);
});

test("cross-lot wheel response upserts a sale already delivered by realtime", async () => {
  const sale = { id: 77, type: "wheel" as const, quantity: 1, packsCount: 1, price: 10, buyerShipping: 0, date: "2026-03-17" };
  const ctx = createContext({ loadSalesForLotId: vi.fn(() => [sale]) });
  saveAuthoritativeSaleMock.mockResolvedValue(sale);
  salesMethods.addWheelSaleToLot.call(ctx as never, 2, sale);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(cacheAuthoritativeSalesMock.mock.calls[0]?.[2], [sale]);
});

test("wheel save reports failure without a premature success or local mutation", async () => {
  const ctx = createContext();
  const sale = { id: 77, type: "wheel" as const, quantity: 1, packsCount: 1, price: 10, buyerShipping: 0, date: "2026-03-17" };
  const deferred = createDeferred<typeof sale>();
  saveAuthoritativeSaleMock.mockReturnValue(deferred.promise);
  const pending = salesMethods.addWheelSaleToLot.call(ctx as never, 1, sale);
  assert.equal(ctx.notify.mock.calls.length, 0);
  deferred.reject(new Error("offline"));
  assert.equal(await pending, false);
  assert.deepEqual(ctx.sales, []);
  assert.deepEqual(ctx.notify.mock.calls, [["Failed to save wheel sale", "error"]]);
});

test("a local wheel sale fails when storage cannot persist it", async () => {
  canUseAuthoritativeSalesLiveApiMock.mockReturnValue(false);
  vi.mocked(localStorage.setItem).mockImplementation(() => { throw new Error("quota"); });
  const ctx = createContext();
  const sale = { id: 77, type: "wheel" as const, quantity: 1, packsCount: 1, price: 10, buyerShipping: 0, date: "2026-03-17" };
  assert.equal(await salesMethods.addWheelSaleToLot.call(ctx as never, 1, sale), false);
  assert.deepEqual(ctx.sales, []);
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

test("wheel retry reconciles a lost response without inserting another sale", async () => {
  const ctx = createContext();
  const sale = { id: 777, type: "wheel" as const, quantity: 1, packsCount: 1, price: 10, buyerShipping: 0, date: "2026-03-17" };
  const saved = { ...sale, version: 1, mutationId: "wheel-sale:777" };
  saveAuthoritativeSaleMock.mockRejectedValueOnce(new Error("response lost"));
  fetchAuthoritativeSalesMock.mockRejectedValueOnce(new Error("still offline"));
  assert.equal(await salesMethods.addWheelSaleToLot.call(ctx as never, 1, sale), false);
  saveAuthoritativeSaleMock.mockRejectedValueOnce(new SalesLiveApiError(409, "already exists"));
  fetchAuthoritativeSalesMock.mockResolvedValueOnce([saved]);
  assert.equal(await salesMethods.addWheelSaleToLot.call(ctx as never, 1, sale), true);
  assert.deepEqual(ctx.sales, [saved]);
  assert.equal(saveAuthoritativeSaleMock.mock.calls.length, 2);
  assert.equal(saveAuthoritativeSaleMock.mock.calls[0]?.[2].id, saveAuthoritativeSaleMock.mock.calls[1]?.[2].id);
});

test("wheel reconciliation does not accept another mutation with the same sale id", async () => {
  const ctx = createContext();
  const sale = { id: 777, type: "wheel" as const, quantity: 1, packsCount: 1, price: 10, buyerShipping: 0, date: "2026-03-17" };
  saveAuthoritativeSaleMock.mockRejectedValueOnce(new SalesLiveApiError(409, "conflict"));
  fetchAuthoritativeSalesMock.mockResolvedValueOnce([{ ...sale, mutationId: "seller-edit" }]);
  assert.equal(await salesMethods.addWheelSaleToLot.call(ctx as never, 1, sale), false);
  assert.deepEqual(ctx.sales, []);
});


test("Whatnot history read failure saves the sale without an incorrect settled revenue snapshot", async () => {
  const ctx = createContext({
    lots: [{ id: 1, feeProfilePreset: "whatnot" }, { id: 2, feeProfilePreset: "whatnot" }],
    getSalesCacheEntry: vi.fn(() => ({ status: "loaded", sales: [] })),
    getAllSalesByLotId: vi.fn(() => { throw new Error("history unavailable"); })
  });
  saveAuthoritativeSaleMock.mockImplementation(async (_context, _lotId, sale) => ({ ...sale, version: 1 }));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const outcome = await salesMethods.saveSale.call(ctx as never);
    assert.equal(outcome.kind, "confirmed");
    const sent = saveAuthoritativeSaleMock.mock.calls[0]?.[2];
    assert.equal(sent?.wasWhatnotSale, true);
    assert.equal(sent?.netRevenue, undefined);
    assert.equal(warn.mock.calls.length, 1);
    assert.ok(ctx.notify.mock.calls.some(call => String(call[0]).includes("Whatnot history is incomplete")));
  } finally {
    warn.mockRestore();
  }
});
