import type { WhatnotCsvPreparedRowInput } from "../../../../types/app.ts";
import type { WhatnotMethodContext, WhatnotMethodImplementation } from "../../../context/whatnot.ts";
import { translateAppMessage } from "../../../i18n/index.ts";
import { normalizeWhatnotReviewRows } from "../../../shared/whatnot-csv.ts";
import { buildWhatnotReviewDecisions, validateWhatnotReviewRowsForImport } from "./whatnot-review-decisions.ts";
import { refreshAffectedWhatnotSales } from "./whatnot-sales-refresh.ts";
import { buildWhatnotScopeBody, canManageWhatnot, fetchWhatnotJson } from "./whatnot-http.ts";
import { resetWhatnotCsvImportState, resetWhatnotReviewState } from "./whatnot-state.ts";
import { applyWhatnotStatus } from "./whatnot-status.ts";
import { captureWorkspaceScopeGuard, resolveWorkspaceScopeContext } from "../../../workspace-scope.ts";
import { isLotAwaitingReceipt } from "../../../../shared/lot-receipt.ts";
import { confirmAwaitingReceiptConsumption } from "../../sales-preorder-confirmation.ts";

export { resetWhatnotSignedOutState, resetWhatnotTransientUiState } from "./whatnot-state.ts";

const confirmedPreorderImports = new WeakMap<object, Set<string>>();

type FrozenDecision = { lotId?: unknown; skip?: unknown; selectedImportAction?: unknown };

function decodeFrozenDecisions(payload: string, fallback: FrozenDecision[]): FrozenDecision[] {
  try {
    const parsed: unknown = JSON.parse(payload);
    return Array.isArray(parsed)
      ? parsed.filter((decision): decision is FrozenDecision => Boolean(decision) && typeof decision === "object" && !Array.isArray(decision))
      : fallback;
  } catch {
    return fallback;
  }
}

function importCount(value: unknown): number {
  return Math.max(0, Math.floor(Number(value) || 0));
}

function importResponseBody(body: unknown): Record<string, unknown> {
  return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
}

function findAwaitingLotIds(app: WhatnotMethodContext, lotIds: number[]): number[] {
  return lotIds.filter((lotId) => {
    const lot = (app.lots || []).find((entry) => entry.id === lotId);
    return lot && isLotAwaitingReceipt(lot);
  });
}

function preorderImportKey(app: WhatnotMethodContext, awaitingLotIds: number[]): string {
  const sourceKey = JSON.stringify(awaitingLotIds
    .map((lotId) => {
      const lot = (app.lots || []).find((entry) => entry.id === lotId);
      return [lotId, lot?.expectedReceiptDate ?? ""];
    })
    .sort((a, b) => Number(a[0]) - Number(b[0])));
  const scope = resolveWorkspaceScopeContext(app);
  return JSON.stringify([scope.scopeKey, app.googleAuthEpoch, app.whatnotReviewBatchId, sourceKey]);
}

function getConfirmedPreorderImports(app: object): Set<string> {
  let keys = confirmedPreorderImports.get(app);
  if (!keys) {
    keys = new Set();
    confirmedPreorderImports.set(app, keys);
  }
  return keys;
}

export const uiWhatnotMethods = {
  async refreshWhatnotStatus(): Promise<void> {
    const result = await fetchWhatnotJson(
      this,
      "/integrations/whatnot/status",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(buildWhatnotScopeBody(this))
      },
      "Failed to load Whatnot status.",
      {
        expireAuthOn401: false,
        retryUnsafeMethods: true
      }
    );
    if (!result.ok) {
      if ("aborted" in result) return;
      this.whatnotConnectionSummary = null;
      this.whatnotConnectionStatus = "error";
      return;
    }

    applyWhatnotStatus(this, result.body);
  },

  async connectWhatnot(): Promise<void> {
    if (!canManageWhatnot(this)) {
      this.notify("Only the workspace owner can connect Whatnot for this workspace.", "warning");
      return;
    }

    const previousStatus = this.whatnotConnectionStatus;
    this.whatnotConnectionStatus = "connecting";
    const result = await fetchWhatnotJson(
      this,
      "/integrations/whatnot/connect/start",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(buildWhatnotScopeBody(this))
      },
      "Failed to start Whatnot connection."
    );
    if (!result.ok) {
      if ("aborted" in result) {
        this.whatnotConnectionStatus = previousStatus;
        return;
      }
      this.whatnotConnectionStatus = "error";
      return;
    }

    const authorizeUrl = String((result.body as { authorizeUrl?: unknown } | null)?.authorizeUrl ?? "").trim();
    if (!authorizeUrl) {
      this.whatnotConnectionStatus = "error";
      this.notify("Whatnot connect URL was missing.", "error");
      return;
    }

    window.location.assign(authorizeUrl);
  },

  async disconnectWhatnot(): Promise<void> {
    if (!canManageWhatnot(this)) {
      this.notify("Only the workspace owner can disconnect Whatnot for this workspace.", "warning");
      return;
    }

    const result = await fetchWhatnotJson(
      this,
      "/integrations/whatnot/disconnect",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(buildWhatnotScopeBody(this))
      },
      "Failed to disconnect Whatnot."
    );
    if (!result.ok) return;

    this.whatnotConnectionSummary = null;
    this.whatnotConnectionStatus = "disconnected";
    this.notify("Whatnot disconnected.", "success");
  },

  async syncWhatnotSales(): Promise<void> {
    if (!canManageWhatnot(this)) {
      this.notify("Only the workspace owner can sync Whatnot for this workspace.", "warning");
      return;
    }

    const previousStatus = this.whatnotSyncStatus;
    this.whatnotSyncStatus = "syncing";
    const result = await fetchWhatnotJson(
      this,
      "/integrations/whatnot/sync",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(buildWhatnotScopeBody(this))
      },
      "Failed to sync Whatnot sales."
    );
    if (!result.ok) {
      if ("aborted" in result) {
        this.whatnotSyncStatus = previousStatus;
        return;
      }
      this.whatnotSyncStatus = "error";
      return;
    }

    const body = (result.body && typeof result.body === "object" && !Array.isArray(result.body))
      ? result.body as Record<string, unknown>
      : {};
    this.whatnotReviewBatchId = String(body.batchId ?? "").trim() || null;
    this.whatnotReviewRows = normalizeWhatnotReviewRows(Array.isArray(body.rows) ? body.rows : []);
    this.whatnotConfirmationRetryPayload = null;
    this.showWhatnotReviewDialog = true;
    this.whatnotSyncStatus = "success";
    await this.refreshWhatnotStatus();
  },

  openWhatnotCsvImportDialog(): void {
    this.showWhatnotCsvImportDialog = true;
  },

  closeWhatnotCsvImportDialog(): void {
    resetWhatnotCsvImportState(this);
    this.showWhatnotCsvImportDialog = false;
  },

  async prepareWhatnotCsvImport(rows: WhatnotCsvPreparedRowInput[], sellerAccountId?: string): Promise<boolean> {
    if (!Array.isArray(rows) || rows.length === 0) {
      this.notify("No valid Whatnot CSV rows were found.", "warning");
      return false;
    }

    const result = await fetchWhatnotJson(
      this,
      "/integrations/whatnot/import",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          ...(this.activeScopeType === "workspace" && this.activeWorkspaceId
            ? { workspaceId: this.activeWorkspaceId }
            : {}),
          externalAccountId: String(sellerAccountId ?? "").trim() || undefined,
          rows
        })
      },
      "Failed to prepare Whatnot CSV import."
    );
    if (!result.ok) {
      return false;
    }

    const body = (result.body && typeof result.body === "object" && !Array.isArray(result.body))
      ? result.body as Record<string, unknown>
      : {};
    this.whatnotReviewBatchId = String(body.batchId ?? "").trim() || null;
    this.whatnotReviewRows = normalizeWhatnotReviewRows(Array.isArray(body.rows) ? body.rows : []);
    this.whatnotConfirmationRetryPayload = null;
    resetWhatnotCsvImportState(this);
    this.showWhatnotCsvImportDialog = false;
    this.showWhatnotReviewDialog = true;
    return true;
  },

  async openWhatnotReviewDialog(): Promise<void> {
    const result = await fetchWhatnotJson(
      this,
      "/integrations/whatnot/review",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(buildWhatnotScopeBody(this))
      },
      "Failed to load Whatnot review rows."
    );
    if (!result.ok) return;

    const body = (result.body && typeof result.body === "object" && !Array.isArray(result.body))
      ? result.body as Record<string, unknown>
      : {};
    this.whatnotReviewBatchId = String(body.batchId ?? "").trim() || null;
    this.whatnotReviewRows = normalizeWhatnotReviewRows(Array.isArray(body.rows) ? body.rows : []);
    this.whatnotConfirmationRetryPayload = Array.isArray(body.confirmationDecisions)
      ? JSON.stringify(body.confirmationDecisions)
      : null;
    this.showWhatnotReviewDialog = true;
  },

  closeWhatnotReviewDialog(): void {
    this.showWhatnotReviewDialog = false;
  },

  discardWhatnotReviewBatch(): void {
    if (this.isConfirmingWhatnotImport) return;
    if (!this.whatnotReviewBatchId) {
      this.notify(translateAppMessage(this.preferredLanguage, "whatnotReviewNoBatchLoadedNotice"), "warning");
      return;
    }

    this.askConfirmation(
      {
        title: translateAppMessage(this.preferredLanguage, "whatnotReviewDiscardConfirmTitle"),
        text: translateAppMessage(this.preferredLanguage, "whatnotReviewDiscardConfirmBody"),
        color: "warning"
      },
      () => {
        void (async () => {
          const result = await fetchWhatnotJson(
            this,
            "/integrations/whatnot/review/discard",
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json"
              },
              body: JSON.stringify({
                ...buildWhatnotScopeBody(this),
                batchId: this.whatnotReviewBatchId
              })
            },
            translateAppMessage(this.preferredLanguage, "whatnotReviewDiscardFailedNotice")
          );
          if (!result.ok) return;

          this.showWhatnotReviewDialog = false;
          resetWhatnotReviewState(this);
          resetWhatnotCsvImportState(this);
          await this.refreshWhatnotStatus();
          this.notify(translateAppMessage(this.preferredLanguage, "whatnotReviewDiscardedNotice"), "info");
        })();
      }
    );
  },

  async confirmWhatnotImportBatch(): Promise<void> {
    if (this.isConfirmingWhatnotImport) return;
    if (!this.whatnotReviewBatchId) {
      this.notify(translateAppMessage(this.preferredLanguage, "whatnotReviewNoBatchLoadedNotice"), "warning");
      return;
    }

    const hasFrozenRetry = Boolean(this.whatnotConfirmationRetryPayload);
    if (!hasFrozenRetry && !validateWhatnotReviewRowsForImport(this)) {
      return;
    }

    const currentDecisions = buildWhatnotReviewDecisions(this.whatnotReviewRows);
    const retryPayload = this.whatnotConfirmationRetryPayload ?? JSON.stringify(currentDecisions);
    const retryDecisions = decodeFrozenDecisions(retryPayload, currentDecisions);
    const consumingDecisions = retryDecisions.filter((decision) => !decision.skip && decision.selectedImportAction !== "skip");
    const affectedLotIds = [...new Set(consumingDecisions
      .map((decision) => Math.floor(Number(decision.lotId) || 0))
      .filter((lotId) => lotId > 0))];

    this.isConfirmingWhatnotImport = true;
    try {
      const awaitingLotIds = findAwaitingLotIds(this, affectedLotIds);
      const scopeGuard = captureWorkspaceScopeGuard(this);
      let acceptedPreorderKey: string | null = null;
      if (awaitingLotIds.length > 0) {
        acceptedPreorderKey = preorderImportKey(this, awaitingLotIds);
        const confirmedKeys = getConfirmedPreorderImports(this);
        if (!confirmedKeys.has(acceptedPreorderKey)) {
          const accepted = await confirmAwaitingReceiptConsumption({
            askConfirmation: this.askConfirmation.bind(this),
            getLots: () => this.lots,
            isCurrentScope: scopeGuard,
            language: this.preferredLanguage
          }, {
            lotIds: awaitingLotIds,
            saleCount: consumingDecisions.filter((decision) => awaitingLotIds.includes(Number(decision.lotId))).length,
            titleKey: "whatnotPreorderConfirmTitle",
            textKey: "whatnotPreorderConfirmBody",
            confirmLabelKey: "whatnotReviewImportReviewedSalesAction"
          });
          if (!accepted) return;
          confirmedKeys.add(acceptedPreorderKey);
        }
      }

      this.whatnotConfirmationRetryPayload = retryPayload;
      const result = await fetchWhatnotJson(
        this,
        "/integrations/whatnot/review/confirm",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            ...buildWhatnotScopeBody(this),
            batchId: this.whatnotReviewBatchId,
            decisions: retryDecisions
          })
        },
        translateAppMessage(this.preferredLanguage, "whatnotReviewConfirmFailedNotice"),
        {
          errorMessagesByCode: {
            RECOVERY_CONFLICT: translateAppMessage(this.preferredLanguage, "whatnotReviewRecoveryRequiredNotice"),
            OPERATION_IN_PROGRESS: translateAppMessage(this.preferredLanguage, "whatnotReviewRecoveryInProgressNotice"),
            IDEMPOTENCY_MISMATCH: translateAppMessage(this.preferredLanguage, "whatnotReviewIdempotencyMismatchNotice")
          }
        }
      );
      if (!result.ok) return;

      const body = importResponseBody(result.body);
      const importedCount = importCount(body.importedCount);
      const updatedCount = importCount(body.updatedCount);
      const skippedCount = importCount(body.skippedCount);

      this.showWhatnotReviewDialog = false;
      resetWhatnotReviewState(this);
      resetWhatnotCsvImportState(this);
      await this.refreshWhatnotStatus();
      const syncOutcome = await this.pullCloudSync();
      await refreshAffectedWhatnotSales(this, affectedLotIds);
      if (acceptedPreorderKey) confirmedPreorderImports.get(this)?.delete(acceptedPreorderKey);
      if (syncOutcome.kind === "confirmed") {
        this.notify(
          `Whatnot import complete: ${importedCount} new, ${updatedCount} updated, ${skippedCount} skipped.`,
          "success"
        );
      } else {
        this.notify(
          `Whatnot import completed, but cloud sync was not confirmed (${syncOutcome.kind}).`,
          "warning"
        );
      }
    } finally {
      this.isConfirmingWhatnotImport = false;
    }
  }
} satisfies WhatnotMethodImplementation;









