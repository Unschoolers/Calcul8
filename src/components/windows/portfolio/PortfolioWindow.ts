import "./PortfolioWindow.css";
import "./PortfolioSunset.css";
import "./PortfolioChartSunset.css";
import "./PortfolioDetailsSunset.css";
import AppActionButton from "../../ui/AppActionButton.vue";
import AppDialogShell from "../../ui/AppDialogShell.vue";
import AppEmptyState from "../../ui/AppEmptyState.vue";
import AppFormLayout from "../../ui/AppFormLayout.vue";
import AppMetricValue from "../../ui/AppMetricValue.vue";
import AppSectionCard from "../../ui/AppSectionCard.vue";
import AppToolbarCard from "../../ui/AppToolbarCard.vue";
import BuyerIdentityLabel from "../../customers/BuyerIdentityLabel.vue";
import BuyerQuickViewHost from "../../customers/BuyerQuickViewHost.vue";
import PortfolioPerformanceSheet from "./PortfolioPerformanceSheet.vue";
import ShopifyLinkIndicator from "../shopify/ShopifyLinkIndicator.vue";
import { portfolioWindowDefinition } from "./PortfolioWindow.definition.ts";

export const PortfolioWindow = {
  ...portfolioWindowDefinition,
  components: {
    AppActionButton,
    AppDialogShell,
    AppEmptyState,
    AppFormLayout,
    AppMetricValue,
    AppSectionCard,
    AppToolbarCard,
    BuyerIdentityLabel,
    BuyerQuickViewHost,
    PortfolioPerformanceSheet,
    ShopifyLinkIndicator
  }
};
