import type { WheelConfig, WheelTier } from "../../../../types/app.ts";

import { SUNSET_TIER_COLORS } from "./wheelPalette.ts";

export function generateTierId(): string {
  return "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
}

export function createDefaultTier(index: number, usedColors: string[] = []): WheelTier {
  const usedSet = new Set(usedColors.map((color) => color.toLowerCase()));
  const color = SUNSET_TIER_COLORS.find((candidate) => !usedSet.has(candidate.toLowerCase()))
    ?? SUNSET_TIER_COLORS[index % SUNSET_TIER_COLORS.length]!;
  return {
    id: generateTierId(),
    label: "Tier " + (index + 1),
    color,
    chancePercent: 0,
    slots: 3,
    costPerTier: 5,
    packsCount: 1,
    deductionType: "packs",
    boundLotIds: [],
    sets: []
  };
}

export function createDefaultWheelConfig(): WheelConfig {
  return {
    id: Date.now(),
    name: "New Wheel",
    spinPrice: 10,
    targetMargin: 40,
    gameType: "wheel",
    outcomeCount: 100,
    gridCellCount: 100,
    tiers: [
      {
        id: generateTierId(),
        label: "1 Item",
        color: SUNSET_TIER_COLORS[0],
        chancePercent: 100,
        slots: 100,
        costPerTier: 4.50,
        packsCount: 1,
        deductionType: "packs",
        boundLotIds: [],
        sets: []
      }
    ],
    createdAt: new Date().toISOString()
  };
}
