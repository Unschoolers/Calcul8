import { useLiveWindowPorts, type LiveWindowPorts } from "./liveWindowPorts.ts";
import { calculateBulkSaleAvailability } from "../../../domain/box-inventory.ts";
import type { ContextActionDockAction } from "../../shell/ContextActionDock.ts";

type LiveBulkSaleType = "pack" | "box" | "rtyh";
type LiveBulkSalePorts = Pick<LiveWindowPorts,
  "currentLotType" | "hasLotSelected" | "canUsePaidActions" | "openAddSaleModal"
> & { liveBulkAvailability: ReturnType<typeof calculateBulkSaleAvailability> };

type LiveWindowContext = {
  currentLotType: string;
  hasProAccess: boolean;
  hasLotSelected: boolean;
  effectiveLiveSinglesIds: unknown[];
  t: (key: string) => string;
  $refs?: Record<string, unknown>;
  applyLivePricesToDefaults: () => void;
  accessProFeature: (feature: string) => unknown;
  resetLivePrices: () => void;
  confirmClearLiveSingles: () => void;
  getLiveSinglesPanelVm: () => Record<string, unknown> | null;
  askConfirmation: (options: { title: string; text: string; color: string }, callback: () => void) => void;
  clearLiveSinglesSelection: () => void;
};

export const liveWindowDefinition = {
  name: "LiveWindow",
  computed: {
    liveBulkAvailability(this: Pick<LiveWindowPorts, "boxesPurchased" | "packsPerBox" | "sales">) {
      return calculateBulkSaleAvailability(this, this.sales);
    },
    liveContextPrimaryAction(this: LiveWindowContext): ContextActionDockAction {
      if (this.currentLotType === "singles") {
        return {
          id: "calculator",
          icon: "mdi-calculator",
          color: "secondary",
          label: this.t(this.hasProAccess ? "shellPriceCalculatorAction" : "shellUpgradePriceCalculatorAction"),
          disabled: !this.hasLotSelected
        };
      }
      return {
        id: "save",
        icon: "mdi-content-save-outline",
        color: "primary",
        label: this.t("shellApplyLivePricesAction"),
        disabled: !this.hasLotSelected
      };
    },
    liveContextSecondaryActions(this: LiveWindowContext): ContextActionDockAction[] {
      const actions: ContextActionDockAction[] = [];
      if (this.currentLotType !== "singles") {
        actions.push({
          id: "calculator",
          icon: "mdi-calculator",
          color: "secondary",
          label: this.t(this.hasProAccess ? "shellPriceCalculatorAction" : "shellUpgradePriceCalculatorAction"),
          disabled: !this.hasLotSelected
        });
      }
      actions.push({
        id: "reset",
        icon: "mdi-restore",
        color: "surface",
        label: this.t(this.currentLotType === "singles" ? "shellResetLiveSinglesPricesAction" : "shellResetLivePricesAction"),
        disabled: !this.hasLotSelected
      });
      if (this.currentLotType === "singles") {
        actions.push({
          id: "clear",
          icon: "mdi-broom",
          color: "error",
          label: this.t("shellClearLiveSinglesAction"),
          disabled: !this.hasLotSelected || this.effectiveLiveSinglesIds.length === 0
        });
      }
      return actions;
    }
  },
  methods: {
    sellableLiveStock(this: LiveBulkSalePorts, type: LiveBulkSaleType): number {
      return type === "box" ? this.liveBulkAvailability.boxes : this.liveBulkAvailability.packs;
    },
    openLiveSale(this: LiveBulkSalePorts, type: LiveBulkSaleType, price: number): void {
      if (this.currentLotType !== "bulk" || !this.hasLotSelected || !this.canUsePaidActions) return;
      if (liveWindowDefinition.methods.sellableLiveStock.call(this, type) < 1) return;
      if (!Number.isFinite(price) || price < 0) return;
      this.openAddSaleModal(type, { liveUnitPrice: price });
    },
    activateLiveContextAction(this: LiveWindowContext, actionId: string): void {
      if (actionId === "save") this.applyLivePricesToDefaults();
      else if (actionId === "calculator") void this.accessProFeature("autoCalculate");
      else if (actionId === "reset") this.resetLivePrices();
      else if (actionId === "clear") this.confirmClearLiveSingles();
    },
    getLiveSinglesPanelVm(this: LiveWindowContext): Record<string, unknown> | null {
      const refs = this?.$refs as Record<string, unknown> | undefined;
      const panel = refs?.liveSinglesPanel;
      if (!panel || typeof panel !== "object") return null;
      return panel as Record<string, unknown>;
    },
    applySinglesAutoPricing(this: LiveWindowContext): void {
      const panel = this.getLiveSinglesPanelVm();
      const fn = panel?.panelApplySuggestedLiveSinglesPricing;
      if (typeof fn === "function") {
        (fn as () => void).call(panel);
      }
    },
    resetSinglesPricing(this: LiveWindowContext): void {
      const panel = this.getLiveSinglesPanelVm();
      const fn = panel?.panelResetLiveSinglesPricing;
      if (typeof fn === "function") {
        (fn as () => void).call(panel);
      }
    },
    confirmClearLiveSingles(this: LiveWindowContext): void {
      this.askConfirmation(
        {
          title: this.t("shellClearLiveSinglesConfirmTitle"),
          text: this.t("shellClearLiveSinglesConfirmBody"),
          color: "error"
        },
        () => this.clearLiveSinglesSelection()
      );
    },
    profitForLive(units: number, pricePerUnit: number): number {
      const fn = (this as Record<string, unknown>).calculateProfit;
      if (typeof fn === "function") {
        return (fn as (u: number, p: number) => number)(units, pricePerUnit);
      }
      return 0;
    },
    getLiveForecastScenario(this: Record<string, unknown>, id: "item" | "box" | "rtyh"): Record<string, unknown> | null {
      const scenarios = Array.isArray(this.liveForecastScenarios) ? this.liveForecastScenarios : [];
      const found = scenarios.find((scenario) => {
        const scenarioId = (scenario as { id?: unknown })?.id;
        return scenarioId === id;
      });
      return (found as Record<string, unknown> | undefined) ?? null;
    },
    liveScenarioProfit(this: Record<string, unknown>, id: "item" | "box" | "rtyh"): number | null {
      const getScenario = this.getLiveForecastScenario as
        | ((scenarioId: "item" | "box" | "rtyh") => Record<string, unknown> | null)
        | undefined;
      if (typeof getScenario !== "function") return null;
      const scenario = getScenario.call(this, id);
      if (!scenario) return null;
      const value = Number(scenario.forecastProfit);
      return Number.isFinite(value) ? value : null;
    },
    liveScenarioPercent(this: Record<string, unknown>, id: "item" | "box" | "rtyh"): number | null {
      const getScenario = this.getLiveForecastScenario as
        | ((scenarioId: "item" | "box" | "rtyh") => Record<string, unknown> | null)
        | undefined;
      if (typeof getScenario !== "function") return null;
      const scenario = getScenario.call(this, id);
      if (!scenario) return null;
      const value = Number(scenario.forecastMarginPercent);
      return Number.isFinite(value) ? value : null;
    },
    liveScenarioProfitAtPrice(this: Record<string, unknown>, id: "item" | "box" | "rtyh", unitPrice: number): number | null {
      const remainingUnits = liveWindowDefinition.methods.getRemainingUnitsForMode.call(this as never, id);
      if (remainingUnits <= 0) return null;

      const netFromGross = this.netFromGross as
        | ((grossRevenue: number, buyerShippingPerOrder?: number, orderCount?: number) => number)
        | undefined;
      if (typeof netFromGross !== "function") return null;

      const normalizedUnitPrice = Number(unitPrice);
      if (!Number.isFinite(normalizedUnitPrice)) return null;

      const totalRevenue = Math.max(0, Number(this.totalRevenue) || 0);
      const totalCost = Math.max(0, Number(this.totalCaseCost) || 0);
      const shippingPerOrder = Math.max(0, Number(this.sellingShippingPerOrder) || 0);
      const grossRemaining = remainingUnits * normalizedUnitPrice;
      const netRemaining = netFromGross(grossRemaining, shippingPerOrder, remainingUnits);
      const forecastRevenue = totalRevenue + netRemaining;
      return forecastRevenue - totalCost;
    },
    liveScenarioPercentAtPrice(this: Record<string, unknown>, id: "item" | "box" | "rtyh", unitPrice: number): number | null {
      const profit = liveWindowDefinition.methods.liveScenarioProfitAtPrice.call(this as never, id, unitPrice);
      if (profit == null) return null;
      const totalCost = Math.max(0, Number(this.totalCaseCost) || 0);
      if (totalCost <= 0) return null;
      return (profit / totalCost) * 100;
    },
    estimateItemProfitAtPrice(this: Record<string, unknown>, price: number): number | null {
      return liveWindowDefinition.methods.liveScenarioProfitAtPrice.call(this as never, "item", price);
    },
    estimateItemPercentAtPrice(this: Record<string, unknown>, price: number): number | null {
      return liveWindowDefinition.methods.liveScenarioPercentAtPrice.call(this as never, "item", price);
    },
    estimateBoxProfitAtPrice(this: Record<string, unknown>, price: number): number | null {
      return liveWindowDefinition.methods.liveScenarioProfitAtPrice.call(this as never, "box", price);
    },
    estimateBoxPercentAtPrice(this: Record<string, unknown>, price: number): number | null {
      return liveWindowDefinition.methods.liveScenarioPercentAtPrice.call(this as never, "box", price);
    },
    estimateRtyhProfitAtPrice(this: Record<string, unknown>, price: number): number | null {
      return liveWindowDefinition.methods.liveScenarioProfitAtPrice.call(this as never, "rtyh", price);
    },
    estimateRtyhPercentAtPrice(this: Record<string, unknown>, price: number): number | null {
      return liveWindowDefinition.methods.liveScenarioPercentAtPrice.call(this as never, "rtyh", price);
    },
    getNeededPriceForMode(this: Record<string, unknown>, id: "item" | "box" | "rtyh"): number | null {
      const value = id === "item"
        ? this.requiredPackPriceFromNow
        : id === "box"
          ? this.requiredBoxPriceFromNow
          : this.requiredSpotPriceFromNow;
      if (value == null) return null;
      const numeric = Number(value);
      return Number.isFinite(numeric) ? numeric : null;
    },
    getRemainingUnitsForMode(this: Record<string, unknown>, id: "item" | "box" | "rtyh"): number {
      const raw = id === "item"
        ? this.remainingPacksCount
        : id === "box"
          ? this.remainingBoxesEquivalent
          : this.remainingSpotsEquivalent;
      return Math.max(0, Number(raw) || 0);
    },
    liveScenarioProfitAtNeeded(this: Record<string, unknown>, id: "item" | "box" | "rtyh"): number | null {
      const getNeededPrice = this.getNeededPriceForMode as
        | ((scenarioId: "item" | "box" | "rtyh") => number | null)
        | undefined;
      if (typeof getNeededPrice !== "function") return null;
      const neededPrice = getNeededPrice.call(this, id);
      if (neededPrice == null) return null;
      return liveWindowDefinition.methods.liveScenarioProfitAtPrice.call(this as never, id, neededPrice);
    },
    liveScenarioPercentAtNeeded(this: Record<string, unknown>, id: "item" | "box" | "rtyh"): number | null {
      const getNeededPrice = this.getNeededPriceForMode as
        | ((scenarioId: "item" | "box" | "rtyh") => number | null)
        | undefined;
      if (typeof getNeededPrice !== "function") return null;
      const neededPrice = getNeededPrice.call(this, id);
      if (neededPrice == null) return null;
      return liveWindowDefinition.methods.liveScenarioPercentAtPrice.call(this as never, id, neededPrice);
    },
    safeFixedForLive(value: number, decimals = 2): string {
      const formatCurrency = (this as Record<string, unknown>).formatCurrency;
      if (typeof formatCurrency === "function") {
        return (formatCurrency as (v: number | null | undefined, d?: number) => string)(value, decimals);
      }
      const fn = (this as Record<string, unknown>).safeFixed;
      if (typeof fn === "function") {
        return (fn as (v: number, d?: number) => string)(value, decimals);
      }
      return new Intl.NumberFormat(undefined, {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals
      }).format(value == null || Number.isNaN(Number(value)) ? 0 : Number(value));
    }
  },
  setup() {
    return useLiveWindowPorts();
  }
};
