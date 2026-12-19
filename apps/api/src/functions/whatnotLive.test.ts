import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HttpRequest } from "@azure/functions";
import { createApiConfig, createHttpRequest, createInvocationContext } from "../test-support/function-test-helpers";
import { HttpError } from "../lib/auth/errors";

const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(), verify: vi.fn(), receive: vi.fn(), process: vi.fn(), review: vi.fn(), resolve: vi.fn(), auth: vi.fn()
}));
vi.mock("@azure/functions", () => ({ app: { http: vi.fn(), timer: vi.fn() } }));
vi.mock("../lib/config", () => ({ getConfig: mocks.getConfig }));
vi.mock("../lib/auth", async () => ({
  HttpError: (await import("../lib/auth/errors")).HttpError,
  consumeAuthResponseHeaders: () => ({}), consumeAuthResponseCookies: () => [], resolveUserId: mocks.auth
}));
vi.mock("../features/whatnot/liveWebhookSignature", () => ({ verifyAndParseWhatnotEvent: mocks.verify }));
vi.mock("../features/whatnot/liveService", () => ({
  receiveLiveEvent: mocks.receive, processLiveReceipt: mocks.process, listLiveReviewForActor: mocks.review, resolveLiveLineForActor: mocks.resolve,
  retryLiveWork: vi.fn(), reconcileLiveOrders: vi.fn()
}));
import { whatnotLiveWebhook, whatnotLiveReview, whatnotLiveResolve } from "./whatnotLive";
const config = createApiConfig({ whatnotWebhookSecret: "test-secret", whatnotLiveStartAt: "2026-12-01T00:00:00Z" });
const event = { sellerId: "seller", orderId: "order", eventId: "event", occurredAt: "2026-12-19T01:00:00Z", type: "orders.created" };
const webhook = () => ({
  ...createHttpRequest({ headers: { "webhook-id": "event", "webhook-timestamp": "123", "webhook-signature": "v1,test" } }),
  arrayBuffer: async () => new TextEncoder().encode('{"signed":true}').buffer
}) as unknown as HttpRequest;
beforeEach(() => {
  vi.resetAllMocks(); mocks.getConfig.mockReturnValue(config); mocks.auth.mockResolvedValue("actor");
  mocks.verify.mockReturnValue(event); mocks.receive.mockResolvedValue({ ...event, scopeKey: "server-scope" });
});
describe("Whatnot live routes", () => {
  it("rejects invalid signatures without persisting anything", async () => {
    mocks.verify.mockImplementation(() => { throw new HttpError(401, "Invalid signature"); });
    expect((await whatnotLiveWebhook(webhook(), createInvocationContext())).status).toBe(401);
    expect(mocks.receive).not.toHaveBeenCalled();
  });
  it("acknowledges durable receipts even if projection fails; no receipt means retry on server error", async () => {
    mocks.process.mockRejectedValue(new Error("inventory temporarily unavailable"));
    expect((await whatnotLiveWebhook(webhook(), createInvocationContext())).status).toBe(202);
    expect(mocks.receive).toHaveBeenCalledWith(config, event);
    expect(mocks.process).toHaveBeenCalledWith(config, expect.objectContaining({ scopeKey: "server-scope" }));
    mocks.receive.mockRejectedValue(new Error("storage unavailable"));
    expect((await whatnotLiveWebhook(webhook(), createInvocationContext())).status).toBe(500);
  });
  it("rejects malformed allocation and unauthenticated lookup before calling the service", async () => {
    const request = createHttpRequest({ body: { sellerId: "seller", orderId: "order", itemId: "item", version: 0, selection: [{ lotId: "1", kind: "single", quantity: 2 }] } });
    expect((await whatnotLiveResolve(request, createInvocationContext())).status).toBe(400);
    expect(mocks.resolve).not.toHaveBeenCalled();
    mocks.auth.mockRejectedValue(new HttpError(401, "Authentication required"));
    expect((await whatnotLiveReview(createHttpRequest({ body: {} }), createInvocationContext())).status).toBe(401);
    expect(mocks.review).not.toHaveBeenCalled();
  });
});
