import { describe, expect, it } from "vitest";
import { createPaintInventory } from "./carPaint";
import { createProgress, claimReward, equipPaint, recordVerifiedActivity, refreshProgress } from "./progress";

const now = Date.UTC(2026, 10, 29, 12);
describe("Track Forge cloud progression", () => {
  it("preserves all sixteen legacy balances and grandfathered paints, but not unverified quests", () => {
    const inventory = { ...createPaintInventory(10), violet: 42 };
    const player = createProgress("player", now, { version: 3, inventory, balance: 192,
      paintGarage: { red: { owned: ["violet"], equipped: "violet" } },
      daily: { counts: { win: 100 } }, ownedOutfits: ["fake"] });
    expect(player.ledger.inventory).toEqual(inventory);
    expect(player.ledger.paintGarage?.red?.owned).toEqual(["violet"]);
    expect(player.ledger.daily.counts.win).toBe(0);
    expect(player.ownedOutfits).toEqual([]);
    expect(player.legacyImported).toBe(true);
  });
  it("rejects malformed balances and unowned equipped paints", () => {
    expect(() => createProgress("player", now, { version: 3, inventory: createPaintInventory(1), balance: 17 })).toThrow();
    expect(() => createProgress("player", now, { version: 3, inventory: createPaintInventory(), balance: 0,
      paintGarage: { blue: { owned: [], equipped: "violet" } } })).toThrow();
  });
  it("only grants a completed reward once and preserves inventory across rollover", () => {
    const initial = createProgress("player", now);
    const claim = { period: "daily", periodId: initial.ledger.daily.id, reward: "win" };
    expect(claimReward(initial, now, claim).ledger.balance).toBe(0);
    const win = { kind: "race", activities: ["finish", "win"] } as const;
    const recorded = recordVerifiedActivity(initial, now, "race-1", win);
    expect(recordVerifiedActivity(recorded, now, "race-1", win)).toBe(recorded);
    const awarded = claimReward(recorded, now, claim);
    expect(awarded.ledger.balance).toBe(2);
    expect(claimReward(awarded, now, claim)).toBe(awarded);
    const next = refreshProgress(awarded, now + 86400000);
    expect(next.ledger.balance).toBe(2);
    expect(claimReward(next, now + 86400000, claim)).toBe(next);
  });
  it("charges matching cans once, and preserves permanent ownership", () => {
    const player = createProgress("player", now, { version: 3, inventory: createPaintInventory(100), balance: 1600 });
    const purchased = equipPaint(player, { car: "blue", choice: "violet" });
    expect(purchased.ledger.inventory.violet).toBe(0);
    const factory = equipPaint(purchased, { car: "blue", choice: "factory" });
    const reequipped = equipPaint(factory, { car: "blue", choice: "violet" });
    expect(reequipped.ledger.balance).toBe(1500);
    expect(reequipped.ledger.paintGarage?.blue?.owned).toEqual(["violet"]);
  });
});
