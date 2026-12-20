import { fireEvent, screen, within } from "@testing-library/vue";
import { reactive } from "vue";
import { expect, test, vi } from "vitest";
import WhatnotReviewDialog from "../../src/components/windows/whatnot/WhatnotReviewDialog.vue";
import { whatnotDialogPortsKey } from "../../src/components/windows/whatnot/whatnotDialogPorts.ts";
import type { WhatnotImportReviewRow } from "../../src/types/app.ts";
import { renderWithApp } from "./render.ts";

function row(rowId: string, title: string, overrides: Partial<WhatnotImportReviewRow> = {}): WhatnotImportReviewRow {
  return {
    rowId, title, externalSaleId: rowId, externalOrderId: rowId, externalOrderItemId: rowId,
    externalAccountId: "seller", quantity: 1, price: 10, buyerShipping: 0, date: "2026-04-10",
    orderStatus: "COMPLETED", action: "create", matchSource: "remembered", requiresManualReview: false,
    selectedLotId: 1, selectedSaleType: "pack", selectedPacksCount: null, skipImport: false, ...overrides
  };
}

test("opens one exception, keeps an edit open until accepted, and can revisit decisions before import", async () => {
  const confirm = vi.fn();
  const state = reactive({
    showWhatnotReviewDialog: true,
    closeWhatnotReviewDialog: vi.fn(),
    discardWhatnotReviewBatch: vi.fn(),
    isConfirmingWhatnotImport: false,
    whatnotConfirmationRetryPayload: null,
    preferredLanguage: "en",
    activeScopeType: "personal",
    lotItems: [{ value: 1, title: "Test lot" }],
    whatnotReviewRows: [
      row("ready", "Remembered match"),
      row("missing", "A missing lot", { requiresManualReview: true, selectedLotId: null }),
      row("check", "B suggested match", { requiresManualReview: true }),
      row("duplicate", "Existing duplicate", { action: "skip", existingSaleId: "9", skipImport: true })
    ],
    confirmWhatnotImportBatch: confirm,
    loadSalesForLotId: () => [],
    formatCurrency: (amount: number) => amount.toFixed(2),
    formatDate: (date: string) => date,
    t: (key: string, params?: { count?: number }) => params?.count === undefined ? key : `${key} ${params.count}`
  });
  renderWithApp(WhatnotReviewDialog, { global: { provide: { [whatnotDialogPortsKey as symbol]: state } } });

  const dialog = await screen.findByRole("dialog");
  const review = within(dialog);
  const attention = await review.findByRole("button", { name: "whatnotReviewNeedsReviewCount 2" });
  expect(attention).toHaveAttribute("aria-pressed", "true");
  expect(review.getByRole("button", { name: "whatnotReviewConfirmReadyCount 1" })).toBeVisible();
  expect(review.getByRole("button", { name: "whatnotReviewSkippedQueueCount 1" })).toBeVisible();
  const save = () => review.getByRole("button", { name: "whatnotReviewResolveDecision" });
  const importSales = () => review.getByRole("button", { name: "whatnotReviewImportReviewedSalesAction" });
  expect(save()).toBeDisabled();
  expect(importSales()).toBeDisabled();
  expect(review.getAllByLabelText("whatnotReviewLotLabel")).toHaveLength(1);
  expect(review.queryByText("Remembered match")).not.toBeInTheDocument();

  state.whatnotReviewRows[1]!.selectedLotId = 1;
  expect(await review.findByRole("heading", { name: "A missing lot" })).toBeVisible();
  expect(save()).toBeEnabled();
  await fireEvent.click(save());
  expect(await review.findByRole("heading", { name: "B suggested match" })).toBeVisible();
  await fireEvent.click(save());
  expect(await review.findByText("whatnotReviewQueueResolved")).toBeVisible();
  expect(confirm).not.toHaveBeenCalled();

  await fireEvent.click(review.getByRole("button", { name: "whatnotReviewConfirmReadyCount 3" }));
  await fireEvent.click(review.getByRole("button", { name: /Remembered match/ }));
  expect(await review.findByRole("heading", { name: "Remembered match" })).toBeVisible();
  await fireEvent.click(save());
  await fireEvent.click(review.getByRole("button", { name: "whatnotReviewSkippedQueueCount 1" }));
  expect(review.getByRole("button", { name: /Existing duplicate/ })).toBeVisible();

  await fireEvent.click(importSales());
  expect(confirm).toHaveBeenCalledTimes(1);
});

test("keeps an RTYH exception open while entering a quantity and retries frozen decisions explicitly", async () => {
  const confirm = vi.fn();
  const state = reactive({
    showWhatnotReviewDialog: true,
    closeWhatnotReviewDialog: vi.fn(),
    discardWhatnotReviewBatch: vi.fn(),
    isConfirmingWhatnotImport: false,
    whatnotConfirmationRetryPayload: null as string | null,
    preferredLanguage: "en",
    activeScopeType: "personal",
    lotItems: [{ value: 1, title: "Test lot" }],
    whatnotReviewRows: [row("rtyh", "Random singles sale", { selectedSaleType: "rtyh" })],
    confirmWhatnotImportBatch: confirm,
    loadSalesForLotId: () => [],
    formatCurrency: (amount: number) => amount.toFixed(2),
    formatDate: (date: string) => date,
    t: (key: string) => key
  });
  renderWithApp(WhatnotReviewDialog, { global: { provide: { [whatnotDialogPortsKey as symbol]: state } } });

  const review = within(await screen.findByRole("dialog"));
  const quantity = await review.findByRole("spinbutton", { name: "whatnotReviewSinglesItemsSoldLabel" });
  const done = review.getByRole("button", { name: "whatnotReviewResolveDecision" });
  expect(done).toBeDisabled();
  await fireEvent.update(quantity, "1");
  expect(done).toBeEnabled();
  await fireEvent.update(quantity, "");
  expect(done).toBeDisabled();
  await fireEvent.update(quantity, "12");
  expect(quantity).toBeVisible();
  expect(state.whatnotReviewRows[0]!.selectedPacksCount).toBe(12);

  state.whatnotConfirmationRetryPayload = "[]";
  expect(await review.findByText("whatnotReviewRetryLockedNotice")).toBeVisible();
  expect(review.queryByRole("spinbutton")).not.toBeInTheDocument();
  await fireEvent.click(review.getByRole("button", { name: "whatnotReviewImportReviewedSalesAction" }));
  expect(confirm).toHaveBeenCalledTimes(1);
});
