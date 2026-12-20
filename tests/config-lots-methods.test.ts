import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { appWatch } from "../src/app-core/watch.ts";
import type { Lot } from "../src/types/app.ts";
import { makeLot } from "./helpers/fixtures.ts";
import { createDefaultSystemPricingDefaults } from "../src/app-core/shared/system-pricing-defaults.ts";

import { configLotMethods } from "../src/app-core/methods/config-lots.ts";
import { commerceProxyComputed } from "../src/app-core/computed/commerce-proxies.ts";

type Ctx = Record<string, unknown>;

type CsvPicker = {
  type: string;
  accept: string;
  files?: Array<{ name: string }>;
  onchange: (() => void) | null;
  click: () => void;
};

function createContext(overrides: Ctx = {}): Ctx {
  const lot = makeLot();
  return {
    boxPriceCost: lot.boxPriceCost,
    boxesPurchased: lot.boxesPurchased,
    packsPerBox: lot.packsPerBox,
    spotsPerBox: lot.spotsPerBox,
    costInputMode: lot.costInputMode,
    currency: lot.currency,
    sellingCurrency: lot.sellingCurrency,
    exchangeRate: lot.exchangeRate,
    purchaseDate: lot.purchaseDate,
    expectedReceiptDate: lot.expectedReceiptDate ?? "",
    purchaseShippingCost: lot.purchaseShippingCost,
    purchaseTaxPercent: lot.purchaseTaxPercent,
    sellingTaxPercent: lot.sellingTaxPercent,
    sellingShippingPerOrder: lot.sellingShippingPerOrder,
    includeTax: lot.includeTax,
    shopifyEnabled: lot.shopifyEnabled ?? false,
    spotPrice: lot.spotPrice,
    boxPriceSell: lot.boxPriceSell,
    packPrice: lot.packPrice,
    targetProfitPercent: lot.targetProfitPercent,
    liveSpotPrice: 9,
    liveBoxPriceSell: 10,
    livePackPrice: 11,
    lots: [lot],
    currentLotId: lot.id,
    currentLotType: "singles",
    hasProAccess: true,
    currentTab: "config",
    singlesPurchases: [],
    singlesCsvImportHeaders: [],
    singlesCsvImportRows: [],
    singlesCsvImportCurrency: "CAD",
    singlesCsvImportMode: "merge",
    singlesCsvMapItem: null,
    singlesCsvMapCardNumber: null,
    singlesCsvMapCondition: null,
    singlesCsvMapLanguage: null,
    singlesCsvMapCost: null,
    singlesCsvMapQuantity: null,
    singlesCsvMapMarketValue: null,
    showSinglesCsvMapperModal: false,
    newLotName: "",
    newLotExpectedReceiptDate: "",
    newLotType: "bulk",
    newLotCatalogSource: "ua",
    newLotWhatnotVertical: "tcg",
    whatnotVertical: lot.whatnotVertical ?? null,
    t: (key: string) => key,
    renameLotName: "",
    renameLotExpectedReceiptDate: "",
    renameLotExternalSku: "",
    renameLotShopifyEnabled: false,
    shopifyEditListing: null,
    shopifyEditSearchQuery: "",
    shopifyEditSearchResults: [],
    shopifyEditSearchCursor: null,
    shopifyEditSearchHasMore: false,
    shopifyEditSelectedVariantId: null,
    shopifyEditSelectedLocationId: null,
    shopifyEditLoading: false,
    shopifyEditSaving: false,
    shopifyEditError: null,
    shopifyEditErrorOperation: null,
    shopifyEditRequestRevision: 0,
    shopifyEditListingStatus: "idle" as const,
    shopifyEditSessionAuthEpoch: null,
    shopifyEditSessionScope: "",
    shopifyEditSessionLotId: null,
    showRenameLotModal: false,
    purchaseUiMode: "expert",
    saveLotsToStorage: vi.fn(),
    notify: vi.fn(),
    onSinglesPurchaseRowsChange: vi.fn(),
    cancelSinglesPurchasesCsvImport: vi.fn(),
    autoSaveSetup: vi.fn(),
    syncLivePricesFromDefaults: vi.fn(),
    recalculateDefaultPrices: vi.fn(),
    pushCloudSync: vi.fn(async () => undefined),
    loadLot: vi.fn(),
    loadSalesFromStorage: vi.fn(),
    loadSalesForLotId: vi.fn(() => []),
    getSalesStorageKey: (lotId: number) => `sales_${lotId}`,
    askConfirmation: vi.fn((_opts, onConfirm: () => void) => onConfirm()),
    initSalesChart: vi.fn(),
    initPortfolioChart: vi.fn(),
    $nextTick: (callback: () => void) => callback(),
    ...overrides
  };
}

function installCsvEnvironment(rawResult: unknown): void {
  const picker: CsvPicker = {
    type: "",
    accept: "",
    files: [{ name: "cards.csv" }],
    onchange: null,
    click(): void {
      this.onchange?.();
    }
  };

  class MockFileReader {
    result: string | ArrayBuffer | null = null;
    onload: ((this: FileReader, ev: ProgressEvent<FileReader>) => void) | null = null;
    onerror: ((this: FileReader, ev: ProgressEvent<FileReader>) => void) | null = null;

    readAsText(): void {
      this.result = rawResult as string | ArrayBuffer | null;
      this.onload?.call(this as unknown as FileReader, {} as ProgressEvent<FileReader>);
    }
  }

  vi.stubGlobal("document", {
    createElement: vi.fn(() => picker)
  });
  vi.stubGlobal("FileReader", MockFileReader as unknown as typeof FileReader);
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test("add/remove/clear singles rows only mutate in singles mode", () => {
  const ctx = createContext({
    singlesPurchases: [],
    onSinglesPurchaseRowsChange: vi.fn()
  });

  configLotMethods.addSinglesPurchaseRow.call(ctx as never);
  const addedRows = ctx.singlesPurchases as Array<{ id: number; quantity: number }>;
  assert.equal(addedRows.length, 1);
  assert.equal(addedRows[0]?.quantity, 1);

  const addedId = addedRows[0]!.id;
  configLotMethods.removeSinglesPurchaseRow.call(ctx as never, addedId);
  assert.equal((ctx.singlesPurchases as unknown[]).length, 0);

  (ctx.singlesPurchases as unknown[]) = [{ id: 1 }];
  configLotMethods.clearSinglesPurchases.call(ctx as never);
  assert.equal((ctx.singlesPurchases as unknown[]).length, 0);
  assert.equal((ctx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0], "Cleared singles purchase rows.");

  const bulkCtx = createContext({
    currentLotType: "bulk",
    singlesPurchases: [{ id: 1 }]
  });
  configLotMethods.addSinglesPurchaseRow.call(bulkCtx as never);
  configLotMethods.removeSinglesPurchaseRow.call(bulkCtx as never, 1);
  configLotMethods.clearSinglesPurchases.call(bulkCtx as never);
  assert.equal((bulkCtx.singlesPurchases as unknown[]).length, 1);
});

test("editing a lot stages its Whatnot category until save, and saves category-only edits", () => {
  const lot = makeLot();
  lot.whatnotVertical = "tcg";
  const ctx = createContext({ lots: [lot], currentLotId: lot.id, whatnotVertical: "tcg" });

  configLotMethods.openRenameLotModal.call(ctx as never);
  assert.equal(ctx.renameLotWhatnotVertical, "tcg");
  ctx.renameLotWhatnotVertical = "sports";
  ctx.showRenameLotModal = false;
  assert.equal(lot.whatnotVertical, "tcg", "canceling the dialog must not persist its draft");

  configLotMethods.openRenameLotModal.call(ctx as never);
  ctx.renameLotWhatnotVertical = "sports";
  configLotMethods.renameCurrentLot.call(ctx as never);
  assert.equal(lot.whatnotVertical, "sports");
  assert.equal(ctx.whatnotVertical, "sports");
  assert.equal((ctx.saveLotsToStorage as ReturnType<typeof vi.fn>).mock.calls.length, 1);
  assert.equal(ctx.showRenameLotModal, false);
});

test("Edit Lot stages SKU until Save and keeps cancel isolated", () => {
  const lot = makeLot({ externalSku: "OLD-SKU" });
  const ctx = createContext({ lots: [lot], currentLotId: lot.id, renameLotExternalSku: "" });
  configLotMethods.openRenameLotModal.call(ctx as never);
  assert.equal(ctx.renameLotExternalSku, "OLD-SKU");
  ctx.renameLotExternalSku = "CANCELLED";
  ctx.showRenameLotModal = false;
  assert.equal(lot.externalSku, "OLD-SKU");
  configLotMethods.openRenameLotModal.call(ctx as never);
  ctx.renameLotExternalSku = "NEW-SKU";
  configLotMethods.renameCurrentLot.call(ctx as never);
  assert.equal(lot.externalSku, "NEW-SKU");
  assert.equal((ctx.saveLotsToStorage as ReturnType<typeof vi.fn>).mock.calls.length, 1);
});


test("stale Edit Lot session cannot save into a newly selected lot", async () => {
  const first = makeLot({ id: 101, name: "Original", externalSku: "OLD" });
  const second = makeLot({ id: 202, name: "Other", externalSku: "KEEP" });
  const ctx = createContext({
    lots: [first, second], currentLotId: first.id, activeScopeType: "personal", activeWorkspaceId: null,
    googleAuthEpoch: 7, shopifyConnectionStatus: "disconnected", renameLotName: "Changed", renameLotExternalSku: "NEW"
  });
  configLotMethods.openRenameLotModal.call(ctx as never);
  ctx.currentLotId = second.id;
  await configLotMethods.renameCurrentLot.call(ctx as never);
  assert.equal(first.name, "Original");
  assert.equal(second.name, "Other");
  assert.equal(second.externalSku, "KEEP");
  assert.equal((ctx.saveLotsToStorage as ReturnType<typeof vi.fn>).mock.calls.length, 0);
  assert.equal(ctx.shopifyEditError, "configShopifyStaleLotError");
  assert.equal(ctx.shopifyEditRecovery, "refresh");
});

test("addSinglesPurchaseRow generates a non-colliding id when Date.now matches an existing row id", () => {
  const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(5000);
  try {
    const ctx = createContext({
      currentLotType: "singles",
      singlesPurchases: [
        {
          id: 5000,
          item: "Card A",
          cardNumber: "001",
          condition: "",
          language: "",
          cost: 1,
          currency: "CAD",
          quantity: 1,
          marketValue: 1
        }
      ],
      onSinglesPurchaseRowsChange: vi.fn()
    });

    configLotMethods.addSinglesPurchaseRow.call(ctx as never);

    const rows = ctx.singlesPurchases as Array<{ id: number }>;
    assert.equal(rows.length, 2);
    assert.equal(rows[1]?.id, 5001);
  } finally {
    dateNowSpy.mockRestore();
  }
});

test("onSinglesPurchaseRowsChange normalizes entries and writes to selected singles lot", () => {
  const lot = makeLot({
    id: 900,
    lotType: "singles",
    singlesPurchases: []
  });
  const ctx = createContext({
    lots: [lot],
    currentLotId: 900,
    currentLotType: "singles",
    singlesPurchases: [
      {
        id: 0,
        item: "  Card A  ",
        cardNumber: " 007 ",
        image: " https://img.example.com/card-a.jpg ",
        condition: "  Near Mint ",
        language: " English ",
        cost: -10,
        quantity: "3.9",
        marketValue: "4.25"
      },
      {
        id: Number.NaN,
        item: "   ",
        cardNumber: 12345,
        cost: "oops",
        quantity: -1,
        marketValue: -4
      }
    ],
    recalculateDefaultPrices: vi.fn()
  });

  configLotMethods.onSinglesPurchaseRowsChange.call(ctx as never);

  const rows = ctx.singlesPurchases as Array<{
    id: number;
    item: string;
    cardNumber: string;
    image: string;
    condition: string;
    language: string;
    cost: number;
    quantity: number;
    marketValue: number;
  }>;
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.id > 0, true);
  assert.equal(rows[0]?.item, "Card A");
  assert.equal(rows[0]?.cardNumber, "007");
  assert.equal(rows[0]?.image, "https://img.example.com/card-a.jpg");
  assert.equal(rows[0]?.condition, "Near Mint");
  assert.equal(rows[0]?.language, "English");
  assert.equal(rows[0]?.cost, 0);
  assert.equal(rows[0]?.quantity, 3);
  assert.equal(rows[0]?.marketValue, 4.25);
  assert.equal(rows[1]?.item, "");
  assert.equal(rows[1]?.cardNumber, "");
  assert.equal(rows[1]?.image, "");
  assert.equal(rows[1]?.condition, "");
  assert.equal(rows[1]?.language, "");
  assert.equal(rows[1]?.cost, 0);
  assert.equal(rows[1]?.quantity, 0);
  assert.equal(rows[1]?.marketValue, 0);
  assert.equal(Array.isArray(lot.singlesPurchases), true);
  assert.equal(lot.singlesPurchases?.length, 2);
  assert.equal((ctx.recalculateDefaultPrices as ReturnType<typeof vi.fn>).mock.calls.length, 1);
});

test("importSinglesPurchasesCsv infers header mapping aliases", () => {
  installCsvEnvironment(
    "Item,Card Number,Condition,Language,Price,Qty,Market Value\nPikachu,025,Near Mint,English,$3.50,2,$5.00\nCharizard,006,Good,French,12.75,1,15"
  );
  const ctx = createContext({
    currentLotType: "singles"
  });

  configLotMethods.importSinglesPurchasesCsv.call(ctx as never);

  assert.equal(ctx.showSinglesCsvMapperModal, true);
  assert.deepEqual(ctx.singlesCsvImportHeaders, ["Item", "Card Number", "Condition", "Language", "Price", "Qty", "Market Value"]);
  assert.equal(ctx.singlesCsvMapItem, 0);
  assert.equal(ctx.singlesCsvMapCardNumber, 1);
  assert.equal(ctx.singlesCsvMapCondition, 2);
  assert.equal(ctx.singlesCsvMapLanguage, 3);
  assert.equal(ctx.singlesCsvMapCost, 4);
  assert.equal(ctx.singlesCsvMapQuantity, 5);
  assert.equal(ctx.singlesCsvMapMarketValue, 6);
  assert.equal(ctx.singlesCsvImportCurrency, "CAD");
  assert.equal(ctx.singlesCsvImportMode, "merge");
});

test("importSinglesPurchasesCsv generates empty mapping when no header aliases match", () => {
  installCsvEnvironment(
    "Blue-Eyes White Dragon,2,14.99\nDark Magician,1,9.99"
  );
  const ctx = createContext({
    currentLotType: "singles"
  });

  configLotMethods.importSinglesPurchasesCsv.call(ctx as never);

  assert.equal(ctx.showSinglesCsvMapperModal, true);
  assert.deepEqual(ctx.singlesCsvImportHeaders, ["Column 1", "Column 2", "Column 3"]);
  assert.equal((ctx.singlesCsvImportRows as string[][]).length, 2);
  assert.equal(ctx.singlesCsvMapItem, null);
  assert.equal(ctx.singlesCsvMapCardNumber, null);
  assert.equal(ctx.singlesCsvMapCondition, null);
  assert.equal(ctx.singlesCsvMapLanguage, null);
  assert.equal(ctx.singlesCsvMapCost, null);
  assert.equal(ctx.singlesCsvMapQuantity, null);
  assert.equal(ctx.singlesCsvMapMarketValue, null);
  assert.equal(ctx.singlesCsvImportCurrency, "CAD");
  assert.equal(ctx.singlesCsvImportMode, "merge");
});

test("importSinglesPurchasesCsv reports read errors when file content is not text", () => {
  installCsvEnvironment(new ArrayBuffer(8));
  const ctx = createContext({
    currentLotType: "singles"
  });

  configLotMethods.importSinglesPurchasesCsv.call(ctx as never);

  assert.equal((ctx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0], "Could not read CSV file.");
});

test("confirmSinglesPurchasesCsvImport warns when import data is missing", () => {
  const ctx = createContext({
    currentLotType: "singles",
    showSinglesCsvMapperModal: true,
    cancelSinglesPurchasesCsvImport: vi.fn(() => {
      configLotMethods.cancelSinglesPurchasesCsvImport.call(ctx as never);
    })
  });

  configLotMethods.confirmSinglesPurchasesCsvImport.call(ctx as never);

  assert.equal(ctx.showSinglesCsvMapperModal, false);
  assert.equal((ctx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0], "No CSV data available to import.");
});

test("confirmSinglesPurchasesCsvImport requires item and quantity mappings", () => {
  const ctx = createContext({
    currentLotType: "singles",
    singlesCsvImportHeaders: ["Item", "Qty"],
    singlesCsvImportRows: [["Pikachu", "2"]],
    singlesCsvMapItem: null,
    singlesCsvMapQuantity: 1
  });

  configLotMethods.confirmSinglesPurchasesCsvImport.call(ctx as never);
  assert.equal((ctx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0], "Map Item and Quantity columns before importing.");
});

test("confirmSinglesPurchasesCsvImport imports mapped rows with optional cost mapping", () => {
  const lot = makeLot({
    id: 404,
    lotType: "singles",
    singlesPurchases: []
  });
  const ctx = createContext({
    lots: [lot],
    currentLotId: 404,
    currentLotType: "singles",
    singlesPurchases: [],
    singlesCsvImportHeaders: ["Name", "Qty", "Card #", "Condition", "Language", "Market"],
    singlesCsvImportRows: [
      [" Pikachu ", "2", "025", "Near Mint", "English", "$5.50"],
      ["No Quantity", "", "001", "Good", "French", "$1"],
      ["Zero Qty", "0", "002", "Good", "French", "$2"],
      ["Charmander", "3.8", "004", "Good", "French", "$2.75"]
    ],
    singlesCsvImportCurrency: "USD",
    singlesCsvMapItem: 0,
    singlesCsvMapCardNumber: 2,
    singlesCsvMapCondition: 3,
    singlesCsvMapLanguage: 4,
    singlesCsvMapCost: null,
    singlesCsvMapQuantity: 1,
    singlesCsvMapMarketValue: 5,
    onSinglesPurchaseRowsChange: vi.fn(() => {
      configLotMethods.onSinglesPurchaseRowsChange.call(ctx as never);
    }),
    cancelSinglesPurchasesCsvImport: vi.fn(() => {
      configLotMethods.cancelSinglesPurchasesCsvImport.call(ctx as never);
    })
  });

  configLotMethods.confirmSinglesPurchasesCsvImport.call(ctx as never);

  const rows = ctx.singlesPurchases as Array<{
    item: string;
    cardNumber: string;
    condition?: string;
    language?: string;
    cost: number;
    currency?: string;
    quantity: number;
    marketValue: number;
  }>;
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.item, "Pikachu");
  assert.equal(rows[0]?.cardNumber, "025");
  assert.equal(rows[0]?.condition, "Near Mint");
  assert.equal(rows[0]?.language, "English");
  assert.equal(rows[0]?.cost, 0);
  assert.equal(rows[0]?.currency, "USD");
  assert.equal(rows[0]?.quantity, 2);
  assert.equal(rows[0]?.marketValue, 5.5);
  assert.equal(rows[1]?.item, "Charmander");
  assert.equal(rows[1]?.condition, "Good");
  assert.equal(rows[1]?.language, "French");
  assert.equal(rows[1]?.currency, "USD");
  assert.equal(rows[1]?.quantity, 3);
  assert.equal((ctx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0], "Imported 2 items from CSV (2 skipped: missing Item or Quantity).");
  assert.equal(ctx.showSinglesCsvMapperModal, false);
  assert.equal(lot.singlesPurchases?.length, 2);
});

test("confirmSinglesPurchasesCsvImport merges matching item + card number into existing rows", () => {
  const lot = makeLot({
    id: 505,
    lotType: "singles",
    singlesPurchases: [
      {
        id: 10,
        item: "Pikachu",
        cardNumber: "025",
        cost: 2,
        quantity: 2,
        marketValue: 3
      }
    ]
  });
  const ctx = createContext({
    lots: [lot],
    currentLotId: 505,
    currentLotType: "singles",
    singlesPurchases: [
      {
        id: 10,
        item: "Pikachu",
        cardNumber: "025",
        cost: 2,
        quantity: 2,
        marketValue: 3
      }
    ],
    singlesCsvImportHeaders: ["Name", "Qty", "Card #"],
    singlesCsvImportRows: [
      ["Pikachu", "5", "025"],
      ["Pikachu", "1", "025"],
      ["Charmander", "2", "004"]
    ],
    singlesCsvMapItem: 0,
    singlesCsvMapCardNumber: 2,
    singlesCsvMapCondition: null,
    singlesCsvMapLanguage: null,
    singlesCsvMapCost: null,
    singlesCsvMapQuantity: 1,
    singlesCsvMapMarketValue: null,
    onSinglesPurchaseRowsChange: vi.fn(() => {
      configLotMethods.onSinglesPurchaseRowsChange.call(ctx as never);
    }),
    cancelSinglesPurchasesCsvImport: vi.fn(() => {
      configLotMethods.cancelSinglesPurchasesCsvImport.call(ctx as never);
    })
  });

  configLotMethods.confirmSinglesPurchasesCsvImport.call(ctx as never);

  const rows = ctx.singlesPurchases as Array<{
    item: string;
    cardNumber: string;
    quantity: number;
  }>;
  assert.equal(rows.length, 2);
  const pikachu = rows.find((entry) => entry.item === "Pikachu" && entry.cardNumber === "025");
  const charmander = rows.find((entry) => entry.item === "Charmander" && entry.cardNumber === "004");
  assert.equal(pikachu?.quantity, 8); // Existing 2 + imported 5 + imported 1.
  assert.equal(charmander?.quantity, 2);
  assert.equal(
    (ctx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0],
    "Imported 1 item from CSV (2 merged into existing rows)."
  );
  assert.equal(lot.singlesPurchases?.length, 2);
});

test("confirmSinglesPurchasesCsvImport sync mode replaces existing rows then merges duplicates from import", () => {
  const lot = makeLot({
    id: 606,
    lotType: "singles",
    singlesPurchases: [
      {
        id: 10,
        item: "Old Card",
        cardNumber: "001",
        cost: 2,
        quantity: 2,
        marketValue: 3
      }
    ]
  });
  const ctx = createContext({
    lots: [lot],
    currentLotId: 606,
    currentLotType: "singles",
    singlesPurchases: [
      {
        id: 10,
        item: "Old Card",
        cardNumber: "001",
        cost: 2,
        quantity: 2,
        marketValue: 3
      }
    ],
    singlesCsvImportHeaders: ["Name", "Qty", "Card #"],
    singlesCsvImportRows: [
      ["Pikachu", "5", "025"],
      ["Pikachu", "1", "025"],
      ["Charmander", "2", "004"]
    ],
    singlesCsvImportCurrency: "USD",
    singlesCsvImportMode: "sync",
    singlesCsvMapItem: 0,
    singlesCsvMapCardNumber: 2,
    singlesCsvMapCondition: null,
    singlesCsvMapLanguage: null,
    singlesCsvMapCost: null,
    singlesCsvMapQuantity: 1,
    singlesCsvMapMarketValue: null,
    onSinglesPurchaseRowsChange: vi.fn(() => {
      configLotMethods.onSinglesPurchaseRowsChange.call(ctx as never);
    }),
    cancelSinglesPurchasesCsvImport: vi.fn(() => {
      configLotMethods.cancelSinglesPurchasesCsvImport.call(ctx as never);
    })
  });

  configLotMethods.confirmSinglesPurchasesCsvImport.call(ctx as never);

  const rows = ctx.singlesPurchases as Array<{
    item: string;
    cardNumber: string;
    quantity: number;
    currency?: string;
  }>;
  assert.equal(rows.length, 2);
  assert.equal(rows.some((entry) => entry.item === "Old Card"), false);
  const pikachu = rows.find((entry) => entry.item === "Pikachu" && entry.cardNumber === "025");
  const charmander = rows.find((entry) => entry.item === "Charmander" && entry.cardNumber === "004");
  assert.equal(pikachu?.quantity, 6);
  assert.equal(pikachu?.currency, "USD");
  assert.equal(charmander?.quantity, 2);
  assert.equal(charmander?.currency, "USD");
  assert.equal(
    (ctx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0],
    "Synced 2 items from CSV (1 existing row replaced; 1 merged into existing rows)."
  );
  assert.equal(lot.singlesPurchases?.length, 2);
});

test("confirmSinglesPurchasesCsvImport append mode appends rows without merging", () => {
  const lot = makeLot({
    id: 707,
    lotType: "singles",
    singlesPurchases: [
      {
        id: 11,
        item: "Pikachu",
        cardNumber: "025",
        cost: 2,
        quantity: 2,
        marketValue: 3
      }
    ]
  });
  const ctx = createContext({
    lots: [lot],
    currentLotId: 707,
    currentLotType: "singles",
    singlesPurchases: [
      {
        id: 11,
        item: "Pikachu",
        cardNumber: "025",
        cost: 2,
        quantity: 2,
        marketValue: 3
      }
    ],
    singlesCsvImportHeaders: ["Name", "Qty", "Card #"],
    singlesCsvImportRows: [
      ["Pikachu", "5", "025"],
      ["Pikachu", "1", "025"],
      ["Charmander", "2", "004"]
    ],
    singlesCsvImportMode: "append",
    singlesCsvMapItem: 0,
    singlesCsvMapCardNumber: 2,
    singlesCsvMapCondition: null,
    singlesCsvMapLanguage: null,
    singlesCsvMapCost: null,
    singlesCsvMapQuantity: 1,
    singlesCsvMapMarketValue: null,
    onSinglesPurchaseRowsChange: vi.fn(() => {
      configLotMethods.onSinglesPurchaseRowsChange.call(ctx as never);
    }),
    cancelSinglesPurchasesCsvImport: vi.fn(() => {
      configLotMethods.cancelSinglesPurchasesCsvImport.call(ctx as never);
    })
  });

  configLotMethods.confirmSinglesPurchasesCsvImport.call(ctx as never);

  const rows = ctx.singlesPurchases as Array<{ item: string; cardNumber: string; quantity: number }>;
  assert.equal(rows.length, 4);
  const pikachuRows = rows.filter((entry) => entry.item === "Pikachu" && entry.cardNumber === "025");
  assert.equal(pikachuRows.length, 3);
  assert.equal(pikachuRows[0]?.quantity, 2);
  assert.equal(pikachuRows[1]?.quantity, 5);
  assert.equal(pikachuRows[2]?.quantity, 1);
  assert.equal(
    (ctx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0],
    "Appended 3 items from CSV."
  );
});

test("applyLivePricesToDefaults updates saved config when lot is selected", async () => {
  const ctx = createContext({
    currentLotId: 101,
    liveSpotPrice: 22.5,
    liveBoxPriceSell: 145,
    livePackPrice: 9.75,
    autoSaveSetup: vi.fn(),
    pushCloudSync: vi.fn(async () => undefined)
  });

  configLotMethods.applyLivePricesToDefaults.call(ctx as never);
  await Promise.resolve();

  assert.equal(ctx.spotPrice, 22.5);
  assert.equal(ctx.boxPriceSell, 145);
  assert.equal(ctx.packPrice, 9.75);
  assert.equal((ctx.autoSaveSetup as ReturnType<typeof vi.fn>).mock.calls.length, 1);
  assert.equal((ctx.pushCloudSync as ReturnType<typeof vi.fn>).mock.calls.length, 1);
  assert.equal((ctx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0], "Live prices saved to config");

  const noLotCtx = createContext({
    currentLotId: null
  });
  configLotMethods.applyLivePricesToDefaults.call(noLotCtx as never);
  assert.equal((noLotCtx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0], "Select a lot first");
});

test("local live pricing notifications are translated with an optional language preference", async () => {
  const french = createContext({ preferredLanguage: "fr-CA", currentLotType: "bulk", currentLotId: 101 });
  configLotMethods.applyLivePricesToDefaults.call(french as never);
  await Promise.resolve();
  assert.equal((french.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0], "Prix en direct enregistrés dans la configuration");

  const noLot = createContext({ preferredLanguage: "fr-CA", currentLotType: "bulk", currentLotId: null });
  configLotMethods.applyLivePricesToDefaults.call(noLot as never);
  assert.equal((noLot.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0], "Sélectionnez d’abord un lot");

  const english = createContext({ currentLotType: "bulk", currentLotId: 101 });
  configLotMethods.applyLivePricesToDefaults.call(english as never);
  await Promise.resolve();
  assert.equal((english.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0], "Live prices saved to config");

  const reset = createContext({ preferredLanguage: "fr-CA", currentLotType: "bulk", liveSpotPrice: 90 });
  reset.spotPrice = 8;
  reset.syncLivePricesFromDefaults = () => configLotMethods.syncLivePricesFromDefaults.call(reset as never);
  configLotMethods.resetLivePrices.call(reset as never);
  assert.equal(reset.liveSpotPrice, 8);
  assert.equal((reset.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0], "Prix en direct réinitialisés aux valeurs par défaut de la configuration");
});

test("createNewLot uses selected catalog source for new singles lots", () => {
  const ctx = createContext({
    lots: [makeLot({ id: 1, lotType: "bulk" })],
    currentLotId: 1,
    newLotName: "Pokemon Singles",
    newLotType: "singles",
    newLotCatalogSource: "pokemon",
    newLotWhatnotVertical: "fashion",
    showNewLotModal: true,
    getCurrentSetup: vi.fn(() => configLotMethods.getCurrentSetup.call(ctx as never)),
    loadLot: vi.fn(() => {
      configLotMethods.loadLot.call(ctx as never);
    })
  });

  configLotMethods.createNewLot.call(ctx as never);

  const createdLot = (ctx.lots as Lot[]).find((lot) => lot.name === "Pokemon Singles");
  assert.equal(createdLot?.lotType, "singles");
  assert.equal(createdLot?.whatnotVertical, "fashion");
  assert.equal(createdLot?.singlesCatalogSource, "pokemon");
  assert.equal(ctx.showNewLotModal, false);
});

test("createNewLot leaves the modal open and warns when no category is selected", () => {
  const ctx = createContext({
    lots: [makeLot({ id: 1 })],
    currentLotId: 1,
    newLotName: "Unclassified",
    newLotWhatnotVertical: null,
    showNewLotModal: true
  });

  configLotMethods.createNewLot.call(ctx as never);

  assert.equal((ctx.lots as Lot[]).length, 1);
  assert.equal(ctx.showNewLotModal, true);
  assert.deepEqual((ctx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1), ["configWhatnotVerticalRequired", "warning"]);
});

test("setCurrentLotShopifyEnabled saves the selected lot and defaults older lots to off", () => {
  const lot = makeLot({ shopifyEnabled: undefined });
  const ctx = createContext({
    ...lot,
    lots: [lot],
    currentLotId: lot.id,
    shopifyEnabled: false,
    saveLotsToStorage: vi.fn(),
    getCurrentSetup: () => configLotMethods.getCurrentSetup.call(ctx as never),
    autoSaveSetup: () => configLotMethods.autoSaveSetup.call(ctx as never)
  });

  configLotMethods.setCurrentLotShopifyEnabled.call(ctx as never, true);

  assert.equal(ctx.shopifyEnabled, true);
  assert.equal(lot.shopifyEnabled, true);
  assert.equal((ctx.saveLotsToStorage as ReturnType<typeof vi.fn>).mock.calls.length, 1);
});

test("setCurrentLotWhatnotVertical saves classifications for an inheriting legacy lot", () => {
  const lot = makeLot({ usesSystemPricingDefaults: true, whatnotVertical: undefined });
  const ctx = createContext({
    ...lot,
    lots: [lot],
    currentLotId: lot.id,
    currentLotUsesSystemPricingDefaults: true,
    whatnotVertical: null,
    saveLotsToStorage: vi.fn(),
    getCurrentSetup: () => configLotMethods.getCurrentSetup.call(ctx as never),
    autoSaveSetup: () => configLotMethods.autoSaveSetup.call(ctx as never)
  });

  configLotMethods.setCurrentLotWhatnotVertical.call(ctx as never, "coins");

  assert.equal(ctx.whatnotVertical, "coins");
  assert.equal(lot.whatnotVertical, "coins");
  assert.equal((ctx.saveLotsToStorage as ReturnType<typeof vi.fn>).mock.calls.length, 1);
});

test("selectLot saves the current lot before switching to the next one", () => {
  const lotA = makeLot({
    id: 1,
    name: "Lot A",
    lotType: "bulk",
    boxPriceCost: 70,
    boxesPurchased: 16,
    costInputMode: "total"
  });
  const lotB = makeLot({
    id: 2,
    name: "Lot B",
    lotType: "bulk",
    boxPriceCost: 13.0078125,
    boxesPurchased: 16,
    costInputMode: "total"
  });
  let loadedLotId: number | null = null;

  const ctx = createContext({
    lots: [lotA, lotB],
    currentLotId: 1,
    currentLotType: "bulk",
    boxPriceCost: 34.6875,
    boxesPurchased: 16,
    costInputMode: "total",
    getCurrentSetup: vi.fn(() => configLotMethods.getCurrentSetup.call(ctx as never)),
    autoSaveSetup: vi.fn(() => configLotMethods.autoSaveSetup.call(ctx as never)),
    loadLot: vi.fn(() => {
      loadedLotId = ctx.currentLotId as number | null;
    })
  });

  configLotMethods.selectLot.call(ctx as never, 2);

  assert.equal(lotA.boxPriceCost, 34.6875);
  assert.equal(ctx.currentLotId, 2);
  assert.equal(loadedLotId, 2);
  assert.equal((ctx.autoSaveSetup as ReturnType<typeof vi.fn>).mock.calls.length, 1);
});

test("loadLot keeps hydration active through the next tick so delayed box watchers cannot re-anchor totals", () => {
  const queuedTicks: Array<() => void> = [];
  const lot = makeLot({
    id: 1,
    lotType: "bulk",
    boxPriceCost: 34.6875,
    boxesPurchased: 16,
    costInputMode: "total"
  });
  const ctx = createContext({
    lots: [lot],
    currentLotId: 1,
    currentLotType: "bulk",
    purchaseUiMode: "simple",
    boxesPurchased: 6,
    boxPriceCost: 168.2666666667,
    lotHydrationRevision: 0,
    $nextTick(callback: () => void) {
      queuedTicks.push(callback);
      return undefined;
    }
  });

  configLotMethods.loadLot.call(ctx as never);

  assert.equal(ctx.isHydratingLotConfig, true);
  assert.equal(ctx.boxPriceCost, 34.6875);
  assert.equal(ctx.boxesPurchased, 16);

  appWatch.boxesPurchased.call(ctx as never, 16, 6);

  assert.equal(ctx.boxPriceCost, 34.6875);
  assert.equal(queuedTicks.length >= 1, true);

  queuedTicks[0]?.();
  assert.equal(ctx.isHydratingLotConfig, false);
});

test("loadLot ignores stale hydration clear callbacks when lots switch rapidly", () => {
  const queuedTicks: Array<() => void> = [];
  const lotA = makeLot({
    id: 1,
    name: "Lot A",
    lotType: "bulk",
    boxPriceCost: 34.6875,
    boxesPurchased: 16,
    costInputMode: "total"
  });
  const lotB = makeLot({
    id: 2,
    name: "Lot B",
    lotType: "bulk",
    boxPriceCost: 168.2666666667,
    boxesPurchased: 6,
    costInputMode: "total"
  });
  const ctx = createContext({
    lots: [lotA, lotB],
    currentLotId: 1,
    currentLotType: "bulk",
    lotHydrationRevision: 0,
    $nextTick(callback: () => void) {
      queuedTicks.push(callback);
      return undefined;
    }
  });

  configLotMethods.loadLot.call(ctx as never);
  ctx.currentLotId = 2;
  configLotMethods.loadLot.call(ctx as never);

  assert.equal(ctx.isHydratingLotConfig, true);
  assert.equal(ctx.lotHydrationRevision, 2);
  assert.equal(queuedTicks.length >= 3, true);

  queuedTicks[0]?.();
  assert.equal(ctx.isHydratingLotConfig, true);

  queuedTicks[2]?.();
  assert.equal(ctx.isHydratingLotConfig, false);
});

test("renameCurrentLot closes modal when name is unchanged", () => {
  const ctx = createContext({
    currentLotId: 101,
    lots: [makeLot({ id: 101, name: "Lot A" })],
    renameLotName: "Lot A",
    showRenameLotModal: true
  });

  configLotMethods.renameCurrentLot.call(ctx as never);

  assert.equal(ctx.showRenameLotModal, false);
  assert.equal((ctx.saveLotsToStorage as ReturnType<typeof vi.fn>).mock.calls.length, 0);
  assert.equal((ctx.notify as ReturnType<typeof vi.fn>).mock.calls.length, 0);
});

test("date-only edit clears receipt state and persists the lot", () => {
  const lot = makeLot({ id: 701, expectedReceiptDate: "2026-12-10" });
  const ctx = createContext({ lots: [lot], currentLotId: lot.id });
  configLotMethods.openRenameLotModal.call(ctx as never);
  assert.equal(ctx.renameLotExpectedReceiptDate, "2026-12-10");
  ctx.renameLotExpectedReceiptDate = "";
  configLotMethods.renameCurrentLot.call(ctx as never);
  assert.equal(lot.expectedReceiptDate, "");
  assert.equal(ctx.expectedReceiptDate, "");
  assert.equal((ctx.saveLotsToStorage as ReturnType<typeof vi.fn>).mock.calls.length, 1);
});

test("invalid receipt date leaves the lot unchanged and reports an editor error", () => {
  const lot = makeLot({ id: 702, expectedReceiptDate: "2026-12-10" });
  const ctx = createContext({ lots: [lot], currentLotId: lot.id });
  configLotMethods.openRenameLotModal.call(ctx as never);
  ctx.renameLotExpectedReceiptDate = "2027-02-30";
  configLotMethods.renameCurrentLot.call(ctx as never);
  assert.equal(lot.expectedReceiptDate, "2026-12-10");
  assert.equal((ctx.saveLotsToStorage as ReturnType<typeof vi.fn>).mock.calls.length, 0);
  assert.equal((ctx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0], "lotReceiptInvalidDate");
});

test("setCurrentLotCatalogSource updates current singles lot and persists changes", async () => {
  const lot = makeLot({
    id: 101,
    lotType: "singles",
    singlesCatalogSource: "ua",
    singlesPurchases: [
      {
        id: 1,
        item: "Card A",
        cardNumber: "001",
        condition: "",
        language: "",
        cost: 1,
        currency: "CAD",
        quantity: 1,
        marketValue: 1
      }
    ]
  });
  const ctx = createContext({
    lots: [lot],
    currentLotId: 101,
    saveLotsToStorage: vi.fn(),
    pushCloudSync: vi.fn(async () => undefined),
    notify: vi.fn()
  });

  configLotMethods.setCurrentLotCatalogSource.call(ctx as never, "pokemon");
  await Promise.resolve();

  assert.equal(lot.singlesCatalogSource, "pokemon");
  assert.equal((ctx.saveLotsToStorage as ReturnType<typeof vi.fn>).mock.calls.length, 1);
  assert.equal((ctx.pushCloudSync as ReturnType<typeof vi.fn>).mock.calls.length, 0);
  assert.equal(
    (ctx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0],
    "Catalog source updated. This only affects future autocomplete suggestions; existing items stay unchanged."
  );
});

test("setCurrentLotCatalogSource is a no-op for non-singles lots", async () => {
  const lot = makeLot({
    id: 202,
    lotType: "bulk",
    singlesCatalogSource: undefined
  });
  const ctx = createContext({
    lots: [lot],
    currentLotId: 202,
    saveLotsToStorage: vi.fn(),
    pushCloudSync: vi.fn(async () => undefined),
    notify: vi.fn()
  });

  configLotMethods.setCurrentLotCatalogSource.call(ctx as never, "pokemon");
  await Promise.resolve();

  assert.equal(lot.singlesCatalogSource, undefined);
  assert.equal((ctx.saveLotsToStorage as ReturnType<typeof vi.fn>).mock.calls.length, 0);
  assert.equal((ctx.pushCloudSync as ReturnType<typeof vi.fn>).mock.calls.length, 0);
  assert.equal((ctx.notify as ReturnType<typeof vi.fn>).mock.calls.length, 0);
});

test("loadLot resets mapper state and applies singles/pro access rules", () => {
  const lotId = 1704067200000;
  const lot = makeLot({
    id: lotId,
    lotType: "singles",
    purchaseDate: undefined,
    createdAt: undefined,
    purchaseTaxPercent: undefined,
    sellingTaxPercent: undefined,
    targetProfitPercent: -5,
    singlesPurchases: [
      {
        id: 0,
        item: "  Card X  ",
        cardNumber: " 13 ",
        cost: "2.5" as unknown as number,
        quantity: "2" as unknown as number,
        marketValue: "3.5" as unknown as number
      }
    ]
  });
  const ctx = createContext({
    lots: [lot],
    currentLotId: lotId,
    hasProAccess: false,
    currentTab: "live",
    showSinglesCsvMapperModal: true,
    singlesCsvImportHeaders: ["A"],
    singlesCsvImportRows: [["B"]],
    singlesCsvImportCurrency: "USD",
    singlesCsvImportMode: "sync",
    singlesCsvMapItem: 0,
    singlesCsvMapCardNumber: 1,
    singlesCsvMapCondition: 5,
    singlesCsvMapLanguage: 6,
    singlesCsvMapCost: 2,
    singlesCsvMapQuantity: 3,
    singlesCsvMapMarketValue: 4,
    loadSalesFromStorage: vi.fn(),
    syncLivePricesFromDefaults: vi.fn(() => {
      configLotMethods.syncLivePricesFromDefaults.call(ctx as never);
    })
  });

  configLotMethods.loadLot.call(ctx as never);

  const purchaseDate = ctx.purchaseDate as string;
  assert.equal(ctx.showSinglesCsvMapperModal, false);
  assert.deepEqual(ctx.singlesCsvImportHeaders, []);
  assert.deepEqual(ctx.singlesCsvImportRows, []);
  assert.equal(ctx.singlesCsvImportCurrency, "CAD");
  assert.equal(ctx.singlesCsvImportMode, "merge");
  assert.equal(ctx.singlesCsvMapItem, null);
  assert.equal(ctx.singlesCsvMapCondition, null);
  assert.equal(ctx.singlesCsvMapLanguage, null);
  assert.equal(ctx.newLotType, "singles");
  assert.match(purchaseDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(ctx.purchaseTaxPercent, 15);
  assert.equal(ctx.sellingTaxPercent, 15);
  assert.equal(ctx.targetProfitPercent, 0);
  assert.equal(ctx.currentTab, "live");
  assert.equal((ctx.loadSalesFromStorage as ReturnType<typeof vi.fn>).mock.calls.length, 1);
  assert.equal((ctx.syncLivePricesFromDefaults as ReturnType<typeof vi.fn>).mock.calls.length, 1);
  const singlesRows = ctx.singlesPurchases as Array<{ item: string; quantity: number }>;
  assert.equal(singlesRows[0]?.item, "Card X");
  assert.equal(singlesRows[0]?.quantity, 2);
});

test("deleteCurrentLot removes lot, linked sales keys, and last-lot key when needed", () => {
  const lotId = 999;
  const localStorageMock = {
    getItem: vi.fn(() => String(lotId)),
    removeItem: vi.fn()
  };
  vi.stubGlobal("localStorage", localStorageMock);
  const ctx = createContext({
    currentLotId: lotId,
    lots: [makeLot({ id: lotId, name: "To Delete" }), makeLot({ id: 123, name: "Keep" })],
    loadSalesForLotId: vi.fn(() => [{ id: 1 }]),
    saveLotsToStorage: vi.fn()
  });

  configLotMethods.deleteCurrentLot.call(ctx as never);

  assert.equal((ctx.askConfirmation as ReturnType<typeof vi.fn>).mock.calls.length, 1);
  const confirmOptions = (ctx.askConfirmation as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { text: string };
  assert.equal(
    confirmOptions.text,
    "Delete \"To Delete\" and 1 linked sale permanently?"
  );
  assert.equal((ctx.lots as Array<{ id: number }>).length, 1);
  assert.equal((ctx.lots as Array<{ id: number }>)[0]?.id, 123);
  assert.deepEqual(localStorageMock.removeItem.mock.calls[0], ["sales_999"]);
  assert.deepEqual(localStorageMock.removeItem.mock.calls[1], ["whatfees_sales_status_999"]);
  assert.deepEqual(localStorageMock.removeItem.mock.calls[2], ["whatfees_last_lot_id"]);
  assert.equal(ctx.currentLotId, null);
  assert.equal((ctx.saveLotsToStorage as ReturnType<typeof vi.fn>).mock.calls.length, 1);
  assert.deepEqual((ctx.pushCloudSync as ReturnType<typeof vi.fn>).mock.calls[0], [true, { allowEmptyOverwrite: false }]);
  assert.equal((ctx.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0], "Lot deleted");
});

test("deleteCurrentLot allows empty cloud overwrite when deleting the final lot", () => {
  const lotId = 999;
  vi.stubGlobal("localStorage", {
    getItem: vi.fn(() => String(lotId)),
    removeItem: vi.fn()
  });
  const ctx = createContext({
    currentLotId: lotId,
    lots: [makeLot({ id: lotId, name: "Last Lot" })],
    loadSalesForLotId: vi.fn(() => []),
    saveLotsToStorage: vi.fn()
  });

  configLotMethods.deleteCurrentLot.call(ctx as never);

  assert.equal((ctx.lots as Array<{ id: number }>).length, 0);
  assert.deepEqual((ctx.pushCloudSync as ReturnType<typeof vi.fn>).mock.calls[0], [true, { allowEmptyOverwrite: true }]);
});

const lotImage = "data:image/jpeg;base64,/9j/2Q==";
test("lot images are staged independently of Shopify, saved without renaming, and removable", async () => {
  const lot = makeLot({ image: lotImage });
  const ctx = createContext({ lots: [lot], currentLotId: lot.id, shopifyConnectionStatus: "disconnected" });
  configLotMethods.openRenameLotModal.call(ctx as never);
  assert.equal(ctx.renameLotImage, lotImage);
  ctx.renameLotImage = "data:image/png;base64,iVBORw==";
  configLotMethods.closeRenameLotModal.call(ctx as never);
  assert.equal(lot.image, lotImage);
  configLotMethods.openRenameLotModal.call(ctx as never);
  ctx.renameLotImage = "data:image/png;base64,iVBORw==";
  await configLotMethods.renameCurrentLot.call(ctx as never);
  assert.equal(lot.image, "data:image/png;base64,iVBORw==");
  ctx.getCurrentSetup = () => configLotMethods.getCurrentSetup.call(ctx as never);
  configLotMethods.autoSaveSetup.call(ctx as never);
  assert.equal(lot.image, "data:image/png;base64,iVBORw==", "pricing autosave must preserve the image");
  configLotMethods.openRenameLotModal.call(ctx as never);
  ctx.renameLotImage = "";
  await configLotMethods.renameCurrentLot.call(ctx as never);
  assert.equal(lot.image, undefined);
});
test("creating a lot stores only its own image and clears the next draft", () => {
  const ctx = createContext({ newLotName: "New", newLotImage: lotImage, getCurrentSetup: () => configLotMethods.getCurrentSetup.call(ctx as never) });
  configLotMethods.createNewLot.call(ctx as never);
  assert.equal((ctx.lots as Lot[]).at(-1)?.image, lotImage);
  assert.equal(ctx.newLotImage, "");
  ctx.newLotName = "Next"; ctx.newLotWhatnotVertical = "tcg";
  configLotMethods.createNewLot.call(ctx as never);
  assert.equal((ctx.lots as Lot[]).at(-1)?.image, undefined);
});

test.each(["bulk", "singles"] as const)("explicit %s creation saves the preview purchase in the new lot", (lotType) => {
  const ctx = createContext({
    lots: [],
    currentLotId: null,
    activeScopeType: "personal",
    guidedOnboardingStatus: "running",
    firstInventoryPurchaseDraft: { lotType, totalCost: 20, quantity: 2, currency: "CAD" },
    firstInventoryItemName: "First item",
    newLotName: "First inventory",
    newLotType: lotType,
    newLotWhatnotVertical: null,
    systemPricingDefaults: createDefaultSystemPricingDefaults(15),
    whatnotFeeSummary: { currentTier: 0, periodStart: "2026-10-19" },
    getCurrentSetup: () => configLotMethods.getCurrentSetup.call(ctx as never)
  });

  assert.equal(commerceProxyComputed.newLotPriceEstimate.call(ctx as never), null);
  configLotMethods.createNewLot.call(ctx as never);
  assert.equal((ctx.lots as Lot[]).length, 0);

  ctx.newLotWhatnotVertical = "sports";
  assert.equal(commerceProxyComputed.newLotPriceEstimate.call(ctx as never), 13.25);

  ctx.newLotWhatnotVertical = "coins";
  const updatedPrice = commerceProxyComputed.newLotPriceEstimate.call(ctx as never);
  assert.equal(updatedPrice, 12.68);
  configLotMethods.createNewLot.call(ctx as never);
  const [lot] = ctx.lots as Lot[];
  assert.ok(lot);
  assert.equal(lot.lotType, lotType);
  if (lotType === "bulk") {
    assert.equal(lot.boxPriceCost, 20);
    assert.equal(lot.boxesPurchased, 1);
    assert.equal(lot.packsPerBox, 2);
    assert.equal(lot.packPrice, updatedPrice);
  } else {
    assert.deepEqual(lot.singlesPurchases, [{
      id: 1, item: "First item", cost: 10, quantity: 2, currency: "CAD", marketValue: 0
    }]);
  }
});

test("a failed first purchase write keeps the unsaved draft open for retry", () => {
  const ctx = createContext({
    lots: [], currentLotId: null, activeScopeType: "personal",
    guidedOnboardingStatus: "running", showNewLotModal: true,
    firstInventoryPurchaseDraft: { lotType: "singles", totalCost: 20, quantity: 2, currency: "CAD" },
    firstInventoryItemName: "First item", newLotName: "First inventory", newLotType: "singles",
    newLotWhatnotVertical: "tcg", saveLotsToStorage: vi.fn().mockReturnValueOnce(false),
    getCurrentSetup: () => configLotMethods.getCurrentSetup.call(ctx as never)
  });
  configLotMethods.createNewLot.call(ctx as never);
  assert.deepEqual(ctx.lots, []);
  assert.equal(ctx.currentLotId, null);
  assert.equal(ctx.showNewLotModal, true);
  assert.equal(ctx.newLotName, "First inventory");
  configLotMethods.createNewLot.call(ctx as never);
  assert.equal((ctx.lots as Lot[]).length, 1);
  assert.equal(ctx.showNewLotModal, false);
});
