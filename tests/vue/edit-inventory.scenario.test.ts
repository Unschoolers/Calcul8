import { fireEvent, screen } from "@testing-library/vue";
import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import { defineComponent, nextTick, reactive } from "vue";
import { createInitialState } from "../../src/app-core/state.ts";
import { translateAppMessage } from "../../src/app-core/i18n/index.ts";
import AppDialogShell from "../../src/components/ui/AppDialogShell.vue";
import AppFormLayout from "../../src/components/ui/AppFormLayout.vue";
import LotImageEditor from "../../src/components/ui/LotImageEditor.vue";
import ShopifyLotIntegration from "../../src/components/windows/shopify/ShopifyLotIntegration.vue";
import { renderWithApp } from "./render.ts";
import { vuetify } from "../../src/vuetify.ts";

const source = readFileSync("src/App.html", "utf8");
const template = source.slice(source.indexOf('<app-dialog-shell :model-value="showRenameLotModal'), source.indexOf('<!-- Verify Play Purchase Modal -->'));
const newLotTemplate = source.slice(source.indexOf('<!-- New Lot Modal -->'), source.indexOf('<!-- Edit Lot Modal -->'));

afterEach(() => { vuetify.theme.change("unionArenaDark"); });

test.each(["unionArenaDark", "unionArenaLight"])("%s: linked inventory hides the local reference and keeps actions in the fixed dialog footer", async theme => {
  vuetify.theme.change(theme);
  const save = vi.fn();
  const ctx = reactive({
    ...createInitialState(),
    currentLotId: 7, currentLotType: "bulk", currentLotCatalogSource: "none", isCurrentWorkspaceOwner: true,
    lots: [{ id: 7, name: "Kaiju #8", externalSku: "KEPT-REFERENCE" }],
    getSavedCurrentLot: () => ({ id: 7, name: "Kaiju #8", externalSku: "KEPT-REFERENCE" }),
    showRenameLotModal: true, renameLotName: "Kaiju #8", renameLotExternalSku: "KEPT-REFERENCE", renameLotWhatnotVertical: "tcg",
    shopifyEditListingStatus: "loaded",
    shopifyEditListing: { mode: "managed", productTitle: "Kaiju #8 — sealed box", productId: "gid://shopify/Product/7", price: "131.00", currency: "CAD" } as object | null,
    t: (key: string) => translateAppMessage("en", key), renameCurrentLot: save,
    closeRenameLotModal: vi.fn(), deleteCurrentLot: vi.fn(), setCurrentLotCatalogSource: vi.fn(),
    loadShopifyDraftPreview: vi.fn(), createShopifyDraft: vi.fn(), refreshShopifyEditListing: vi.fn(), loadShopifyLinkedStock: vi.fn(),
    applyShopifyBinding: vi.fn(), saveShopifyProductDetails: vi.fn(), onShopifyEditQueryChange: vi.fn(), searchShopifyEditProducts: vi.fn()
  });
  renderWithApp(defineComponent({ components: { AppDialogShell, AppFormLayout, ShopifyLotIntegration, LotImageEditor }, setup: () => ctx, template }));
  expect(screen.queryByRole("textbox", { name: "Inventory reference (optional)" })).toBeNull();
  expect(ctx.renameLotExternalSku).toBe("KEPT-REFERENCE");
  const manage = screen.getByRole("button", { name: "Manage Shopify product" });
  expect(manage.closest(`.v-theme--${theme}`)).toBeTruthy();
  expect(manage).toHaveTextContent(/^Manage$/);
  expect(screen.getByText("131.00 CAD")).toBeTruthy();
  expect(manage.closest("section")?.querySelector("svg path")).toBeTruthy();
  const saveButton = screen.getByRole("button", { name: "Save" });
  expect(saveButton.closest(".app-sticky-action-footer")).toBeTruthy();
  await fireEvent.click(saveButton);
  expect(save).toHaveBeenCalledOnce();

  ctx.shopifyEditListing = null;
  await nextTick();
  expect(screen.getByRole("textbox", { name: "Inventory reference (optional)" })).toHaveValue("KEPT-REFERENCE");
  for (const status of ["idle", "error"]) {
    ctx.shopifyEditListingStatus = status;
    await nextTick();
    expect(screen.getByRole("textbox", { name: "Inventory reference (optional)" })).toHaveValue("KEPT-REFERENCE");
  }
});

test("new lot receipt date is editable in the create dialog", async () => {
  const ctx = reactive({
    ...createInitialState(), showNewLotModal: true, newLotExpectedReceiptDate: "", lotNameDraft: "Preorder",
    newLotImage: "", newLotImageBusy: false, newLotType: "bulk", newLotWhatnotVertical: "tcg",
    newLotCatalogSource: "none", t: (key: string) => translateAppMessage("en", key), createNewLot: vi.fn()
  });
  renderWithApp(defineComponent({ components: { AppDialogShell, AppFormLayout, LotImageEditor }, setup: () => ctx, template: newLotTemplate }));

  const receiptDate = document.querySelector<HTMLInputElement>('input[type="date"]');
  expect(receiptDate).toBeTruthy();
  if (!receiptDate) throw new Error("Receipt date input did not render");
  await fireEvent.update(receiptDate, "2027-01-15");
  expect(ctx.newLotExpectedReceiptDate).toBe("2027-01-15");
  expect(screen.getByText("Blank means received. Set a date for a preorder; past dates remain awaiting receipt.")).toBeTruthy();
});

test("guided inventory uses a compact mobile dialog while ordinary inventory stays fullscreen", async () => {
  const originalWidth = vuetify.display.width.value;
  vuetify.display.width.value = 390;
  try {
    const ctx = reactive({
      ...createInitialState(), showNewLotModal: true, lotNameDraft: "", newLotPriceEstimate: null,
      t: (key: string) => translateAppMessage("en", key), createNewLot: vi.fn(), stopGuidedOnboarding: vi.fn()
    });
    ctx.firstInventoryPurchaseDraft = { lotType: "bulk", totalCost: 96.5, quantity: 12, currency: "CAD" };
    renderWithApp(defineComponent({ components: { AppDialogShell, AppFormLayout, LotImageEditor }, setup: () => ctx, template: newLotTemplate }));

    const dialog = screen.getByRole("dialog", { name: "New inventory" });
    expect(dialog.querySelector(".app-dialog-overlay")).toHaveClass("app-dialog-overlay--compact");
    expect(dialog).not.toHaveClass("v-dialog--fullscreen");
    expect(screen.getByRole("textbox", { name: "Inventory name" })).toBeVisible();
    expect(dialog.querySelector(".v-input__details")).toBeNull();

    ctx.firstInventoryPurchaseDraft = null;
    await nextTick();
    expect(dialog.querySelector(".app-dialog-overlay")).toHaveClass("app-dialog-overlay--standard");
    expect(dialog).toHaveClass("v-dialog--fullscreen");
  } finally {
    vuetify.display.width.value = originalWidth;
  }
});

test("edit dialog can mark an awaiting lot as received", async () => {
  const lot = { id: 8, name: "Preorder lot", expectedReceiptDate: "2027-01-15" };
  const ctx = reactive({
    ...createInitialState(),
    currentLotId: 8, currentLotType: "bulk", currentLotCatalogSource: "none", isCurrentWorkspaceOwner: true,
    lots: [lot], getSavedCurrentLot: () => lot,
    showRenameLotModal: true, renameLotName: "Preorder lot", renameLotExpectedReceiptDate: "2027-01-15",
    renameLotExternalSku: "", renameLotWhatnotVertical: "tcg", shopifyEditListingStatus: "idle",
    t: (key: string) => translateAppMessage("en", key), renameCurrentLot: vi.fn(), closeRenameLotModal: vi.fn(),
    deleteCurrentLot: vi.fn(), loadShopifyDraftPreview: vi.fn(), createShopifyDraft: vi.fn(), refreshShopifyEditListing: vi.fn(),
    loadShopifyLinkedStock: vi.fn(), applyShopifyBinding: vi.fn(), saveShopifyProductDetails: vi.fn(),
    onShopifyEditQueryChange: vi.fn(), searchShopifyEditProducts: vi.fn()
  });
  renderWithApp(defineComponent({ components: { AppDialogShell, AppFormLayout, LotImageEditor, ShopifyLotIntegration }, setup: () => ctx, template }));

  expect(document.querySelector('input[type="date"]')).toHaveValue("2027-01-15");
  await fireEvent.click(screen.getByRole("button", { name: "Mark received" }));
  expect(ctx.renameLotExpectedReceiptDate).toBe("");
  expect(document.querySelector('input[type="date"]')).toHaveValue("");
});
