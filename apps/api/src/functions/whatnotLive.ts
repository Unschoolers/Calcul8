import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from "@azure/functions";
import { getConfig } from "../lib/config";
import { HttpError, resolveUserId } from "../lib/auth";
import { executeHttpHandler, jsonResponse } from "../lib/http";
import { readRequestJsonOrThrow, requireRequestBodyRecord } from "../lib/httpRequest";
import { parseOptionalWorkspaceId } from "../lib/syncScope";
import { listLiveReviewForActor, processLiveReceipt, receiveLiveEvent, reconcileLiveOrders, resolveLiveLineForActor, retryLiveWork } from "../features/whatnot/liveService";
import { verifyAndParseWhatnotEvent } from "../features/whatnot/liveWebhookSignature";
import type { LiveRecipePart, WhatnotLiveLine } from "../features/whatnot/liveTypes";

const MAX_WEBHOOK_BYTES = 256 * 1024;

export async function whatnotLiveWebhook(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const config = getConfig();
  if (!config.whatnotWebhookSecret || !Number.isFinite(Date.parse(config.whatnotLiveStartAt ?? ""))) return { status: 503 };
  try {
    if (Number(request.headers.get("content-length")) > MAX_WEBHOOK_BYTES) return { status: 413 };
    const raw = Buffer.from(await request.arrayBuffer());
    if (raw.length > MAX_WEBHOOK_BYTES) return { status: 413 };
    const event = verifyAndParseWhatnotEvent(raw, {
      id: request.headers.get("webhook-id"), timestamp: request.headers.get("webhook-timestamp"), signature: request.headers.get("webhook-signature")
    }, config.whatnotWebhookSecret);
    const receipt = await receiveLiveEvent(config, event);
    if (!receipt) return { status: 204 };
    // Durable receipt precedes projection, so timeouts/failures are recovered by the timer.
    try { await processLiveReceipt(config, receipt); }
    catch (error) { context.warn("Whatnot live event persisted; processing will retry.", error); }
    return { status: 202 };
  } catch (error) {
    if (error instanceof HttpError && [400, 401, 413].includes(error.status)) return { status: error.status };
    context.error("Whatnot live webhook receipt failed.", error);
    return { status: 500 };
  }
}

function publicLine(line: WhatnotLiveLine) {
  const { sellerId, orderId, itemId, title, sku, quantity, totalCents, currency, createdAt, status, version, error } = line;
  return { sellerId, orderId, itemId, title, sku, quantity, totalCents, currency, createdAt, status, version, error };
}
function requireId(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256) throw new HttpError(400, `${label} is required.`);
  return value.trim();
}
function parseSelection(value: unknown): LiveRecipePart[] {
  if (!Array.isArray(value) || value.length > 50) throw new HttpError(400, "Select up to 50 inventory allocations.");
  return value.map(raw => {
    const part = requireRequestBodyRecord(raw);
    const lotId = requireId(part.lotId, "Lot");
    const kind = part.kind;
    if (kind !== "box" && kind !== "pack" && kind !== "single") throw new HttpError(400, "Invalid inventory type.");
    const quantity = part.quantity;
    if (!Number.isSafeInteger(quantity) || Number(quantity) <= 0) throw new HttpError(400, "Quantity must be a positive integer.");
    const singlesPurchaseEntryId = part.singlesPurchaseEntryId;
    if (kind === "single" && (!Number.isSafeInteger(singlesPurchaseEntryId) || Number(singlesPurchaseEntryId) <= 0)) throw new HttpError(400, "Select a singles inventory entry.");
    return { lotId, kind, quantity: quantity as number, ...(kind === "single" ? { singlesPurchaseEntryId: singlesPurchaseEntryId as number } : {}) };
  });
}

export async function whatnotLiveReview(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  return executeHttpHandler(request, context, {
    errorLogMessage: "Whatnot live review failed", fallbackErrorMessage: "Failed to load Whatnot live review.",
    operation: async ({ config }) => {
      const actorUserId = await resolveUserId(request, config);
      const body = request.method === "GET" ? null : requireRequestBodyRecord(await readRequestJsonOrThrow(request));
      const workspaceId = parseOptionalWorkspaceId(body ? body.workspaceId : new URL(request.url).searchParams.get("workspaceId"));
      const result = await listLiveReviewForActor(config, actorUserId, workspaceId);
      return jsonResponse(request, config, 200, { ...result, lines: result.lines.map(publicLine) });
    }
  });
}

export async function whatnotLiveResolve(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  return executeHttpHandler(request, context, {
    errorLogMessage: "Whatnot live resolve failed", fallbackErrorMessage: "Failed to match Whatnot live sale.",
    operation: async ({ config }) => {
      const actorUserId = await resolveUserId(request, config);
      const body = requireRequestBodyRecord(await readRequestJsonOrThrow(request));
      if (!Number.isSafeInteger(body.version) || Number(body.version) < 0) throw new HttpError(400, "Invalid sale version.");
      if (body.revenueCents != null && (!Array.isArray(body.revenueCents) || body.revenueCents.some(c => !Number.isSafeInteger(c) || c < 0))) throw new HttpError(400, "Invalid revenue allocation.");
      const input = { workspaceId: parseOptionalWorkspaceId(body.workspaceId), sellerId: requireId(body.sellerId, "Seller"),
        orderId: requireId(body.orderId, "Order"), itemId: requireId(body.itemId, "Item"), version: body.version as number,
        selection: parseSelection(body.selection), revenueCents: body.revenueCents as number[] | undefined, remember: body.remember === true };
      const line = await resolveLiveLineForActor(config, actorUserId, input);
      return jsonResponse(request, config, 200, { line: publicLine(line) });
    }
  });
}
export async function whatnotLiveRetryTimer(): Promise<void> { await retryLiveWork(getConfig()); }
export async function whatnotLiveReconcileTimer(): Promise<void> { await reconcileLiveOrders(getConfig()); }

app.http("whatnotLiveWebhook", { methods: ["POST"], authLevel: "anonymous", route: "integrations/whatnot/webhooks/orders", handler: whatnotLiveWebhook });
app.http("whatnotLiveReview", { methods: ["GET", "POST", "OPTIONS"], authLevel: "anonymous", route: "integrations/whatnot/live/review", handler: whatnotLiveReview });
app.http("whatnotLiveResolve", { methods: ["POST", "OPTIONS"], authLevel: "anonymous", route: "integrations/whatnot/live/resolve", handler: whatnotLiveResolve });
app.timer("whatnotLiveRetry", { schedule: "0 * * * * *", handler: whatnotLiveRetryTimer });
app.timer("whatnotLiveReconcile", { schedule: "0 */5 * * * *", handler: whatnotLiveReconcileTimer });
