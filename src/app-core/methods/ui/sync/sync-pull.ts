import type { SyncPullResponseBody } from "./sync-network.ts";
import type { SyncPullOptions } from "./sync-service.ts";
import type { SyncSession } from "./sync-session.ts";
import type { PersistenceOutcome } from "../../../shared/persistence-outcomes.ts";
import { recoverSyncPushAcknowledgement } from "./sync-push-acknowledgement.ts";

export async function performCloudSyncPull(
  session: SyncSession,
  options: SyncPullOptions = {}
): Promise<PersistenceOutcome> {
  const { app, deps } = session;
  let cloudSnapshotReceived = false;
  const guard = createPullGuard(session, options);
  const readiness = pullReadiness(session, guard);
  if (readiness) return readiness;

  const recovery = options.forceApply !== true ? recoverSyncPushAcknowledgement(session) : null;
  if (recovery) {
    const outcome = await recovery;
    if (outcome) return outcome;
    if (!guard.isCurrentRequest()) return guard.staleRequestOutcome();
  }

  deps.startSyncStatus(app);

  if (guard.localEditsChanged()) {
    return guard.localEditsConflict();
  }

  try {
    const response = await session.requestPull();
    if (!guard.isCurrentRequest()) return guard.staleRequestOutcome();
    if (!session.isCurrentScope()) return { kind: "skipped", reason: "stale-scope" };

    if (!response.ok) return await handlePullFailure(session, response);

    if (guard.localEditsChanged()) {
      return guard.localEditsConflict();
    }

    const body = (await response.json()) as SyncPullResponseBody;
    if (!guard.isCurrentRequest()) return guard.staleRequestOutcome();
    cloudSnapshotReceived = true;
    return applyPulledSnapshot(session, body, options, guard);
  } catch (error) {
    return handlePullError(session, error, cloudSnapshotReceived);
  }
}

async function handlePullFailure(session: SyncSession, response: Response): Promise<PersistenceOutcome> {
  const { app, deps, scope } = session;
  if (response.status === 401) {
    deps.handleExpiredAuth(app);
    deps.setSyncStatusError(app);
    return { kind: "skipped", reason: "auth" };
  }
  if (response.status === 403 && scope.scopeType === "workspace") {
    deps.setSyncStatusError(app);
    await session.handleWorkspaceAccessLost();
    return { kind: "failure", error: new Error("Workspace access was lost."), stage: "sync", status: 403 };
  }
  deps.setSyncStatusError(app);
  console.warn("[whatfees] Cloud sync pull failed", {
    status: response.status,
    statusText: response.statusText
  });
  return { kind: "failure", error: new Error(`Cloud sync pull failed: ${response.statusText}`), stage: "sync", status: response.status };
}

function shouldApplySnapshot(
  session: SyncSession,
  parsedSnapshot: ReturnType<SyncSession["deps"]["parseCloudSnapshot"]>,
  options: SyncPullOptions
): boolean {
  const { app, deps } = session;
  const localHasSales = app.lots.some((lot) => app.loadSalesForLotId(lot.id).length > 0);
  const localHasWheelConfigs = Array.isArray(app.wheelConfigs) && app.wheelConfigs.length > 0;
  const localHasData = app.lots.length > 0 || localHasSales || localHasWheelConfigs;
  const localVersion = session.getStoredClientVersion();
  return options.forceApply === true || deps.shouldApplyCloudSnapshot({
    cloudVersion: parsedSnapshot.version,
    localVersion,
    localHasData,
    cloudHasData: parsedSnapshot.hasData
  });
}

function handlePullError(session: SyncSession, error: unknown, cloudSnapshotReceived: boolean): PersistenceOutcome {
  const { app, deps } = session;
  if (!session.isCurrentScope()) return { kind: "skipped", reason: "stale-scope" };
  if (!deps.isOnline()) {
    session.markOffline();
    deps.setSyncStatusError(app);
    console.warn("[whatfees] Cloud sync pull skipped while offline", error);
    return { kind: "skipped", reason: "offline" };
  }
  deps.setSyncStatusError(app);
  console.warn("[whatfees] Cloud sync pull error", error);
  return {
    kind: "failure",
    error,
    stage: cloudSnapshotReceived ? "cache" : "sync",
    ...(cloudSnapshotReceived ? { cloudConfirmed: true as const } : {})
  };
}

function createPullGuard(session: SyncSession, options: SyncPullOptions) {
  const { app, deps } = session;
  const isCurrentRequest = () => session.isCurrentScope() && options.isRequestCurrent?.() !== false;
  const staleRequestOutcome = (): PersistenceOutcome => {
    if (session.isCurrentScope() && options.expectedPayloadSignature) {
      deps.setSyncStatusError(app);
      return { kind: "conflict", latestState: "unavailable" };
    }
    return { kind: "skipped", reason: "stale-scope" };
  };
  const localEditsConflict = (): PersistenceOutcome => {
    deps.setSyncStatusError(app);
    app.notify("Cloud data changed. Your local changes were kept. Pull latest data before retrying.", "warning");
    console.warn("[whatfees] Cloud sync pull recovery: local edits changed during clean conflict recovery");
    return { kind: "conflict", latestState: "unavailable" };
  };

  const localEditsChanged = () => Boolean(options.expectedPayloadSignature
    && session.getCurrentPayloadSignature() !== options.expectedPayloadSignature);

  return { isCurrentRequest, staleRequestOutcome, localEditsChanged, localEditsConflict };
}

function applyPulledSnapshot(
  session: SyncSession,
  body: SyncPullResponseBody,
  options: SyncPullOptions,
  guard: ReturnType<typeof createPullGuard>
): PersistenceOutcome {
  const { app, deps } = session;
  if (!session.isCurrentScope()) return { kind: "skipped", reason: "stale-scope" };
  if (guard.localEditsChanged()) {
    return guard.localEditsConflict();
  }
  if (!body.snapshot) {
    deps.setSyncStatusSuccess(app);
    return { kind: "confirmed", persistence: "cloud", cache: "not-applicable", cloud: "confirmed" };
  }

  const parsedSnapshot = deps.parseCloudSnapshot(body.snapshot);
  const shouldApplyCloud = shouldApplySnapshot(session, parsedSnapshot, options);
  if (!shouldApplyCloud) {
    deps.setSyncStatusSuccess(app);
    return { kind: "confirmed", persistence: "cloud", cache: "not-applicable", cloud: "confirmed" };
  }

  if (guard.localEditsChanged()) {
    return guard.localEditsConflict();
  }

  if (!guard.isCurrentRequest()) return guard.staleRequestOutcome();
  deps.applyCloudSnapshotToLocal(app, parsedSnapshot);
  const signature = session.getCurrentPayloadSignature();
  session.setLastSyncedPayloadHash(signature);
  deps.setSyncStatusSuccess(app);
  app.notify("Cloud data synced", "success");
  console.info("[whatfees] Cloud sync pulled", { version: parsedSnapshot.version });
  return { kind: "confirmed", persistence: "cloud", cache: "saved", cloud: "confirmed" };
}

function pullReadiness(session: SyncSession, guard: ReturnType<typeof createPullGuard>): PersistenceOutcome | null {
  if (!guard.isCurrentRequest()) return guard.staleRequestOutcome();
  if (!session.isCurrentScope()) return { kind: "skipped", reason: "stale-scope" };
  if (!session.baseUrl) return { kind: "skipped", reason: "unavailable" };
  if (!session.deps.isOnline()) {
    session.markOffline();
    return { kind: "skipped", reason: "offline" };
  }
  return null;
}
