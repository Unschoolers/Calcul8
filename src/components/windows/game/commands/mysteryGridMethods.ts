import { captureGameOutcomeGuard } from "../services/gameOutcomeSettlement.ts";
import type { GameSessionStateContext, GameBroadcastContext, GameCoordinatorContext } from "../../../../app-core/context/game.ts";
import type { RuntimeMethodState } from "../../../../app-core/context/runtime.ts";
import type { MysteryGridReveal, WheelConfig, WheelFairnessEntry } from "../../../../types/app.ts";
import {
  buildMysteryGridCellStates,
  createMysteryGridAutoResetPlan,
  createMysteryGridRevealPlan,
  getMysteryGridOutcomeCount,
  pickUnrevealedMysteryGridCellIndex,
  type MysteryGridCellState
} from "../../../../app-core/shared/game-domain.ts";
import { getWheelDisplayConfig } from "../coordinator/gameComputedShared.ts";
import type { GameHostState } from "../services/gameHostState.ts";
import { getWheelController } from "../services/gameSessionState.ts";
import { confirmGamePreorderConsumption, getWheelPreorderSourceLotIds } from "../services/gamePreorderConfirmation.ts";
import { hashSeed, hashWheelLayoutForFairness } from "../services/wheelFairnessLayout.ts";
import type { WheelSlot } from "../services/wheelSlots.ts";
import { playMysteryGridRevealDing, playMysteryGridShuffleTick } from "../services/wheelAudio.ts";
import {
  applyWheelSpinBlockedReason,
  beginWheelSpin,
  buildWheelSpinFairnessEntry,
  finalizeWheelSpinProof,
  getWheelSpinSlots,
  shouldRecordWheelLiveSession
} from "../services/wheelSpinState.ts";

export type MysteryGridCell = MysteryGridCellState;

type MysteryGridCommandContext = GameSessionStateContext
  & Pick<GameBroadcastContext, "activeScopeType" | "activeWorkspaceId" | "googleAuthEpoch" | "activeWheelConfigId">
  & Pick<GameCoordinatorContext, "lots" | "preferredLanguage">
  & Pick<RuntimeMethodState, "askConfirmation">
  & Pick<GameHostState,
    | "wheelAutospinEnabled" | "wheelGridHighlightCellIndex" | "wheelGridResetAnimating"
    | "wheelGridRevealAnimating" | "wheelMode" | "wheelSoundEnabled"
  >
  & {
    activeWheelConfig: WheelConfig | null;
    wheelDisplayConfig: WheelConfig | null;
    wheelDisplaySlots: WheelSlot[];
    wheelSpinBlockedReason: string;
    $refs?: { mysteryGridSurface?: MysteryGridSurfacePreviewController };
    animateMysteryGridRandomSelection(cellIndex: number): Promise<void>;
    appendWheelFairnessHistory(entry: WheelFairnessEntry, options?: { preview?: boolean }): void;
    landOnSlot(slotIndex: number, options?: { recordSession?: boolean }): void;
    recordPreviewSpinResult(slotIndex: number): void;
    recordSpinResult(slotIndex: number): Promise<void>;
    revealMysteryGridCell(cellIndex: number, recordSession?: boolean, options?: { randomCell?: boolean }): Promise<void>;
    saveWheelSession(): void;
    scheduleNextWheelAutospin(delayMs?: number): void;
  };

type MysteryGridSurfacePreviewController = {
  previewMysteryGridSelection?: (cellIndex: number) => void;
  clearMysteryGridSelectionPreview?: () => void;
};

const activeGridRevealOperations = new WeakMap<object, number>();
let nextGridRevealOperationId = 0;

function getGridReveals(context: Record<string, unknown>, preview: boolean): MysteryGridReveal[] {
  const controller = getWheelController(context);
  return ((preview ? controller.wheelPreviewGridReveals : controller.wheelGridReveals) || []) as MysteryGridReveal[];
}

function hasPendingLiveInventoryIssues(context: Record<string, unknown>): boolean {
  return Array.isArray(context.wheelPendingInventoryIssues)
    && context.wheelPendingInventoryIssues.length > 0;
}

function setGridReveals(context: Record<string, unknown>, preview: boolean, reveals: MysteryGridReveal[]): void {
  const controller = getWheelController(context);
  if (preview) {
    controller.wheelPreviewGridReveals = reveals;
  } else {
    controller.wheelGridReveals = reveals;
  }
}

export function getMysteryGridCellCount(config: WheelConfig | null | undefined): number {
  return getMysteryGridOutcomeCount(config);
}

export function isMysteryGridConfig(config: WheelConfig | null | undefined): boolean {
  return config?.gameType === "grid";
}

export function buildMysteryGridCells(context: Record<string, unknown>): MysteryGridCell[] {
  const config = (context.wheelDisplayConfig as WheelConfig | null) || getWheelDisplayConfig(context);
  const preview = context.wheelMode === "config";
  return buildMysteryGridCellStates({
    cellCount: getMysteryGridCellCount(config),
    reveals: getGridReveals(context, preview)
  });
}

export function pickRandomMysteryGridCellIndex(
  cells: MysteryGridCell[],
  random: () => number = Math.random
): number {
  return pickUnrevealedMysteryGridCellIndex(cells, random);
}

function waitForMysteryGridAnimationFrame(delayMs: number): Promise<void> {
  if (delayMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, Math.max(0, delayMs));
  });
}

function shouldReduceMotion(context?: Record<string, unknown>): boolean {
  return context?.wheelReducedMotion === true
    || typeof window === "undefined"
    || (typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

function shouldPlayWheelSounds(context: Record<string, unknown>): boolean {
  return context.wheelSoundEnabled !== false;
}

function getMysteryGridSurfacePreviewController(context: Record<string, unknown>): MysteryGridSurfacePreviewController | null {
  const refs = (context.$refs || {}) as Record<string, unknown>;
  const controller = refs.mysteryGridSurface as MysteryGridSurfacePreviewController | undefined;
  return controller && typeof controller === "object" ? controller : null;
}

async function playMysteryGridRevealAnimation(context: Record<string, unknown>, cellIndex: number): Promise<void> {
  context.wheelGridRevealAnimating = true;
  context.wheelGridHighlightCellIndex = cellIndex;
  getMysteryGridSurfacePreviewController(context)?.previewMysteryGridSelection?.(cellIndex);
  // Publish the pre-reveal highlight so spectator mode can mirror the selector shake.
  ((context as Record<string, unknown>).publishGameSpectatorSessionSnapshot as (() => Promise<void>) | undefined)?.();
  await waitForMysteryGridAnimationFrame(shouldReduceMotion(context) ? 0 : 620);
}

function scheduleMysteryGridAutoReset(
  context: Record<string, unknown>,
  params: {
    preview: boolean;
    gridCellCount: number;
  }
): void {
  const timerKey = params.preview ? "_wheelPreviewGridAutoResetTimer" : "_wheelGridAutoResetTimer";
  const existingTimer = context[timerKey] as ReturnType<typeof setTimeout> | undefined;
  if (existingTimer) {
    globalThis.clearTimeout(existingTimer);
  }
  context[timerKey] = undefined;

  if (!params.preview && hasPendingLiveInventoryIssues(context)) return;

  const resetPlan = createMysteryGridAutoResetPlan({
    revealedCount: getGridReveals(context, params.preview).length,
    cellCount: params.gridCellCount,
    reducedMotion: shouldReduceMotion(context)
  });
  if (!resetPlan) return;

  context[timerKey] = globalThis.setTimeout(() => {
    const currentReveals = getGridReveals(context, params.preview);
    if (currentReveals.length < params.gridCellCount) return;
    if (!params.preview && hasPendingLiveInventoryIssues(context)) {
      context.wheelGridResetAnimating = false;
      return;
    }

    context.wheelGridResetAnimating = true;
    ((context as Record<string, unknown>).publishGameSpectatorSessionSnapshot as (() => Promise<void>) | undefined)?.();

    globalThis.setTimeout(() => {
      if (getGridReveals(context, params.preview).length < params.gridCellCount
        || (!params.preview && hasPendingLiveInventoryIssues(context))) {
        context.wheelGridResetAnimating = false;
        return;
      }
      const resetSession = params.preview
        ? (context as Record<string, unknown> & { resetPreviewSession?: () => void }).resetPreviewSession
        : (context as Record<string, unknown> & { resetWheelSession?: () => void }).resetWheelSession;
      if (typeof resetSession === "function") {
        resetSession.call(context);
      } else {
        setGridReveals(context, params.preview, []);
        ((context as Record<string, unknown> & { saveWheelSession?: () => void }).saveWheelSession)?.();
      }
      context.wheelGridHighlightCellIndex = -1;
      context.wheelGridRevealAnimating = false;
      context.wheelGridResetAnimating = false;
    }, resetPlan.resetDelayMs);
  }, resetPlan.startDelayMs);
}

function appendGridReveal(
  context: Record<string, unknown>,
  params: {
    preview: boolean;
    cellIndex: number;
    slotIndex: number;
    slots: WheelSlot[];
    spinNumber: number;
  }
): void {
  const slot = params.slots[params.slotIndex];
  if (!slot) return;
  const current = getGridReveals(context, params.preview);
  if (current.some((entry) => entry.cellIndex === params.cellIndex)) return;
  setGridReveals(context, params.preview, [
    ...current,
    {
      cellIndex: params.cellIndex,
      slotIndex: params.slotIndex,
      label: slot.name,
      color: slot.color,
      tier: slot.tier,
      spinNumber: params.spinNumber,
      timestamp: Date.now()
    }
  ]);
}

function requestGridPreorderConfirmation(vm: MysteryGridCommandContext, config: WheelConfig | null, shouldRecordLiveSession: boolean, isCurrentOutcome: () => boolean): Promise<boolean> | null {
  const preorderLotIds = getWheelPreorderSourceLotIds(config);
  if (shouldRecordLiveSession && preorderLotIds.length > 0) {
    const confirmation = confirmGamePreorderConsumption(vm, {
      lotIds: preorderLotIds,
      sessionKey: `grid:${vm.activeWheelConfigId}:${getWheelController(vm).wheelGridLayoutSeed}`,
      configSnapshot: {
        activeConfig: vm.activeWheelConfig,
        displayConfig: config,
        displaySlots: vm.wheelDisplaySlots,
        layoutSeed: getWheelController(vm).wheelGridLayoutSeed
      },
      isCurrentOperation: isCurrentOutcome
    });
    // The helper clears stale approvals synchronously, including received-only draws.
    const hasAwaitingSource = preorderLotIds.some((lotId) =>
      (vm.lots || []).some((lot) => lot.id === lotId && Boolean(lot.expectedReceiptDate))
    );
    return hasAwaitingSource ? confirmation : null;
  }
  return null;
}

function completeGridReveal(vm: MysteryGridCommandContext, context: Record<string, unknown>, params: {
  preview: boolean; targetCellIndex: number; targetIndex: number; slots: WheelSlot[];
  shouldRecordLiveSession: boolean; fairnessResult: Parameters<typeof buildWheelSpinFairnessEntry>[1]["fairnessResult"]; gridCellCount: number;
}): void {
  const { preview, targetCellIndex, targetIndex, slots, shouldRecordLiveSession, fairnessResult, gridCellCount } = params;
  const spinController = getWheelController(vm);
  const spinNumber = Number(shouldRecordLiveSession
    ? (vm.wheelTotalSpins || 0)
    : (spinController.wheelPreviewTotalSpins || 0));
  appendGridReveal(context, {
    preview,
    cellIndex: targetCellIndex,
    slotIndex: targetIndex,
    slots,
    spinNumber
  });
  if (shouldPlayWheelSounds(context)) {
    playMysteryGridRevealDing();
  }

  finalizeWheelSpinProof(vm, fairnessResult);
  vm.appendWheelFairnessHistory(buildWheelSpinFairnessEntry(vm, {
    fairnessResult,
    slots,
    targetIndex,
    shouldRecordLiveSession
  }), { preview });
  vm.wheelSpinning = false;
  vm.wheelGridHighlightCellIndex = targetCellIndex;
  vm.wheelGridRevealAnimating = false;
  getMysteryGridSurfacePreviewController(context)?.clearMysteryGridSelectionPreview?.();
  vm.saveWheelSession();
  vm.landOnSlot(targetIndex, { recordSession: shouldRecordLiveSession });
  if (getGridReveals(context, preview).length >= gridCellCount) {
    scheduleMysteryGridAutoReset(context, {
      preview,
      gridCellCount
    });
  }
}

async function executeGridReveal(vm: MysteryGridCommandContext, context: Record<string, unknown>, params: {
  targetCellIndex: number; options: { randomCell?: boolean }; gridCellCount: number; preview: boolean;
  slots: WheelSlot[]; operationId: number; isCurrentOutcome: () => boolean; shouldRecordLiveSession: boolean;
}): Promise<void> {
  let { targetCellIndex } = params;
  const { options, gridCellCount, preview, slots, operationId, isCurrentOutcome, shouldRecordLiveSession } = params;
  if (options.randomCell) {
    targetCellIndex = pickRandomMysteryGridCellIndex(buildMysteryGridCells(context));
  }
  if (!Number.isFinite(targetCellIndex) || targetCellIndex < 0 || targetCellIndex >= gridCellCount) return;
  if (getGridReveals(context, preview).some((entry) => entry.cellIndex === targetCellIndex)) return;
  if (options.randomCell) {
    await vm.animateMysteryGridRandomSelection(targetCellIndex);
    if (!isCurrentOutcome()) return;
  }

  const revealPlan = createMysteryGridRevealPlan(targetCellIndex, slots);
  if (!revealPlan) return;
  const targetIndex = revealPlan.slotIndex;
  const layoutHash = await hashWheelLayoutForFairness(slots);
  if (!isCurrentOutcome()) return;
  const seed = `grid-cell:${targetCellIndex}:${layoutHash}`;
  const fairnessResult = {
    resultIndex: targetIndex,
    hash: await hashSeed(seed),
    seed,
    layoutHash,
    algorithm: "whatfees-grid-v1"
  };

  await playMysteryGridRevealAnimation(context, targetCellIndex);
  if (!isCurrentOutcome() || activeGridRevealOperations.get(vm) !== operationId) return;
  beginWheelSpin(vm, fairnessResult);

  if (shouldRecordLiveSession) {
    await vm.recordSpinResult(targetIndex);
    if (!isCurrentOutcome()) return;
  } else {
    vm.recordPreviewSpinResult(targetIndex);
  }

  completeGridReveal(vm, context, { preview, targetCellIndex, targetIndex, slots, shouldRecordLiveSession, fairnessResult, gridCellCount });
}

export const mysteryGridMethods = {
  async animateMysteryGridRandomSelection(this: MysteryGridCommandContext | Record<string, unknown>, targetCellIndex: number): Promise<void> {
    const vm = this as MysteryGridCommandContext;
    const context = this as Record<string, unknown>;
    const cells = buildMysteryGridCells(context);
    const unrevealedCells = cells.filter((cell) => !cell.revealed);
    if (!unrevealedCells.length || targetCellIndex < 0) return;
    const reducedMotion = shouldReduceMotion(context);
    const steps = reducedMotion ? [targetCellIndex] : Array.from(Array(18).keys(), index => {
      const randomCell = unrevealedCells[Math.floor(Math.random() * unrevealedCells.length)];
      return index === 17 ? targetCellIndex : (randomCell?.index ?? targetCellIndex);
    });
    vm.wheelGridRevealAnimating = true;
    const surfacePreview = getMysteryGridSurfacePreviewController(context);
    try {
      for (let index = 0; index < steps.length; index += 1) {
        const highlightCellIndex = steps[index] ?? targetCellIndex;
        if (surfacePreview?.previewMysteryGridSelection) {
          surfacePreview.previewMysteryGridSelection(highlightCellIndex);
        } else {
          vm.wheelGridHighlightCellIndex = highlightCellIndex;
        }
        const progress = steps.length <= 1 ? 1 : index / (steps.length - 1);
        if (!reducedMotion && shouldPlayWheelSounds(context)) {
          playMysteryGridShuffleTick(progress);
        }
        const delayMs = reducedMotion ? 0 : 32 + Math.round(progress * progress * 58);
        await waitForMysteryGridAnimationFrame(delayMs);
      }
    } finally {
      vm.wheelGridHighlightCellIndex = targetCellIndex;
      vm.wheelGridRevealAnimating = false;
      surfacePreview?.clearMysteryGridSelectionPreview?.();
    }
  },

  async revealMysteryGridRandomCell(this: MysteryGridCommandContext | Record<string, unknown>, recordSession = true): Promise<void> {
    const vm = this as MysteryGridCommandContext;
    const reveal = vm.revealMysteryGridCell;
    if (typeof reveal === "function") {
      await reveal.call(this, -1, recordSession, { randomCell: true });
      return;
    }
    await mysteryGridMethods.revealMysteryGridCell.call(this, -1, recordSession, { randomCell: true });
  },

  async runMysteryGridAutoPreviewAnimation(this: MysteryGridCommandContext | Record<string, unknown>): Promise<void> {
    const vm = this as MysteryGridCommandContext;
    if (vm.wheelGridRevealAnimating || vm.wheelSpinning) return;
    const cells = buildMysteryGridCells(this as Record<string, unknown>);
    const cellIndex = pickRandomMysteryGridCellIndex(cells);
    if (cellIndex < 0) return;
    await vm.animateMysteryGridRandomSelection(cellIndex);
    if (vm.wheelAutospinEnabled) {
      vm.scheduleNextWheelAutospin?.();
    }
  },

  async revealMysteryGridCell(
    this: MysteryGridCommandContext | Record<string, unknown>,
    cellIndex: number,
    recordSession = true,
    options: { randomCell?: boolean } = {}
  ): Promise<void> {
    const vm = this as MysteryGridCommandContext;
    const context = this as Record<string, unknown>;
    const slots = getWheelSpinSlots(vm);
    const config = vm.wheelDisplayConfig || getWheelDisplayConfig(context);
    const gridCellCount = getMysteryGridCellCount(config);
    const targetCellIndex = Math.floor(Number(cellIndex));
    const shouldRecordLiveSession = shouldRecordWheelLiveSession(vm, recordSession);
    const preview = !shouldRecordLiveSession;

    if (vm.wheelSpinning || vm.wheelGridRevealAnimating || activeGridRevealOperations.has(vm) || !slots.length) return;
    if (shouldRecordLiveSession && vm.wheelSpinBlockedReason) {
      applyWheelSpinBlockedReason(vm, vm.wheelSpinBlockedReason);
      return;
    }
    const operationId = ++nextGridRevealOperationId;
    activeGridRevealOperations.set(vm, operationId);
    const isCurrentOutcome = shouldRecordLiveSession ? captureGameOutcomeGuard(vm) : () => true;
    try {
      const confirmation = requestGridPreorderConfirmation(vm, config, shouldRecordLiveSession, isCurrentOutcome);
      if (confirmation && !await confirmation) return;
      if (activeGridRevealOperations.get(vm) !== operationId || !isCurrentOutcome()) return;

      await executeGridReveal(vm, context, { targetCellIndex, options, gridCellCount, preview, slots, operationId, isCurrentOutcome, shouldRecordLiveSession });
    } finally {
      if (activeGridRevealOperations.get(vm) === operationId) {
        activeGridRevealOperations.delete(vm);
        vm.wheelSpinning = false;
      }
    }
  },

  clearMysteryGridReveals(this: MysteryGridCommandContext, options: { preview?: boolean } = {}): void {
    setGridReveals(this as unknown as Record<string, unknown>, options.preview === true, []);
  }
};


