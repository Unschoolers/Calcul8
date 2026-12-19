import { describe, expect, test } from "vitest";
import type { WheelTier } from "../src/types/app.ts";
import { applySunsetTierPalette, canRecolorWheel, getWheelLabelColor, parseWheelColor, SUNSET_TIER_COLORS } from "../src/components/windows/game/services/wheelPalette.ts";

function tier(id: string, chancePercent: number, color: string, isChase = false): WheelTier {
  return { id, label: id, chancePercent, color, isChase, slots: chancePercent, packsCount: 1, costPerTier: 4, deductionType: "packs", boundLotIds: [1], sets: ["set"] };
}

describe("Sunset wheel palette", () => {
  test("recolors by frequency and chase status without changing input, order, or prize data", () => {
    const original = [tier("rare", 8, "#f0a500"), tier("chase", 2, "#3498db", true), tier("common", 90, "#e74c3c")];
    const updated = applySunsetTierPalette(original);
    expect(updated.map(entry => entry.color)).toEqual([SUNSET_TIER_COLORS[1], SUNSET_TIER_COLORS[2], SUNSET_TIER_COLORS[0]]);
    expect(updated.map(({ color: _color, ...rest }) => rest)).toEqual(original.map(({ color: _color, ...rest }) => rest));
    expect(original.map(entry => entry.color)).toEqual(["#f0a500", "#3498db", "#e74c3c"]);
    expect(applySunsetTierPalette(updated)).toEqual(updated);
  });

  test("assigns distinct colors without a chase and preserves ties in config order", () => {
    const updated = applySunsetTierPalette([tier("a", 33, "#f00"), tier("b", 33, "#f00"), tier("c", 33, "#f00")]);
    expect(updated.map(entry => entry.color)).toEqual(SUNSET_TIER_COLORS.slice(0, 3));
  });

  test("supports shorthand custom colors and chooses contrasting black or white labels", () => {
    expect(parseWheelColor("#abc")).toEqual([170, 187, 204]);
    expect(getWheelLabelColor(parseWheelColor("#fff"))).toEqual("#000000");
    expect(getWheelLabelColor(parseWheelColor("#123456"))).toEqual("#ffffff");
    expect(getWheelLabelColor(parseWheelColor("#ffd166"))).toEqual("#000000");
  });

  test("only allows recoloring in a safely configurable session", () => {
    const ready = { wheelMode: "config", canApplyWheelConfig: true };
    expect(canRecolorWheel(ready)).toBe(true);
    for (const blocked of [
      { wheelMode: "live" }, { canApplyWheelConfig: false }, { wheelSpinning: true },
      { wheelAutospinEnabled: true }, { wheelGridRevealAnimating: true }, { wheelEndingSession: true },
      { wheelRequestedMode: "live" }, { wheelPendingChase: {} }, { wheelTotalSpins: 1 },
      { wheelFairnessHistory: [{}] }, { wheelGridReveals: [{}] }, { wheelPendingInventoryIssues: [{}] },
      { gameSpectatorSessionStatus: "live" }, { gameSpectatorSessionStatus: "starting" }
    ]) expect(canRecolorWheel({ ...ready, ...blocked })).toBe(false);
  });
});
