import {
  getMigrationMarker,
  upsertMigrationMarker
} from "../../cosmos/migrationRepository";
import type { UpsertMigrationMarkerInput } from "../../cosmos/migrationRepository";
import {
  getEffectiveSyncSnapshot
} from "../../cosmos/syncSnapshotRepository";
import {
  listSyncScopeKeys,
  setSyncScopeEntityModes,
  upsertLotLivePricing,
  upsertSaleDocument
} from "../../cosmos/salesRepository";
import type { ApiConfig, MigrationMarkerDocument, SyncSnapshotDocument } from "../../../types";
import type { MigrationContext, MigrationDefinition } from "../types";

type MigrationMarkerReader = (
  config: ApiConfig,
  migrationId: string
) => Promise<MigrationMarkerDocument | null>;

type MigrationMarkerWriter = (
  config: ApiConfig,
  input: UpsertMigrationMarkerInput
) => Promise<MigrationMarkerDocument>;

type ScopeKeyLister = (config: ApiConfig) => Promise<string[]>;
type SnapshotReader = (
  config: ApiConfig,
  scopeKey: string
) => Promise<SyncSnapshotDocument | null>;

type SaleWriter = typeof upsertSaleDocument;
type LivePricingWriter = typeof upsertLotLivePricing;
type ModeWriter = typeof setSyncScopeEntityModes;

const MIGRATION_ID = "sales_live_entity_migration";

function normalizeLotId(rawId: unknown): string {
  return String(rawId ?? "").trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function createSaleMutationId(scopeKey: string, lotId: string, saleId: string): string {
  return `${MIGRATION_ID}:sale:${scopeKey}:${lotId}:${saleId}`;
}

function createLiveMutationId(scopeKey: string, lotId: string): string {
  return `${MIGRATION_ID}:live:${scopeKey}:${lotId}`;
}

function countLotSales(snapshot: SyncSnapshotDocument, lot: unknown): { saleCount: number; skippedSales: number } {
  if (!isRecord(lot)) return { saleCount: 0, skippedSales: 0 };
  const lotId = normalizeLotId(lot.id);
  if (!lotId) return { saleCount: 0, skippedSales: 0 };
  const lotSales = Array.isArray(snapshot.salesByLot[lotId]) ? snapshot.salesByLot[lotId] : [];
  let saleCount = 0;
  let skippedSales = 0;
  for (const sale of lotSales) {
    const saleId = normalizeLotId(isRecord(sale) ? sale.id : "");
    if (saleId) saleCount += 1;
    else skippedSales += 1;
  }
  return { saleCount, skippedSales };
}

function countSnapshot(snapshot: SyncSnapshotDocument | null): {
  lotCount: number;
  saleCount: number;
  livePricingCount: number;
  skippedSales: number;
} {
  if (!snapshot) {
    return {
      lotCount: 0,
      saleCount: 0,
      livePricingCount: 0,
      skippedSales: 0
    };
  }

  let saleCount = 0;
  let skippedSales = 0;
  const lots = Array.isArray(snapshot.lots) ? snapshot.lots : [];
  for (const lot of lots) {
    const counts = countLotSales(snapshot, lot);
    saleCount += counts.saleCount;
    skippedSales += counts.skippedSales;
  }

  return {
    lotCount: lots.length,
    saleCount,
    livePricingCount: lots.length,
    skippedSales
  };
}

type MigrationDependencies = {
  readMarker: MigrationMarkerReader;
  writeMarker: MigrationMarkerWriter;
  listScopes: ScopeKeyLister;
  readSnapshot: SnapshotReader;
  writeSale: SaleWriter;
  writeLivePricing: LivePricingWriter;
  writeModes: ModeWriter;
};

export function createSalesLiveEntityMigration({
  readMarker = getMigrationMarker,
  writeMarker = upsertMigrationMarker,
  listScopes = listSyncScopeKeys,
  readSnapshot = getEffectiveSyncSnapshot,
  writeSale = upsertSaleDocument,
  writeLivePricing = upsertLotLivePricing,
  writeModes = setSyncScopeEntityModes
}: Partial<MigrationDependencies> = {}): MigrationDefinition {

  return {
    id: MIGRATION_ID,
    description: "Migrates snapshot sales and saved live pricing into entity documents.",
    rerunPolicy: "once",
    async analyze(context) {
      const marker = await readMarker(context.config, MIGRATION_ID);
      const scopeKeys = await listScopes(context.config);
      let scopeCount = 0;
      let lotCount = 0;
      let saleCount = 0;
      let livePricingCount = 0;
      let skippedSales = 0;

      for (const scopeKey of scopeKeys) {
        const snapshot = await readSnapshot(context.config, scopeKey);
        const counts = countSnapshot(snapshot);
        if (counts.lotCount === 0 && counts.saleCount === 0) {
          continue;
        }
        scopeCount += 1;
        lotCount += counts.lotCount;
        saleCount += counts.saleCount;
        livePricingCount += counts.livePricingCount;
        skippedSales += counts.skippedSales;
      }

      return {
        migrationId: MIGRATION_ID,
        alreadyApplied: marker != null,
        markerExists: marker != null,
        previousRunId: marker?.lastRunId ?? null,
        scopeCount,
        lotCount,
        saleCount,
        livePricingCount,
        skippedSales,
        analyzedAt: new Date().toISOString()
      };
    },
    async apply(context, plan) {
      const scopeKeys = await listScopes(context.config);
      let migratedScopes = 0;
      let migratedSales = 0;
      let migratedLivePricing = 0;
      let skippedSales = 0;

      for (const scopeKey of scopeKeys) {
        const snapshot = await readSnapshot(context.config, scopeKey);
        if (!snapshot) continue;

        const lots = Array.isArray(snapshot.lots) ? snapshot.lots : [];
        if (lots.length === 0 && Object.keys(snapshot.salesByLot ?? {}).length === 0) {
          continue;
        }

        let wroteScope = false;
        for (const lot of lots) {
          const counts = await migrateLot({ writeSale, writeLivePricing }, context, scopeKey, snapshot, lot);
          migratedSales += counts.migratedSales;
          migratedLivePricing += counts.migratedLivePricing;
          skippedSales += counts.skippedSales;
          if (counts.migratedLivePricing > 0) wroteScope = true;
        }

        if (wroteScope) {
          await writeModes(context.config, {
            scopeKey,
            updatedAt: new Date().toISOString(),
            salesMode: "entity",
            livePricingMode: "entity"
          });
          migratedScopes += 1;
        }
      }

      const result = {
        migrationId: MIGRATION_ID,
        migratedScopes,
        migratedSales,
        migratedLivePricing,
        skippedSales,
        previousMarkerExists: Boolean((plan as { markerExists?: unknown }).markerExists)
      };

      const marker = await writeMarker(context.config, {
        migrationId: MIGRATION_ID,
        runId: context.runId,
        triggeredByUserId: context.triggeredByUserId,
        note: context.note,
        result
      });

      return {
        ...result,
        markerId: marker.id,
        markerUpdatedAt: marker.updatedAt
      };
    }
  };
}

async function migrateLot(
{ writeSale, writeLivePricing }: Pick<MigrationDependencies, "writeSale" | "writeLivePricing">,
context: MigrationContext, scopeKey: string, snapshot: SyncSnapshotDocument, lot: unknown
) {
  if (!isRecord(lot)) return { migratedSales: 0, migratedLivePricing: 0, skippedSales: 0 };
  const lotId = normalizeLotId(lot.id);
  if (!lotId) return { migratedSales: 0, migratedLivePricing: 0, skippedSales: 0 };
  await writeLivePricing(context.config, {
    scopeKey, lotId,
    liveSpotPrice: Number(lot.spotPrice) || 0,
    liveBoxPriceSell: Number(lot.boxPriceSell) || 0,
    livePackPrice: Number(lot.packPrice) || 0,
    updatedBy: context.triggeredByUserId,
    mutationId: createLiveMutationId(scopeKey, lotId)
  });
  let migratedSales = 0;
  let skippedSales = 0;
  const lotSales = Array.isArray(snapshot.salesByLot[lotId]) ? snapshot.salesByLot[lotId] : [];
  for (const sale of lotSales) {
    const saleId = normalizeLotId(isRecord(sale) ? sale.id : "");
    if (!saleId) {
      skippedSales += 1;
      continue;
    }
    await writeSale(context.config, {
      scopeKey, lotId, saleId, sale,
      updatedBy: context.triggeredByUserId,
      mutationId: createSaleMutationId(scopeKey, lotId, saleId)
    });
    migratedSales += 1;
  }
  return { migratedSales, migratedLivePricing: 1, skippedSales };
}


export const salesLiveEntityMigration = createSalesLiveEntityMigration();
