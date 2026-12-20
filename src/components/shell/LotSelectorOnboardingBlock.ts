import AppErrorState from "../ui/AppErrorState.vue";
import FirstInventoryPricing from "./FirstInventoryPricing.vue";
import AppFormLayout from "../ui/AppFormLayout.vue";
import { useShellPorts } from "./shellPorts.ts";
import "./LotSelectorOnboardingBlock.css";
import LotThumbnail from "../ui/LotThumbnail.vue";
import ShopifyLinkIndicator from "../windows/shopify/ShopifyLinkIndicator.vue";

export const LotSelectorOnboardingBlock = {
  name: "LotSelectorOnboardingBlock",
  components: {
    AppErrorState,
    AppFormLayout,
    FirstInventoryPricing,
    ShopifyLinkIndicator,
    LotThumbnail
  },
  setup() {
    return useShellPorts();
  }
};
