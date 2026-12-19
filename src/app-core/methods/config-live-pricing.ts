import type { CaughtError } from "../shared/recoverable-error.ts";
import type {
  LivePricingHydrationContext,
  QueuedLivePricingContext
} from "../context/commerce.ts";
import { translateAppMessage } from "../i18n/index.ts";
import { canUseAuthoritativeSalesLiveApi, SalesLiveApiError } from "./entity-api-shared.ts";
import { captureWorkspaceScopeGuard } from "../workspace-scope.ts";
import { getWorkspaceRealtimeApplyRevision } from "./ui/workspace/workspace-realtime-state.ts";
import {
  fetchAuthoritativeLivePricing,
  saveAuthoritativeLivePricing,
  type LivePricingRequestOptions
} from "./lot-live-pricing-api.ts";
import { markLivePricingPollingBaseline } from "./ui/sync/lot-entity-polling.ts";

type QueuedLivePricingSnapshot = {
  lotId: number;
  scopeType: QueuedLivePricingContext["activeScopeType"];
  workspaceId: string | null;
  authEpoch: number;
  lotHydrationRevision: number;
  realtimeApplyRevision: number | null;
  isScopeVisitCurrent: () => boolean;
  liveSpotPrice: number;
  liveBoxPriceSell: number;
  livePackPrice: number;
  baseVersion: number;
};

type LivePricingQueueState = {
  timeoutId: number | null;
  inFlight: boolean;
  queuedSnapshot: QueuedLivePricingSnapshot | null;
  lastSavedHash: string | null;
};

const LIVE_PRICING_SAVE_DELAY_MS = 500;
const livePricingQueueStateByContext = new WeakMap<object, LivePricingQueueState>();

function getLivePricingQueueState(context: object): LivePricingQueueState {
  let state = livePricingQueueStateByContext.get(context);
  if (!state) {
    state = {
      timeoutId: null,
      inFlight: false,
      queuedSnapshot: null,
      lastSavedHash: null
    };
    livePricingQueueStateByContext.set(context, state);
  }
  return state;
}

function createLivePricingHash(snapshot: QueuedLivePricingSnapshot): string {
  return JSON.stringify({
    lotId: snapshot.lotId,
    scopeType: snapshot.scopeType,
    workspaceId: snapshot.workspaceId,
    authEpoch: snapshot.authEpoch,
    lotHydrationRevision: snapshot.lotHydrationRevision,
    liveSpotPrice: Number(snapshot.liveSpotPrice) || 0,
    liveBoxPriceSell: Number(snapshot.liveBoxPriceSell) || 0,
    livePackPrice: Number(snapshot.livePackPrice) || 0,
    baseVersion: Math.max(0, Number(snapshot.baseVersion) || 0)
  });
}

function captureSnapshot(context: QueuedLivePricingContext, lotId: number, trackRealtimeRevision = false): QueuedLivePricingSnapshot {
  return {
    lotId,
    scopeType: context.activeScopeType,
    workspaceId: context.activeWorkspaceId,
    authEpoch: context.googleAuthEpoch,
    lotHydrationRevision: context.lotHydrationRevision,
    realtimeApplyRevision: trackRealtimeRevision ? getWorkspaceRealtimeApplyRevision(context as object) : null,
    isScopeVisitCurrent: captureWorkspaceScopeGuard(context),
    liveSpotPrice: Number(context.liveSpotPrice) || 0,
    liveBoxPriceSell: Number(context.liveBoxPriceSell) || 0,
    livePackPrice: Number(context.livePackPrice) || 0,
    baseVersion: context.currentLivePricingVersion ?? 0
  };
}

function isSnapshotCurrent(context: QueuedLivePricingContext, snapshot: QueuedLivePricingSnapshot): boolean {
  return snapshot.isScopeVisitCurrent()
    && context.currentLotId === snapshot.lotId
    && context.activeScopeType === snapshot.scopeType
    && context.activeWorkspaceId === snapshot.workspaceId
    && context.googleAuthEpoch === snapshot.authEpoch
    && context.lotHydrationRevision === snapshot.lotHydrationRevision
    && (snapshot.realtimeApplyRevision == null
      || getWorkspaceRealtimeApplyRevision(context as object) === snapshot.realtimeApplyRevision);
}

function requestOptions(
  context: QueuedLivePricingContext,
  snapshot: QueuedLivePricingSnapshot
): LivePricingRequestOptions {
  return {
    scope: { scopeType: snapshot.scopeType, workspaceId: snapshot.workspaceId },
    isRequestCurrent: () => isSnapshotCurrent(context, snapshot)
  };
}

export function shouldHydrateAuthoritativeLivePricing(
  context: Pick<LivePricingHydrationContext, "livePricingHydrationStatus" | "livePricingHydratedLotId">,
  lotId: number
): boolean {
  if (context.livePricingHydrationStatus === "loading") return false;
  if (context.livePricingHydratedLotId !== lotId) return true;
  return context.livePricingHydrationStatus !== "hydrated"
    && context.livePricingHydrationStatus !== "missing";
}

export async function hydrateAuthoritativeLivePricingForLot(
  context: LivePricingHydrationContext,
  lotId: number
): Promise<void> {
  if (!shouldHydrateAuthoritativeLivePricing(context, lotId)) return;
  if (!canUseAuthoritativeSalesLiveApi()) return;

  const snapshot = captureSnapshot(context, lotId, true);
  if (!isSnapshotCurrent(context, snapshot)) return;

  context.livePricingHydrationStatus = "loading";
  context.livePricingHydratedLotId = lotId;
  try {
    const latest = await fetchAuthoritativeLivePricing(context, lotId, requestOptions(context, snapshot));
    if (!isSnapshotCurrent(context, snapshot)) {
      const sameHydrationVisit = snapshot.isScopeVisitCurrent()
        && context.currentLotId === snapshot.lotId
        && context.lotHydrationRevision === snapshot.lotHydrationRevision;
      if (sameHydrationVisit && context.livePricingHydratedLotId === lotId) {
        context.livePricingHydrationStatus = "idle";
      }
      return;
    }
    if (latest) {
      applyAuthoritativeLivePricingSnapshot(context, lotId, latest);
    } else {
      resetAuthoritativeLivePricingState(context, lotId);
    }
  } catch (error) {
    if (isSnapshotCurrent(context, snapshot)) {
      context.livePricingHydrationStatus = "error";
      context.livePricingHydratedLotId = lotId;
    }
    throw error;
  }
}

async function recoverLivePricingConflict(
  context: QueuedLivePricingContext,
  state: LivePricingQueueState,
  snapshot: QueuedLivePricingSnapshot,
  currentSnapshot: QueuedLivePricingSnapshot,
  conflictRetried: boolean
): Promise<{ kind: "retry"; snapshot: QueuedLivePricingSnapshot } | { kind: "review" | "stop" }> {
  if (conflictRetried) {
    context.notify(translateAppMessage(context.preferredLanguage, "liveNoticeConflictReview"), "warning");
    return { kind: "review" };
  }
  if (!isSnapshotCurrent(context, currentSnapshot)) return { kind: "stop" };
  const latest = await fetchAuthoritativeLivePricing(context, currentSnapshot.lotId, requestOptions(context, currentSnapshot)).catch(() => null);
  if (!isSnapshotCurrent(context, currentSnapshot)) return { kind: "stop" };
  if (!latest) {
    context.notify(translateAppMessage(context.preferredLanguage, "liveNoticeConflictRetryUnavailable"), "warning");
    return { kind: "stop" };
  }
  context.currentLivePricingVersion = latest.version;
  context.livePricingHydrationStatus = "hydrated";
  context.livePricingHydratedLotId = currentSnapshot.lotId;
  const queued = state.queuedSnapshot;
  if (queued && isSnapshotCurrent(context, queued)) {
    state.queuedSnapshot = Object.assign({}, queued, { baseVersion: latest.version ?? 0 });
  }
  context.notify(translateAppMessage(context.preferredLanguage, "liveNoticeConflictRetrying"), "info");
  return { kind: "retry", snapshot: { ...snapshot, baseVersion: latest.version ?? 0 } };
}

function applyQueuedLivePricingSave(
  context: QueuedLivePricingContext, state: LivePricingQueueState,
  currentSnapshot: QueuedLivePricingSnapshot,
  saved: Awaited<ReturnType<typeof saveAuthoritativeLivePricing>>, notifySuccess: boolean
): void {
  context.currentLivePricingVersion = saved.version;
  context.livePricingHydrationStatus = "hydrated";
  context.livePricingHydratedLotId = currentSnapshot.lotId;
  state.lastSavedHash = createLivePricingHash({
    ...currentSnapshot,
    liveSpotPrice: saved.liveSpotPrice,
    liveBoxPriceSell: saved.liveBoxPriceSell,
    livePackPrice: saved.livePackPrice,
    baseVersion: saved.version ?? 0
  });
  const queuedAfterSave: QueuedLivePricingSnapshot | null = state.queuedSnapshot;
  if (queuedAfterSave && isSnapshotCurrent(context, queuedAfterSave)) {
    state.queuedSnapshot = Object.assign({}, queuedAfterSave, { baseVersion: saved.version ?? 0 });
  }
  markLivePricingPollingBaseline(context as object, {
    liveSpotPrice: saved.liveSpotPrice,
    liveBoxPriceSell: saved.liveBoxPriceSell,
    livePackPrice: saved.livePackPrice,
    currentLivePricingVersion: saved.version
  });
  if (notifySuccess) context.notify(translateAppMessage(context.preferredLanguage, "liveNoticePricesSaved"), "success");
}

async function handleLivePricingSaveError(error: CaughtError, context: QueuedLivePricingContext, state: LivePricingQueueState, snapshots: { snapshot: QueuedLivePricingSnapshot; currentSnapshot: QueuedLivePricingSnapshot; conflictRetried: boolean }): Promise<{ kind: "retry"; snapshot: QueuedLivePricingSnapshot } | { kind: "review" | "stop" }> {
  const { snapshot, currentSnapshot, conflictRetried } = snapshots;
  if (!isSnapshotCurrent(context, currentSnapshot)) return { kind: "stop" };
  if (error instanceof SalesLiveApiError && error.status === 409) {
    return recoverLivePricingConflict(context, state, snapshot, currentSnapshot, conflictRetried);
  }
  const message = error instanceof Error && error.message.trim()
    ? error.message
    : translateAppMessage(context.preferredLanguage, "liveNoticeSaveFailed");
  context.notify(message, "error");
  return { kind: "stop" };
}

async function saveQueuedLivePricing(context: QueuedLivePricingContext, state: LivePricingQueueState, snapshot: QueuedLivePricingSnapshot, notifySuccess: boolean): Promise<boolean> {
  let currentSnapshot = snapshot;
  let conflictRetried = false;
  while (true) {
    if (!isSnapshotCurrent(context, currentSnapshot)) return true;
    let saved;
    try {
      saved = await saveAuthoritativeLivePricing(context, currentSnapshot.lotId, {
        liveSpotPrice: currentSnapshot.liveSpotPrice,
        liveBoxPriceSell: currentSnapshot.liveBoxPriceSell,
        livePackPrice: currentSnapshot.livePackPrice,
        currentLivePricingVersion: currentSnapshot.baseVersion
      }, requestOptions(context, currentSnapshot));
    } catch (error) {
      const recovery = await handleLivePricingSaveError(error, context, state, { snapshot, currentSnapshot, conflictRetried });
      if (recovery.kind === "retry") {
        currentSnapshot = recovery.snapshot;
        conflictRetried = true;
        continue;
      }
      return recovery.kind !== "review";
    }

    if (!isSnapshotCurrent(context, currentSnapshot)) return true;
    applyQueuedLivePricingSave(context, state, currentSnapshot, saved, notifySuccess);
    return true;
  }
}

async function flushQueuedLivePricingSave(context: QueuedLivePricingContext, notifySuccess = true): Promise<void> {
  const state = getLivePricingQueueState(context as object);
  if (state.inFlight || !state.queuedSnapshot) {
    return;
  }

  const snapshot = state.queuedSnapshot;
  const snapshotHash = createLivePricingHash(snapshot);
  if (state.lastSavedHash === snapshotHash) {
    state.queuedSnapshot = null;
    return;
  }

  state.inFlight = true;
  state.queuedSnapshot = null;

  let drainQueuedSnapshot = true;
  try {
    drainQueuedSnapshot = await saveQueuedLivePricing(context, state, snapshot, notifySuccess);
  } finally {
    state.inFlight = false;
    if (!drainQueuedSnapshot && state.timeoutId != null) {
      globalThis.clearTimeout(state.timeoutId);
      state.timeoutId = null;
    }
    if (drainQueuedSnapshot && state.queuedSnapshot) void flushQueuedLivePricingSave(context, notifySuccess);
  }
}

export function queueAuthoritativeLivePricingSave(context: QueuedLivePricingContext, lotId: number): void {
  const state = getLivePricingQueueState(context as object);
  const nextSnapshot = captureSnapshot(context, lotId);
  const nextHash = createLivePricingHash(nextSnapshot);
  if (state.lastSavedHash === nextHash && !state.inFlight) {
    return;
  }

  state.queuedSnapshot = nextSnapshot;
  if (state.timeoutId != null) {
    globalThis.clearTimeout(state.timeoutId);
  }
  state.timeoutId = Number(globalThis.setTimeout(() => {
    state.timeoutId = null;
    if (!isSnapshotCurrent(context, nextSnapshot)) return;
    void flushQueuedLivePricingSave(context, true);
  }, LIVE_PRICING_SAVE_DELAY_MS));
}

export function applyAuthoritativeLivePricingSnapshot(
  context: QueuedLivePricingContext,
  lotId: number,
  latest: {
    liveSpotPrice: number;
    liveBoxPriceSell: number;
    livePackPrice: number;
    version: number | null;
  }
): void {
  context.liveSpotPrice = latest.liveSpotPrice;
  context.liveBoxPriceSell = latest.liveBoxPriceSell;
  context.livePackPrice = latest.livePackPrice;
  context.currentLivePricingVersion = latest.version;
  context.livePricingHydrationStatus = "hydrated";
  context.livePricingHydratedLotId = lotId;
  const state = getLivePricingQueueState(context as object);
  state.lastSavedHash = createLivePricingHash(captureSnapshot(context, lotId));
  markLivePricingPollingBaseline(context as object, {
    liveSpotPrice: latest.liveSpotPrice,
    liveBoxPriceSell: latest.liveBoxPriceSell,
    livePackPrice: latest.livePackPrice,
    currentLivePricingVersion: latest.version
  });
}

export function resetAuthoritativeLivePricingState(context: QueuedLivePricingContext, lotId?: number): void {
  context.currentLivePricingVersion = null;
  context.livePricingHydrationStatus = typeof lotId === "number" ? "missing" : "idle";
  context.livePricingHydratedLotId = typeof lotId === "number" ? lotId : null;
  const state = getLivePricingQueueState(context as object);
  state.lastSavedHash = null;
  markLivePricingPollingBaseline(context as object, {
    liveSpotPrice: context.liveSpotPrice,
    liveBoxPriceSell: context.liveBoxPriceSell,
    livePackPrice: context.livePackPrice,
    currentLivePricingVersion: context.currentLivePricingVersion
  });
}
