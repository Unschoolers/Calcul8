import { HttpError } from "../../lib/auth";
import { claimLiveOrderOwnership, getLiveScopeActivation, listLiveLines } from "../../lib/cosmos/whatnotLiveRepository";
import { isLiveEnabledForScope } from "./liveTypes";
import type { ApiConfig, WhatnotImportRowDocument } from "../../types";

// Account IDs can differ between CSV and OAuth. Search the whole scoped order,
// and fail closed if the bounded repository query cannot prove it is complete.
export async function assertNotLiveManaged(
  config: ApiConfig,
  scopeKey: string,
  rows: WhatnotImportRowDocument[]
): Promise<void> {
  const orders = new Map<string, WhatnotImportRowDocument[]>();
  for (const row of rows) orders.set(row.externalOrderId, [...(orders.get(row.externalOrderId) ?? []), row]);
  for (const [orderId, orderRows] of orders) {
    const lines = await listLiveLines(config, scopeKey, { orderId, limit: 100 });
    if (lines.length >= 100 || orderRows.some(row => lines.some(line => line.itemId === row.externalOrderItemId))) {
      throw new HttpError(409, "This Whatnot order contains a live-managed or ambiguous item. Review it in the live ledger before importing.", "WHATNOT_LIVE_CONFLICT");
    }
  }
}

export async function claimImportOwnership(config: ApiConfig, scopeKey: string, rows: WhatnotImportRowDocument[]): Promise<void> {
  for (const row of rows) {
    const owner = await claimLiveOrderOwnership(config, scopeKey, row.externalOrderId, row.externalOrderItemId, "import");
    if (owner !== "import") {
      throw new HttpError(409, "This Whatnot item is managed by the live ledger. Review it there before importing.", "WHATNOT_LIVE_CONFLICT");
    }
  }
}

// Different Whatnot surfaces may represent the same IDs differently. Once live
// was enabled, protect its activation day and the prior calendar day.
export async function assertBeforeLiveCutoff(
  config: ApiConfig, scopeKey: string, hasActiveConnection: boolean,
  rows: WhatnotImportRowDocument[]
): Promise<void> {
  const durableStart = await getLiveScopeActivation(config, scopeKey);
  const currentStart = hasActiveConnection && isLiveEnabledForScope(config, scopeKey)
    ? config.whatnotLiveStartAt : undefined;
  const starts = [durableStart, currentStart].filter((value): value is string => Boolean(value));
  if (starts.length === 0) return;
  const times = starts.map(value => Date.parse(value));
  if (times.some(time => !Number.isFinite(time))) throw new Error("Invalid Whatnot live activation marker");
  // Date-only CSV fields may be in a timezone west of UTC. Include the prior
  // calendar day in the conservative window rather than guessing its timezone.
  const cutoff = new Date(Math.min(...times) - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  for (const row of rows) {
    const date = row.date;
    const dateMs = Date.parse(date);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(dateMs) && new Date(dateMs).toISOString().slice(0, 10) === date && date < cutoff) continue;
    throw new HttpError(409, "This Whatnot item may be managed by the live ledger. Review it there before importing.", "WHATNOT_LIVE_CONFLICT");
  }
}
