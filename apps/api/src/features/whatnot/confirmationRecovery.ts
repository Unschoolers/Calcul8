import { createHash } from "node:crypto";
import { HttpError } from "../../lib/auth";
import { renewWhatnotImportConfirmationLease } from "../../lib/cosmos/whatnotRepository";
import { normalizeWhatnotImportDecision } from "../../shared/whatnot-import-contracts.cjs";
import type {
  ApiConfig,
  WhatnotConfirmationDecisionDocument,
  WhatnotImportBatchDocument,
  WhatnotImportRowDocument,
  WhatnotMappedSaleType
} from "../../types";
import {
  normalizeId,
  parseLotIdNumber,
  type LotSnapshot,
  type ReviewDecisionInput
} from "./serviceCore";

export interface WhatnotConfirmationDecisionInput {
  rowId?: unknown;
  skip?: unknown;
  lotId?: unknown;
  saleType?: unknown;
  packsCount?: unknown;
  targetKind?: unknown;
  targetSaleId?: unknown;
  selectedImportAction?: unknown;
}

export type NormalizedWhatnotConfirmationDecision = WhatnotConfirmationDecisionDocument;

function normalizeText(value: unknown): string {
  return String(value ?? "").trim();
}

function normalizePositiveInteger(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

function normalizeSaleType(value: unknown): WhatnotMappedSaleType | null {
  return value === "pack" || value === "box" || value === "rtyh" ? value : null;
}

function normalizeTargetKind(value: unknown): NormalizedWhatnotConfirmationDecision["targetKind"] {
  return value === "new" || value === "whatnot_mapping" || value === "manual_candidate" ? value : null;
}

function normalizeImportAction(value: unknown): NormalizedWhatnotConfirmationDecision["selectedImportAction"] {
  return value === "create" || value === "update_existing" || value === "skip" || value === "split_group"
    ? value
    : null;
}

export function normalizeWhatnotConfirmationDecisions(
  decisions: readonly WhatnotConfirmationDecisionInput[]
): NormalizedWhatnotConfirmationDecision[] {
  return decisions
    .map((decision) => {
      const normalized = normalizeWhatnotImportDecision(decision);
      return {
        rowId: normalizeText(normalized?.rowId ?? decision.rowId),
        skip: decision.skip === true,
        lotId: normalizePositiveInteger(normalized?.lotId),
        saleType: normalizeSaleType(normalized?.saleType),
        packsCount: normalizePositiveInteger(normalized?.packsCount),
        targetKind: normalizeTargetKind(normalized?.targetKind),
        targetSaleId: normalizeText(normalized?.targetSaleId) || null,
        selectedImportAction: normalizeImportAction(normalized?.selectedImportAction)
      };
    })
    .sort((left, right) => left.rowId.localeCompare(right.rowId));
}

export function buildWhatnotConfirmationFingerprint(
  decisions: readonly NormalizedWhatnotConfirmationDecision[]
): string {
  return createHash("sha256").update(JSON.stringify(decisions)).digest("hex");
}

export function buildWhatnotConfirmationOperationKey(batchId: string, rowIds: readonly string[]): string {
  const normalizedRowIds = [...new Set(rowIds.map(normalizeText).filter(Boolean))].sort();
  return createHash("sha256")
    .update(`${normalizeText(batchId)}:${normalizedRowIds.join(":")}`)
    .digest("hex");
}

function validateManualTarget(row: WhatnotImportRowDocument, decision: ReviewDecisionInput): void {
  const target = normalizeId(decision.targetSaleId ?? row.targetSaleId);
  if (!target || Math.floor(Number(target) || 0) < 1) {
    throw new HttpError(400, `Manual duplicate rows require a valid target sale for row ${row.rowId}.`);
  }
}

function validateSaleSelection(row: WhatnotImportRowDocument, decision: ReviewDecisionInput, lot: LotSnapshot): void {
  const type = lot.lotType === "singles" ? "pack" : (decision.saleType ?? row.suggestedSaleType);
  if (!type) throw new HttpError(400, `Sale type is required for row ${row.rowId}.`);
  if (type === "rtyh" && (!Number.isFinite(Number(decision.packsCount)) || Number(decision.packsCount) <= 0)) {
    throw new HttpError(400, `RTYH rows require packs sold for row ${row.rowId}.`);
  }
}

export function validateWhatnotConfirmationPlan(
  rows: readonly WhatnotImportRowDocument[],
  decisionsByRowId: ReadonlyMap<string, ReviewDecisionInput>,
  lots: readonly LotSnapshot[]
): void {
  for (const row of rows) {
    const decision = decisionsByRowId.get(row.rowId);
    if (!decision || decision.skip || decision.selectedImportAction === "skip") continue;

    const targetLotId = parseLotIdNumber(decision.lotId ?? row.suggestedLotId);
    if (!targetLotId) {
      throw new HttpError(400, `Lot is required for row ${row.rowId}.`);
    }
    const lot = lots.find((candidate) => Number(candidate.id) === targetLotId);
    if (!lot) {
      throw new HttpError(400, `Lot ${targetLotId} was not found in the current scope.`);
    }

    const targetKind = decision.selectedImportAction === "split_group"
      ? "new" : (decision.targetKind ?? row.targetKind ?? "new");
    if (targetKind === "manual_candidate") validateManualTarget(row, decision);
    else validateSaleSelection(row, decision, lot);
  }
}

/** Renew ownership before each durable confirmation write. */
export async function renewConfirmationLease(
  config: ApiConfig,
  input: { scopeKey: string; batchId: string; attemptId: string; leaseMs: number }
): Promise<WhatnotImportBatchDocument> {
  const renewedAt = new Date().toISOString();
  const renewed = await renewWhatnotImportConfirmationLease(config, {
    scopeKey: input.scopeKey,
    batchId: input.batchId,
    attemptId: input.attemptId,
    renewedAt,
    leaseExpiresAt: new Date(Date.parse(renewedAt) + input.leaseMs).toISOString()
  });
  if (!renewed) {
    throw new HttpError(409, "Another confirmation attempt owns this Whatnot review.", "OPERATION_IN_PROGRESS");
  }
  return renewed;
}
