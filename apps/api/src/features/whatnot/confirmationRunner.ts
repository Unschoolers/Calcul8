import { HttpError } from "../../lib/auth";
import {
  EntityVersionConflictError,
  findSaleDocumentForWhatnotRecovery,
  getSaleDocument,
  upsertSaleDocument
} from "../../lib/cosmos/salesRepository";
import {
  checkpointWhatnotImportOperation,
  getWhatnotSaleImportMappingByExternalSaleKeyHash,
  upsertWhatnotSaleImportMapping,
  upsertWhatnotTargetMapping
} from "../../lib/cosmos/whatnotRepository";
import {
  buildWhatnotRememberedMatchKeys,
  hashWhatnotExternalSaleKey,
  hashWhatnotMatchKey
} from "../../lib/whatnot";
import type { ApiConfig, WhatnotImportBatchDocument, WhatnotMappedSaleType } from "../../types";
import { buildGroupedImportRow } from "./importGrouping";
import { buildImportedSalePayload, buildMergedManualSalePayload } from "./saleBuilders";
import type { WhatnotConfirmationRuntimeOperation } from "./confirmationPlan";
import { normalizeId } from "./serviceCore";
import { renewConfirmationLease } from "./confirmationRecovery";

export interface WhatnotConfirmationRunResult {
  batch: WhatnotImportBatchDocument;
  importedCount: number;
  updatedCount: number;
  skippedCount: number;
}

function saleMatchesPlannedExternalIdentity(
  saleDocument: Awaited<ReturnType<typeof getSaleDocument>>,
  plannedHashes: readonly string[]
): boolean {
  if (!saleDocument || !saleDocument.sale || typeof saleDocument.sale !== "object") return false;
  const sale = saleDocument.sale as {
    externalProvider?: unknown;
    externalAccountId?: unknown;
    externalOrderId?: unknown;
    externalOrderItemId?: unknown;
    externalTransactionRefs?: unknown;
  };
  const hashes = new Set<string>();
  if (sale.externalProvider === "whatnot") {
    hashes.add(hashWhatnotExternalSaleKey(
      String(sale.externalAccountId ?? ""),
      String(sale.externalOrderId ?? ""),
      String(sale.externalOrderItemId ?? "")
    ));
  }
  if (Array.isArray(sale.externalTransactionRefs)) {
    for (const rawRef of sale.externalTransactionRefs) {
      if (!rawRef || typeof rawRef !== "object") continue;
      const ref = rawRef as { provider?: unknown; accountId?: unknown; orderId?: unknown; orderItemId?: unknown };
      if (ref.provider !== "whatnot") continue;
      hashes.add(hashWhatnotExternalSaleKey(
        String(ref.accountId ?? ""),
        String(ref.orderId ?? ""),
        String(ref.orderItemId ?? "")
      ));
    }
  }
  return plannedHashes.some((hash) => hashes.has(hash));
}

function saleMatchesPlannedBase(
  plannedSale: Awaited<ReturnType<typeof getSaleDocument>>,
  plan: WhatnotConfirmationRuntimeOperation["plan"]
): boolean {
  return plannedSale
    ? plannedSale.version === (plan.expectedSaleVersion ?? 0)
      && normalizeId(plannedSale.mutationId) === normalizeId(plan.expectedSaleMutationId)
    : (plan.expectedSaleVersion ?? 0) === 0;
}

function assertRtyhPacksCount(operation: WhatnotConfirmationRuntimeOperation): void {
  const decision = operation.decision;
  const targetSaleType = operation.plan.targetSaleType ?? "pack";
  if (decision && operation.plan.updateMode !== "manual" && targetSaleType === "rtyh"
    && (!Number.isFinite(Number(decision.packsCount)) || Number(decision.packsCount) <= 0)) {
    throw new HttpError(400, `RTYH rows require packs sold for row ${operation.rows[0]!.rowId}.`);
  }
}

type ConfirmationRunInput = {
  actorUserId: string;
  scopeKey: string;
  batch: WhatnotImportBatchDocument;
  attemptId: string;
  operations: readonly WhatnotConfirmationRuntimeOperation[];
  leaseMs: number;
  onPhase(operationKey: string, phase: string): void;
};

type ConfirmationRunState = WhatnotConfirmationRunResult;

function createSaleRecovery(config: ApiConfig, input: ConfirmationRunInput, state: ConfirmationRunState) {
  const recoverNewSale = async (
    operation: WhatnotConfirmationRuntimeOperation,
    lotId: string,
    saleIdNumber: number,
    plannedSale: Awaited<ReturnType<typeof getSaleDocument>>,
    hasPersistedOperationMapping: boolean
  ): Promise<boolean> => {
    const row = operation.rows[0]!;
    input.onPhase(operation.plan.operationKey, "sale_recovery");
    const recoveredSale = await findSaleDocumentForWhatnotRecovery(config, {
      scopeKey: input.scopeKey, mutationId: operation.plan.mutationId,
      externalAccountId: row.externalAccountId, externalOrderId: row.externalOrderId,
      externalOrderItemId: row.externalOrderItemId, allowExternalIdentityMatch: true
    });
    if (recoveredSale) {
      if (normalizeId(recoveredSale.lotId) !== normalizeId(lotId) || normalizeId(recoveredSale.saleId) !== String(saleIdNumber)) {
        throw new HttpError(409, "A recovered Whatnot sale belongs to a different planned identity.", "RECOVERY_CONFLICT");
      }
      return false;
    }
    if (plannedSale || hasPersistedOperationMapping) {
      throw new HttpError(409, "The planned Whatnot sale changed or was removed before recovery completed.", "RECOVERY_CONFLICT");
    }
    return true;
  };

  const shouldWritePlannedSale = async (
    operation: WhatnotConfirmationRuntimeOperation,
    lotId: string,
    saleIdNumber: number
  ): Promise<boolean> => {
    const operationKey = operation.plan.operationKey;
    const mutationId = operation.plan.mutationId;
    const updateMode = operation.plan.updateMode;
    const isRecoveryAttempt = (state.batch.confirmationAttempt?.attemptNumber ?? 1) > 1;
    const plannedSale = await getSaleDocument(config, input.scopeKey, lotId, String(saleIdNumber));
    const operationMappings = isRecoveryAttempt
      ? await Promise.all(operation.rows.map((candidate) => getWhatnotSaleImportMappingByExternalSaleKeyHash(
        config,
        input.scopeKey,
        hashWhatnotExternalSaleKey(candidate.externalAccountId, candidate.externalOrderId, candidate.externalOrderItemId)
      )))
      : [];
    const hasPersistedOperationMapping = operationMappings.some((mapping) =>
      mapping?.importBatchId === state.batch.batchId && mapping.importOperationKey === operationKey
    );

    if (!isRecoveryAttempt) {
      if (updateMode === "new" && plannedSale && plannedSale.mutationId !== mutationId) {
        throw new HttpError(409, "The planned Whatnot sale ID is already in use.", "RECOVERY_CONFLICT");
      }
      return true;
    }
    if (operation.plan.saleWriteProven) {
      if (!saleMatchesPlannedExternalIdentity(plannedSale, operation.plan.externalSaleKeyHashes)) {
        throw new HttpError(409, "The recovered Whatnot sale identity no longer matches the immutable plan.", "RECOVERY_CONFLICT");
      }
      return false;
    }
    if (plannedSale?.mutationId === mutationId) return false;
    // A durable mapping proves the write completed, so preserve any later seller edits.
    if (updateMode !== "new" && hasPersistedOperationMapping) return false;
    if (updateMode !== "new") {
      if (!saleMatchesPlannedBase(plannedSale, operation.plan)) {
        throw new HttpError(409, "The planned Whatnot target changed before the update could be recovered.", "RECOVERY_CONFLICT");
      }
      return true;
    }
    return recoverNewSale(operation, lotId, saleIdNumber, plannedSale, hasPersistedOperationMapping);

  };

  return shouldWritePlannedSale;
}

function createMappingWriter(
  config: ApiConfig, input: ConfirmationRunInput, state: ConfirmationRunState,
  renewLease: (operationKey: string, phase: string) => Promise<void>
) {
  const writeOperationMappings = async (
    operation: WhatnotConfirmationRuntimeOperation,
    lotId: string,
    saleIdNumber: number,
    targetSaleType: WhatnotMappedSaleType
  ): Promise<void> => {
    const operationKey = operation.plan.operationKey;
    for (const mappingRow of operation.rows) {
      await renewLease(operationKey, "sale_mapping");
      await upsertWhatnotSaleImportMapping(config, {
        docType: "sale_import_mapping",
        scopeKey: input.scopeKey,
        externalSaleKeyHash: hashWhatnotExternalSaleKey(
          mappingRow.externalAccountId,
          mappingRow.externalOrderId,
          mappingRow.externalOrderItemId
        ),
        provider: "whatnot",
        externalAccountId: mappingRow.externalAccountId,
        externalSaleId: mappingRow.externalSaleId,
        externalOrderId: mappingRow.externalOrderId,
        externalOrderItemId: mappingRow.externalOrderItemId,
        lotId: lotId,
        saleId: String(saleIdNumber),
        payloadFingerprint: mappingRow.payloadFingerprint,
        importBatchId: state.batch.batchId,
        importOperationKey: operationKey,
        updatedAt: new Date().toISOString()
      });
    }

    const writtenMatchHashes = new Set<string>();
    for (const mappingRow of operation.rows) {
      for (const matchKey of buildWhatnotRememberedMatchKeys(mappingRow)) {
        const matchKeyHash = hashWhatnotMatchKey(matchKey);
        if (writtenMatchHashes.has(matchKeyHash)) continue;
        writtenMatchHashes.add(matchKeyHash);
        await renewLease(operationKey, "target_mapping");
        await upsertWhatnotTargetMapping(config, {
          scopeKey: input.scopeKey,
          matchKeyHash,
          docType: "whatnot_target_mapping",
          provider: "whatnot",
          externalAccountId: mappingRow.externalAccountId,
          matchKey,
          lotId: lotId,
          saleType: targetSaleType,
          updatedAt: new Date().toISOString(),
          confirmedByUserId: input.actorUserId
        });
      }
    }

  };

  return writeOperationMappings;
}

export async function runWhatnotConfirmationPlan(
  config: ApiConfig,
  input: ConfirmationRunInput
): Promise<WhatnotConfirmationRunResult> {
  const state: ConfirmationRunState = { batch: input.batch, importedCount: 0, updatedCount: 0, skippedCount: 0 };
  const renewLease = async (operationKey: string, phase: string): Promise<void> => {
    input.onPhase(operationKey, phase);
    state.batch = await renewConfirmationLease(config, {
      scopeKey: input.scopeKey, batchId: state.batch.batchId,
      attemptId: input.attemptId, leaseMs: input.leaseMs
    });
  };

  const shouldWritePlannedSale = createSaleRecovery(config, input, state);

  const writeOperationMappings = createMappingWriter(config, input, state, renewLease);

  const countOutcome = (outcome: WhatnotConfirmationRuntimeOperation["plan"]["outcome"]): void => {
    if (outcome === "imported") state.importedCount += 1;
    else if (outcome === "updated") state.updatedCount += 1;
    else state.skippedCount += 1;
  };

  const runOperation = async (operation: WhatnotConfirmationRuntimeOperation): Promise<void> => {
    const row = operation.rows[0]!;
    const decision = operation.decision;
    const operationKey = operation.plan.operationKey;
    const completedOperation = state.batch.confirmationProgress?.[operationKey];
    if (completedOperation) {
      countOutcome(completedOperation.outcome);
      return;
    }

    if (operation.plan.updateMode === "skip") {
      await renewLease(operationKey, "checkpoint");
      state.batch = await checkpointWhatnotImportOperation(config, {
        scopeKey: input.scopeKey,
        batchId: state.batch.batchId,
        attemptId: input.attemptId,
        operationKey,
        outcome: "skipped",
        completedAt: new Date().toISOString(),
        leaseExpiresAt: new Date(Date.now() + input.leaseMs).toISOString()
      });
      state.skippedCount += 1;
      return;
    }
    if (!decision || !operation.lot || !operation.plan.saleId || !operation.plan.lotId) {
      throw new HttpError(409, "Stored Whatnot confirmation plan is incomplete.", "RECOVERY_CONFLICT");
    }

    const lot = operation.lot;
    const targetSaleType: WhatnotMappedSaleType = operation.plan.targetSaleType ?? "pack";
    assertRtyhPacksCount(operation);

    const saleIdNumber = Math.max(1, Math.floor(Number(operation.plan.saleId) || 0));
    const mutationId = operation.plan.mutationId;
    const updateMode = operation.plan.updateMode;
    const salePayload = updateMode === "manual"
      ? await buildMergedManualSalePayload(
        config,
        input.scopeKey,
        { row: operation.rows.length > 1 ? buildGroupedImportRow(operation.rows) : row, decision, lot, saleId: saleIdNumber }
      )
      : buildImportedSalePayload(row, decision, lot, saleIdNumber);
    const shouldWriteSale = await shouldWritePlannedSale(operation, lot.id, saleIdNumber);

    if (shouldWriteSale) {
      await renewLease(operationKey, "sale");
      try {
        await upsertSaleDocument(config, {
          scopeKey: input.scopeKey,
          lotId: lot.id,
          saleId: String(saleIdNumber),
          sale: salePayload,
          updatedBy: input.actorUserId,
          mutationId,
          baseVersion: operation.plan.expectedSaleVersion ?? 0,
          trustedExternal: true
        });
      } catch (error) {
        if (error instanceof EntityVersionConflictError) {
          throw new HttpError(409, "The Whatnot target sale changed during import. Refresh and review it again.", "RECOVERY_CONFLICT");
        }
        throw error;
      }
    }

    await writeOperationMappings(operation, lot.id, saleIdNumber, targetSaleType);

    await renewLease(operationKey, "checkpoint");
    state.batch = await checkpointWhatnotImportOperation(config, {
      scopeKey: input.scopeKey,
      batchId: state.batch.batchId,
      attemptId: input.attemptId,
      operationKey,
      outcome: operation.plan.outcome,
      saleId: String(saleIdNumber),
      lotId: lot.id,
      completedAt: new Date().toISOString(),
      leaseExpiresAt: new Date(Date.now() + input.leaseMs).toISOString()
    });

    countOutcome(operation.plan.outcome);
  };
  for (const operation of input.operations) await runOperation(operation);

  return state;
}
