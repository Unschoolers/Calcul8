import { performCloudSyncPull } from "./sync-pull.ts";
import { performCloudSyncPush } from "./sync-push.ts";
import type { SyncSession } from "./sync-session.ts";
import type { PersistenceOutcome } from "../../../shared/persistence-outcomes.ts";
import type { UnacknowledgedSyncPush } from "./sync-push-acknowledgement.ts";

type Completion = (outcome: PersistenceOutcome) => void;
type GuardedPull = {
  forceApply: boolean;
  expectedPayloadSignature?: string;
  isRequestCurrent?: () => boolean;
  completion: Completion;
};

export type SyncCoordinatorState = {
  unacknowledgedPush: UnacknowledgedSyncPush | null;
  drainPromise: Promise<void> | null;
  activeOperation: "pull" | "push" | null;
  pendingPull: boolean;
  pendingPullForceApply: boolean;
  pendingPush: boolean;
  pendingPushForce: boolean;
  pendingPushAllowEmptyOverwrite: boolean;
  pendingPushTreatConflictAsSuccess: boolean;
  pendingPullCompletions: Completion[];
  activePullCompletions: Completion[];
  pendingPushCompletions: Completion[];
  pendingGuardedPulls: GuardedPull[];
  cleanConflictRecovery: {
    promise: Promise<PersistenceOutcome>;
    outcome?: PersistenceOutcome;
  } | null;
};

const syncCoordinatorStateByApp = new WeakMap<object, Map<string, SyncCoordinatorState>>();

export function getSyncCoordinatorState(app: object, scopeKey: string): SyncCoordinatorState {
  let scopeStates = syncCoordinatorStateByApp.get(app);
  if (!scopeStates) {
    scopeStates = new Map<string, SyncCoordinatorState>();
    syncCoordinatorStateByApp.set(app, scopeStates);
  }

  let state = scopeStates.get(scopeKey);
  if (!state) {
    state = {
      unacknowledgedPush: null,
      drainPromise: null,
      activeOperation: null,
      pendingPull: false,
      pendingPullForceApply: false,
      pendingPush: false,
      pendingPushForce: false,
      pendingPushAllowEmptyOverwrite: false,
      pendingPushTreatConflictAsSuccess: false,
      pendingPullCompletions: [],
      activePullCompletions: [],
      pendingPushCompletions: [],
      pendingGuardedPulls: [],
      cleanConflictRecovery: null
    };
    scopeStates.set(scopeKey, state);
  }
  return state;
}

function coordinatorFailure(session: SyncSession, label: string, error: unknown): PersistenceOutcome {
  if (!session.isCurrentScope()) return { kind: "skipped", reason: "stale-scope" };
  session.deps.setSyncStatusError(session.app);
  console.warn(`[whatfees] Cloud sync ${label} coordinator error`, error);
  return { kind: "failure", error, stage: "sync" };
}

function completeSyncOperations(completions: Completion[], outcome: PersistenceOutcome): void {
  for (const complete of completions) complete(outcome);
}

function completeRecoveredPull(state: SyncCoordinatorState, forceApply: boolean): boolean {
  if (forceApply || !state.cleanConflictRecovery?.outcome) return false;
  const recoveryOutcome = state.cleanConflictRecovery.outcome;
  state.cleanConflictRecovery = null;
  completeSyncOperations(state.activePullCompletions.splice(0), recoveryOutcome);
  return true;
}

function dequeuePull(state: SyncCoordinatorState): {
  options: Parameters<typeof performCloudSyncPull>[1];
  label: string;
  complete: Completion;
} | null {
  const guardedPull = state.pendingGuardedPulls.shift();
  if (guardedPull) {
    return {
      options: {
        forceApply: guardedPull.forceApply,
        expectedPayloadSignature: guardedPull.expectedPayloadSignature,
        isRequestCurrent: guardedPull.isRequestCurrent
      },
      label: "guarded pull",
      complete: outcome => guardedPull.completion(outcome)
    };
  }

  const forceApply = state.pendingPullForceApply;
  state.pendingPull = false;
  state.pendingPullForceApply = false;
  state.activePullCompletions = state.pendingPullCompletions.splice(0);
  if (completeRecoveredPull(state, forceApply)) return null;
  state.cleanConflictRecovery = null;
  return {
    options: { forceApply },
    label: "pull",
    complete: outcome => completeSyncOperations(state.activePullCompletions.splice(0), outcome)
  };
}

async function drainSyncQueue(
  session: SyncSession
): Promise<void> {
  const { state } = session;
  while (state.pendingGuardedPulls.length > 0 || state.pendingPull || state.pendingPush) {
    if (state.pendingGuardedPulls.length > 0 || state.pendingPull) {
      const pull = dequeuePull(state);
      if (!pull) continue;
      state.activeOperation = "pull";
      let outcome: PersistenceOutcome;
      try {
        outcome = await performCloudSyncPull(session, pull.options);
      } catch (error) {
        outcome = coordinatorFailure(session, pull.label, error);
      } finally {
        state.activeOperation = null;
      }
      pull.complete(outcome);
      continue;
    }

    const force = state.pendingPushForce;
    const allowEmptyOverwrite = state.pendingPushAllowEmptyOverwrite;
    const treatConflictAsSuccess = state.pendingPushTreatConflictAsSuccess;
    state.pendingPush = false;
    state.pendingPushForce = false;
    state.pendingPushAllowEmptyOverwrite = false;
    state.pendingPushTreatConflictAsSuccess = false;
    const completions = state.pendingPushCompletions.splice(0);
    state.activeOperation = "push";
    let outcome: PersistenceOutcome;
    try {
      outcome = await performCloudSyncPush(session, force, { allowEmptyOverwrite, treatConflictAsSuccess });
    } catch (error) {
      outcome = coordinatorFailure(session, "push", error);
    } finally {
      state.activeOperation = null;
    }
    completeSyncOperations(completions, outcome);
    if (!state.pendingPull) state.cleanConflictRecovery = null;
  }
}

export function beginCleanConflictRecovery(
  session: SyncSession,
  recover: () => Promise<PersistenceOutcome>
): Promise<PersistenceOutcome> {
  const existing = session.state.cleanConflictRecovery;
  if (existing) return existing.promise;

  const recovery: NonNullable<SyncCoordinatorState["cleanConflictRecovery"]> = {
    promise: Promise.resolve({ kind: "failure", error: new Error("Clean conflict recovery did not start."), stage: "sync" })
  };
  session.state.cleanConflictRecovery = recovery;
  recovery.promise = Promise.resolve().then(recover).then((outcome) => {
    recovery.outcome = outcome;
    return outcome;
  }, (error): PersistenceOutcome => {
    const outcome: PersistenceOutcome = session.isCurrentScope()
      ? { kind: "failure", error, stage: "sync" }
      : { kind: "skipped", reason: "stale-scope" };
    recovery.outcome = outcome;
    return outcome;
  });
  return recovery.promise;
}

export function scheduleSyncDrain(session: SyncSession): Promise<void> {
  const { state } = session;
  if (state.drainPromise) {
    return state.drainPromise;
  }

  state.drainPromise = (async () => {
    try {
      await drainSyncQueue(session);
    } finally {
      state.drainPromise = null;
      if (state.pendingGuardedPulls.length > 0 || state.pendingPull || state.pendingPush) void scheduleSyncDrain(session);
    }
  })();

  return state.drainPromise;
}
