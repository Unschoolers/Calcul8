import { translateAppMessage } from "../../../../app-core/i18n/index.ts";
import type { GameSessionStateContext } from "../../../../app-core/context/game.ts";
import { getLotType, isSinglesLot } from "../../../../app-core/shared/lot-types.ts";
import { getTierChancePercent } from "../../../../app-core/shared/wheel-odds.ts";
import {
  getWheelTierSourceLotIds,
  isWheelTierMultiLot
} from "../../../../app-core/shared/wheel-tier-sources.ts";
import type { AppState, Lot, WheelConfig } from "../../../../types/app.ts";
import type { FeeProfileInput } from "../../../../domain/calculations.ts";
import type { CommerceComputedState } from "../../../../app-core/context/commerce.ts";
import { getWheelController } from "../services/gameSessionState.ts";
import {
  getWheelDisplayConfig,
  getWheelDisplaySlots,
  getWheelDisplaySpinCounts,
  getWheelDisplayTotalSpins
} from "../coordinator/gameComputedShared.ts";
import {
  calculateWheelLotCostPerPack,
  computeExpectedMargin,
  type WheelPackCostInput
} from "../services/wheelPricing.ts";
import type { WheelSlot } from "../services/wheelSlots.ts";
import {
  getAvailableSinglesQuantityForWheelTier,
  getRemainingPacksForWheelLot
} from "../services/wheelSaleSupport.ts";
import type { GameHostState } from "../services/gameHostState.ts";

type TierSourceItem = { title: string; value: number; lotType?: string; groupLabel?: string | null };
type InvalidLiveTier = { tierId: string; label: string; reason: string };
type WheelConfigComputedContext = FeeProfileInput
  & WheelPackCostInput
  & GameSessionStateContext
  & Pick<AppState, "lots" | "currentLotId" | "preferredLanguage" | "wheelConfigs" | "activeWheelConfigId">
  & Pick<CommerceComputedState, "whatnotFeeSummary">
  & Pick<GameHostState, "appliedWheelConfigSnapshot" | "editingWheelConfig" | "wheelMode">
  & {
    activeWheelConfig: WheelConfig | null;
    wheelInvalidLiveTiers: InvalidLiveTier[];
    tierSourceItems: TierSourceItem[];
  };

function getExpectedMargin(context: WheelConfigComputedContext): { config: WheelConfig | null; margin: number | null } {
  const config = context.editingWheelConfig ?? null;
  return {
    config,
    margin: config ? computeExpectedMargin(
      config,
      context,
      (context.lots || []) as Lot[],
      context.whatnotFeeSummary,
      (context.lots || []).find((lot) => lot.id === context.currentLotId) as Lot | undefined
    ).margin : null
  };
}

function getNeededItemsReason(language: string, needed: number, remaining: number): string {
  return translateAppMessage(language, "wheelInvalidNeedsItems", {
    needed,
    neededSuffix: needed === 1 ? "" : "s",
    remaining: Math.max(0, remaining)
  });
}

type LiveTier = WheelConfig["tiers"][number];

function validateMultiLotTier(context: WheelConfigComputedContext, tier: LiveTier, lots: ReadonlyMap<number, Lot>): string[] {
  const language = context.preferredLanguage ?? "";
  const candidates = getWheelTierSourceLotIds(tier)
    .map(id => lots.get(id))
    .filter((lot): lot is Lot => lot != null && !isSinglesLot(lot));
  if (!candidates.length) return [translateAppMessage(language, "wheelInvalidLotMissing")];
  const needed = Math.max(1, tier.packsCount || 1);
  const remaining = Math.max(...candidates.map(lot => getRemainingPacksForWheelLot(context, lot.id)));
  return tier.deductionType !== "none" && remaining < needed
    ? [getNeededItemsReason(language, needed, remaining)] : [];
}

function validateSingleLotDeduction(context: WheelConfigComputedContext, tier: LiveTier, lotId: number): string[] {
  const language = context.preferredLanguage ?? "";
  if (tier.deductionType === "singles" && tier.boundSinglesId != null) {
    const remaining = getAvailableSinglesQuantityForWheelTier(context, lotId, tier.boundSinglesId);
    const needed = Math.max(1, tier.packsCount || 1);
    if (remaining >= needed) return [];
    return [remaining <= 0
      ? translateAppMessage(language, "wheelInvalidSinglesOutOfStock")
      : getNeededItemsReason(language, needed, remaining)];
  }
  if (tier.deductionType === "packs") {
    const remaining = getRemainingPacksForWheelLot(context, lotId);
    const needed = tier.packsCount || 0;
    if (remaining < needed) return [getNeededItemsReason(language, needed, remaining)];
  }
  return [];
}

function validateLiveTier(context: WheelConfigComputedContext, tier: LiveTier, lots: ReadonlyMap<number, Lot>): InvalidLiveTier[] {
  if (getTierChancePercent(tier) <= 0) return [];
  const language = context.preferredLanguage ?? "";
  const invalid = (reasons: string[]) => reasons.map(reason => ({ tierId: tier.id, label: tier.label, reason }));
  if (!getWheelTierSourceLotIds(tier).length) return invalid([translateAppMessage(language, "wheelInvalidNoSourceLot")]);
  if (isWheelTierMultiLot(tier)) return invalid(validateMultiLotTier(context, tier, lots));
  if (tier.boundLotId == null) return invalid([translateAppMessage(language, "wheelInvalidNoSourceLot")]);
  if (!lots.has(tier.boundLotId)) return invalid([translateAppMessage(language, "wheelInvalidLotMissing")]);
  const reasons = validateSingleLotDeduction(context, tier, tier.boundLotId);
  if (tier.isChase === true && (tier.deductionType !== "singles" || tier.boundSinglesId == null)) {
    reasons.push(translateAppMessage(language, "wheelInvalidChaseNeedsSinglesItem"));
  }
  return invalid(reasons);
}

export const wheelConfigComputeds = {
  hasPendingWheelChanges(this: WheelConfigComputedContext): boolean {
    const editing = this.editingWheelConfig;
    const active = this.activeWheelConfig;
    if (!editing || !active) return false;
    return JSON.stringify(editing) !== JSON.stringify(active);
  },

  wheelDisplayConfig(this: WheelConfigComputedContext): WheelConfig | null {
    return getWheelDisplayConfig(this);
  },

  wheelDisplaySlots(this: WheelConfigComputedContext): WheelSlot[] {
    return getWheelDisplaySlots(this);
  },

  wheelDisplayInventoryWarning(this: WheelConfigComputedContext): string {
    return String(getWheelController(this).wheelInventoryWarning || "");
  },

  wheelDisplaySpinCounts(this: WheelConfigComputedContext): number[] {
    return getWheelDisplaySpinCounts(this);
  },

  wheelDisplayTotalSpins(this: WheelConfigComputedContext): number {
    return getWheelDisplayTotalSpins(this);
  },

  wheelConfigItems(this: WheelConfigComputedContext): Array<{ title: string; value: number }> {
    const configs = (this.wheelConfigs || []) as WheelConfig[];
    return configs.map((c) => ({ title: c.name, value: c.id }));
  },

  lotItems(this: WheelConfigComputedContext): Array<{ title: string; value: number; lotType?: string }> {
    const lots = (this.lots || []) as Array<{ id: number; name: string; lotType?: string }>;
    return lots.map((lot) => ({
      title: lot.name,
      value: lot.id,
      lotType: lot.lotType
    }));
  },

  activeWheelConfig(this: WheelConfigComputedContext): WheelConfig | null {
    const activeId = this.activeWheelConfigId as number | null;
    if (activeId == null) return null;
    const appliedSnapshot = this.appliedWheelConfigSnapshot;
    if (appliedSnapshot?.id === activeId) return appliedSnapshot;
    const configs = (this.wheelConfigs || []) as WheelConfig[];
    return configs.find((c) => c.id === activeId) || null;
  },

  canApplyWheelConfig(this: WheelConfigComputedContext): boolean {
    const config = this.editingWheelConfig;
    if (!config) return false;
    if (config.gameType === "bracket") return true;
    if (!config.tiers.length) return false;
    const activeTiers = config.tiers.filter((tier) => getTierChancePercent(tier) > 0);
    return activeTiers.length > 0 && activeTiers.every((tier) => getWheelTierSourceLotIds(tier).length > 0);
  },

  wheelInvalidLiveTiers(this: WheelConfigComputedContext): InvalidLiveTier[] {
    const config = this.activeWheelConfig;
    if (!config) return [];
    const lots = new Map((this.lots || []).map(lot => [lot.id, lot]));
    return config.tiers.flatMap(tier => validateLiveTier(this, tier, lots));
  },

  wheelSpinBlockedReason(this: WheelConfigComputedContext): string {
    if (this.wheelMode === "config") return "";
    const pendingIssues = this.wheelPendingInventoryIssues ?? [];
    if (pendingIssues.some((entry) => entry.requiresLotSelection === true)) {
      return translateAppMessage(this.preferredLanguage ?? "", "wheelResolvePendingLotSelectionBeforeSpin");
    }
    const invalid = this.wheelInvalidLiveTiers ?? [];
    if (!invalid.length) return "";
    const first = invalid[0];
    return translateAppMessage(this.preferredLanguage ?? "", "wheelRepairBeforeLive", {
      label: first?.label || translateAppMessage(this.preferredLanguage ?? "", "wheelStageTierFallbackLabel"),
      reason: first?.reason || translateAppMessage(this.preferredLanguage ?? "", "wheelInvalidInventoryFallback")
    });
  },

  expectedMarginDisplay(this: WheelConfigComputedContext): string {
    const { config, margin } = getExpectedMargin(this);
    if (!config) return "—";
    return margin !== null ? margin.toFixed(1) + "%" : "—";
  },

  expectedMarginColor(this: WheelConfigComputedContext): string {
    const { config, margin } = getExpectedMargin(this);
    if (!config) return "";
    if (margin === null) return "";
    return margin >= 0 ? "rgb(var(--v-theme-success))" : "rgb(var(--v-theme-error))";
  },

  expectedMarginHint(this: WheelConfigComputedContext): string {
    const preferredLanguage = this.preferredLanguage ?? "";
    const { config, margin } = getExpectedMargin(this);
    if (!config) return translateAppMessage(preferredLanguage, "wheelExpectedMarginNoTiers");
    if (margin === null) return translateAppMessage(preferredLanguage, "wheelExpectedMarginNoSlots");
    return margin >= 0
      ? translateAppMessage(preferredLanguage, "wheelExpectedMarginPositive")
      : translateAppMessage(preferredLanguage, "wheelExpectedMarginNegative");
  },

  currentLotCostPerPack(this: WheelConfigComputedContext): number {
    return calculateWheelLotCostPerPack(this);
  },

  tierSourceItems(this: WheelConfigComputedContext): TierSourceItem[] {
    const lots = (this.lots || []) as Lot[];
    const selectableLots = lots.filter((lot) => {
      if (isSinglesLot(lot)) {
        return (lot.singlesPurchases || []).some((entry) => (
          getAvailableSinglesQuantityForWheelTier(this, lot.id, entry.id) > 0
        ));
      }
      return getRemainingPacksForWheelLot(this, lot.id) > 0;
    });
    const bulkLots = selectableLots.filter((lot) => !isSinglesLot(lot));
    const singlesLots = selectableLots.filter((lot) => isSinglesLot(lot));
    const sorted = [...bulkLots, ...singlesLots];
    const items: TierSourceItem[] = [];
    let prevType: string | null = null;
    for (const lot of sorted) {
      const type = getLotType(lot);
      items.push({
        title: lot.name,
        value: lot.id,
        lotType: type,
        groupLabel: prevType !== type
          ? translateAppMessage(
            this.preferredLanguage || "",
            type === "singles" ? "lotOptionSinglesLotsLabel" : "lotOptionBulkLotsLabel"
          )
          : null
      });
      prevType = type;
    }
    return items;
  },

  bulkTierSourceItems(this: WheelConfigComputedContext): TierSourceItem[] {
    return (this.tierSourceItems ?? [])
      .filter((item) => !isSinglesLot(item))
      .map((item, index) => ({
        ...item,
        groupLabel: index === 0
          ? translateAppMessage(this.preferredLanguage || "", "lotOptionBulkLotsLabel")
          : null
      }));
  }
};
