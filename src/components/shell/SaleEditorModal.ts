import { computed, ref, watch } from "vue";
import {
  resolveVuetifySlotNumber,
  resolveVuetifySlotString
} from "../../app-core/shared/vuetify-slot-items.ts";
import type { Sale, SaleEditorValidation, SinglesSaleCardOption } from "../../types/app.ts";
import AppErrorState from "../ui/AppErrorState.vue";
import AppDialogShell from "../ui/AppDialogShell.vue";
import AppFormLayout from "../ui/AppFormLayout.vue";
import { useCommerceDialogPorts, type CommerceDialogPorts } from "../modals/commerceDialogPorts.ts";
import "./SaleEditorModal.css";

function formatSaleReviewFields(ports: CommerceDialogPorts, sale: Sale) {
  const { t, formatCurrency } = ports;
  const formatMoney = (value: number) => `$${formatCurrency(value)}`;
  const fields = [
    { label: t("saleEditorDateLabel"), value: sale.date },
    { label: t("salesCustomerLabel"), value: sale.customer ?? "" },
    { label: t("saleEditorNotesLabel"), value: sale.memo ?? "" },
    { label: t("saleEditorBuyerShippingLabel"), value: formatMoney(sale.buyerShipping ?? 0) }
  ];

  if (ports.currentLotType === "singles") {
    const lines = sale.singlesItems?.length ? sale.singlesItems : [sale];
    const value = lines.map((line) => {
      const card = ports.singlesSaleCardOptions.find(option => option.value === line.singlesPurchaseEntryId);
      const name = card?.title || (line.singlesPurchaseEntryId
        ? t("saleEditorConflictLinkedItem", { id: line.singlesPurchaseEntryId })
        : t("saleEditorConflictUnlinkedItem"));
      return `${name} · ×${line.quantity} · ${formatMoney(line.price)}`;
    }).join("\n");
    fields.push({ label: t("saleEditorItemsSoldSectionLabel"), value });
  } else {
    const typeLabel = {
      pack: "saleEditorTypeItemLabel",
      box: "saleEditorTypeBoxLabel",
      rtyh: "saleEditorTypeRandomHitLabel",
      wheel: "salesSaleTypeWheelLabel"
    }[sale.type];
    const priceLabel = sale.type === "rtyh" ? "saleEditorRtyhSpotPriceLabel"
      : sale.priceIsTotal || sale.type === "wheel" ? "saleEditorTotalLabel" : "saleEditorPricePerItemLabel";
    fields.push(
      { label: t("saleEditorTypeLabel"), value: t(typeLabel) },
      { label: t(sale.type === "rtyh" ? "saleEditorRtyhItemsWonLabel" : "saleEditorQuantityLabel"), value: String(sale.type === "rtyh" ? sale.packsCount : sale.quantity) },
      { label: t(priceLabel), value: formatMoney(sale.price) }
    );
  }
  return fields;
}

export const SaleEditorModal = {
  name: "SaleEditorModal",
  components: {
    AppDialogShell,
    AppErrorState,
    AppFormLayout
  },
  methods: {
    resolveVuetifySlotNumber,
    resolveVuetifySlotString,
    findSinglesSaleCardOption(this: { singlesSaleCardOptions: SinglesSaleCardOption[] }, entryId: number | null | undefined): SinglesSaleCardOption | undefined {
      return this.singlesSaleCardOptions.find(option => option.value === entryId);
    },
    hideSaleLineImage(event: Event): void {
      const image = event.currentTarget;
      if (!(image instanceof HTMLImageElement)) return;
      const column = image.closest<HTMLElement>(".sale-editor-line-thumb-col");
      if (column) column.style.display = "none";
    },
    hideSaleItemImage(event: Event): void {
      if (event.currentTarget instanceof HTMLImageElement) event.currentTarget.hidden = true;
    }
  },
  setup() {
    const ports = useCommerceDialogPorts();
    const editorContent = ref<HTMLElement>();
    const conflictSummary = ref<HTMLElement>();
    const validationSummary = ref<HTMLElement>();
    const saleConflictChanges = computed(() => {
      const latest = ports.saleEditorConflict?.latest;
      if (!latest || !ports.editingSale) return [];
      const previousFields = formatSaleReviewFields(ports, ports.editingSale);
      return formatSaleReviewFields(ports, latest).filter((field, index) => field.value !== previousFields[index]?.value
        || field.label !== previousFields[index]?.label);
    });
    const conflictBody = computed(() => {
      const conflict = ports.saleEditorConflict;
      if (!conflict) return "";
      if (conflict.state === "review") return ports.t(ports.editingSale ? "saleEditorConflictReviewEdit" : "saleEditorConflictReviewNew");
      return ports.t({
        unavailable: "saleEditorConflictUnavailable",
        deleted: "saleEditorConflictDeleted",
        existing: "saleEditorConflictExisting"
      }[conflict.state]);
    });

    function saleFieldError(field: SaleEditorValidation["field"], lineIndex?: number): string | undefined {
      const validation = ports.saleEditorValidation;
      if (validation?.field === field && validation?.lineIndex === lineIndex) return validation?.message;
    }

    watch(() => ports.saleEditorConflict, (conflict) => {
      if (conflict) conflictSummary.value?.focus();
    }, { flush: "post" });
    watch(() => ports.saleEditorValidation, (validation) => {
      if (!validation) return;
      const key = validation.lineIndex == null ? validation.field : `${validation.field}-${validation.lineIndex}`;
      const field = key ? editorContent.value?.querySelector<HTMLElement>(`[data-sale-field="${key}"] input`) : null;
      (field ?? validationSummary.value)?.focus();
    }, { flush: "post" });
    watch(() => ports.newSale, () => {
      if (ports.saleEditorValidation?.field) ports.saleEditorValidation = null;
    }, { deep: true });

    const editorBindings = { editorContent, conflictSummary, validationSummary, saleConflictChanges, conflictBody, saleFieldError };
    return Object.defineProperties(editorBindings, Object.getOwnPropertyDescriptors(ports)) as
      typeof editorBindings & CommerceDialogPorts;
  }
};
