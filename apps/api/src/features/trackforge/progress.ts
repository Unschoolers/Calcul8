import { randomInt } from "node:crypto";
import { HttpError } from "../../lib/auth";
import { decodePaintGarage, decodePaintInventory, isCarId, isPaintColor, PAINT_IDS, paintTotal, selectCarPaint } from "./carPaint";
import { advanceQuests, claimQuestReward, newQuestLedger, refreshQuestLedger, QUEST_REWARDS, type QuestClaim, type QuestEvent, type QuestLedger } from "./quests";

export interface PlayerProgress {
  id: "progress";
  userId: string;
  schemaVersion: 1;
  ledger: QuestLedger;
  ownedOutfits: string[];
  legacyImported: boolean;
  revision: number;
  activityWeek: number;
  activityIds: string[];
}

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function createProgress(userId: string, now: number, legacy?: unknown): PlayerProgress {
  let ledger = newQuestLedger(now);
  if (legacy !== undefined) {
    if (!object(legacy) || legacy.version !== 3) throw new HttpError(400, "Expected a version 3 legacy ledger.");
    const inventory = decodePaintInventory(legacy.inventory);
    const garage = legacy.paintGarage === undefined ? {} : decodePaintGarage(legacy.paintGarage);
    if (!inventory || !garage || legacy.balance !== paintTotal(inventory)) throw new HttpError(400, "Invalid legacy inventory.");
    // Legacy balances and acquired paints are preserved, but claims/progress are not
    // accepted as evidence of verified activity. Imported data is not proof of play.
    ledger = { ...ledger, inventory, balance: paintTotal(inventory), paintGarage: garage };
  }
  return { id: "progress", userId, schemaVersion: 1, ledger, ownedOutfits: [], legacyImported: legacy !== undefined,
    revision: 1, activityWeek: ledger.weekly.id, activityIds: [] };
}

export function refreshProgress(current: PlayerProgress, now: number): PlayerProgress {
  const ledger = refreshQuestLedger(current.ledger, now);
  if (ledger === current.ledger) return current;
  return { ...current, ledger, ...(ledger.weekly.id !== current.activityWeek ? { activityWeek: ledger.weekly.id, activityIds: [] } : {}) };
}

export function claimReward(current: PlayerProgress, now: number, body: unknown): PlayerProgress {
  if (!object(body) || (body.period !== "daily" && body.period !== "weekly") ||
    typeof body.periodId !== "number" || !Number.isSafeInteger(body.periodId) ||
    !QUEST_REWARDS.some(reward => reward === body.reward)) throw new HttpError(400, "Invalid quest claim.");
  const refreshed = refreshProgress(current, now);
  if (refreshed.ledger.balance > Number.MAX_SAFE_INTEGER - 5) throw new HttpError(409, "Inventory limit reached.");
  const ledger = claimQuestReward(refreshed.ledger, now, body as unknown as QuestClaim,
    () => randomInt(PAINT_IDS.length) / PAINT_IDS.length);
  return ledger === refreshed.ledger ? refreshed : { ...refreshed, ledger };
}

export function equipPaint(current: PlayerProgress, body: unknown): PlayerProgress {
  if (!object(body) || !isCarId(body.car) || (body.choice !== "factory" && !isPaintColor(body.choice))) {
    throw new HttpError(400, "Invalid car or paint.");
  }
  const selected = selectCarPaint(current.ledger.paintGarage, current.ledger.inventory, body.car, body.choice);
  if (!selected) throw new HttpError(409, "Not enough matching cans or paint unavailable.");
  return { ...current, ledger: { ...current.ledger, inventory: selected.inventory,
    balance: paintTotal(selected.inventory), paintGarage: selected.garage } };
}

/** Internal-only boundary: callers must have independently verified the activity.
 * Never register a public HTTP endpoint that forwards a client-supplied QuestEvent. */
export function recordVerifiedActivity(current: PlayerProgress, now: number, activityId: string, event: QuestEvent): PlayerProgress {
  if (!/^[A-Za-z0-9:_-]{1,128}$/.test(activityId)) throw new Error("Invalid verified activity ID");
  const refreshed = refreshProgress(current, now);
  if (refreshed.activityIds.includes(activityId)) return refreshed;
  const ledger = advanceQuests(refreshed.ledger, now, event);
  if (ledger === refreshed.ledger) return refreshed;
  return { ...refreshed, ledger, activityIds: [...refreshed.activityIds, activityId] };
}

export function publicProgress(current: PlayerProgress) {
  return { ledger: current.ledger, ownedOutfits: current.ownedOutfits, revision: current.revision,
    legacyImported: current.legacyImported };
}
