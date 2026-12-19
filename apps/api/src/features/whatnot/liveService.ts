import { createHash } from "node:crypto";
import { HttpError } from "../../lib/auth";
import { reportRecoverableError } from "../../lib/recoverable-error";
import { getWhatnotConnection, getWhatnotTargetMappingByMatchKeyHash, replaceWhatnotConnectionIfUnchanged } from "../../lib/cosmos/whatnotRepository";
import { getEffectiveSyncSnapshot } from "../../lib/cosmos/syncSnapshotRepository";
import { getSyncMetaWithModes } from "../../lib/cosmos/salesRepository";
import { hashWhatnotMatchKey } from "../../lib/whatnot";
import {
  claimLiveOrderOwnership, completeLiveReceipt, createLiveLine, createLiveReceipt,
  findLiveConnection, getLiveReceipt, getLiveLine, getLiveRecipe, listApplyingLiveLines, listLiveConnections,
  markLiveScopeActivated, getLiveScopeActivation, getLiveReconcileCheckpoint, advanceLiveReconcileCheckpoint,
  listLiveLines, listPendingLiveReceipts, replaceLiveLine, saveLiveRecipe
} from "../../lib/cosmos/whatnotLiveRepository";
import type { ApiConfig, WhatnotConnectionDocument } from "../../types";
import { buildLiveAllocations, hasLegacyWhatnotSale, projectLiveAllocations } from "./liveProjection";
import { classifyLiveOrderStatus, fetchLiveOrder, fetchLiveSellerIdentity, listRecentLiveOrders, type WhatnotLiveItem, type WhatnotLiveOrder } from "./liveRest";
import { canAutoApplyLiveSales, isLiveEnabledForScope, type LiveReceipt, type LiveRecipePart, type WhatnotLiveLine } from "./liveTypes";
import type { WhatnotLiveEvent } from "./liveWebhookSignature";
import { ensureFreshWhatnotConnection, resolveWhatnotScope } from "./serviceCore";

const identity = (line: WhatnotLiveLine): string => line.variantId ? `variant:${line.variantId}` : line.productId ? `product:${line.productId}` : "";
const readLine = (config: ApiConfig, line: WhatnotLiveLine) => getLiveLine(config, line.scopeKey, line.sellerId, line.orderId, line.itemId);
const isConnected = (connection: WhatnotConnectionDocument | null, scopeKey: string): connection is WhatnotConnectionDocument =>
  !!connection && connection.scopeKey === scopeKey && connection.status === "active" && connection.scopes.includes("read:orders");

async function activeConnection(config: ApiConfig, scopeKey: string, sellerId: string): Promise<WhatnotConnectionDocument> {
  const connection = await findLiveConnection(config, sellerId);
  if (!isLiveEnabledForScope(config, scopeKey) || !isConnected(connection, scopeKey)) throw new HttpError(409, "Whatnot live connection is not active for this inventory.");
  return connection;
}

/** Bind the new REST identity without rewriting legacy account/import identities. */
async function bindRestSeller(config: ApiConfig, connection: WhatnotConnectionDocument): Promise<WhatnotConnectionDocument> {
  const fresh = await ensureFreshWhatnotConnection(config, connection);
  if (fresh.liveSellerId) return fresh;
  const identity = await fetchLiveSellerIdentity(config, fresh.accessTokenCiphertext);
  const updated = await replaceWhatnotConnectionIfUnchanged(config, fresh, { ...fresh, liveSellerId: identity.sellerId, updatedAt: new Date().toISOString() });
  if (!updated) throw new HttpError(409, "Whatnot connection changed; refresh and retry.");
  return updated;
}

async function activationTime(config: ApiConfig, scopeKey: string): Promise<number> {
  const configured = Date.parse(config.whatnotLiveStartAt!);
  const stored = await getLiveScopeActivation(config, scopeKey);
  if (!stored || Date.parse(stored) > configured) {
    await markLiveScopeActivated(config, scopeKey, config.whatnotLiveStartAt!);
    return configured;
  }
  return Date.parse(stored);
}

/** Scope is derived exclusively from a unique server-owned seller connection. */
export async function receiveLiveEvent(config: ApiConfig, event: WhatnotLiveEvent): Promise<LiveReceipt | null> {
  const connection = await findLiveConnection(config, event.sellerId);
  if (!connection || !isLiveEnabledForScope(config, connection.scopeKey) || !isConnected(connection, connection.scopeKey)) return null;
  await activationTime(config, connection.scopeKey);
  const input: LiveReceipt = { scopeKey: connection.scopeKey, sellerId: event.sellerId, orderId: event.orderId,
    eventId: event.eventId, occurredAt: event.occurredAt, type: event.type, state: "pending", version: 0 };
  const receipt = await createLiveReceipt(config, input);
  if (receipt.sellerId !== input.sellerId || receipt.orderId !== input.orderId) throw new Error("Whatnot receipt identity conflict.");
  return receipt;
}

function perUnitRecipe(line: WhatnotLiveLine, parts: LiveRecipePart[]): LiveRecipePart[] {
  if (!identity(line) || !Number.isSafeInteger(line.quantity) || line.quantity <= 0 || parts.some(p => p.quantity % line.quantity !== 0)) {
    throw new HttpError(400, "A remembered match must contain whole inventory units per purchased item.");
  }
  return parts.map(p => ({ lotId: p.lotId, kind: p.kind, quantity: p.quantity / line.quantity, ...(p.singlesPurchaseEntryId ? { singlesPurchaseEntryId: p.singlesPurchaseEntryId } : {}) }));
}

/** A bulk SKU describes the sealed inventory lot, not the sold listing's unit.
 * Count bulk collisions but only auto-match a unique singles purchase entry. */
async function exactSkuRecipe(config: ApiConfig, line: WhatnotLiveLine): Promise<LiveRecipePart[] | null> {
  const sku = line.sku.trim();
  if (!sku) return null;
  const snapshot = await getEffectiveSyncSnapshot(config, line.scopeKey);
  const matches: LiveRecipePart[] = [];
  for (const lot of snapshot?.lots ?? []) {
    if (lot.lotType === "singles") {
      for (const single of lot.singlesPurchases ?? []) {
        if (single.externalSku?.trim() === sku) matches.push({ lotId: String(lot.id), kind: "single", quantity: 1, singlesPurchaseEntryId: single.id });
      }
    } else if (lot.externalSku?.trim() === sku) matches.push({ lotId: String(lot.id), kind: "box", quantity: 1 });
  }
  return matches.length === 1 && matches[0].kind === "single" ? matches : null;
}

async function rememberedRecipe(config: ApiConfig, line: WhatnotLiveLine): Promise<LiveRecipePart[] | null> {
  const key = identity(line);
  if (key) {
    const recipe = await getLiveRecipe(config, line.scopeKey, line.sellerId, key);
    if (recipe) return recipe;
    // Only a previously user-confirmed exact variant is safe for legacy matching.
    if (line.variantId) {
      const prior = await getWhatnotTargetMappingByMatchKeyHash(config, line.scopeKey, hashWhatnotMatchKey(key));
      const connection = await activeConnection(config, line.scopeKey, line.sellerId);
      if (prior && [line.sellerId, connection.externalAccountId].includes(prior.externalAccountId) && prior.matchKey === key && ["box", "pack"].includes(prior.saleType)) {
        return [{ lotId: prior.lotId, kind: prior.saleType === "box" ? "box" : "pack", quantity: 1 }];
      }
    }
  }
  return exactSkuRecipe(config, line);
}

async function setLine(config: ApiConfig, line: WhatnotLiveLine, next: WhatnotLiveLine): Promise<WhatnotLiveLine> {
  if (!await replaceLiveLine(config, line, next)) throw new HttpError(409, "Whatnot sale changed; refresh and retry.");
  const persisted = await readLine(config, line);
  if (!persisted) throw new Error("Whatnot live sale disappeared.");
  return persisted;
}

async function completeRollback(config: ApiConfig, line: WhatnotLiveLine): Promise<WhatnotLiveLine> {
  return setLine(config, line, { ...line, status: "pending", allocations: [], rollback: false, remember: false, allocationAttempt: (line.allocationAttempt ?? 0) + 1 });
}

async function handleProjectionFailure(config: ApiConfig, line: WhatnotLiveLine, error: unknown): Promise<WhatnotLiveLine> {
  const current = await readLine(config, line);
  if (!current || (current.status !== "applying" && current.status !== "cancelled")) throw error;
  const message = error instanceof HttpError ? error.message : "Sale processing failed. Retry or check inventory.";
  // Stock may have changed after preflight. Fence and roll back the immutable
  // attempt before offering a different match; infrastructure errors keep the plan.
  if (current.status === "applying" && !current.rollback && error instanceof HttpError && [400, 404, 409].includes(error.status)) {
    const rollingBack = await setLine(config, current, { ...current, rollback: true, error: message });
    await projectLiveAllocations(config, rollingBack);
    const latest = await readLine(config, rollingBack);
    if (latest?.status === "applying" && latest.rollback) return completeRollback(config, latest);
  } else {
    await replaceLiveLine(config, current, { ...current, error: message });
  }
  throw error;
}

async function finishProjection(config: ApiConfig, line: WhatnotLiveLine): Promise<WhatnotLiveLine> {
  const current = await readLine(config, line);
  if (!current) throw new Error("Whatnot live sale disappeared.");
  if (current.status !== "applying" && current.status !== "cancelled") return current;
  try {
    await projectLiveAllocations(config, current);
    const latest = await readLine(config, current);
    if (!latest) throw new Error("Whatnot live sale disappeared.");
    if (latest.status === "cancelled") {
      await projectLiveAllocations(config, latest);
      return latest;
    }
    if (latest.status !== "applying") return latest;
    if (latest.rollback) return await completeRollback(config, latest);
    if (latest.remember) await saveLiveRecipe(config, latest.scopeKey, latest.sellerId, identity(latest), perUnitRecipe(latest, latest.allocations));
    return await setLine(config, latest, { ...latest, status: "applied", error: undefined });
  } catch (error) {
    return handleProjectionFailure(config, line, error);
  }
}

async function applySelection(config: ApiConfig, line: WhatnotLiveLine, selection: LiveRecipePart[], remember: boolean, revenueCents?: number[]): Promise<WhatnotLiveLine> {
  if (remember) perUnitRecipe(line, selection);
  const allocations = await buildLiveAllocations(config, line, selection, revenueCents);
  const applying = await setLine(config, line, { ...line, allocations, status: "applying", remember, error: undefined });
  return finishProjection(config, applying);
}

function buildLine(scopeKey: string, sellerId: string, order: WhatnotLiveOrder, item: WhatnotLiveItem): WhatnotLiveLine {
  return { ...item, scopeKey, sellerId, orderId: order.orderId, createdAt: order.createdAt, updatedAt: order.updatedAt, status: "pending", allocations: [], sourceStatus: order.status, version: 0 };
}

/** Review-only stops new allocations, but never interrupts an already durable plan.
 * Keep held lines manual even if the seller later opts into automation. */
async function allowsAutomaticAllocation(config: ApiConfig, line: WhatnotLiveLine, autoApply: boolean): Promise<boolean> {
  if (autoApply) return !line.requiresManualReview && !line.error;
  if (!line.requiresManualReview) await setLine(config, line, { ...line, requiresManualReview: true });
  return false;
}

async function processActiveItem(config: ApiConfig, scopeKey: string, sellerId: string, order: WhatnotLiveOrder, item: WhatnotLiveItem): Promise<void> {
  const autoApply = canAutoApplyLiveSales(config, sellerId);
  const incoming = buildLine(scopeKey, sellerId, order, item);
  let line = await createLiveLine(config, autoApply ? incoming : { ...incoming, requiresManualReview: true });
  if (line.status === "cancelled" || line.status === "ignored") return;
  if (line.status === "applied") {
    if (Date.parse(order.updatedAt) >= Date.parse(line.updatedAt) && order.status !== line.sourceStatus) {
      await setLine(config, line, { ...line, updatedAt: order.updatedAt, sourceStatus: order.status });
    }
    return;
  }
  if (line.status === "applying") { await finishProjection(config, line); return; }
  if (await claimLiveOrderOwnership(config, scopeKey, order.orderId, item.itemId, "live") !== "live" || await hasLegacyWhatnotSale(config, line)) {
    await setLine(config, line, { ...line, status: "ignored", error: "Already managed by an existing Whatnot import." });
    return;
  }
  // An unallocated line can safely adopt a newer source value before confirmation.
  if (Date.parse(order.updatedAt) > Date.parse(line.updatedAt)) {
    line = await setLine(config, line, { ...line, ...item, updatedAt: order.updatedAt, sourceStatus: order.status });
  }
  if (!await allowsAutomaticAllocation(config, line, autoApply)) return;
  const recipe = await rememberedRecipe(config, line);
  if (!recipe) return;
  const selection = recipe.map(p => ({ ...p, quantity: p.quantity * line.quantity }));
  try {
    await applySelection(config, line, selection, false);
  } catch (error) {
    const latest = await readLine(config, line);
    if (latest?.status !== "pending" || !(error instanceof HttpError) || ![400, 409].includes(error.status)) throw error;
    await replaceLiveLine(config, latest, { ...latest, error: error.message });
  }
}

async function processCancellation(config: ApiConfig, scopeKey: string, sellerId: string, order: WhatnotLiveOrder): Promise<void> {
  // Persist tombstones even if an update preceded the original created event.
  for (const item of order.items) await createLiveLine(config, { ...buildLine(scopeKey, sellerId, order, item), status: "cancelled" });
  const existing = await listLiveLines(config, scopeKey, { orderId: order.orderId, sellerId });
  for (const line of existing) {
    if (line.status === "ignored") continue; // Existing manual/legacy sales are never reversed by this flow.
    const cancelled = line.status === "cancelled" ? line : await setLine(config, line, { ...line, status: "cancelled", sourceStatus: order.status, error: undefined });
    if (cancelled.allocations.length) await finishProjection(config, cancelled);
  }
}

/** Read authoritative provider status; events may be duplicated or delivered out of order. */
export async function processLiveReceipt(config: ApiConfig, receipt: LiveReceipt): Promise<void> {
  if (receipt.state === "done") return;
  const connection = await activeConnection(config, receipt.scopeKey, receipt.sellerId);
  const fresh = await ensureFreshWhatnotConnection(config, connection);
  const order = await fetchLiveOrder(config, fresh, receipt.orderId);
  if (Date.parse(order.createdAt) >= await activationTime(config, receipt.scopeKey)) {
    const status = classifyLiveOrderStatus(order.status);
    if (status === "hold") return; // Pending payment stays durably queued, even beyond the catch-up window.
    // Recheck ownership after the REST call; disconnect/reconnect cannot move data to another scope.
    await activeConnection(config, receipt.scopeKey, receipt.sellerId);
    if (status === "cancelled") await processCancellation(config, receipt.scopeKey, receipt.sellerId, order);
    if (status === "active") for (const item of order.items) await processActiveItem(config, receipt.scopeKey, receipt.sellerId, order, item);
  }
  await completeLiveReceipt(config, receipt);
}

export interface ResolveLiveInput {
  workspaceId?: string; sellerId: string; orderId: string; itemId: string; version: number;
  selection: LiveRecipePart[]; revenueCents?: number[]; remember: boolean;
}

export async function listLiveReviewForActor(config: ApiConfig, actorUserId: string, workspaceId?: string) {
  const scope = await resolveWhatnotScope(config, actorUserId, workspaceId, false);
  if (!isLiveEnabledForScope(config, scope.partitionKey)) return { enabled: false, lines: [], revision: null };
  const connection = await getWhatnotConnection(config, scope.partitionKey);
  if (!isConnected(connection, scope.partitionKey)) return { enabled: false, lines: [], revision: null };
  const bound = await bindRestSeller(config, connection);
  await activeConnection(config, scope.partitionKey, bound.liveSellerId!);
  await activationTime(config, scope.partitionKey);
  const enabled = true;
  const [lines, meta] = await Promise.all([
    listLiveLines(config, scope.partitionKey, { sellerId: bound.liveSellerId, statuses: ["pending", "applying"] }),
    getSyncMetaWithModes(config, scope.partitionKey)
  ]);
  return { enabled, lines, revision: meta?.updatedAt ?? null };
}

export async function resolveLiveLineForActor(config: ApiConfig, actorUserId: string, input: ResolveLiveInput): Promise<WhatnotLiveLine> {
  const scope = await resolveWhatnotScope(config, actorUserId, input.workspaceId, false);
  const connection = await activeConnection(config, scope.partitionKey, input.sellerId);
  const line = await getLiveLine(config, scope.partitionKey, input.sellerId, input.orderId, input.itemId);
  if (!line) throw new HttpError(404, "Whatnot sale not found.");
  if (line.version !== input.version) throw new HttpError(409, "Whatnot sale changed; refresh and retry.");
  if (line.status !== "pending" && line.status !== "applying") throw new HttpError(409, "This Whatnot sale has already been resolved or cancelled.");
  // Verify the external order still exists and is payable before allowing a manual write.
  const order = await fetchLiveOrder(config, await ensureFreshWhatnotConnection(config, connection), line.orderId);
  const status = classifyLiveOrderStatus(order.status);
  if (status === "cancelled") {
    await processCancellation(config, line.scopeKey, line.sellerId, order);
    throw new HttpError(409, "Whatnot order was cancelled.");
  }
  if (status !== "active") throw new HttpError(409, "Whatnot order is not ready for inventory deduction.");
  const item = order.items.find(candidate => candidate.itemId === line.itemId);
  if (!item || item.quantity !== line.quantity || item.totalCents !== line.totalCents || item.currency !== line.currency) throw new HttpError(409, "Whatnot sale changed; refresh and retry.");
  await activeConnection(config, scope.partitionKey, line.sellerId);
  if (line.status === "applying") return finishProjection(config, line);
  if (await claimLiveOrderOwnership(config, scope.partitionKey, line.orderId, line.itemId, "live") !== "live" || await hasLegacyWhatnotSale(config, line)) throw new HttpError(409, "This Whatnot sale is already managed by an import.");
  return applySelection(config, line, input.selection, input.remember, input.revenueCents);
}

export async function retryLiveWork(config: ApiConfig): Promise<void> {
  if (!config.whatnotWebhookSecret || !Number.isFinite(Date.parse(config.whatnotLiveStartAt ?? ""))) return;
  for (const receipt of await listPendingLiveReceipts(config)) {
    if (!isLiveEnabledForScope(config, receipt.scopeKey)) continue;
    try { await processLiveReceipt(config, receipt); }
    catch (error) { reportRecoverableError("whatnot.live.receipt", error); }
  }
  // Manual confirmations can fail midway; their immutable plan is recoverable.
  for (const line of await listApplyingLiveLines(config)) {
    if (!isLiveEnabledForScope(config, line.scopeKey)) continue;
    try {
      const connection = await activeConnection(config, line.scopeKey, line.sellerId);
      const order = await fetchLiveOrder(config, await ensureFreshWhatnotConnection(config, connection), line.orderId);
      const status = classifyLiveOrderStatus(order.status);
      if (status === "cancelled") await processCancellation(config, line.scopeKey, line.sellerId, order);
      else if (status === "active") await finishProjection(config, line);
    } catch (error) { reportRecoverableError("whatnot.live.projection", error); }
  }
}

async function reconcileOutstandingOrder(config: ApiConfig, fresh: WhatnotConnectionDocument, line: WhatnotLiveLine): Promise<void> {
  // Poll old orders directly rather than retaining a synthetic receipt every five minutes.
  const order = await fetchLiveOrder(config, fresh, line.orderId);
  await activeConnection(config, line.scopeKey, line.sellerId);
  const status = classifyLiveOrderStatus(order.status);
  if (status === "cancelled") await processCancellation(config, line.scopeKey, line.sellerId, order);
  else if (status === "active") {
    for (const item of order.items) await processActiveItem(config, line.scopeKey, line.sellerId, order, item);
  }
}

async function reconcileSeller(config: ApiConfig, candidate: WhatnotConnectionDocument, nowMs: number): Promise<void> {
  const connection = await bindRestSeller(config, candidate);
  const sellerId = connection.liveSellerId!;
  const verified = await activeConnection(config, connection.scopeKey, sellerId);
  const activatedAt = await activationTime(config, connection.scopeKey);
  const checkpoint = await getLiveReconcileCheckpoint(config, connection.scopeKey, sellerId);
  const cutoff = new Date(Math.max(activatedAt, checkpoint ? Date.parse(checkpoint) - 60 * 60 * 1000 : activatedAt)).toISOString();
  const fresh = await ensureFreshWhatnotConnection(config, verified);
  const recent = await listRecentLiveOrders(config, fresh, cutoff);
  for (const order of recent) {
    const eventId = "reconcile:" + createHash("sha256").update(JSON.stringify([sellerId, order.orderId, order.updatedAt, order.status])).digest("hex");
    // A cheap point read avoids another cross-partition connection query and
    // conflicting create for every already processed order in the overlap.
    const receipt = await getLiveReceipt(config, connection.scopeKey, eventId) ?? await createLiveReceipt(config, {
      scopeKey: connection.scopeKey, eventId, sellerId, orderId: order.orderId,
      occurredAt: order.updatedAt || new Date(nowMs).toISOString(), type: "orders.updated", state: "pending", version: 0
    });
    try { await processLiveReceipt(config, receipt); }
    catch (error) { reportRecoverableError("whatnot.live.reconcile-order", error); }
  }
  // Old unfulfilled orders can still be cancelled after the recent creation window.
  const outstanding = await listLiveLines(config, connection.scopeKey, { sellerId, statuses: ["pending", "applying", "applied"] });
  const seen = new Set(recent.map(order => order.orderId));
  for (const line of outstanding) {
    if (line.sourceStatus === "completed" || seen.has(line.orderId)) continue;
    seen.add(line.orderId);
    try { await reconcileOutstandingOrder(config, fresh, line); }
    catch (error) { reportRecoverableError("whatnot.live.outstanding-order", error); }
  }
  await advanceLiveReconcileCheckpoint(config, connection.scopeKey, sellerId, new Date(nowMs).toISOString());
}

/** Overlap provider history to recover dropped webhooks; synthetic IDs are stable per order update. */
export async function reconcileLiveOrders(config: ApiConfig, nowMs = Date.now()): Promise<void> {
  if (!config.whatnotWebhookSecret || !Number.isFinite(Date.parse(config.whatnotLiveStartAt ?? ""))) return;
  for (const candidate of await listLiveConnections(config)) {
    if (!isLiveEnabledForScope(config, candidate.scopeKey)) continue;
    try { await reconcileSeller(config, candidate, nowMs); }
    catch (error) { reportRecoverableError("whatnot.live.reconcile", error); }
  }
}
