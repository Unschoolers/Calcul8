import { nextTick, reactive, ref, toRefs, useId } from "vue";
import { useDisplay } from "vuetify";
import AppDialogShell from "../../ui/AppDialogShell.vue";
import AppActionButton from "../../ui/AppActionButton.vue";
import AppEmptyState from "../../ui/AppEmptyState.vue";
import AppFormLayout from "../../ui/AppFormLayout.vue";
import AppMetricValue from "../../ui/AppMetricValue.vue";
import AppSectionCard from "../../ui/AppSectionCard.vue";
import AppToolbarCard from "../../ui/AppToolbarCard.vue";
import { useSinglesConfigPorts, useSinglesPurchasingPorts } from "./singlesConfigPorts.ts";
import { useSinglesMobileSelection } from "./useSinglesMobileSelection.ts";

export const SinglesPurchasingCard = {
  name: "SinglesPurchasingCard",
  components: {
    AppActionButton,
    AppDialogShell,
    AppEmptyState,
    AppFormLayout,
    AppMetricValue,
    AppSectionCard,
    AppToolbarCard
  },
  setup() {
    const purchasing = useSinglesPurchasingPorts();
    const showInventorySettings = ref(false);
    const inventoryControlId = useId();

    async function toggleInventorySettings() {
      showInventorySettings.value = !showInventorySettings.value;
      if (showInventorySettings.value) {
        await nextTick();
        document.getElementById(`${inventoryControlId}-settings`)?.focus();
      }
    }

    return {
      ...useSinglesMobileSelection(useSinglesConfigPorts(), purchasing),
      isMobileInventory: useDisplay().smAndDown,
      showInventorySettings, inventoryControlId, toggleInventorySettings,
      ...toRefs(reactive(purchasing))
    };
  }
};
