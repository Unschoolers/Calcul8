import { translateAppMessage } from "../../../../app-core/i18n/index.ts";
import { isSinglesLot } from "../../../../app-core/shared/lot-types.ts";
import { getWheelChanceTotal } from "../../../../app-core/shared/wheel-odds.ts";
import { getWheelTierSourceLotIds, isWheelTierMultiLot } from "../../../../app-core/shared/wheel-tier-sources.ts";
import type { Lot, WheelConfig, WheelTier } from "../../../../types/app.ts";
import AppFormLayout from "../../../ui/AppFormLayout.vue";
import AppSectionCard from "../../../ui/AppSectionCard.vue";
import { gameContextProp, getGameContextSource, setupGameContext } from "../../shared/contextBridge.ts";
import BracketBattleBuilder from "../bracket/BracketBattleBuilder.vue";
import {
    getAvailableSinglesQuantityForWheelTier,
    getRemainingPacksForWheelLot
} from "../services/wheelSaleSupport.ts";
import { applySunsetTierPalette, canRecolorWheel } from "../services/wheelPalette.ts";
import WheelHistoryPanel from "./WheelHistoryPanel.vue";
import WheelSessionPanel from "./WheelSessionPanel.vue";
import WheelTierCard from "./WheelTierCard.vue";

type WheelBuilderTierGroup = {
  key: string;
  title: string;
  detail: string;
  countLabel: string;
  warning: boolean;
  sourceLotNames?: string[];
  tiers: Array<{ tier: WheelTier; index: number }>;
};

function ensureMultiLotGroup(
  context: Record<string, unknown>, tier: WheelTier, lots: Lot[],
  groups: Map<string, WheelBuilderTierGroup>, preferredLanguage: string
): WheelBuilderTierGroup {
  const ids = getWheelTierSourceLotIds(tier);
  const key = `customer-choice:${ids.join(":")}`;
  let group = groups.get(key);
  if (!group) {
    const remainingPacks = ids.reduce((sum, id) => sum + getRemainingPacksForWheelLot(context, id), 0);
    const sourceLotNames = ids
      .map((id) => lots.find((entry) => entry.id === id)?.name)
      .filter((entry): entry is string => Boolean(entry));
    group = {
      key,
      title: translateAppMessage(preferredLanguage, "wheelInspectorMultiLotTitle"),
      detail: translateAppMessage(preferredLanguage, "wheelInspectorItemAvailabilityDetail", {
        count: remainingPacks,
        suffix: remainingPacks === 1 ? "" : "s"
      }),
      countLabel: "",
      warning: remainingPacks <= 0,
      sourceLotNames,
      tiers: []
    };
    groups.set(key, group);
  }
  return group;
}

function ensureUnassignedGroup(
  groups: Map<string, WheelBuilderTierGroup>, preferredLanguage: string
): WheelBuilderTierGroup {
  const key = "unassigned";
  let group = groups.get(key);
  if (!group) {
    group = {
      key,
      title: translateAppMessage(preferredLanguage, "wheelInspectorNoSourceTitle"),
      detail: translateAppMessage(preferredLanguage, "wheelInspectorAssignSourceDetail"),
      countLabel: "",
      warning: true,
      tiers: []
    };
    groups.set(key, group);
  }
  return group;
}

function getLotGroupAvailability(
  context: Record<string, unknown>, lot: Lot | undefined, preferredLanguage: string
): { detail: string; warning: boolean } {
  let detail = translateAppMessage(preferredLanguage, "wheelInspectorSourceMissingDetail");
  let warning = lot == null;
  if (lot) {
    if (isSinglesLot(lot)) {
      const remainingSingles = (lot.singlesPurchases || []).reduce((sum, entry) => (
        sum + getAvailableSinglesQuantityForWheelTier(context, lot.id, entry.id)
      ), 0);
      detail = translateAppMessage(preferredLanguage, "wheelInspectorItemAvailabilityDetail", {
        count: remainingSingles,
        suffix: remainingSingles === 1 ? "" : "s"
      });
      warning = remainingSingles <= 0;
    } else {
      const remainingPacks = getRemainingPacksForWheelLot(context, lot.id);
      detail = translateAppMessage(preferredLanguage, "wheelInspectorItemAvailabilityDetail", {
        count: remainingPacks,
        suffix: remainingPacks === 1 ? "" : "s"
      });
      warning = remainingPacks <= 0;
    }
  }
  return { detail, warning };
}

export const WheelInspector = {
  name: "WheelInspector",
  components: {
    AppSectionCard,
    AppFormLayout,
    BracketBattleBuilder,
    WheelHistoryPanel,
    WheelTierCard,
    WheelSessionPanel
  },
  methods: {
    applySunsetPalette(this: Record<string, unknown>): void {
      const config = this.editingWheelConfig as WheelConfig | null;
      if (!config || config.gameType === "bracket" || !canRecolorWheel(this)) return;
      const apply = this.applyWheelConfig;
      if (typeof apply !== "function") return;
      const recolored = applySunsetTierPalette(config.tiers);
      if (recolored.every((tier, index) => tier.color === config.tiers[index]?.color)) return;
      config.tiers = recolored;
      // Apply synchronously while still in a safe configuration state.
      apply.call(this);
    },
    getWindowComponentContext(this: Record<string, unknown>): Record<string, unknown> {
      return this as Record<string, unknown>;
    },
    setWheelInspectorTab(this: Record<string, unknown>, tab: unknown): void {
      if (typeof tab !== "string") return;
      const context = this.ctx;
      const source = context && typeof context === "object"
        ? getGameContextSource(context as Record<string, unknown>)
        : this;
      if (typeof source.focusWheelInspector === "function") {
        (source.focusWheelInspector as (targetTab: string) => void)(tab);
        return;
      }
      source.wheelInspectorTab = tab;
    }
  },
  computed: {
    wheelPaletteAvailable(this: Record<string, unknown>): boolean {
      return canRecolorWheel(this);
    },
    wheelOddsTotal(this: Record<string, unknown>): number {
      const config = (this.editingWheelConfig || null) as WheelConfig | null;
      return config ? getWheelChanceTotal(config.tiers) : 0;
    },
    wheelOddsTotalDisplay(this: { wheelOddsTotal: number }): string {
      return `${Math.round(this.wheelOddsTotal)}%`;
    },
    wheelOddsTotalValid(this: { wheelOddsTotal: number }): boolean {
      return Math.abs(this.wheelOddsTotal - 100) < 0.01;
    },
    wheelBuilderTierGroups(this: Record<string, unknown>): WheelBuilderTierGroup[] {
      const config = (this.editingWheelConfig || null) as WheelConfig | null;
      if (!config) return [];
      const lots = (this.lots || []) as Lot[];
      const preferredLanguage = String((this as Record<string, unknown>).preferredLanguage ?? "");
      const groups = new Map<string, WheelBuilderTierGroup>();

      const ensureGroup = (tier: WheelTier): WheelBuilderTierGroup => {
        if (isWheelTierMultiLot(tier)) {
          return ensureMultiLotGroup(this, tier, lots, groups, preferredLanguage);
        }

        if (tier.boundLotId == null) {
          return ensureUnassignedGroup(groups, preferredLanguage);
        }

        const lot = lots.find((entry) => entry.id === tier.boundLotId);
        const key = `lot:${tier.boundLotId}`;
        let group = groups.get(key);
        if (!group) {
          const { detail, warning } = getLotGroupAvailability(this, lot, preferredLanguage);
          group = {
            key,
            title: lot?.name || translateAppMessage(preferredLanguage, "wheelInspectorUnknownSourceTitle"),
            detail,
            countLabel: "",
            warning,
            tiers: []
          };
          groups.set(key, group);
        }
        return group;
      };

      config.tiers.forEach((tier, index) => {
        const group = ensureGroup(tier);
        group.tiers.push({ tier, index });
      });

      const orderedGroups = Array.from(groups.values());
      orderedGroups.forEach((group) => {
        group.countLabel = translateAppMessage(preferredLanguage, "wheelInspectorTierCountLabel", {
          count: group.tiers.length,
          suffix: group.tiers.length === 1 ? "" : "s"
        });
      });
      orderedGroups.sort((left, right) => {
        if (left.key === "unassigned") return -1;
        if (right.key === "unassigned") return 1;
        return left.title.localeCompare(right.title);
      });
      return orderedGroups;
    }
  },
  props: {
    ctx: gameContextProp
  },
  setup: setupGameContext
};
