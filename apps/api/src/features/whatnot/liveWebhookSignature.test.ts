import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyAndParseWhatnotEvent } from "./liveWebhookSignature";

// Deterministic synthetic key; never use a real webhook credential in tests.
const testKey = Buffer.from(Array.from({ length: 32 }, (_, index) => index + 1));
const secret = "wn_wh_" + testKey.toString("base64");
const raw = Buffer.from(JSON.stringify({ type: "orders.created", timestamp: "2026-10-20T16:00:00.123Z", data: { id: "123456", buyer: { id: "private" } }, version: "v2", seller_id: "1234567" }));
const timestamp = "1792512005";
const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`event.${timestamp}.`).update(raw).digest("base64");
const headers = { id: "event", timestamp, signature: `v0,ignored v1,${signature}` };

describe("Whatnot webhook verification", () => {
  it("verifies the raw bytes and returns only event identifiers", () => {
    expect(verifyAndParseWhatnotEvent(raw, headers, secret, Number(timestamp) * 1000)).toEqual({ sellerId: "1234567", orderId: "123456", eventId: "event", occurredAt: "2026-10-20T16:00:00.123Z", type: "orders.created" });
  });
  it("rejects altered payloads and stale timestamps", () => {
    expect(() => verifyAndParseWhatnotEvent(Buffer.concat([raw, Buffer.from(" ")]), headers, secret, Number(timestamp) * 1000)).toThrow();
    expect(() => verifyAndParseWhatnotEvent(raw, headers, secret, (Number(timestamp) + 301) * 1000)).toThrow();
  });
});
