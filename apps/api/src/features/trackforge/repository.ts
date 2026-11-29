import { CosmosClient } from "@azure/cosmos";
import type { ApiConfig } from "../../types";
import { HttpError } from "../../lib/auth";
import { isConflictError, isNotFoundError, isPreconditionFailedError, withCosmosRetry } from "../../lib/cosmos/core";
import { createProgress, recordVerifiedActivity, type PlayerProgress } from "./progress";
import type { QuestEvent } from "./quests";

let client: CosmosClient | undefined;
function container(config: ApiConfig) {
  const database = process.env.TRACKFORGE_COSMOS_DATABASE_ID?.trim();
  if (!database || database === config.cosmosDatabaseId) throw new HttpError(503, "Track Forge storage is not configured.");
  client ??= new CosmosClient({ endpoint: config.cosmosEndpoint, key: config.cosmosKey });
  return client.database(database).container("players");
}

type StoredProgress = PlayerProgress & { _etag?: string };
export async function readProgress(config: ApiConfig, userId: string): Promise<StoredProgress | null> {
  try {
    const { resource } = await withCosmosRetry(() => container(config).item("progress", userId).read<StoredProgress>());
    if (!resource) return null;
    if (resource.schemaVersion !== 1 || resource.userId !== userId || resource.id !== "progress" || !resource._etag) {
      throw new Error("Invalid Track Forge progress document.");
    }
    return resource;
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw error;
  }
}

/** A single conditional create is the per-account migration marker. A second
 * device or a retried request always receives the first committed inventory. */
export async function initializeProgress(config: ApiConfig, userId: string, now: number, legacy?: unknown): Promise<PlayerProgress> {
  const existing = await readProgress(config, userId);
  if (existing) return existing;
  const proposed = createProgress(userId, now, legacy);
  try {
    const result = await container(config).items.create(proposed);
    if (!result.resource) throw new Error("Progress initialization returned no resource.");
    return proposed;
  } catch (error) {
    if (!isConflictError(error)) throw error;
    const winner = await readProgress(config, userId);
    if (!winner) throw error;
    return winner;
  }
}

export async function changeProgress(config: ApiConfig, userId: string, change: (current: PlayerProgress) => PlayerProgress): Promise<PlayerProgress> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await readProgress(config, userId);
    if (!current) throw new HttpError(409, "Initialize your inventory first.");
    const next = change(current);
    if (next === current) return current;
    const document: PlayerProgress = { id: next.id, userId: next.userId, schemaVersion: next.schemaVersion,
      ledger: next.ledger, ownedOutfits: next.ownedOutfits, legacyImported: next.legacyImported,
      revision: current.revision + 1, activityWeek: next.activityWeek, activityIds: next.activityIds };
    try {
      await container(config).item("progress", userId).replace(document, {
        accessCondition: { type: "IfMatch", condition: current._etag! }
      });
      return document;
    } catch (error) {
      if (!isPreconditionFailedError(error)) throw error;
    }
  }
  throw new HttpError(409, "Inventory changed; retry.");
}

/** Called by a future server-side race/track verifier, not by a client route. */
export function commitVerifiedActivity(config: ApiConfig, userId: string, now: number, id: string, event: QuestEvent) {
  return changeProgress(config, userId, current => recordVerifiedActivity(current, now, id, event));
}
