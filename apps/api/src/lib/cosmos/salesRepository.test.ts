import assert from "node:assert/strict";
import { beforeEach, test, vi } from "vitest";
import type { ApiConfig, SaleDocument } from "../../types";

const {
  getContainersMock,
  isConflictErrorMock,
  isNotFoundErrorMock,
  isPreconditionFailedErrorMock,
  withCosmosRetryMock
} = vi.hoisted(() => ({
  getContainersMock: vi.fn(),
  isConflictErrorMock: vi.fn(),
  isNotFoundErrorMock: vi.fn(),
  isPreconditionFailedErrorMock: vi.fn(),
  withCosmosRetryMock: vi.fn(async <T>(operation: () => Promise<T>) => operation())
}));

vi.mock("./core", () => ({
  getContainers: getContainersMock,
  isConflictError: isConflictErrorMock,
  isNotFoundError: isNotFoundErrorMock,
  isPreconditionFailedError: isPreconditionFailedErrorMock,
  withCosmosRetry: withCosmosRetryMock
}));

import {
  EntityVersionConflictError,
  findSaleDocumentForWhatnotRecovery,
  getLotSalesSyncMeta,
  listSalesForScope,
  listWhatnotSalesForOrderItem,
  listSalesForLot,
  listSyncScopeKeys,
  setSyncScopeEntityModes,
  upsertLotLivePricing
} from "./salesRepository";

function createConfig(): ApiConfig {
  return {
    apiEnv: "dev",
    authBypassDev: true,
    migrationsAdminKey: "",
    googleClientId: "",
    googlePlayPackageName: "io.whatfees",
    googlePlayProProductIds: ["pro_access"],
    googlePlayServiceAccountEmail: "",
    googlePlayServiceAccountPrivateKey: "",
    allowedOrigins: [],
    cosmosEndpoint: "https://example.documents.azure.com:443/",
    cosmosKey: "key",
    cosmosDatabaseId: "whatfees",
    migrationCosmosDatabaseId: "whatfees",
    entitlementsContainerId: "entitlements",
    syncContainerId: "sync_data",
    migrationRunsContainerId: "migration_runs"
  };
}

function createSyncSnapshotsContainer() {
  return {
    items: {
      create: vi.fn(),
      query: vi.fn(),
      upsert: vi.fn()
    },
    item: vi.fn()
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  isNotFoundErrorMock.mockImplementation((error: unknown) => {
    const statusCode = (error as { statusCode?: unknown })?.statusCode;
    return statusCode === 404;
  });
  isConflictErrorMock.mockImplementation((error: unknown) => {
    const statusCode = (error as { statusCode?: unknown })?.statusCode;
    return statusCode === 409;
  });
  isPreconditionFailedErrorMock.mockImplementation((error: unknown) => {
    const statusCode = (error as { statusCode?: unknown })?.statusCode;
    return statusCode === 412;
  });
});

test("listSalesForLot filters invalid docs and sorts by date then sale id", async () => {
  const syncSnapshots = createSyncSnapshotsContainer();
  syncSnapshots.items = {
    ...syncSnapshots.items,
    query: vi.fn().mockReturnValue({
      fetchAll: vi.fn().mockResolvedValue({
        resources: [
          {
            id: "sale:user-1:lot-1:sale-b",
            docType: "sale",
            userId: "user-1",
            scopeKey: "user-1",
            lotId: "lot-1",
            saleId: "sale-b",
            sale: { date: "2026-03-18" },
            version: 1,
            updatedAt: "2026-03-18T00:00:00.000Z",
            updatedBy: "user-1",
            mutationId: "m-1",
            deletedAt: null
          },
          {
            id: "sale:user-1:lot-1:sale-a",
            docType: "sale",
            userId: "user-1",
            scopeKey: "user-1",
            lotId: "lot-1",
            saleId: "sale-a",
            sale: { date: "2026-03-18" },
            version: 1,
            updatedAt: "2026-03-18T00:00:00.000Z",
            updatedBy: "user-1",
            mutationId: "m-2",
            deletedAt: null
          },
          {
            id: "ignored",
            docType: "sync_meta"
          },
          {
            id: "sale:user-1:lot-1:sale-old",
            docType: "sale",
            userId: "user-1",
            scopeKey: "user-1",
            lotId: "lot-1",
            saleId: "sale-old",
            sale: { date: "2026-03-17" },
            version: 1,
            updatedAt: "2026-03-18T00:00:00.000Z",
            updatedBy: "user-1",
            mutationId: "m-3",
            deletedAt: null
          }
        ]
      })
    })
  };
  getContainersMock.mockReturnValue({ syncSnapshots });

  const result = await listSalesForLot(createConfig(), "user-1", "lot-1");

  assert.deepEqual(
    result.map((entry) => entry.saleId),
    ["sale-old", "sale-a", "sale-b"]
  );
});

test("listSalesForScope filters by requested lot ids and sorts by lot then date then sale id", async () => {
  const syncSnapshots = createSyncSnapshotsContainer();
  syncSnapshots.items = {
    ...syncSnapshots.items,
    query: vi.fn().mockReturnValue({
      fetchAll: vi.fn().mockResolvedValue({
        resources: [
          {
            id: "sale:user-1:lot-2:sale-b",
            docType: "sale",
            userId: "user-1",
            scopeKey: "user-1",
            lotId: "lot-2",
            saleId: "sale-b",
            sale: { date: "2026-03-18" },
            version: 1,
            updatedAt: "2026-03-18T00:00:00.000Z",
            updatedBy: "user-1",
            mutationId: "m-1",
            deletedAt: null
          },
          {
            id: "sale:user-1:lot-1:sale-a",
            docType: "sale",
            userId: "user-1",
            scopeKey: "user-1",
            lotId: "lot-1",
            saleId: "sale-a",
            sale: { date: "2026-03-17" },
            version: 1,
            updatedAt: "2026-03-18T00:00:00.000Z",
            updatedBy: "user-1",
            mutationId: "m-2",
            deletedAt: null
          },
          {
            id: "sale:user-1:lot-2:sale-a",
            docType: "sale",
            userId: "user-1",
            scopeKey: "user-1",
            lotId: "lot-2",
            saleId: "sale-a",
            sale: { date: "2026-03-18" },
            version: 1,
            updatedAt: "2026-03-18T00:00:00.000Z",
            updatedBy: "user-1",
            mutationId: "m-3",
            deletedAt: null
          }
        ]
      })
    })
  };
  getContainersMock.mockReturnValue({ syncSnapshots });

  const result = await listSalesForScope(createConfig(), "user-1", ["lot-2", "lot-1", "lot-2"]);

  assert.equal(syncSnapshots.items.query.mock.calls[0]?.[0]?.parameters?.[2]?.name, "@lotIds");
  assert.deepEqual(syncSnapshots.items.query.mock.calls[0]?.[0]?.parameters?.[2]?.value, ["lot-2", "lot-1"]);
  assert.deepEqual(
    result.map((entry) => `${entry.lotId}:${entry.saleId}`),
    ["lot-1:sale-a", "lot-2:sale-a", "lot-2:sale-b"]
  );
});

test("getLotSalesSyncMeta returns active count plus latest mutation time for a lot", async () => {
  const syncSnapshots = createSyncSnapshotsContainer();
  syncSnapshots.items = {
    ...syncSnapshots.items,
    query: vi.fn()
      .mockReturnValueOnce({
        fetchAll: vi.fn().mockResolvedValue({
          resources: [2]
        })
      })
      .mockReturnValueOnce({
        fetchAll: vi.fn().mockResolvedValue({
          resources: ["2026-03-18T12:34:56.000Z"]
        })
      })
  };
  getContainersMock.mockReturnValue({ syncSnapshots });

  const result = await getLotSalesSyncMeta(createConfig(), "user-1", "lot-9");

  assert.equal(syncSnapshots.items.query.mock.calls.length, 2);
  assert.equal(syncSnapshots.items.query.mock.calls[0]?.[0]?.parameters?.[2]?.value, "lot-9");
  assert.equal(syncSnapshots.items.query.mock.calls[1]?.[0]?.parameters?.[2]?.value, "lot-9");
  assert.deepEqual(result, {
    activeCount: 2,
    latestUpdatedAt: "2026-03-18T12:34:56.000Z"
  });
});

test("upsertLotLivePricing rejects stale base versions", async () => {
  const syncSnapshots = createSyncSnapshotsContainer();
  syncSnapshots.item.mockReturnValue({
    read: vi.fn().mockResolvedValue({
      resource: {
        id: "lot_live_pricing:user-1:lot-1",
        docType: "lot_live_pricing",
        userId: "user-1",
        scopeKey: "user-1",
        lotId: "lot-1",
        livePackPrice: 1,
        liveBoxPriceSell: 2,
        liveSpotPrice: 3,
        version: 4,
        updatedAt: "2026-03-18T00:00:00.000Z",
        updatedBy: "user-1",
        mutationId: "m-1"
      }
    })
  });
  getContainersMock.mockReturnValue({ syncSnapshots });

  await assert.rejects(
    () => upsertLotLivePricing(createConfig(), {
      scopeKey: "user-1",
      lotId: "lot-1",
      livePackPrice: 4,
      liveBoxPriceSell: 5,
      liveSpotPrice: 6,
      updatedBy: "user-1",
      mutationId: "m-2",
      baseVersion: 2
    }),
    (error: unknown) => {
      assert.ok(error instanceof EntityVersionConflictError);
      assert.equal(error.message, "Live pricing changed since it was last loaded.");
      return true;
    }
  );
});

test("upsertLotLivePricing creates new rows and replaces existing rows with Cosmos CAS", async () => {
  const syncSnapshots = createSyncSnapshotsContainer();
  const existingPricing = {
    id: "lot_live_pricing:user-1:lot-1",
    docType: "lot_live_pricing",
    userId: "user-1",
    scopeKey: "user-1",
    lotId: "lot-1",
    livePackPrice: 1,
    liveBoxPriceSell: 2,
    liveSpotPrice: 3,
    version: 4,
    updatedAt: "2026-03-18T00:00:00.000Z",
    updatedBy: "user-1",
    mutationId: "m-1",
    _etag: "etag-live-4"
  };
  const replace = vi.fn(async (document, _options?: unknown) => ({ resource: document }));
  syncSnapshots.item
    .mockReturnValueOnce({
      read: vi.fn().mockRejectedValue({ statusCode: 404 })
    })
    .mockReturnValue({
      read: vi.fn().mockResolvedValue({ resource: existingPricing }),
      replace
    });
  syncSnapshots.items.create.mockImplementation(async (document) => ({ resource: document }));
  getContainersMock.mockReturnValue({ syncSnapshots });

  const created = await upsertLotLivePricing(createConfig(), {
    scopeKey: "user-1",
    lotId: "lot-1",
    livePackPrice: 4,
    liveBoxPriceSell: 5,
    liveSpotPrice: 6,
    updatedBy: "user-1",
    mutationId: "m-2",
    baseVersion: 0
  });

  assert.equal(created.version, 1);
  assert.equal(syncSnapshots.items.create.mock.calls.length, 1);
  assert.equal(syncSnapshots.items.upsert.mock.calls.length, 0);

  const updated = await upsertLotLivePricing(createConfig(), {
    scopeKey: "user-1",
    lotId: "lot-1",
    livePackPrice: 7,
    liveBoxPriceSell: 8,
    liveSpotPrice: 9,
    updatedBy: "user-1",
    mutationId: "m-3",
    baseVersion: 4
  });

  assert.equal(updated.version, 5);
  assert.equal(replace.mock.calls.length, 1);
  const replaceOptions = replace.mock.calls[0]?.[1] as {
    accessCondition?: { condition?: string };
  } | undefined;
  assert.equal(replaceOptions?.accessCondition?.condition, "etag-live-4");

  replace.mockRejectedValueOnce({ statusCode: 412 });
  await assert.rejects(
    () => upsertLotLivePricing(createConfig(), {
      scopeKey: "user-1",
      lotId: "lot-1",
      livePackPrice: 10,
      liveBoxPriceSell: 11,
      liveSpotPrice: 12,
      updatedBy: "user-1",
      mutationId: "m-4",
      baseVersion: 4
    }),
    (error: unknown) => {
      assert.ok(error instanceof EntityVersionConflictError);
      assert.equal(error.message, "Live pricing changed since it was last loaded.");
      return true;
    }
  );
});

test("setSyncScopeEntityModes preserves the existing sync meta version", async () => {
  const syncSnapshots = createSyncSnapshotsContainer();
  syncSnapshots.item.mockReturnValue({
    read: vi.fn().mockResolvedValue({
      resource: {
        id: "sync:meta:user-1",
        docType: "sync_meta",
        userId: "user-1",
        version: 7,
        updatedAt: "2026-03-17T00:00:00.000Z",
        salesMode: "snapshot",
        livePricingMode: "lot_defaults"
      }
    })
  });
  syncSnapshots.items.upsert.mockImplementation(async (document) => ({
    resource: document
  }));
  getContainersMock.mockReturnValue({ syncSnapshots });

  const result = await setSyncScopeEntityModes(createConfig(), {
    scopeKey: "user-1",
    updatedAt: "2026-03-18T00:00:00.000Z",
    salesMode: "entity",
    livePricingMode: "entity"
  });

  assert.equal(result.version, 7);
  assert.equal(result.salesMode, "entity");
  assert.equal(result.livePricingMode, "entity");
});

test("setSyncScopeEntityModes preserves wheel config metadata on sync_meta", async () => {
  const syncSnapshots = createSyncSnapshotsContainer();
  syncSnapshots.item.mockReturnValue({
    read: vi.fn().mockResolvedValue({
      resource: {
        id: "sync:meta:user-1",
        docType: "sync_meta",
        userId: "user-1",
        version: 7,
        updatedAt: "2026-03-17T00:00:00.000Z",
        wheelConfigs: [{ id: 42, name: "Wheel A" }],
        activeWheelConfigId: 42,
        salesMode: "snapshot",
        livePricingMode: "lot_defaults"
      }
    })
  });
  syncSnapshots.items.upsert.mockImplementation(async (document) => ({
    resource: document
  }));
  getContainersMock.mockReturnValue({ syncSnapshots });

  const result = await setSyncScopeEntityModes(createConfig(), {
    scopeKey: "user-1",
    updatedAt: "2026-03-18T00:00:00.000Z",
    salesMode: "entity",
    livePricingMode: "entity"
  });

  assert.deepEqual(syncSnapshots.items.upsert.mock.calls[0]?.[0]?.wheelConfigs, [{ id: 42, name: "Wheel A" }]);
  assert.equal(syncSnapshots.items.upsert.mock.calls[0]?.[0]?.activeWheelConfigId, 42);
  assert.deepEqual(result.wheelConfigs, [{ id: 42, name: "Wheel A" }]);
  assert.equal(result.activeWheelConfigId, 42);
});

test("listSyncScopeKeys de-duplicates and sorts scope keys", async () => {
  const syncSnapshots = createSyncSnapshotsContainer();
  syncSnapshots.items = {
    ...syncSnapshots.items,
    query: vi.fn().mockReturnValue({
      fetchAll: vi.fn().mockResolvedValue({
        resources: [
          { userId: "ws:team-b" },
          { userId: "user-1" },
          { userId: "ws:team-b" },
          { userId: " " }
        ]
      })
    })
  };
  getContainersMock.mockReturnValue({ syncSnapshots });

  const result = await listSyncScopeKeys(createConfig());

  assert.deepEqual(result, ["user-1", "ws:team-b"]);
});

test("findSaleDocumentForWhatnotRecovery requires the current mutation and external identity without rewriting sales", async () => {
  const syncSnapshots = createSyncSnapshotsContainer();
  const existing: SaleDocument = {
    id: "sale:user-1:8:12",
    docType: "sale",
    userId: "user-1",
    scopeKey: "user-1",
    lotId: "8",
    saleId: "12",
    sale: {
      id: 12,
      externalProvider: "whatnot",
      externalAccountId: "seller-1",
      externalOrderId: "order-1",
      externalOrderItemId: "item-1"
    },
    version: 3,
    updatedAt: "2026-04-11T12:00:00.000Z",
    updatedBy: "user-1",
    mutationId: "whatnot_import:batch-1:order-1:item-1",
    deletedAt: null
  };
  syncSnapshots.items.query.mockReturnValue({
    fetchAll: vi.fn().mockResolvedValue({ resources: [existing] })
  });
  getContainersMock.mockReturnValue({ syncSnapshots });

  const result = await findSaleDocumentForWhatnotRecovery(createConfig(), {
    scopeKey: " user-1 ",
    mutationId: " whatnot_import:batch-1:order-1:item-1 ",
    externalAccountId: "seller-1",
    externalOrderId: "order-1",
    externalOrderItemId: "item-1"
  });

  assert.equal(result, existing);
  assert.equal(syncSnapshots.items.query.mock.calls[0]?.[1]?.partitionKey, "user-1");
  assert.equal(syncSnapshots.items.query.mock.calls[0]?.[1]?.maxItemCount, 2);
  const query = String(syncSnapshots.items.query.mock.calls[0]?.[0]?.query ?? "");
  assert.match(query, /c\.mutationId = @mutationId/);
  assert.match(query, /AND c\.sale\.externalOrderItemId = @externalOrderItemId/);
  assert.equal(syncSnapshots.items.create.mock.calls.length, 0);
});

test("findSaleDocumentForWhatnotRecovery can adopt exact Whatnot identity after a later mutation", async () => {
  const syncSnapshots = createSyncSnapshotsContainer();
  syncSnapshots.items.query.mockReturnValue({
    fetchAll: vi.fn().mockResolvedValue({ resources: [] })
  });
  getContainersMock.mockReturnValue({ syncSnapshots });

  await findSaleDocumentForWhatnotRecovery(createConfig(), {
    scopeKey: "user-1",
    mutationId: "whatnot_import:batch-1:order-1:item-1",
    externalAccountId: "seller-1",
    externalOrderId: "order-1",
    externalOrderItemId: "item-1",
    allowExternalIdentityMatch: true
  });

  const query = String(syncSnapshots.items.query.mock.calls[0]?.[0]?.query ?? "");
  assert.match(query, /c\.mutationId = @mutationId OR/);
  assert.match(query, /c\.sale\.externalOrderItemId = @externalOrderItemId/);
});


test("Whatnot item lookup queries direct and merged identities within the scope partition", async () => {
  const syncSnapshots = createSyncSnapshotsContainer();
  syncSnapshots.items = { ...syncSnapshots.items, query: vi.fn().mockReturnValue({ fetchAll: vi.fn().mockResolvedValue({ resources: [] }) }) };
  getContainersMock.mockReturnValue({ syncSnapshots });
  await listWhatnotSalesForOrderItem(createConfig(), "user-1", "order", "item");
  const [query, options] = syncSnapshots.items.query.mock.calls[0];
  assert.match(query.query, /externalOrderItemId/);
  assert.match(query.query, /EXISTS.*externalTransactionRefs/s);
  assert.match(query.query, /deletedAt/);
  assert.deepEqual(options, { partitionKey: "user-1" });
  assert.deepEqual(query.parameters.slice(-2), [{ name: "@orderId", value: "order" }, { name: "@itemId", value: "item" }]);
});
