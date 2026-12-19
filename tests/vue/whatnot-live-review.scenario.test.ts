import { fireEvent, screen, waitFor } from "@testing-library/vue";
import { reactive } from "vue";
import { beforeEach, expect, test, vi } from "vitest";
import { renderWithApp } from "./render.ts";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), refresh: vi.fn(), ports: { value: {} as any } }));
vi.mock("../../src/components/shell/shellPorts.ts", () => ({ useShellPorts: () => mocks.ports.value }));
vi.mock("../../src/app-core/methods/ui/whatnot/whatnot-http.ts", () => ({ fetchWhatnotJson: mocks.fetch }));
vi.mock("../../src/app-core/methods/ui/whatnot/whatnot-sales-refresh.ts", () => ({ refreshAffectedWhatnotSales: mocks.refresh }));
import WhatnotLiveReview from "../../src/components/windows/whatnot/WhatnotLiveReview.vue";

beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.refresh.mockReset();
  mocks.ports.value = reactive({ activeScopeType: "personal", activeWorkspaceId: null, googleAuthEpoch: 1, googleProfileEmail: "a@example.test", whatnotConnectionSummary: { connected: true }, pullCloudSync: vi.fn().mockResolvedValue({ kind: "confirmed" }), lots: [], lotItems: [], t: (key: string) => key, notify: vi.fn() });
});

test("shows pending live sales and clears the queue when the session changes", async () => {
  mocks.fetch.mockResolvedValue({ ok: true, body: { enabled: true, lines: [{ sellerId: "s", orderId: "o", itemId: "i", title: "Example", quantity: 1, totalCents: 1200, currency: "USD", createdAt: "2026-01-01T00:00:00Z", status: "pending", version: 1 }] } });
  renderWithApp(WhatnotLiveReview);
  await fireEvent.click(await screen.findByRole("button", { name: "whatnotLiveTitle" }));
  expect(await screen.findByText("Example")).toBeInTheDocument();
  mocks.ports.value.googleProfileEmail = "";
  await waitFor(() => expect(screen.queryByRole("button", { name: "whatnotLiveTitle" })).not.toBeInTheDocument());
});

test("retries an applying line using its immutable plan and pulls inventory", async () => {
  const line = { sellerId: "s", orderId: "o", itemId: "i", title: "Retry item", quantity: 1, totalCents: 1200, currency: "USD", createdAt: "2026-01-01T00:00:00Z", status: "applying", version: 4, error: "Interrupted" };
  mocks.fetch.mockImplementation(async (_app: unknown, path: string, _init: RequestInit) => path.endsWith("/resolve")
    ? { ok: true, body: { line } }
    : { ok: true, body: { enabled: true, revision: "r1", lines: [line] } });
  renderWithApp(WhatnotLiveReview);
  await fireEvent.click(await screen.findByRole("button", { name: "whatnotLiveTitle" }));
  expect(await screen.findByText("Interrupted")).toBeInTheDocument();
  await fireEvent.click(screen.getByRole("button", { name: "whatnotLiveRetry" }));
  await waitFor(() => expect(mocks.fetch.mock.calls.some(call => call[1] === "/integrations/whatnot/live/resolve")).toBe(true));
  const request = mocks.fetch.mock.calls.find(call => call[1] === "/integrations/whatnot/live/resolve")!;
  expect(JSON.parse(String(request[2].body))).toMatchObject({ sellerId: "s", orderId: "o", itemId: "i", version: 4, selection: [] });
  await waitFor(() => expect(mocks.ports.value.pullCloudSync).toHaveBeenCalledTimes(2));
});

test("defaults the allocation to the sold quantity", async () => {
  const line = { sellerId: "s", orderId: "o", itemId: "i", title: "Three items", quantity: 3, totalCents: 1200, currency: "USD", createdAt: "2026-01-01T00:00:00Z", status: "pending", version: 1 };
  mocks.fetch.mockResolvedValue({ ok: true, body: { enabled: true, revision: "r1", lines: [line] } });
  renderWithApp(WhatnotLiveReview);
  await fireEvent.click(await screen.findByRole("button", { name: "whatnotLiveTitle" }));
  await fireEvent.click(await screen.findByRole("button", { name: "whatnotLiveMatch" }));
  expect(screen.getByLabelText("whatnotLiveQuantity")).toHaveValue(3);
});

test("shows a rollback error and leaves the line in review", async () => {
  const line = { sellerId: "s", orderId: "o", itemId: "i", title: "Retry item", quantity: 1, totalCents: 1200, currency: "USD", createdAt: "2026-01-01T00:00:00Z", status: "applying", version: 4 };
  const rolledBack = { ...line, status: "pending", version: 5, error: "Inventory changed" };
  mocks.fetch.mockImplementation(async (_app: unknown, path: string, _init: RequestInit) => path.endsWith("/resolve")
    ? { ok: true, body: { line: rolledBack } }
    : { ok: true, body: { enabled: true, revision: "r1", lines: [line] } });
  renderWithApp(WhatnotLiveReview);
  await fireEvent.click(await screen.findByRole("button", { name: "whatnotLiveTitle" }));
  await fireEvent.click(await screen.findByRole("button", { name: "whatnotLiveRetry" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Inventory changed");
});
