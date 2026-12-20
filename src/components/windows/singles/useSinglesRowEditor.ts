import type { SinglesCatalogSource, SinglesPurchaseEntry } from "../../../types/app.ts";
import { resolveDefaultSinglesMarketValueCurrency } from "../../../app-core/shared/singles-market-value-currency.ts";
import {
  compressSinglesImageFile,
  SinglesImageUploadError
} from "./singlesImageUpload.ts";

type SinglesRowEditorContext = {
  currentSinglesCatalogSource?: SinglesCatalogSource;
  currency: "CAD" | "USD";
  singlesPurchases: SinglesPurchaseEntry[];
  editingSinglesRowId: number | null;
  editingSinglesRow: {
    item: string;
    cardNumber: string;
    externalSku?: string;
    image?: string;
    condition: string;
    language: string;
    cost: number;
    currency: "CAD" | "USD";
    quantity: number;
    marketValue: number;
    marketValueCurrency: "CAD" | "USD";
  };
  showSinglesRowEditor: boolean;
  singlesEditorSubmitted: boolean;
  singlesImageUploadBusy: boolean;
  singlesImageUploadError: string;
  singlesImageUploadRequestSeq: number;
  singlesItemSearchText: string;
  singlesItemMenuOpen: boolean;
  singlesEditorPreviewLoading: boolean;
  singlesItemSuggestions: unknown[];
  singlesItemSearchLoading: boolean;
  selectedSinglesCatalogFilter: string;
  suppressNextSinglesItemSearchUpdate: boolean;
  $refs?: Record<string, unknown>;
  t?: (key: string) => string;
  notify(message: string, color?: string): void;
  askConfirmation(
    payload: { title: string; text: string; color?: string },
    action: () => void
  ): void;
  onSinglesPurchaseRowsChange(): void;
  removeSinglesPurchaseRow(rowId: number): void;
  cancelSinglesItemSearch(): void;
  ensureSinglesCatalogFilterOptions(): Promise<void>;
  preloadSinglesEditorPreview(): Promise<void>;
  resetSinglesRowDraft(options?: {
    currency?: "CAD" | "USD";
    marketValueCurrency?: "CAD" | "USD";
    condition?: string;
    language?: string;
  }): void;
  applySinglesImageFile(file: File): Promise<void>;
  setEditingSinglesImageFromDataUrl(dataUrl: unknown): void;
  closeSinglesRowEditor(): void;
  confirmRemoveSinglesPurchaseRow(rowId: number, closeEditor?: boolean): void;
  openSinglesRowEditor(entry?: SinglesPurchaseEntry): void;
  getEditingSinglesQuantity(): number;
  setEditingSinglesQuantity(nextQuantity: unknown): void;
};

function translate(context: SinglesRowEditorContext, key: string, fallback: string): string {
  const value = typeof context.t === "function" ? context.t(key) : "";
  return value && value !== key ? value : fallback;
}

function resolveImageUploadErrorMessage(context: SinglesRowEditorContext, error: unknown): string {
  if (error instanceof SinglesImageUploadError && error.code === "invalid_type") {
    return translate(context, "singlesEditorImageUploadInvalidType", "Choose an image file.");
  }
  if (error instanceof SinglesImageUploadError && error.code === "too_large") {
    return translate(context, "singlesEditorImageUploadTooLarge", "Image is too large after compression. Try a smaller file.");
  }
  return translate(context, "singlesEditorImageUploadFailed", "Could not read this image.");
}

function resolveEditorMarketValueCurrency(
  catalogSource: SinglesCatalogSource | undefined,
  costCurrency: "CAD" | "USD",
  value?: unknown
): "CAD" | "USD" {
  if (value === "USD" || value === "CAD") {
    return value;
  }
  return resolveDefaultSinglesMarketValueCurrency(catalogSource, costCurrency);
}

function createNextSinglesEntryId(entries: SinglesPurchaseEntry[]): number {
  const highestId = entries.reduce((maxId, entry) => {
    const candidateId = Number(entry.id);
    if (!Number.isFinite(candidateId) || candidateId <= 0) return maxId;
    return Math.max(maxId, Math.floor(candidateId));
  }, 0);
  return Math.max(Date.now(), highestId + 1);
}

const editorFields = ["item", "quantity", "cost"] as const;
type EditorField = typeof editorFields[number];

function editorError(context: SinglesRowEditorContext, field: EditorField): string {
  const value = context.editingSinglesRow[field];
  if (field === "item") {
    return String(value ?? "").trim() ? "" : translate(context, "singlesEditorNameRequired", "Item is required.");
  }
  if (String(value ?? "").trim() && Number.isFinite(Number(value)) && Number(value) >= 0) return "";
  return field === "cost"
    ? translate(context, "singlesEditorCostInvalid", "Cost is required.")
    : translate(context, "singlesEditorQuantityInvalid", "Quantity must be 0 or greater.");
}

function validateEditor(context: SinglesRowEditorContext): boolean {
  context.singlesEditorSubmitted = true;
  for (const field of editorFields) {
    const error = editorError(context, field);
    if (!error) continue;
    const input = context.$refs?.[`singlesField_${field}`] as { focus?(): void } | undefined;
    input?.focus?.();
    context.notify(error, "warning");
    return false;
  }
  return true;
}

export const singlesRowEditorMethods = {
  singlesFieldError(this: SinglesRowEditorContext, field: EditorField): string {
    return this.singlesEditorSubmitted ? editorError(this, field) : "";
  },

  triggerSinglesImageUpload(this: SinglesRowEditorContext): void {
    const inputRef = this.$refs?.singlesImageUploadInput;
    const input = Array.isArray(inputRef) ? inputRef[0] : inputRef;
    const click = (input as { click?: () => void } | undefined)?.click;
    if (typeof click === "function") {
      click.call(input);
    }
  },

  handleSinglesImageUpload(this: SinglesRowEditorContext, event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0] ?? null;
    if (input) {
      input.value = "";
    }
    if (!file) return;
    void this.applySinglesImageFile(file);
  },

  async applySinglesImageFile(this: SinglesRowEditorContext, file: File): Promise<void> {
    const requestSeq = Number(this.singlesImageUploadRequestSeq || 0) + 1;
    this.singlesImageUploadRequestSeq = requestSeq;
    this.singlesImageUploadBusy = true;
    this.singlesImageUploadError = "";

    try {
      const dataUrl = await compressSinglesImageFile(file);
      if (this.singlesImageUploadRequestSeq !== requestSeq) return;
      this.setEditingSinglesImageFromDataUrl(dataUrl);
    } catch (error) {
      if (this.singlesImageUploadRequestSeq !== requestSeq) return;
      const message = resolveImageUploadErrorMessage(this, error);
      this.singlesImageUploadError = message;
      this.notify(message, "warning");
    } finally {
      if (this.singlesImageUploadRequestSeq === requestSeq) {
        this.singlesImageUploadBusy = false;
      }
    }
  },

  setEditingSinglesImageFromDataUrl(this: SinglesRowEditorContext, dataUrl: unknown): void {
    const nextImage = String(dataUrl || "").trim();
    if (!nextImage) return;
    this.editingSinglesRow.image = nextImage;
    this.singlesImageUploadError = "";
  },

  clearEditingSinglesImage(this: SinglesRowEditorContext): void {
    this.singlesImageUploadRequestSeq = Number(this.singlesImageUploadRequestSeq || 0) + 1;
    this.editingSinglesRow.image = "";
    this.singlesImageUploadBusy = false;
    this.singlesImageUploadError = "";
  },

  getEditingSinglesQuantity(this: SinglesRowEditorContext): number {
    const quantity = Number(this.editingSinglesRow?.quantity);
    if (!Number.isFinite(quantity) || quantity < 1) return 1;
    return Math.floor(quantity);
  },

  setEditingSinglesQuantity(this: SinglesRowEditorContext, nextQuantity: unknown): void {
    const parsedQuantity = Number(nextQuantity);
    if (!Number.isFinite(parsedQuantity) || parsedQuantity < 1) {
      this.editingSinglesRow.quantity = 1;
      return;
    }
    this.editingSinglesRow.quantity = Math.floor(parsedQuantity);
  },

  increaseEditingSinglesQuantity(this: SinglesRowEditorContext): void {
    this.setEditingSinglesQuantity(this.getEditingSinglesQuantity() + 1);
  },

  decreaseEditingSinglesQuantity(this: SinglesRowEditorContext): void {
    this.setEditingSinglesQuantity(this.getEditingSinglesQuantity() - 1);
  },

  resetSinglesRowDraft(
    this: SinglesRowEditorContext,
    options?: {
      currency?: "CAD" | "USD";
      marketValueCurrency?: "CAD" | "USD";
      condition?: string;
      language?: string;
    }
  ): void {
    this.singlesEditorSubmitted = false;
    const nextCurrency = options?.currency === "USD" || options?.currency === "CAD"
      ? options.currency
      : (this.currency === "USD" ? "USD" : "CAD");
    const nextMarketValueCurrency = resolveEditorMarketValueCurrency(
      this.currentSinglesCatalogSource,
      nextCurrency,
      options?.marketValueCurrency
    );
    this.editingSinglesRow = {
      item: "",
      cardNumber: "",
      externalSku: "",
      image: "",
      condition: String(options?.condition || ""),
      language: String(options?.language || ""),
      cost: 0,
      currency: nextCurrency,
      quantity: 1,
      marketValue: 0,
      marketValueCurrency: nextMarketValueCurrency
    };
    this.suppressNextSinglesItemSearchUpdate = false;
    this.singlesItemSearchText = "";
    this.singlesItemMenuOpen = false;
    this.singlesEditorPreviewLoading = false;
    this.singlesItemSuggestions = [];
    this.singlesItemSearchLoading = false;
    this.selectedSinglesCatalogFilter = "";
    this.singlesImageUploadRequestSeq = Number(this.singlesImageUploadRequestSeq || 0) + 1;
    this.singlesImageUploadBusy = false;
    this.singlesImageUploadError = "";
    this.cancelSinglesItemSearch();
  },

  handleAddSinglesPurchase(this: SinglesRowEditorContext): void {
    this.openSinglesRowEditor();
  },

  openSinglesRowEditor(this: SinglesRowEditorContext, entry?: SinglesPurchaseEntry): void {
    this.singlesEditorSubmitted = false;
    if (entry) {
      this.editingSinglesRowId = entry.id;
      this.editingSinglesRow = {
        item: String(entry.item || ""),
        cardNumber: String(entry.cardNumber || ""),
        externalSku: String(entry.externalSku || ""),
        image: String(entry.image || ""),
        condition: String(entry.condition || ""),
        language: String(entry.language || ""),
        cost: Number(entry.cost) || 0,
        currency: entry.currency === "USD" || entry.currency === "CAD"
          ? entry.currency
          : (this.currency === "USD" ? "USD" : "CAD"),
        quantity: Number(entry.quantity) || 1,
        marketValue: Number(entry.marketValue) || 0,
        marketValueCurrency: resolveEditorMarketValueCurrency(
          this.currentSinglesCatalogSource,
          entry.currency === "USD" || entry.currency === "CAD"
            ? entry.currency
            : (this.currency === "USD" ? "USD" : "CAD"),
          entry.marketValueCurrency
        )
      };
      this.suppressNextSinglesItemSearchUpdate = true;
      this.singlesItemSearchText = "";
    } else {
      this.editingSinglesRowId = null;
      this.resetSinglesRowDraft();
    }
    this.showSinglesRowEditor = true;
    this.singlesItemMenuOpen = false;
    void this.ensureSinglesCatalogFilterOptions();
    void this.preloadSinglesEditorPreview();
  },

  closeSinglesRowEditor(this: SinglesRowEditorContext): void {
    this.showSinglesRowEditor = false;
    this.singlesEditorPreviewLoading = false;
    this.editingSinglesRowId = null;
    this.resetSinglesRowDraft();
  },

  saveSinglesRowEditor(this: SinglesRowEditorContext, mode: "close" | "new" = "close"): void {
    if (!validateEditor(this)) return;
    const nextItem = String(this.editingSinglesRow.item || "").trim();
    const nextCardNumber = String(this.editingSinglesRow.cardNumber || "").trim();
    const nextExternalSku = String(this.editingSinglesRow.externalSku || "").trim();
    const nextImage = String(this.editingSinglesRow.image || "").trim();
    const nextCondition = String(this.editingSinglesRow.condition || "").trim();
    const nextLanguage = String(this.editingSinglesRow.language || "").trim();
    const parsedCost = Number(this.editingSinglesRow.cost);
    const nextCurrency = this.editingSinglesRow.currency === "USD" ? "USD" : "CAD";
    const parsedQuantity = Number(this.editingSinglesRow.quantity);
    const parsedMarketValue = Number(this.editingSinglesRow.marketValue);
    const nextMarketValueCurrency = resolveEditorMarketValueCurrency(
      this.currentSinglesCatalogSource,
      nextCurrency,
      this.editingSinglesRow.marketValueCurrency
    );

    const nextCost = parsedCost;
    const nextQuantity = Math.floor(parsedQuantity);
    const nextMarketValue = Number.isFinite(parsedMarketValue) && parsedMarketValue >= 0 ? parsedMarketValue : 0;
    const isAdding = this.editingSinglesRowId == null;

    if (isAdding) {
      const nextId = createNextSinglesEntryId(this.singlesPurchases);
      this.singlesPurchases = [
        ...this.singlesPurchases,
        {
          id: nextId,
          item: nextItem,
          cardNumber: nextCardNumber,
          externalSku: nextExternalSku,
          image: nextImage,
          condition: nextCondition,
          language: nextLanguage,
          cost: nextCost,
          currency: nextCurrency,
          quantity: nextQuantity,
          marketValue: nextMarketValue,
          marketValueCurrency: nextMarketValueCurrency
        }
      ];
    } else {
      this.singlesPurchases = this.singlesPurchases.map((entry) => (
        entry.id === this.editingSinglesRowId
          ? {
            ...entry,
            item: nextItem,
            cardNumber: nextCardNumber,
            externalSku: nextExternalSku,
            image: nextImage,
            condition: nextCondition,
            language: nextLanguage,
            cost: nextCost,
            currency: nextCurrency,
            quantity: nextQuantity,
            marketValue: nextMarketValue,
            marketValueCurrency: nextMarketValueCurrency
          }
          : entry
      ));
    }

    this.onSinglesPurchaseRowsChange();
    if (isAdding && mode === "new") {
      this.editingSinglesRowId = null;
      this.resetSinglesRowDraft({
        currency: nextCurrency,
        marketValueCurrency: nextMarketValueCurrency,
        condition: nextCondition,
        language: nextLanguage
      });
      this.showSinglesRowEditor = true;
      return;
    }
    this.closeSinglesRowEditor();
  },

  removeSinglesRowFromEditor(this: SinglesRowEditorContext): void {
    if (this.editingSinglesRowId == null) {
      this.closeSinglesRowEditor();
      return;
    }
    this.confirmRemoveSinglesPurchaseRow(this.editingSinglesRowId, true);
  },

  confirmRemoveSinglesPurchaseRow(this: SinglesRowEditorContext, rowId: number, closeEditor = false): void {
    this.askConfirmation(
      {
        title: translate(this, "singlesEditorDeleteRowTitle", "Delete Row?"),
        text: translate(this, "singlesEditorDeleteRowBody", "Remove this singles purchase row?"),
        color: "error"
      },
      () => {
        this.removeSinglesPurchaseRow(rowId);
        if (closeEditor) {
          this.closeSinglesRowEditor();
        }
      }
    );
  }
};
