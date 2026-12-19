import { createHmac, timingSafeEqual } from "node:crypto";
import { HttpError } from "../../lib/auth/errors";

export interface WhatnotLiveEvent {
  sellerId: string;
  orderId: string;
  eventId: string;
  occurredAt: string;
  type: "orders.created" | "orders.updated";
}

type WebhookHeaders = { id: string | null; timestamp: string | null; signature: string | null };

function signatureMatches(entry: string, digest: Buffer): boolean {
  const [version, encoded, extra] = entry.split(",");
  if (version !== "v1" || extra !== undefined || !encoded || !/^[A-Za-z0-9+/]{43}=$/.test(encoded)) return false;
  const candidate = Buffer.from(encoded, "base64");
  return candidate.length === digest.length && timingSafeEqual(candidate, digest);
}

function verifySignature(raw: Buffer, headers: WebhookHeaders, secret: string, nowMs: number): string {
  const { id, timestamp, signature } = headers;
  const key = secret.replace(/^wn_wh_/, "");
  if (!id || !timestamp || !signature || !/^\d+$/.test(timestamp) || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(key) || !key) {
    throw new HttpError(401, "Invalid Whatnot webhook signature.");
  }
  const seconds = Number(timestamp);
  if (!Number.isSafeInteger(seconds) || !Number.isFinite(nowMs) || Math.abs(nowMs - seconds * 1000) > 300_000) {
    throw new HttpError(401, "Invalid Whatnot webhook timestamp.");
  }
  const digest = createHmac("sha256", Buffer.from(key, "base64")).update(`${id}.${timestamp}.`).update(raw).digest();
  if (!signature.split(/\s+/).some((entry) => signatureMatches(entry, digest))) {
    throw new HttpError(401, "Invalid Whatnot webhook signature.");
  }
  return id;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function nonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseEvent(raw: Buffer, eventId: string): WhatnotLiveEvent {
  let payload: unknown;
  try { payload = JSON.parse(raw.toString("utf8")); } catch { throw new HttpError(400, "Invalid Whatnot webhook payload."); }
  if (!isRecord(payload) || !isRecord(payload.data)) throw new HttpError(400, "Invalid Whatnot webhook payload.");
  const { version, type, seller_id: sellerId, timestamp: occurredAt, data } = payload;
  if (version !== "v2" || (type !== "orders.created" && type !== "orders.updated") || !nonemptyString(sellerId) || !nonemptyString(data.id) || typeof occurredAt !== "string" || !Number.isFinite(Date.parse(occurredAt))) {
    throw new HttpError(400, "Invalid Whatnot webhook payload.");
  }
  return { sellerId, orderId: data.id, eventId, occurredAt, type };
}

export function verifyAndParseWhatnotEvent(raw: Buffer, headers: WebhookHeaders, secret: string, nowMs = Date.now()): WhatnotLiveEvent {
  return parseEvent(raw, verifySignature(raw, headers, secret, nowMs));
}
