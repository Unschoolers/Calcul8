import { fireEvent, screen, within } from "@testing-library/vue";
import { computed, nextTick, reactive } from "vue";
import { afterEach, expect, test, vi } from "vitest";
import { shopifyBindingsScopeKey } from "../../src/app-core/methods/ui/shopify/shopify-bindings.ts";
import { createInitialState } from "../../src/app-core/state.ts";
import { singlesComputed } from "../../src/app-core/computed/singles.ts";
import { uiBaseMethods } from "../../src/app-core/methods/ui/common/base.ts";
import { createSinglesConfigPorts, singlesConfigPortsKey } from "../../src/components/windows/singles/singlesConfigPorts.ts";
import SinglesConfigWindow from "../../src/components/windows/singles/SinglesConfigWindow.vue";
import { vuetify } from "../../src/vuetify.ts";
import { createDenseVolumeFixture } from "../helpers/volume-fixtures.ts";
import { renderWithApp } from "./render.ts";

const originalWidth = window.innerWidth;
const originalTheme = vuetify.theme.global.name.value;

afterEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
  vuetify.display.update();
  vuetify.theme.change(originalTheme);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mountInventory(width: number, language: "en" | "fr-CA") {
  const { lot, sales, targets } = createDenseVolumeFixture();
  const secondLot = { ...lot, id: lot.id + 1, name: "Control lot", singlesPurchases: [lot.singlesPurchases![0]!] };
  const emptyLot = { ...lot, id: lot.id + 2, name: "Empty lot", singlesPurchases: [] };
  let source: Record<string, any>;
  source = reactive({
    ...createInitialState(),
    currentLotId: lot.id,
    currentLotType: "singles",
    currentLotCatalogSource: "none",
    currentLotName: lot.name,
    preferredLanguage: language,
    lots: [lot, secondLot, emptyLot],
    sales,
    singlesPurchases: lot.singlesPurchases!,
    singlesSoldCountByPurchaseId: computed((): Record<number, number> => singlesComputed.singlesSoldCountByPurchaseId.call(source as never)),
    sellingCurrency: "CAD",
    currency: "CAD",
    exchangeRate: 1,
    conversionInfo: "",
    singlesPurchaseTotalCost: 0,
    singlesPurchaseTotalMarketValue: 0,
    saveLotsToStorage: vi.fn(),
    removeSinglesPurchaseRow: vi.fn(),
    onSinglesPurchaseRowsChange: vi.fn(),
    importSinglesPurchasesCsv: vi.fn(),
    confirmSinglesPurchasesCsvImport: vi.fn(),
    cancelSinglesPurchasesCsvImport: vi.fn(),
    formatCurrency: (value: number | null | undefined) => String(value ?? 0),
    t: (key: string, params?: Record<string, string | number>) => uiBaseMethods.t.call(source as never, key, params),
    onPurchaseConfigChange: vi.fn(),
    notify: vi.fn(),
    askConfirmation: vi.fn()
  });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  vuetify.display.width.value = width;
  vuetify.display.update();
  const view = renderWithApp(SinglesConfigWindow, {
    global: {
      provide: { [singlesConfigPortsKey as symbol]: createSinglesConfigPorts(source as never) },
      stubs: { AdminSyncImportCard: true, SinglesCsvImportDialog: true }
    }
  });
  await nextTick();
  const card = view.container.querySelector(".singles-grid-card") as HTMLElement;
  return { ...view, card, source, targets, lot, sales, secondLot, emptyLot };
}

function mobileRows(card: HTMLElement): NodeListOf<Element> {
  return card.querySelectorAll(".singles-mobile-list .singles-mobile-item[role='listitem']");
}

function mobileLoadMoreButton(card: HTMLElement): HTMLButtonElement {
  const button = card.querySelector<HTMLButtonElement>(".singles-mobile-load-more button");
  if (!button) throw new Error("Expected the rendered mobile load-more button");
  return button;
}

test("mobile inventory restarts at 30 rows after returning from a smaller lot", async () => {
  vuetify.theme.change("unionArenaDark");
  const { card, source, lot, sales, secondLot } = await mountInventory(390, "fr-CA");
  const initialLoadMore = mobileLoadMoreButton(card);
  expect(initialLoadMore).toHaveAccessibleName(/Charger 30 de plus/);
  await fireEvent.click(initialLoadMore);
  await fireEvent.click(mobileLoadMoreButton(card));
  expect(mobileRows(card)).toHaveLength(90);

  source.currentLotId = secondLot.id;
  source.singlesPurchases = secondLot.singlesPurchases!;
  source.sales = [];
  await nextTick();
  source.currentLotId = lot.id;
  source.singlesPurchases = lot.singlesPurchases!;
  source.sales = sales;
  await nextTick();
  expect(mobileRows(card)).toHaveLength(30);
  expect(card.querySelector(".singles-mobile-list .singles-mobile-number")).toHaveTextContent("V-0501");
  expect(card.querySelector(".singles-mobile-toolbar-count")).toHaveTextContent("500 items");
});

test("mobile inventory restarts at 30 rows after returning from an empty lot", async () => {
  vuetify.theme.change("unionArenaDark");
  const { card, source, lot, sales, emptyLot } = await mountInventory(390, "fr-CA");
  await fireEvent.click(mobileLoadMoreButton(card));
  await fireEvent.click(mobileLoadMoreButton(card));
  expect(mobileRows(card)).toHaveLength(90);

  source.currentLotId = emptyLot.id;
  source.singlesPurchases = [];
  source.sales = [];
  await nextTick();
  expect(mobileRows(card)).toHaveLength(0);
  source.currentLotId = lot.id;
  source.singlesPurchases = lot.singlesPurchases!;
  source.sales = sales;
  await nextTick();
  expect(mobileRows(card)).toHaveLength(30);
  expect(card.querySelector(".singles-mobile-list .singles-mobile-number")).toHaveTextContent("V-0501");
  expect(source.singlesPurchases).toHaveLength(1_000);
});

function rowWith(container: ParentNode, itemNumber: number): Element | undefined {
  return Array.from(container.querySelectorAll(".singles-desktop-row"))
    .find((row) => row.textContent?.includes(`V-${String(itemNumber).padStart(4, "0")}`));
}

test("mobile inventory searches all 1,000 rows and toggles sold matching rows", async () => {
  vuetify.theme.change("unionArenaDark");
  const { card, source, targets, lot } = await mountInventory(390, "fr-CA");
  const scope = within(card);
  const search = scope.getByRole("textbox", { name: "Rechercher par nom ou numéro d’item" }) as HTMLInputElement;
  expect(source.singlesSoldCountByPurchaseId[20_000]).toBe(1);
  expect(source.singlesSoldCountByPurchaseId[20_999]).toBe(1);
  expect(card.querySelectorAll(".singles-mobile-item")).toHaveLength(30);

  await fireEvent.update(search, "V-1000");
  expect(card.querySelector(".singles-mobile-list .singles-mobile-name")).toHaveTextContent("ZZZ — Recherche ciblée, dernière ligne du lot");
  expect(card.querySelector(".singles-mobile-list .singles-mobile-chip--stock")).toHaveTextContent("1/2");
  await fireEvent.update(search, "v-1000 zzz");
  expect(card.querySelector(".singles-mobile-list .singles-mobile-name")).toHaveTextContent("ZZZ — Recherche ciblée, dernière ligne du lot");
  await fireEvent.update(search, "absent volume token");
  expect(scope.getByText("Aucune ligne ne correspond à cette recherche. Essayez un autre nom ou numéro d’item.")).toBeVisible();
  await fireEvent.update(search, "V-0001");
  expect(scope.getByText("Aucune ligne ne correspond à cette recherche. Essayez un autre nom ou numéro d’item.")).toBeVisible();
  const soldToggle = scope.getByRole("button", { name: "Basculer l’affichage des items épuisés" });
  await fireEvent.click(soldToggle);
  expect(card.querySelector(".singles-mobile-list .singles-mobile-name")).toHaveTextContent("Édition spéciale — Collection complète de Montréal #1");
  expect(card.querySelector(".singles-mobile-list .singles-mobile-chip--stock")).toHaveTextContent("0/1");
  await fireEvent.click(soldToggle);
  expect(scope.getByText("Aucune ligne ne correspond à cette recherche. Essayez un autre nom ou numéro d’item.")).toBeVisible();
  expect(source.singlesPurchases).toHaveLength(1_000);
  expect(lot.singlesPurchases).toHaveLength(1_000);
  expect(targets.finalItemId).toBe(20_999);
});

test("mobile inventory pagination and search reset preserve the first page", async () => {
  vuetify.theme.change("unionArenaDark");
  const { card } = await mountInventory(390, "fr-CA");
  const scope = within(card);
  const search = scope.getByRole("textbox", { name: "Rechercher par nom ou numéro d’item" }) as HTMLInputElement;
  await fireEvent.update(search, "");
  expect(scope.getAllByRole("listitem")).toHaveLength(30);
  const more = scope.getByRole("button", { name: /Charger 30 de plus/ });
  await fireEvent.click(more);
  expect(scope.getAllByRole("listitem")).toHaveLength(60);
  await fireEvent.click(scope.getByRole("button", { name: /Charger 30 de plus/ }));
  expect(scope.getAllByRole("listitem")).toHaveLength(90);
  await fireEvent.update(search, "Recherche ciblée");
  expect(scope.getAllByRole("listitem")).toHaveLength(1);
  await fireEvent.update(search, "");
  expect(scope.getAllByRole("listitem")).toHaveLength(30);
});

test("mobile inventory toggles sold stock without changing the 1,000-row fixture", async () => {
  vuetify.theme.change("unionArenaDark");
  const { card, source, targets, lot } = await mountInventory(390, "fr-CA");
  const scope = within(card);
  const search = scope.getByRole("textbox", { name: "Rechercher par nom ou numéro d’item" }) as HTMLInputElement;
  await fireEvent.update(search, "");
  expect(card.querySelector(".singles-mobile-toolbar-count")).toHaveTextContent("500 items");
  await fireEvent.click(scope.getByRole("button", { name: "Basculer l’affichage des items épuisés" }));
  expect(scope.getAllByRole("listitem")).toHaveLength(30);
  expect(card.querySelector(".singles-mobile-toolbar-count")).toHaveTextContent("1000 items");
  await fireEvent.click(scope.getByRole("button", { name: "Basculer l’affichage des items épuisés" }));
  expect(card.querySelector(".singles-mobile-toolbar-count")).toHaveTextContent("500 items");
  expect(source.singlesPurchases).toHaveLength(1_000);
  expect(lot.singlesPurchases).toHaveLength(1_000);
  expect(targets.finalItemId).toBe(20_999);
});

test("desktop inventory virtualizes the true first and last windows and opens the matching item editor", async () => {
  vuetify.theme.change("unionArenaLight");
  const { card, source, targets, lot, sales, secondLot } = await mountInventory(1280, "en");
  const scope = within(card);
  const search = scope.getByPlaceholderText("Search by item name or number") as HTMLInputElement;
  const firstWindow = card.querySelectorAll(".singles-desktop-row");
  expect(firstWindow[0]?.textContent).toContain("V-0501");
  expect(firstWindow.length).toBeLessThan(30);
  expect(card.querySelector(".singles-grid-wrap")?.classList.contains("is-virtualized")).toBe(true);
  expect(rowWith(card, 501)).toBeDefined();
  expect(rowWith(card, 1_000)).toBeUndefined();

  const scroller = card.querySelector(".singles-grid-wrap") as HTMLElement;
  expect(51_440).toBe(500 * 104 - 560);
  scroller.scrollTop = 51_440;
  await fireEvent.scroll(scroller, { target: { scrollTop: scroller.scrollTop } });
  await nextTick();
  expect(rowWith(card, 1_000)).toBeDefined();
  expect(rowWith(card, 501)).toBeUndefined();

  source.currentLotId = secondLot.id;
  source.singlesPurchases = secondLot.singlesPurchases!;
  source.sales = [];
  await nextTick();
  expect(scroller.scrollTop).toBe(0);
  source.currentLotId = lot.id;
  source.singlesPurchases = lot.singlesPurchases!;
  source.sales = sales;
  await nextTick();
  expect(scroller.scrollTop).toBe(0);
  expect(rowWith(card, 501)).toBeDefined();
  expect(rowWith(card, 1_000)).toBeUndefined();
  expect(card.querySelector(".singles-desktop-grid tbody")?.firstElementChild).toHaveClass("singles-desktop-row");

  await fireEvent.update(search, "V-1000");
  const finalRow = rowWith(card, 1_000)!;
  expect(finalRow).toBeDefined();
  await fireEvent.click(finalRow);
  await nextTick();
  const editor = document.querySelector(".singles-editor-sheet-dialog");
  expect(editor).not.toBeNull();
  expect(editor).toHaveTextContent("ZZZ — Recherche ciblée, dernière ligne du lot");
  expect(editor).toHaveTextContent("V-1000");
  expect(editor?.querySelector<HTMLInputElement>("input[type='number']")?.value).toBe("2");
  await fireEvent.click(within(document.body).getByRole("button", { name: "Cancel" }));

  source.currentLotId = secondLot.id;
  source.singlesPurchases = secondLot.singlesPurchases!;
  source.sales = [];
  await nextTick();
  expect(card.querySelectorAll(".singles-desktop-row")).toHaveLength(0);
  expect(scope.getByPlaceholderText("Search by item name or number")).toHaveValue("V-1000");
  expect(scope.getByText("No rows match this search yet. Try another name or item number.")).toBeVisible();
  expect(lot.singlesPurchases).toHaveLength(1_000);
});

test("mobile singles settings start collapsed and search stays in the toolbar", async () => {
  const { card } = await mountInventory(390, "en");
  const scope = within(card);
  const search = scope.getByRole("textbox", { name: "Search by item name or number" });
  expect(search.closest(".singles-mobile-sticky-tools")).not.toBeNull();
  expect(search).toHaveAttribute("placeholder", "Search by name or number");
  expect(scope.queryByText("Default purchase currency")).toBeNull();

  const settings = scope.getByRole("button", { name: "Inventory settings" });
  expect(settings).toHaveAttribute("aria-expanded", "false");
  await fireEvent.click(settings);
  expect(settings).toHaveAttribute("aria-expanded", "true");
  expect(scope.getByText("Default purchase currency")).toBeVisible();
});

async function selectLastTwoMobileRows(card: HTMLElement) {
  const scope = within(card);
  const search = scope.getByRole("textbox", { name: "Search by item name or number" });
  await fireEvent.update(search, "V-099");
  await fireEvent.click(scope.getByRole("button", { name: "Select rows" }));
  const choices = scope.getAllByRole("checkbox");
  await fireEvent.click(choices[0]!);
  await fireEvent.click(choices[1]!);
  await fireEvent.click(scope.getByRole("button", { name: "Edit selected" }));
  return screen.findByRole("dialog", { name: "Edit selected" });
}

test("batch quantity respects sold counts and updates only selected rows, with guarded undo", async () => {
  const { card, source } = await mountInventory(390, "en");
  const dialog = within(await selectLastTwoMobileRows(card));
  const quantity = dialog.getByRole("textbox", { name: "Total quantity" });
  const apply = dialog.getByRole("button", { name: "Apply changes" });
  await fireEvent.update(quantity, "0");
  expect(apply).toBeDisabled();
  expect(dialog.getByText(/lower than the number already sold/)).toBeVisible();
  await fireEvent.update(quantity, "5");
  await fireEvent.click(apply);
  const rows = source.singlesPurchases as Array<{ id: number; quantity: number }>;
  const changed = rows.filter((entry) => entry.quantity === 5);
  expect(changed).toHaveLength(2);
  expect(source.onSinglesPurchaseRowsChange).toHaveBeenCalledOnce();

  const undo = within(card).getByRole("button", { name: "Undo" });
  changed[0]!.quantity = 6;
  await nextTick();
  expect(undo).toBeDisabled();
  expect(source.onSinglesPurchaseRowsChange).toHaveBeenCalledOnce();
});

test("mobile batch market price can be undone and a scope change discards the review", async () => {
  const { card, source } = await mountInventory(390, "en");
  const originalPrices = source.singlesPurchases.map((entry: { marketValue: number }) => entry.marketValue);
  let dialog = within(await selectLastTwoMobileRows(card));
  await fireEvent.update(dialog.getByRole("textbox", { name: /Market price/ }), "12.50");
  await fireEvent.click(dialog.getByRole("button", { name: "Apply changes" }));
  expect(source.singlesPurchases.map((entry: { marketValue: number }) => entry.marketValue)).not.toEqual(originalPrices);
  await fireEvent.click(within(card).getByRole("button", { name: "Undo" }));
  expect(source.singlesPurchases.map((entry: { marketValue: number }) => entry.marketValue)).toEqual(originalPrices);
  expect(source.onSinglesPurchaseRowsChange).toHaveBeenCalledTimes(2);

  dialog = within(await selectLastTwoMobileRows(card));
  await fireEvent.update(dialog.getByRole("textbox", { name: /Market price/ }), "15");
  source.activeScopeType = "workspace";
  source.activeWorkspaceId = "another-workspace";
  await nextTick();
  expect(within(card).getByRole("button", { name: "Select rows" })).toHaveAttribute("aria-pressed", "false");
  expect(source.onSinglesPurchaseRowsChange).toHaveBeenCalledTimes(2);
});

test("mobile batch editing blocks Shopify-linked lots and detects rows changed during review", async () => {
  const { card, source, lot } = await mountInventory(390, "en");
  source.shopifyBindingsScope = shopifyBindingsScopeKey(source as never);
  source.shopifyBindingsSummary = {
    shop: "fixture.myshopify.com",
    bindings: [{ lotId: lot.id, mode: "managed", version: "1" }]
  };
  const dialog = within(await selectLastTwoMobileRows(card));
  const apply = dialog.getByRole("button", { name: "Apply changes" });
  await fireEvent.update(dialog.getByRole("textbox", { name: "Total quantity" }), "5");
  expect(apply).toBeDisabled();
  expect(dialog.getByText(/linked to Shopify/)).toBeVisible();

  source.shopifyBindingsSummary = null;
  await nextTick();
  expect(apply).toBeEnabled();
  source.singlesPurchases.find((row: { cardNumber: string }) => row.cardNumber === "V-0990").quantity = 7;
  await nextTick();
  expect(apply).toBeDisabled();
  expect(dialog.getByText(/A selected row changed/)).toBeVisible();
  expect(source.onSinglesPurchaseRowsChange).not.toHaveBeenCalled();
});

test("batch quantity and undo enforce the lot-wide floor for unlinked sales", async () => {
  const { card, source } = await mountInventory(390, "en");
  source.singlesPurchases = source.singlesPurchases.slice(-2).map((row: object) => ({ ...row, quantity: 5 }));
  const unlinkedSale = { id: 9001, type: "pack", quantity: 3, packsCount: 3, price: 3, buyerShipping: 0, date: "2026-12-01" };
  const nonPhysicalWheel = { ...unlinkedSale, id: 9000, type: "wheel", quantity: 80, packsCount: 0 };
  source.sales = [unlinkedSale, nonPhysicalWheel];
  await nextTick();

  const scope = within(card);
  await fireEvent.click(scope.getByRole("button", { name: "Select rows" }));
  await fireEvent.click(scope.getAllByRole("checkbox")[0]!);
  await fireEvent.click(scope.getAllByRole("checkbox")[1]!);
  await fireEvent.click(scope.getByRole("button", { name: "Edit selected" }));

  const dialog = within(await screen.findByRole("dialog", { name: "Edit selected" }));
  const quantity = dialog.getByRole("textbox", { name: "Total quantity" });
  const apply = dialog.getByRole("button", { name: "Apply changes" });
  await fireEvent.update(quantity, "1");
  expect(apply).toBeDisabled();
  expect(dialog.getByText(/lot already sold/)).toBeVisible();

  await fireEvent.update(quantity, "8");
  await fireEvent.click(apply);
  const undo = scope.getByRole("button", { name: "Undo" });
  expect(undo).toBeEnabled();
  source.sales = [unlinkedSale, nonPhysicalWheel, { ...unlinkedSale, id: 9002, quantity: 8, packsCount: 8 }];
  await nextTick();
  expect(undo).toBeDisabled();
  expect(source.onSinglesPurchaseRowsChange).toHaveBeenCalledOnce();
});

test("storage failures keep batch changes and undo available for retry", async () => {
  const { card, source } = await mountInventory(390, "en");
  const original = source.singlesPurchases;
  const dialog = within(await selectLastTwoMobileRows(card));
  await fireEvent.update(dialog.getByRole("textbox", { name: /Market price/ }), "12.50");
  const apply = dialog.getByRole("button", { name: "Apply changes" });
  source.onSinglesPurchaseRowsChange.mockReturnValueOnce(false);
  await fireEvent.click(apply);
  expect(source.singlesPurchases).toBe(original);
  expect(apply).toBeEnabled();
  await fireEvent.click(apply);
  const updated = source.singlesPurchases;
  const undo = within(card).getByRole("button", { name: "Undo" });
  source.onSinglesPurchaseRowsChange.mockReturnValueOnce(false);
  await fireEvent.click(undo);
  expect(source.singlesPurchases).toBe(updated);
  expect(undo).toBeEnabled();
  await fireEvent.click(undo);
  expect(source.singlesPurchases).toEqual(original);
});
