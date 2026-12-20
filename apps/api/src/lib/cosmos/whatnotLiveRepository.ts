import { createHash } from "node:crypto";
import type { ApiConfig, WhatnotConnectionDocument } from "../../types";
import type { LiveReceipt, LiveRecipePart, WhatnotLiveLine } from "../../features/whatnot/liveTypes";
import { getContainers, isConflictError, isNotFoundError, isPreconditionFailedError, withCosmosRetry } from "./core";

// Length-delimited identities avoid ambiguous concatenations and Cosmos-reserved ID characters.
const idFor = (kind: string, ...parts: string[]) => `${kind}:${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`;
const receiptId = (eventId: string) => idFor("whatnot_live_receipt", eventId);
const lineId = (sellerId: string, orderId: string, itemId: string) => idFor("whatnot_live_line", sellerId, orderId, itemId);
const recipeId = (sellerId: string, identity: string) => idFor("whatnot_live_recipe", sellerId, identity);
type Stored<T> = T & { id: string; userId: string; docType: string; _etag?: string };
type Recipe = { scopeKey: string; sellerId: string; identity: string; recipe: LiveRecipePart[] };
const limitOf = (limit?: number): number | undefined => limit === undefined ? undefined : Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : (() => { throw new Error("Invalid Whatnot live query limit"); })();

async function read<T>(config: ApiConfig, scopeKey: string, id: string, docType: string): Promise<Stored<T> | null> {
  const { entitlements } = getContainers(config);
  try {
    const { resource } = await withCosmosRetry(() => entitlements.item(id, scopeKey).read<Stored<T>>());
    if (!resource) return null;
    if (resource.docType !== docType || resource.userId !== scopeKey || resource.id !== id) throw new Error("Whatnot live document identity mismatch");
    return resource;
  } catch (error) { if (isNotFoundError(error)) return null; throw error; }
}
async function create<T>(config: ApiConfig, scopeKey: string, id: string, docType: string, data: T): Promise<Stored<T>> {
  const { entitlements } = getContainers(config);
  const document = { ...data, id, userId: scopeKey, docType };
  try {
    const { resource } = await withCosmosRetry(() => entitlements.items.create<Stored<T>>(document));
    if (!resource) throw new Error("Whatnot live document could not be created");
    return resource;
  } catch (error) {
    if (!isConflictError(error)) throw error;
    const existing = await read<T>(config, scopeKey, id, docType);
    if (!existing) throw new Error("Whatnot live document disappeared after conflict", { cause: error });
    return existing;
  }
}
async function replace<T extends { scopeKey: string; version: number }>(config: ApiConfig, id: string, kind: string, current: T, next: T): Promise<boolean> {
  const existing = await read<T>(config, current.scopeKey, id, kind);
  if (!existing) return false;
  const identity = kind === "whatnot_live_line" ? ["scopeKey", "sellerId", "orderId", "itemId"] : ["scopeKey", "eventId"];
  const actual = existing as Record<string, unknown>;
  const expected = current as Record<string, unknown>;
  if (identity.some(key => actual[key] !== expected[key])) throw new Error("Whatnot live document identity mismatch");
  if (existing.version !== current.version || !existing._etag) return false;
  const { entitlements } = getContainers(config);
  const document = { ...next, id, docType: kind, userId: current.scopeKey, scopeKey: current.scopeKey, version: current.version + 1 };
  try {
    const { resource } = await withCosmosRetry(() => entitlements.item(id, current.scopeKey).replace(document, { accessCondition: { type: "IfMatch", condition: existing._etag! } }));
    if (!resource) throw new Error("Whatnot live document could not be replaced");
    return true;
  } catch (error) { if (isPreconditionFailedError(error) || isNotFoundError(error) || isConflictError(error)) return false; throw error; }
}

export async function getLiveReceipt(config: ApiConfig, scopeKey: string, eventId: string): Promise<LiveReceipt | null> {
  const doc = await read<LiveReceipt>(config, scopeKey, receiptId(eventId), "whatnot_live_receipt");
  if (doc && (doc.scopeKey !== scopeKey || doc.eventId !== eventId)) throw new Error("Whatnot live receipt identity mismatch");
  return doc;
}
export async function createLiveReceipt(config: ApiConfig, receipt: LiveReceipt): Promise<LiveReceipt> {
  const doc = await create(config, receipt.scopeKey, receiptId(receipt.eventId), "whatnot_live_receipt", receipt);
  if (doc.scopeKey !== receipt.scopeKey || doc.eventId !== receipt.eventId) throw new Error("Whatnot live receipt identity mismatch");
  return doc;
}
export async function completeLiveReceipt(config: ApiConfig, receipt: LiveReceipt): Promise<boolean> {
  if (receipt.state !== "pending") return false;
  return replace(config, receiptId(receipt.eventId), "whatnot_live_receipt", receipt, { ...receipt, state: "done" });
}
export async function getLiveLine(config: ApiConfig, scopeKey: string, sellerId: string, orderId: string, itemId: string): Promise<WhatnotLiveLine | null> {
  const doc = await read<WhatnotLiveLine>(config, scopeKey, lineId(sellerId, orderId, itemId), "whatnot_live_line");
  if (doc && (doc.scopeKey !== scopeKey || doc.sellerId !== sellerId || doc.orderId !== orderId || doc.itemId !== itemId)) throw new Error("Whatnot live line identity mismatch");
  return doc;
}
export async function createLiveLine(config: ApiConfig, line: WhatnotLiveLine): Promise<WhatnotLiveLine> {
  const doc = await create(config, line.scopeKey, lineId(line.sellerId, line.orderId, line.itemId), "whatnot_live_line", line);
  if (doc.scopeKey !== line.scopeKey || doc.sellerId !== line.sellerId || doc.orderId !== line.orderId || doc.itemId !== line.itemId) throw new Error("Whatnot live line identity mismatch");
  return doc;
}
export async function replaceLiveLine(config: ApiConfig, line: WhatnotLiveLine, next: WhatnotLiveLine): Promise<boolean> {
  if (next.scopeKey !== line.scopeKey || next.sellerId !== line.sellerId || next.orderId !== line.orderId || next.itemId !== line.itemId) throw new Error("Whatnot live line identity cannot change");
  return replace(config, lineId(line.sellerId, line.orderId, line.itemId), "whatnot_live_line", line, next);
}
async function query<T>(config: ApiConfig, clauses: string[], parameters: { name: string; value: string | number }[], limit: number | undefined, options: { scopeKey?: string; orderBy?: string } = {}): Promise<T[]> {
  const { scopeKey, orderBy } = options;
  const { entitlements } = getContainers(config);
  const iterator = entitlements.items.query<T>({ query: `SELECT ${limit === undefined ? "" : "TOP @limit "}* FROM c WHERE ${clauses.join(" AND ")}${orderBy ? ` ORDER BY ${orderBy}` : ""}`, parameters: [...(limit === undefined ? [] : [{ name: "@limit", value: limit }]), ...parameters] }, { ...(scopeKey ? { partitionKey: scopeKey } : {}), maxItemCount: Math.min(limit ?? 100, 100) });
  const { resources } = await withCosmosRetry(() => iterator.fetchAll());
  return resources ?? [];
}
export async function listPendingLiveReceipts(config: ApiConfig, limit?: number): Promise<LiveReceipt[]> {
  return query(config, ["c.docType = @type", "c.state = @state"], [{ name: "@type", value: "whatnot_live_receipt" }, { name: "@state", value: "pending" }], limitOf(limit), { orderBy: "c.occurredAt ASC" });
}
export async function listApplyingLiveLines(config: ApiConfig, limit?: number): Promise<WhatnotLiveLine[]> {
  return query(config, ["c.docType = @type", "c.status = @status"], [{ name: "@type", value: "whatnot_live_line" }, { name: "@status", value: "applying" }], limitOf(limit));
}
export async function listLiveLines(config: ApiConfig, scopeKey: string, options: { orderId?: string; sellerId?: string; statuses?: WhatnotLiveLine["status"][]; limit?: number } = {}): Promise<WhatnotLiveLine[]> {
  if (options.statuses && options.statuses.length === 0) return [];
  const clauses = ["c.docType = @type", "c.userId = @scopeKey", "c.scopeKey = @scopeKey"];
  const parameters: { name: string; value: string | number }[] = [{ name: "@type", value: "whatnot_live_line" }, { name: "@scopeKey", value: scopeKey }];
  for (const key of ["sellerId", "orderId"] as const) if (options[key] !== undefined) { clauses.push(`c.${key} = @${key}`); parameters.push({ name: `@${key}`, value: options[key]! }); }
  if (options.statuses) {
    const statusParameters = options.statuses.map((value, i) => ({ name: `@status${i}`, value }));
    clauses.push(`c.status IN (${statusParameters.map(({ name }) => name).join(", ")})`);
    parameters.push(...statusParameters);
  }
  return query(config, clauses, parameters, limitOf(options.limit), { scopeKey });
}
export async function getLiveRecipe(config: ApiConfig, scopeKey: string, sellerId: string, identity: string): Promise<LiveRecipePart[] | null> {
  const doc = await read<Recipe>(config, scopeKey, recipeId(sellerId, identity), "whatnot_live_recipe");
  if (doc && (doc.scopeKey !== scopeKey || doc.sellerId !== sellerId || doc.identity !== identity)) throw new Error("Whatnot live recipe identity mismatch");
  return doc?.recipe ?? null;
}
export async function saveLiveRecipe(config: ApiConfig, scopeKey: string, sellerId: string, identity: string, recipe: LiveRecipePart[]): Promise<void> {
  const { entitlements } = getContainers(config);
  const { resource } = await withCosmosRetry(() => entitlements.items.upsert({ id: recipeId(sellerId, identity), userId: scopeKey, docType: "whatnot_live_recipe", scopeKey, sellerId, identity, recipe }));
  if (!resource) throw new Error("Whatnot live recipe could not be saved");
}
export async function findLiveConnection(config: ApiConfig, sellerId: string): Promise<WhatnotConnectionDocument | null> {
  if (!sellerId) return null;
  const docs = await query<WhatnotConnectionDocument>(config, ["c.docType = @type", "c.status = @status", "c.liveSellerId = @sellerId"], [{ name: "@type", value: "whatnot_connection" }, { name: "@status", value: "active" }, { name: "@sellerId", value: sellerId }], 2);
  const matches = docs.filter(doc => doc.docType === "whatnot_connection" && doc.status === "active" && doc.liveSellerId === sellerId && doc.scopeKey === doc.userId);
  if (matches.length > 1) throw new Error("Multiple active Whatnot connections for seller");
  return matches[0] ?? null;
}

/** First claimant owns the order item across CSV and live paths within a scope. */
export async function claimLiveOrderOwnership(config: ApiConfig, scopeKey: string, orderId: string, itemId: string, owner: "live" | "import"): Promise<"live" | "import"> {
  const id = idFor("whatnot_order_owner", orderId, itemId);
  const doc = await create(config, scopeKey, id, "whatnot_order_owner", { scopeKey, orderId, itemId, owner });
  if (doc.scopeKey !== scopeKey || doc.orderId !== orderId || doc.itemId !== itemId || (doc.owner !== "live" && doc.owner !== "import")) throw new Error("Whatnot order ownership identity mismatch");
  return doc.owner;
}

export async function listLiveConnections(config: ApiConfig, limit?: number): Promise<WhatnotConnectionDocument[]> {
  const docs = await query<WhatnotConnectionDocument>(config, ["c.docType = @type", "c.status = @status", "ARRAY_CONTAINS(c.scopes, @scope)"], [{ name: "@type", value: "whatnot_connection" }, { name: "@status", value: "active" }, { name: "@scope", value: "read:orders" }], limitOf(limit));
  return docs.filter(doc => doc.docType === "whatnot_connection" && doc.status === "active" && doc.scopeKey === doc.userId && Array.isArray(doc.scopes) && doc.scopes.includes("read:orders"));
}

function isRetryableWriteConflict(error: unknown): boolean {
  return isPreconditionFailedError(error) || isConflictError(error) || isNotFoundError(error);
}

/** Activation survives disconnects and retains the earliest configured start. */
export async function markLiveScopeActivated(config: ApiConfig, scopeKey: string, startedAt: string): Promise<void> {
  const time = Date.parse(startedAt);
  if (!Number.isFinite(time)) throw new Error("Invalid Whatnot live activation time");
  const id = idFor("whatnot_live_activation", scopeKey);
  const kind = "whatnot_live_activation";
  const { entitlements } = getContainers(config);
  for (let attempt = 0; attempt < 10; attempt++) {
    const doc = await create(config, scopeKey, id, kind, { scopeKey, startedAt });
    const previous = Date.parse(doc.startedAt);
    if (doc.scopeKey !== scopeKey || !Number.isFinite(previous)) throw new Error("Whatnot live activation identity mismatch");
    if (previous <= time) return;
    if (!doc._etag) throw new Error("Whatnot live activation version unavailable");
    try {
      const { resource } = await withCosmosRetry(() => entitlements.item(id, scopeKey).replace({ ...doc, startedAt }, { accessCondition: { type: "IfMatch", condition: doc._etag! } }));
      if (!resource) throw new Error("Whatnot live activation could not be saved");
      return;
    } catch (error) {
      if (!isRetryableWriteConflict(error)) throw error;
    }
  }
  throw new Error("Whatnot live activation changed too often");
}
export async function getLiveScopeActivation(config: ApiConfig, scopeKey: string): Promise<string | null> {
  const doc = await read<{ scopeKey: string; startedAt: string }>(config, scopeKey, idFor("whatnot_live_activation", scopeKey), "whatnot_live_activation");
  if (doc && (doc.scopeKey !== scopeKey || !Number.isFinite(Date.parse(doc.startedAt)))) throw new Error("Whatnot live activation identity mismatch");
  return doc?.startedAt ?? null;
}

/** Lines whose source orders may still need reconciliation, including already applied lines. */
export async function listOutstandingLiveLines(config: ApiConfig): Promise<WhatnotLiveLine[]> {
  return query(config, ["c.docType = @type", "c.status IN (@pending, @applying, @applied)"], [
    { name: "@type", value: "whatnot_live_line" },
    { name: "@pending", value: "pending" },
    { name: "@applying", value: "applying" },
    { name: "@applied", value: "applied" }
  ], undefined);
}

type Checkpoint = { scopeKey: string; sellerId: string; checkedAt: string };
export async function getLiveReconcileCheckpoint(config: ApiConfig, scopeKey: string, sellerId: string): Promise<string | null> {
  const doc = await read<Checkpoint>(config, scopeKey, idFor("whatnot_live_checkpoint", sellerId), "whatnot_live_checkpoint");
  if (doc && (doc.scopeKey !== scopeKey || doc.sellerId !== sellerId || !Number.isFinite(Date.parse(doc.checkedAt)))) throw new Error("Whatnot live checkpoint identity mismatch");
  return doc?.checkedAt ?? null;
}
export async function advanceLiveReconcileCheckpoint(config: ApiConfig, scopeKey: string, sellerId: string, checkedAt: string): Promise<void> {
  const time = Date.parse(checkedAt);
  if (!Number.isFinite(time)) throw new Error("Invalid Whatnot live checkpoint time");
  const id = idFor("whatnot_live_checkpoint", sellerId);
  const kind = "whatnot_live_checkpoint";
  const { entitlements } = getContainers(config);
  for (let attempt = 0; attempt < 10; attempt++) {
    const doc = await create(config, scopeKey, id, kind, { scopeKey, sellerId, checkedAt });
    const previous = Date.parse(doc.checkedAt);
    if (doc.scopeKey !== scopeKey || doc.sellerId !== sellerId || !Number.isFinite(previous)) throw new Error("Whatnot live checkpoint identity mismatch");
    if (previous >= time) return;
    if (!doc._etag) throw new Error("Whatnot live checkpoint version unavailable");
    try {
      const { resource } = await withCosmosRetry(() => entitlements.item(id, scopeKey).replace({ ...doc, checkedAt }, { accessCondition: { type: "IfMatch", condition: doc._etag! } }));
      if (!resource) throw new Error("Whatnot live checkpoint could not be saved");
      return;
    } catch (error) {
      if (!isRetryableWriteConflict(error)) throw error;
    }
  }
  throw new Error("Whatnot live checkpoint changed too often");
}
