import type { WheelTier } from "../../../../types/app.ts";
import { getTierChancePercent } from "../../../../app-core/shared/wheel-odds.ts";

// Sunset Arcade prize colors are stored as concrete values, independent of
// theme and shared unchanged with the spectator and fairness records.
export const SUNSET_TIER_COLORS = [
  "#b86455", "#ffd166", "#72dfba", "#a99bfa", "#f47b9d", "#78cdec", "#ffad85",
  "#c7db87", "#ac83a2", "#d5ae6e", "#769bd1", "#d185a6", "#80b3a6", "#e88c65",
  "#bfadde", "#a7bf71"
] as const;

export function applySunsetTierPalette(tiers: WheelTier[]): WheelTier[] {
  const ranked = [...tiers].sort((a, b) => getTierChancePercent(b) - getTierChancePercent(a));
  const chase = ranked.find(tier => tier.isChase === true);
  const available = SUNSET_TIER_COLORS.filter(color => !chase || color !== SUNSET_TIER_COLORS[2]);
  const assigned = new Map<string, string>();
  if (chase) assigned.set(chase.id, SUNSET_TIER_COLORS[2]);
  ranked.filter(tier => tier !== chase).forEach((tier, index) => {
    assigned.set(tier.id, available[index % available.length]!);
  });
  return tiers.map(tier => ({ ...tier, color: assigned.get(tier.id) ?? tier.color }));
}

type RGB = [number, number, number];

export function parseWheelColor(color: string): RGB {
  const hex = color.trim().replace(/^#/, "");
  const expanded = /^[0-9a-f]{3}$/i.test(hex) ? [...hex].map(ch => ch + ch).join("") : hex;
  if (!/^[0-9a-f]{6}$/i.test(expanded)) return [184, 100, 85];
  return [0, 2, 4].map(offset => Number.parseInt(expanded.slice(offset, offset + 2), 16)) as RGB;
}

function linearChannel(value: number): number {
  const channel = value / 255;
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

/** Pick the highest-contrast label for an arbitrary saved prize color. */
export function getWheelLabelColor(rgb: RGB): "#ffffff" | "#000000" {
  const [red, green, blue] = rgb.map(linearChannel) as RGB;
  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  return (1.05 / (luminance + 0.05)) >= ((luminance + 0.05) / 0.05) ? "#ffffff" : "#000000";
}

export function canRecolorWheel(context: Record<string, unknown>): boolean {
  const hasEntries = (value: unknown): boolean => Array.isArray(value) && value.length > 0;
  return context.wheelMode === "config"
    && context.canApplyWheelConfig === true
    && !context.wheelSpinning
    && !context.wheelGridRevealAnimating
    && !context.wheelAutospinEnabled
    && !context.wheelPendingChase
    && !context.wheelEndingSession
    && !context.wheelRequestedMode
    && context.gameSpectatorSessionStatus !== "live"
    && context.gameSpectatorSessionStatus !== "starting"
    && !Number(context.wheelTotalSpins || 0)
    && !hasEntries(context.wheelPendingInventoryIssues)
    && !hasEntries(context.wheelFairnessHistory)
    && !hasEntries(context.wheelGridReveals);
}
