import { randomUUID } from "node:crypto";
import { HttpError } from "../../lib/auth";
import { getEffectiveSyncSnapshot } from "../../lib/cosmos/syncSnapshotRepository";
import {
  claimPendingWhatnotImportBatch,
  completeWhatnotImportBatch,
  getWhatnotConnection,
  initializeWhatnotConfirmationPlan,
  markWhatnotImportBatchRecoverable,
  releaseClaimedWhatnotImportBatch,
  upsertWhatnotConnection
} from "../../lib/cosmos/whatnotRepository";
import type { ApiConfig, WhatnotImportBatchDocument, WhatnotConnectionDocument } from "../../types";
import {
  buildWhatnotConfirmationFingerprint,
  normalizeWhatnotConfirmationDecisions,
  renewConfirmationLease,
  validateWhatnotConfirmationPlan
} from "./confirmationRecovery";
import { buildWhatnotConfirmationPlan } from "./confirmationPlan";
import { assertBeforeLiveCutoff, assertNotLiveManaged, claimImportOwnership } from "./importLiveGuard";
import { runWhatnotConfirmationPlan } from "./confirmationRunner";
import {
  buildLotSnapshots,
  normalizeId,
  resolveWhatnotScope,
  type ReviewDecisionInput
} from "./serviceCore";

const WHATNOT_CONFIRMATION_LEASE_MS = 5 * 60 * 1000;

function restoreConfirmationDecisions(
  decisions: ReturnType<typeof normalizeWhatnotConfirmationDecisions>
): ReviewDecisionInput[] {
  return decisions.map((decision) => ({
    rowId: decision.rowId,
    ...(decision.skip ? { skip: true } : {}),
    ...(decision.lotId ? { lotId: String(decision.lotId) } : {}),
    ...(decision.saleType ? { saleType: decision.saleType } : {}),
    ...(decision.packsCount ? { packsCount: decision.packsCount } : {}),
    ...(decision.targetKind ? { targetKind: decision.targetKind } : {}),
    ...(decision.targetSaleId ? { targetSaleId: decision.targetSaleId } : {}),
    ...(decision.selectedImportAction ? { selectedImportAction: decision.selectedImportAction } : {})
  }));
}

function validateConfirmationClaim(
  claim: Awaited<ReturnType<typeof claimPendingWhatnotImportBatch>>
): asserts claim is Extract<Awaited<ReturnType<typeof claimPendingWhatnotImportBatch>>, { status: "claimed" | "already_completed" }> {
  if (claim.status === "not_found") {
    throw new HttpError(404, "Whatnot review batch was not found.");
  }
  if (claim.status === "idempotency_mismatch") {
    throw new HttpError(
      409,
      "Whatnot confirmation decisions changed after processing began. Restart review.",
      "IDEMPOTENCY_MISMATCH"
    );
  }
  if (claim.status !== "claimed" && claim.status !== "already_completed") {
    throw new HttpError(
      409,
      "Whatnot review batch is already being confirmed. Refresh and try again.",
      "OPERATION_IN_PROGRESS"
    );
  }
}

function confirmationCounts(batch: WhatnotImportBatchDocument) {
  return { importedCount: batch.importedCount, updatedCount: batch.updatedCount, skippedCount: batch.skippedCount };
}

async function prepareConfirmationPlan(
  config: ApiConfig,
  input: { scopeKey: string; batch: WhatnotImportBatchDocument; connection: WhatnotConnectionDocument | null; normalizedDecisions: ReturnType<typeof normalizeWhatnotConfirmationDecisions> }
) {
  const { scopeKey, batch, connection, normalizedDecisions } = input;
  const snapshot = await getEffectiveSyncSnapshot(config, scopeKey);
  const lots = buildLotSnapshots(snapshot?.lots ?? []);
  const frozenDecisions = restoreConfirmationDecisions(batch.confirmationDecisions ?? normalizedDecisions);
  const decisionsByRowId = new Map(
    frozenDecisions.map((decision) => [normalizeId(decision.rowId), decision] as const)
  );
  validateWhatnotConfirmationPlan(batch.rows, decisionsByRowId, lots);
  const activeRows = batch.rows.filter((row) => {
    const decision = decisionsByRowId.get(normalizeId(row.rowId));
    return decision && !decision.skip && decision.selectedImportAction !== "skip";
  });
  const runtimeOperations = await buildWhatnotConfirmationPlan(config, {
    scopeKey,
    batchId: batch.batchId,
    rows: batch.rows,
    decisionsByRowId,
    lots,
    existingPlan: batch.confirmationPlan,
    recoveryAttempt: (batch.confirmationAttempt?.attemptNumber ?? 1) > 1,
    legacyAdoption: batch.confirmationAttempt?.adoptedLegacyProcessing === true
  });

  await assertBeforeLiveCutoff(config, scopeKey, connection?.status === "active" && Boolean(connection.liveSellerId), activeRows);
  await assertNotLiveManaged(config, scopeKey, activeRows);
  await claimImportOwnership(config, scopeKey, activeRows);

  return runtimeOperations;
}

async function handleConfirmationFailure(
  config: ApiConfig,
  error: unknown,
  input: { scopeKey: string; batch: WhatnotImportBatchDocument; claimedAttemptId: string; writeStarted: boolean; activeOperationKey?: string; activePhase?: string }
): Promise<never> {
  const { scopeKey, batch, claimedAttemptId, writeStarted, activeOperationKey, activePhase } = input;
  if (!writeStarted) {
    await releaseClaimedWhatnotImportBatch(
      config,
      batch,
      new Date().toISOString(),
      error instanceof Error ? error.message : "Whatnot confirmation failed."
    ).catch(() => null);
  } else {
    await markWhatnotImportBatchRecoverable(config, {
      scopeKey,
      batchId: batch.batchId,
      attemptId: claimedAttemptId,
      failedOperationKey: activeOperationKey,
      failedPhase: activePhase,
      // Persist the diagnostic phase without storing raw Cosmos messages or
      // seller/external identifiers in workflow state.
      errorMessage: `Whatnot confirmation failed during ${activePhase ?? "unknown"}.`,
      failedAt: new Date().toISOString()
    }).catch(() => null);
    if (!(error instanceof HttpError)) {
      throw new HttpError(
        503,
        "Whatnot confirmation was partially saved. Retry the same review to continue safely.",
        "RECOVERY_CONFLICT"
      );
    }
  }
  throw error;
}

export async function confirmWhatnotImportBatchForActor(
  config: ApiConfig,
  actorUserId: string,
  input: {
    batchId: string;
    workspaceId?: string;
    decisions: ReviewDecisionInput[];
  }
): Promise<{ importedCount: number; updatedCount: number; skippedCount: number }> {
  const scope = await resolveWhatnotScope(config, actorUserId, input.workspaceId, false);
  const connection = await getWhatnotConnection(config, scope.connectionScopeKey);
  const normalizedDecisions = normalizeWhatnotConfirmationDecisions(input.decisions);
  const confirmationFingerprint = buildWhatnotConfirmationFingerprint(normalizedDecisions);
  const attemptId = randomUUID();
  const claimedAt = new Date().toISOString();

  const claim = await claimPendingWhatnotImportBatch(
    config,
    scope.partitionKey,
    input.batchId,
    claimedAt,
    {
      fingerprint: confirmationFingerprint,
      decisions: normalizedDecisions,
      attemptId,
      actorUserId,
      leaseExpiresAt: new Date(Date.parse(claimedAt) + WHATNOT_CONFIRMATION_LEASE_MS).toISOString()
    }
  );
  validateConfirmationClaim(claim);
  if (claim.status === "already_completed") {
    return confirmationCounts(claim.batch);
  }
  let batch = claim.batch;
  const claimedAttemptId = batch.confirmationAttempt?.attemptId ?? attemptId;
  let writeStarted = false;
  let activeOperationKey: string | undefined;
  let activePhase: string | undefined;

  try {
    const runtimeOperations = await prepareConfirmationPlan(config, {
      scopeKey: scope.partitionKey, batch, connection, normalizedDecisions
    });

    writeStarted = true;
    activePhase = "plan";
    batch = await initializeWhatnotConfirmationPlan(config, {
      scopeKey: scope.partitionKey,
      batchId: batch.batchId,
      attemptId: claimedAttemptId,
      plan: runtimeOperations.map((operation) => operation.plan),
      initializedAt: new Date().toISOString()
    });

    const runResult = await runWhatnotConfirmationPlan(config, {
      actorUserId,
      scopeKey: scope.partitionKey,
      batch,
      attemptId: claimedAttemptId,
      operations: runtimeOperations,
      leaseMs: WHATNOT_CONFIRMATION_LEASE_MS,
      onPhase(operationKey, phase) {
        activeOperationKey = operationKey;
        activePhase = phase;
      }
    });
    batch = runResult.batch;

    const renewFinalizationLease = async (phase: string): Promise<void> => {
      activePhase = phase;
      batch = await renewConfirmationLease(config, {
        scopeKey: scope.partitionKey, batchId: batch.batchId,
        attemptId: claimedAttemptId, leaseMs: WHATNOT_CONFIRMATION_LEASE_MS
      });
    };

    if (batch.origin === "oauth_sync" && connection && connection.status === "active") {
      await renewFinalizationLease("connection");
      await upsertWhatnotConnection(config, {
        ...connection,
        updatedAt: new Date().toISOString(),
        lastSyncedAt: new Date().toISOString()
      });
    }

    const completedAt = new Date().toISOString();
    await renewFinalizationLease("complete");
    const completedBatch = await completeWhatnotImportBatch(config, batch, {
      importedCount: runResult.importedCount,
      updatedCount: runResult.updatedCount,
      skippedCount: runResult.skippedCount,
      completedAt
    });

    return confirmationCounts(completedBatch);
  } catch (error) {
    return handleConfirmationFailure(config, error, {
      scopeKey: scope.partitionKey, batch, claimedAttemptId, writeStarted, activeOperationKey, activePhase
    });
  }
}
