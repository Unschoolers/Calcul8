import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { DEFAULT_VALUES } from "../src/constants.ts";

const {
  getSalesCacheStatusKeyMock
} = vi.hoisted(() => ({
  getSalesCacheStatusKeyMock: vi.fn((lotId: number) => `sales_status_${lotId}`)
}));

vi.mock("../src/app-core/storageKeys.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/app-core/storageKeys.ts")>(
    "../src/app-core/storageKeys.ts"
  );
  return {
    ...actual,
    getSalesCacheStatusKey: getSalesCacheStatusKeyMock
  };
});

import { configStorageMethods } from "../src/app-core/methods/config-storage.ts";
import { getScopedPresetsStorageKey, getScopedSystemPricingDefaultsStorageKey, STORAGE_KEYS } from "../src/app-core/storageKeys.ts";
import { calculateNetFromGross } from "../src/domain/calculations.ts";

type MockStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
};

function withMockedLocalStorage(
  run: (data: Map<string, string>, controls: { throwOnSet: boolean }) => Promise<void> | void
): Promise<void> | void {
  const original = (globalThis as { localStorage?: MockStorage }).localStorage;
  const data = new Map<string, string>();
  const controls = { throwOnSet: false };
  const storage: MockStorage = {
    getItem(key: string): string | null {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key: string, value: string): void {
      if (controls.throwOnSet) {
        throw new Error("setItem failed");
      }
      data.set(key, String(value));
    },
    removeItem(key: string): void {
      data.delete(key);
    },
    clear(): void {
      data.clear();
    }
  };

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: storage
  });

  const restore = () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: original
    });
  };

  try {
    const result = run(data, controls);
    if (result && typeof (result as Promise<void>).then === "function") {
      return (result as Promise<void>).finally(restore);
    }
    restore();
    return;
  } catch (error) {
    restore();
    throw error;
  }
}

function createContext(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const context: Record<string, unknown> = {
    activeScopeType: "personal",
    activeWorkspaceId: null,
    sellingTaxPercent: 15,
    exchangeRate: 1.4,
    lastFetchTime: null,
    salesByLotId: new Map(),
    lots: [],
    notify: vi.fn(),
    getSalesStorageKey: (lotId: number) => `whatfees_sales_${lotId}`,
    ...overrides
  };
  if (typeof context.getSalesCacheEntry !== "function") {
    context.getSalesCacheEntry = function getSalesCacheEntry(this: Record<string, unknown>, lotId: number) {
      return configStorageMethods.getSalesCacheEntry.call(this as never, lotId);
    };
  }
  return context;
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("getSalesStorageKey returns namespaced key", () => {
  const key = configStorageMethods.getSalesStorageKey.call(createContext() as never, 42);
  assert.equal(key, "whatfees_sales_42");
});

test("getSalesStorageKey includes workspace scope for shared workspaces", () => {
  const key = configStorageMethods.getSalesStorageKey.call(createContext({
    activeScopeType: "workspace",
    activeWorkspaceId: "team-42"
  }) as never, 42);
  assert.equal(key, "whatfees_sales_team-42__42");
});

test("getSalesCacheEntry distinguishes missing sales from an explicitly loaded empty list", () => {
  withMockedLocalStorage((data) => {
    const context = createContext();

    assert.deepEqual(configStorageMethods.getSalesCacheEntry.call(context as never, 1), {
      status: "missing",
      sales: []
    });

    data.set("whatfees_sales_1", "[]");
    assert.deepEqual(configStorageMethods.getSalesCacheEntry.call(context as never, 1), {
      status: "missing",
      sales: []
    });

    data.set("sales_status_1", "loaded");
    assert.deepEqual(configStorageMethods.getSalesCacheEntry.call(context as never, 1), {
      status: "loaded",
      sales: []
    });
  });
});

test("getSalesCacheEntry distinguishes corrupt sales from missing sales", () => {
  withMockedLocalStorage((data) => {
    data.set("whatfees_sales_1", "not-json");
    const context = createContext();

    assert.deepEqual(configStorageMethods.getSalesCacheEntry.call(context as never, 1), {
      status: "corrupt",
      sales: []
    });
    assert.deepEqual((context.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1), [
      "Local sales data is damaged. Cloud recovery will be attempted.",
      "warning"
    ]);
  });
});

test("loadSalesForLotId reads current storage and normalizes loaded sales", () => {
  withMockedLocalStorage((data) => {
    data.set("whatfees_sales_99", JSON.stringify([
      { id: 1, type: "pack", quantity: 1, packsCount: 1, price: 9, customer: " Sam ", memo: 123, buyerShipping: "2.5", date: "2026-02-25" },
      { id: 2, type: "box", quantity: 1, packsCount: 16, price: 100, buyerShipping: "oops", date: "2026-02-25" }
    ]));

    const context = createContext();
    const sales = configStorageMethods.loadSalesForLotId.call(context as never, 99);

    assert.equal(sales.length, 2);
    assert.equal(sales[0]?.customer, " Sam ");
    assert.equal(sales[0]?.memo, undefined);
    assert.equal(sales[0]?.buyerShipping, 2.5);
    assert.equal(sales[1]?.buyerShipping, 0);
  });
});

test("loadSalesForLotId returns empty list on invalid JSON or missing value", () => {
  withMockedLocalStorage((data) => {
    const context = createContext();

    assert.deepEqual(configStorageMethods.loadSalesForLotId.call(context as never, 1), []);

    data.set("whatfees_sales_2", "not-json");
    const invalidJsonContext = createContext();
    assert.deepEqual(configStorageMethods.loadSalesForLotId.call(invalidJsonContext as never, 2), []);
  });
});

test("loadSalesForLotId prefers the in-memory sales store when available", () => {
  withMockedLocalStorage(() => {
    const context = createContext({
      salesByLotId: new Map([
        [5, [{ id: 51, type: "pack", quantity: 1, packsCount: 1, price: 9, buyerShipping: 0, date: "2026-02-25" }]]
      ])
    });

    const sales = configStorageMethods.loadSalesForLotId.call(context as never, 5);

    assert.equal(sales.length, 1);
    assert.equal(sales[0]?.id, 51);
  });
});

test("netFromGross uses the current selling tax percent", () => {
  const context = createContext({
    sellingTaxPercent: 10
  });
  const result = configStorageMethods.netFromGross.call(context as never, 100, 5, 2);
  assert.equal(typeof result, "number");
  assert.equal(result > 0, true);
  assert.equal(result < 100, true);
});

test("getExchangeRate uses fresh local cache and skips network", async () => {
  await withMockedLocalStorage(async (data) => {
    const now = 2_000_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    data.set(STORAGE_KEYS.EXCHANGE_RATE_CACHE, JSON.stringify({
      cadRate: 1.31,
      fetchedAt: now - 1000
    }));
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const context = createContext({
      exchangeRate: 1.4,
      lastFetchTime: null
    });
    await configStorageMethods.getExchangeRate.call(context as never);

    assert.equal(context.exchangeRate, 1.31);
    assert.equal(context.lastFetchTime, now - 1000);
    assert.equal(fetchSpy.mock.calls.length, 0);
  });
});

test("getExchangeRate skips fetch when in-memory rate is still fresh", async () => {
  await withMockedLocalStorage(async () => {
    const now = 2_000_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const context = createContext({
      exchangeRate: 1.29,
      lastFetchTime: now - 5_000
    });
    await configStorageMethods.getExchangeRate.call(context as never);
    assert.equal(fetchSpy.mock.calls.length, 0);
    assert.equal(context.exchangeRate, 1.29);
  });
});

test("getExchangeRate fetches and writes cache on successful response", async () => {
  await withMockedLocalStorage(async (data) => {
    const now = 2_000_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ rates: { CAD: 1.42 } })
    })));

    const context = createContext({
      exchangeRate: 1.4,
      lastFetchTime: null
    });
    await configStorageMethods.getExchangeRate.call(context as never);

    assert.equal(context.exchangeRate, 1.42);
    assert.equal(context.lastFetchTime, now);
    const cached = JSON.parse(data.get(STORAGE_KEYS.EXCHANGE_RATE_CACHE) || "{}");
    assert.equal(cached.cadRate, 1.42);
    assert.equal(cached.fetchedAt, now);
  });
});

test("getExchangeRate falls back to stale cache when refresh fails", async () => {
  await withMockedLocalStorage(async (data) => {
    const now = 2_000_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const staleCache = {
      cadRate: 1.37,
      fetchedAt: now - (8 * 24 * 60 * 60 * 1000)
    };
    data.set(STORAGE_KEYS.EXCHANGE_RATE_CACHE, JSON.stringify(staleCache));
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({})
    })));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const context = createContext();
      await configStorageMethods.getExchangeRate.call(context as never);

      assert.equal(context.exchangeRate, staleCache.cadRate);
      assert.equal(context.lastFetchTime, staleCache.fetchedAt);
      assert.equal(warnSpy.mock.calls.at(-1)?.[0], "Failed to refresh exchange rate, using cached rate:");
    } finally {
      warnSpy.mockRestore();
    }
  });
});

test("getExchangeRate falls back to default when no cache exists and fetch fails", async () => {
  await withMockedLocalStorage(async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("network down");
    }));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const context = createContext({
        exchangeRate: 99
      });
      await configStorageMethods.getExchangeRate.call(context as never);
      assert.equal(context.exchangeRate, DEFAULT_VALUES.EXCHANGE_RATE);
      assert.equal(warnSpy.mock.calls.at(-1)?.[0], "Failed to fetch exchange rate, using default:");
    } finally {
      warnSpy.mockRestore();
    }
  });
});

test("loadLotsFromStorage normalizes lot type and date fields", () => {
  withMockedLocalStorage((data) => {
    data.set(STORAGE_KEYS.PRESETS, JSON.stringify([
      {
        id: 1704067200000,
        name: "Singles",
        lotType: "singles",
        purchaseDate: "2026-02-23"
      },
      {
        id: 1704067200001,
        name: "Current Bulk",
        createdAt: "2026-02-20T10:00:00Z",
        whatnotVertical: "coins"
      },
      {
        id: 1704067200002,
        name: "Invalid Vertical",
        whatnotVertical: "future-category"
      }
    ]));
    const context = createContext({
      lots: []
    });

    configStorageMethods.loadLotsFromStorage.call(context as never);

    const lots = context.lots as Array<{
      id: number;
      lotType: string;
      purchaseDate: string;
      createdAt: string;
      whatnotVertical: string | null;
    }>;
    assert.equal(lots.length, 3);
    assert.equal(lots[0]?.lotType, "singles");
    assert.equal(lots[0]?.purchaseDate, "2026-02-23");
    assert.match(lots[0]?.createdAt || "", /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(lots[1]?.lotType, "bulk");
    assert.match(lots[1]?.purchaseDate || "", /^\d{4}-\d{2}-\d{2}$/);
    assert.match(lots[1]?.createdAt || "", /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(lots[1]?.whatnotVertical, "coins");
    assert.equal(lots[2]?.whatnotVertical, null);
  });
});

test("loadLotsFromStorage defaults missing purchase and selling tax fields", () => {
  withMockedLocalStorage((data) => {
    data.set(STORAGE_KEYS.PRESETS, JSON.stringify([
      {
        id: 1704067200000,
        name: "Current Tax Lot"
      }
    ]));
    const context = createContext({
      lots: []
    });

    configStorageMethods.loadLotsFromStorage.call(context as never);

    const lot = (context.lots as Array<{
      purchaseTaxPercent?: number;
      sellingTaxPercent?: number;
    }>)[0];
    assert.equal(lot?.purchaseTaxPercent, DEFAULT_VALUES.PURCHASE_TAX_RATE_PERCENT);
    assert.equal(lot?.sellingTaxPercent, DEFAULT_VALUES.SELLING_TAX_RATE_PERCENT);
  });
});

test("loadLotsFromStorage fills default lot setup values for partial current lots", () => {
  withMockedLocalStorage((data) => {
    data.set(STORAGE_KEYS.PRESETS, JSON.stringify([
      {
        id: 1704067200000,
        name: "Current Partial Lot"
      }
    ]));
    const context = createContext({
      lots: []
    });

    configStorageMethods.loadLotsFromStorage.call(context as never);

    const lot = (context.lots as Array<{
      boxPriceCost?: number;
      boxesPurchased?: number;
      packsPerBox?: number;
      spotsPerBox?: number;
      costInputMode?: string;
      currency?: string;
      sellingCurrency?: string;
      exchangeRate?: number;
      purchaseShippingCost?: number;
      sellingShippingPerOrder?: number;
      includeTax?: boolean;
      spotPrice?: number;
      boxPriceSell?: number;
      packPrice?: number;
      feeProfilePreset?: string;
      platformFeePercent?: number;
      additionalFeePercent?: number;
      additionalFeeAppliesTo?: string;
      fixedFeePerOrder?: number;
    }>)[0];
    assert.equal(lot?.boxPriceCost, DEFAULT_VALUES.BOX_PRICE);
    assert.equal(lot?.boxesPurchased, DEFAULT_VALUES.BOXES_PURCHASED);
    assert.equal(lot?.packsPerBox, DEFAULT_VALUES.PACKS_PER_BOX);
    assert.equal(lot?.spotsPerBox, DEFAULT_VALUES.SPOTS_PER_BOX);
    assert.equal(lot?.costInputMode, "perBox");
    assert.equal(lot?.currency, "CAD");
    assert.equal(lot?.sellingCurrency, "CAD");
    assert.equal(lot?.exchangeRate, DEFAULT_VALUES.EXCHANGE_RATE);
    assert.equal(lot?.purchaseShippingCost, DEFAULT_VALUES.PURCHASE_SHIPPING_COST);
    assert.equal(lot?.sellingShippingPerOrder, DEFAULT_VALUES.SELLING_SHIPPING_PER_ORDER);
    assert.equal(lot?.includeTax, true);
    assert.equal(lot?.spotPrice, DEFAULT_VALUES.SPOT_PRICE);
    assert.equal(lot?.boxPriceSell, DEFAULT_VALUES.BOX_PRICE_SELL);
    assert.equal(lot?.packPrice, DEFAULT_VALUES.PACK_PRICE);
    assert.equal(lot?.feeProfilePreset, "whatnot");
    assert.equal(lot?.platformFeePercent, 8);
    assert.equal(lot?.additionalFeePercent, 2.9);
    assert.equal(lot?.additionalFeeAppliesTo, "sale_plus_shipping");
    assert.equal(lot?.fixedFeePerOrder, 0.3);
  });
});

test("loadLotsFromStorage reads workspace-scoped presets without touching personal storage", async () => {
  await withMockedLocalStorage(async (data) => {
    data.set(
      getScopedPresetsStorageKey({
        scopeType: "workspace",
        workspaceId: "team-42"
      }),
      JSON.stringify([{ id: 7, name: "Shared", purchaseDate: "2026-02-23" }])
    );

    const context = createContext({
      activeScopeType: "workspace",
      activeWorkspaceId: "team-42",
      lots: []
    });
    configStorageMethods.loadLotsFromStorage.call(context as never);

    const lots = context.lots as Array<{ id: number; name: string }>;
    assert.equal(lots.length, 1);
    assert.equal(lots[0]?.id, 7);
  });
});

test("loadLotsFromStorage clears in-memory lots when the active scope has no saved presets", async () => {
  await withMockedLocalStorage(async () => {
    const context = createContext({
      activeScopeType: "workspace",
      activeWorkspaceId: "team-42",
      lots: [{ id: 1, name: "Personal Lot" }]
    });

    configStorageMethods.loadLotsFromStorage.call(context as never);

    assert.deepEqual(context.lots, []);
  });
});

test("loadLotsFromStorage marks parse failures for cloud recovery", () => {
  withMockedLocalStorage((data) => {
    data.set(STORAGE_KEYS.PRESETS, "not-json");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const context = createContext({
        lots: [{ id: 1 }]
      });
      configStorageMethods.loadLotsFromStorage.call(context as never);
      assert.deepEqual(context.lots, []);
      assert.equal(errorSpy.mock.calls.at(-1)?.[0], "Failed to load lots:");
      assert.deepEqual((context.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1), [
        "Local lot data is damaged. Cloud recovery will be attempted.",
        "warning"
      ]);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

test("saveLotsToStorage writes JSON and notifies on storage failure", async () => {
  await withMockedLocalStorage(async (data, controls) => {
    const context = createContext({
      lots: [{ id: 1, name: "A", whatnotVertical: "tcg" }],
      notify: vi.fn()
    });
    configStorageMethods.saveLotsToStorage.call(context as never);
    assert.equal(typeof data.get(STORAGE_KEYS.PRESETS), "string");
    assert.equal((JSON.parse(data.get(STORAGE_KEYS.PRESETS)!) as Array<{ whatnotVertical?: string }>)[0]?.whatnotVertical, "tcg");

    controls.throwOnSet = true;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      assert.equal(configStorageMethods.saveLotsToStorage.call(context as never), false);
      assert.equal((context.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0], "Could not save lots. Storage may be full.");
      assert.equal((context.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1], "error");
    } finally {
      errorSpy.mockRestore();
    }
  });
});

test.each([
  ["lots", "fr-CA", "Impossible d’enregistrer les lots. L’espace de stockage est peut-être plein."],
  ["lots", "en", "Could not save lots. Storage may be full."],
  ["lots", undefined, "Could not save lots. Storage may be full."],
  ["defaults", "fr-CA", "Impossible d’enregistrer les paramètres de vente. L’espace de stockage est peut-être plein."],
  ["defaults", "en", "Could not save system configuration. Storage may be full."],
  ["defaults", undefined, "Could not save system configuration. Storage may be full."]
] as const)("storage save failures translate only the established %s notice (%s)", async (kind, preferredLanguage, expected) => {
  await withMockedLocalStorage((_data, controls) => {
    controls.throwOnSet = true;
    const context = createContext({
      preferredLanguage,
      systemPricingDefaults: { sellingCurrency: "CAD" },
      notify: vi.fn()
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      if (kind === "lots") configStorageMethods.saveLotsToStorage.call(context as never);
      else configStorageMethods.saveSystemPricingDefaultsToStorage.call(context as never);
      assert.deepEqual((context.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1), [expected, "error"]);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

test.each([
  ["personal", null],
  ["workspace", "team-42"]
] as const)("system pricing defaults keep their existing %s storage scope", async (activeScopeType, activeWorkspaceId) => {
  await withMockedLocalStorage((data) => {
    const context = createContext({
      activeScopeType,
      activeWorkspaceId,
      systemPricingDefaults: { sellingCurrency: "CAD", targetProfitPercent: 17 }
    });
    configStorageMethods.saveSystemPricingDefaultsToStorage.call(context as never);
    const expectedKey = getScopedSystemPricingDefaultsStorageKey({ scopeType: activeScopeType, workspaceId: activeWorkspaceId });
    assert.equal(typeof data.get(expectedKey), "string");
    assert.equal((JSON.parse(data.get(expectedKey)!) as { targetProfitPercent: number }).targetProfitPercent, 17);
  });
});

test("saveLotsToStorage writes to workspace-scoped presets for shared workspaces", async () => {
  await withMockedLocalStorage(async (data) => {
    const context = createContext({
      activeScopeType: "workspace",
      activeWorkspaceId: "team-42",
      lots: [{ id: 9, name: "Shared Lot" }]
    });

    configStorageMethods.saveLotsToStorage.call(context as never);

    assert.equal(
      typeof data.get(getScopedPresetsStorageKey({ scopeType: "workspace", workspaceId: "team-42" })),
      "string"
    );
    assert.equal(data.has(STORAGE_KEYS.PRESETS), false);
  });
});

test("netFromGross uses the effective current Whatnot rate and keeps stored fields untouched", () => {
  const context = createContext({
    feeProfilePreset: "whatnot",
    whatnotVertical: "coins",
    platformFeePercent: 8,
    additionalFeePercent: 0,
    additionalFeeAppliesTo: "sale_only",
    fixedFeePerOrder: 0,
    whatnotFeeSummary: { currentTier: 0, periodStart: "2026-09-21" }
  });
  const actual = configStorageMethods.netFromGross.call(context as never, 100);
  const expected = calculateNetFromGross(100, 15, 0, 1, {
    platformFeePercent: 4, additionalFeePercent: 0,
    additionalFeeAppliesTo: "sale_only", fixedFeePerOrder: 0
  });
  assert.equal(actual, expected);
  assert.equal(context.platformFeePercent, 8);
});
