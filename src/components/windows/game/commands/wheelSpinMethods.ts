import { reportRecoverableError } from "../../../../app-core/shared/recoverable-error.ts";
import { broadcastWheelSession } from "../../../../app-core/methods/ui/spectator/wheel-broadcast.ts";
import { translateAppMessage } from "../../../../app-core/i18n/index.ts";
import { createWheelFairnessProofLink } from "../../../../app-core/methods/wheel-fairness-api.ts";
import { isSinglesLot } from "../../../../app-core/shared/lot-types.ts";
import { getWheelTierSourceLotIds, isWheelTierMultiLot } from "../../../../app-core/shared/wheel-tier-sources.ts";
import {
    chooseWheelPreviewTargetIndex,
    createWheelSpinPlan,
    easeOutQuart,
    resolveWheelLiveDurationMs,
    resolveWheelLiveExtraRotations,
    resolveWheelPreviewDurationMs,
    resolveWheelPreviewExtraRotations
} from "../../../../app-core/shared/game-spin.ts";
import { assignWheelPendingInventoryIssues, normalizeWheelPendingInventoryIssues } from "../../../../app-core/shared/wheel-session-compat.ts";
import type { GameCoordinatorContext, GameSessionStateContext } from "../../../../app-core/context/game.ts";
import type { RuntimeMethodState } from "../../../../app-core/context/runtime.ts";
import type { Lot, PendingWheelChaseObligation, Sale, WheelConfig, WheelTier, WheelFairnessEntry } from "../../../../types/app.ts";
import {
    ensureWheelCanvasSize,
    getStaticWheelRender,
    getWheelCanvasDpr,
    renderWheelSurface
} from "../stage/wheelCanvasRender.ts";
import { playWheelTick } from "../services/wheelAudio.ts";
import type { GameHostState } from "../services/gameHostState.ts";
import { getWheelController } from "../services/gameSessionState.ts";
import { captureGameOutcomeGuard, settleSessionGameOutcomeSale } from "../services/gameOutcomeSettlement.ts";
import type { WheelSlot } from "../services/wheelSlots.ts";
import { serializeWheelLayoutForFairness } from "../services/wheelFairnessLayout.ts";
import {
    getAvailableSinglesQuantityForWheelTier,
    getRemainingPacksForWheelLot
} from "../services/wheelSaleSupport.ts";
import { calculateWheelSaleNetRevenue } from "../services/wheelPricing.ts";
import { resolveWheelFairnessSpin } from "../services/wheelSpinFairness.ts";
import {
    applyWheelSpinBlockedReason,
    beginWheelSpin,
    buildWheelReadableVerificationUrl,
    buildWheelSpinFairnessEntry,
    finalizeWheelSpinProof,
    getWheelSpinSlots,
    shouldRecordWheelLiveSession
} from "../services/wheelSpinState.ts";
import { recordWheelSessionSpin } from "../services/wheelSessionState.ts";
import { confirmGamePreorderConsumption, getWheelPreorderSourceLotIds } from "../services/gamePreorderConfirmation.ts";

type WheelSpinCommandContext = GameSessionStateContext
  & Partial<Pick<GameCoordinatorContext, "preferredLanguage">>
  & Pick<GameCoordinatorContext,
    | "lots" | "addWheelSaleToLot" | "wheelConfigs" | "activeWheelConfigId"
    | "activeScopeType" | "activeWorkspaceId" | "googleAuthEpoch" | "hasProAccess" | "whatnotFeeSummary"
  >
  & Pick<RuntimeMethodState, "askConfirmation">
  & Pick<GameHostState,
    | "wheelAutospinEnabled" | "wheelSoundEnabled" | "wheelCanvasSize" | "wheelChaseDialog"
    | "wheelChasePendingTierId" | "wheelChasePreviewMode" | "wheelChaseReplacementSinglesId" | "wheelViewportWidth"
  >
  & {
    activeWheelConfig: WheelConfig | null;
    wheelDisplayConfig: WheelConfig | null;
    wheelDisplaySlots: WheelSlot[];
    wheelIsCompactLayout: boolean;
    wheelSpinBlockedReason: string;
    _gameSpectatorSpinAnimation?: import("../../../../types/app.ts").GameSpectatorSpinAnimation | null;
    _wheelAnimationAngle?: number;
    _wheelCelebrationAnimId?: number;
    _wheelHighlightTime?: number;
    _wheelHighlightTimeoutId?: number;
    _wheelStaticRenderCache?: unknown;
    $refs?: Record<string, unknown>;
    appendWheelFairnessHistory(entry: WheelFairnessEntry, options?: { preview?: boolean }): void;
    drawWheel(offset?: number): void;
    landOnSlot(slotIndex: number, options?: { recordSession?: boolean }): void;
    recordPreviewSpinResult(slotIndex: number): void;
    recordSpinResult(slotIndex: number): Promise<void>;
    saveWheelSession(options?: { strict?: boolean }): void;
    scheduleNextWheelAutospin(delayMs?: number): void;
    spinWheelInternal(recordSession?: boolean): Promise<void>;
    stopWheelAutospin(): void;
    triggerWheelCelebration?(payload: { label: string; color: string; image?: string; emoji?: string; preview?: boolean }): void;
  };

function queuePendingInventoryIssue(
  context: WheelSpinCommandContext,
  params: {
    slot: WheelSlot;
    slotIndex: number;
    boundLotId: number | null;
    boundSinglesId?: number | null;
    candidateLotIds?: number[];
    requiresLotSelection?: boolean;
    warningText?: string;
  }
): void {
  const pendingIssues = normalizeWheelPendingInventoryIssues(context.wheelPendingInventoryIssues);
  pendingIssues.push({
    slotName: params.slot.name,
    slotColor: params.slot.color,
    slotCost: params.slot.cost,
    slotTier: params.slot.tier,
    slotPacksCount: params.slot.packsCount,
    slotDeductionType: params.slot.deductionType,
    slotIndex: params.slotIndex,
    selectedLotId: params.requiresLotSelection === true ? null : params.boundLotId,
    spinNumber: context.wheelTotalSpins || 0,
    slotSinglesId: params.boundSinglesId ?? null,
    ...(params.candidateLotIds?.length ? { candidateLotIds: params.candidateLotIds } : {}),
    ...(params.requiresLotSelection === true ? { requiresLotSelection: true } : {})
  });
  assignWheelPendingInventoryIssues(context as unknown as Record<string, unknown>, pendingIssues);
  const issueController = getWheelController(context);
  issueController.wheelInventoryWarning = params.warningText || "";
  context.saveWheelSession();
}

const MOBILE_SPIN_FRAME_INTERVAL_MS = 33;
const DESKTOP_CELEBRATION_FRAME_INTERVAL_MS = 33;
const MOBILE_CELEBRATION_FRAME_INTERVAL_MS = 50;
const activeWheelSpinOperations = new WeakMap<object, number>();
let nextWheelSpinOperationId = 0;

function copyWheelValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function nextChaseSaleId(): number {
  const values = new Uint32Array(2);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(values);
  else {
    values[0] = Math.floor(Math.random() * 0xffffffff);
    values[1] = Date.now() >>> 0;
  }
  return ((values[0]! & 0x1fffff) * 0x100000000 + values[1]!) || 1;
}

function buildChaseSaleDraft(
  context: WheelSpinCommandContext, tier: WheelTier, slot: WheelSlot,
  options: { config: WheelConfig; lot: Lot | undefined; spinNumber: number }
): Sale | null {
  const { config, lot, spinNumber } = options;
  let saleDraft: Sale | null = null;
  if (tier.boundLotId != null && tier.deductionType !== "none" && (tier.packsCount || 0) > 0) {
    const now = new Date();
    saleDraft = {
      id: nextChaseSaleId(),
      type: "wheel",
      quantity: tier.deductionType === "singles" ? 1 : tier.packsCount,
      packsCount: tier.packsCount,
      price: config.spinPrice,
      priceIsTotal: true,
      buyerShipping: lot?.sellingShippingPerOrder ?? 0,
      date: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`,
      memo: `Wheel spin #${spinNumber}: ${slot.name}`,
      linkedWheelId: config.id,
      winningTierId: tier.id,
      costOfWinningTier: slot.cost,
      netRevenue: calculateWheelSaleNetRevenue(config, lot, context.whatnotFeeSummary),
      wasWhatnotSale: lot?.feeProfilePreset === "whatnot",
      ...(tier.boundSinglesId != null ? { singlesPurchaseEntryId: tier.boundSinglesId } : {})
    };
  }
  return saleDraft;
}

function buildChaseSinglesSnapshot(prize: NonNullable<Lot["singlesPurchases"]>[number] | undefined): Pick<PendingWheelChaseObligation["originalPrize"], "singlesSourceFingerprint" | "singlesSourceSnapshot"> {
  if (!prize) return {};
  return {
    singlesSourceFingerprint: JSON.stringify({
      item: prize.item,
      cardNumber: prize.cardNumber ?? null,
      externalSku: prize.externalSku ?? null,
      image: prize.image ?? null,
      condition: prize.condition ?? null,
      language: prize.language ?? null,
    }), singlesSourceSnapshot: JSON.stringify({
      item: prize.item,
      cardNumber: prize.cardNumber ?? null,
      externalSku: prize.externalSku ?? null,
      image: prize.image ?? null,
      condition: prize.condition ?? null,
      language: prize.language ?? null,
      cost: prize.cost,
      currency: prize.currency ?? null,
      quantity: prize.quantity,
      marketValue: prize.marketValue,
      marketValueCurrency: prize.marketValueCurrency ?? null
    })
  };
}

function buildChasePrizeSnapshot(
  tier: WheelTier, slot: WheelSlot, lot: Lot | undefined,
  prize: NonNullable<Lot["singlesPurchases"]>[number] | undefined
): PendingWheelChaseObligation["originalPrize"] {
  return {
    slotLabel: slot.name,
    slotColor: slot.color,
    lotId: tier.boundLotId ?? null,
    singlesEntryId: tier.boundSinglesId ?? null,
    ...(lot ? { lotType: lot.lotType ?? (isSinglesLot(lot) ? "singles" : "bulk") } : {}),
    itemLabel: prize?.item || slot.name,
    ...(prize?.image ? { image: prize.image } : {}),
    ...buildChaseSinglesSnapshot(prize)
  };
}

function preparePendingChaseObligation(
  context: WheelSpinCommandContext,
  slot: WheelSlot,
  slotIndex: number,
  config: WheelConfig
): PendingWheelChaseObligation | null {
  const tier = config.tiers.find((entry) => entry.id === slot.tier);
  if (!tier) return null;
  const originalConfig = copyWheelValue(config);
  const originalTier = copyWheelValue(tier);
  const lot = tier.boundLotId == null ? undefined : (context.lots || []).find((entry) => entry.id === tier.boundLotId);
  const prize = lot?.singlesPurchases?.find((entry) => entry.id === tier.boundSinglesId);
  const spinNumber = context.wheelTotalSpins || 0;
  const saleDraft = buildChaseSaleDraft(context, tier, slot, { config, lot, spinNumber });
  return {
    version: 1,
    configId: config.id,
    spinNumber,
    tierId: tier.id,
    slotIndex,
    originalConfig,
    originalSourceJson: JSON.stringify(originalConfig),
    originalTier,
    originalPrize: buildChasePrizeSnapshot(tier, slot, lot, prize),
    saleDraft
  };
}

function acquireWheelSpin(context: WheelSpinCommandContext): number {
  const operationId = ++nextWheelSpinOperationId;
  activeWheelSpinOperations.set(context, operationId);
  return operationId;
}

function startWheelSpin(context: WheelSpinCommandContext, operationId: number): boolean {
  if (activeWheelSpinOperations.get(context) !== operationId) return false;
  context.wheelSpinning = true;
  return true;
}

function releaseWheelSpin(context: WheelSpinCommandContext, operationId: number): void {
  if (activeWheelSpinOperations.get(context) !== operationId) return;
  activeWheelSpinOperations.delete(context);
  context.wheelSpinning = false;
}

function ownsWheelSpin(context: WheelSpinCommandContext, operationId: number): boolean {
  return activeWheelSpinOperations.get(context) === operationId;
}

function isCompactWheelPerformanceMode(context: WheelSpinCommandContext): boolean {
  const viewportWidth = Number(context.wheelViewportWidth || 0);
  const isCompactLayout = context.wheelIsCompactLayout === true || (viewportWidth > 0 && viewportWidth <= 720);
  const navigatorLike = (globalThis as { navigator?: { maxTouchPoints?: number } }).navigator;
  return isCompactLayout || Number(navigatorLike?.maxTouchPoints || 0) > 0;
}

function getSpinFrameIntervalMs(context: WheelSpinCommandContext): number {
  return isCompactWheelPerformanceMode(context) ? MOBILE_SPIN_FRAME_INTERVAL_MS : 0;
}

function shouldPlayWheelSounds(context: WheelSpinCommandContext): boolean {
  return context.wheelSoundEnabled !== false;
}

function getCelebrationFrameIntervalMs(context: WheelSpinCommandContext): number {
  return isCompactWheelPerformanceMode(context)
    ? MOBILE_CELEBRATION_FRAME_INTERVAL_MS
    : DESKTOP_CELEBRATION_FRAME_INTERVAL_MS;
}

function getWheelCenterIcon(context: WheelSpinCommandContext): HTMLElement | null {
  return (context.$refs?.wheelOuter as HTMLElement | null)
    ?.querySelector(".wheel-center-cap__icon") as HTMLElement | null;
}

function setWheelAnimatedAngle(
  context: WheelSpinCommandContext,
  angle: number,
  centerIcon: HTMLElement | null
): void {
  context._wheelAnimationAngle = angle;
  if (centerIcon) {
    centerIcon.style.transform = `rotate(${angle}rad)`;
  }
}

function clearWheelAnimatedAngle(context: WheelSpinCommandContext): void {
  context._wheelAnimationAngle = undefined;
}

function keepPendingChaseVisible(context: WheelSpinCommandContext): void {
  const obligation = context.wheelPendingChase;
  if (!obligation) return;
  context.wheelChaseDialog = true;
  context.wheelChasePendingTierId = obligation.tierId;
  context.wheelChasePreviewMode = false;
  context.wheelChaseReplacementSinglesId = null;
  getWheelController(context).wheelInventoryWarning = translateAppMessage(
    context.preferredLanguage,
    "wheelChaseSourceChangedDuringSpin"
  );
  context.saveWheelSession();
}

function confirmWheelPreorder(vm: WheelSpinCommandContext, recordSession: boolean, isCurrent: () => boolean): Promise<boolean> | undefined {
  const preorderLotIds = getWheelPreorderSourceLotIds(vm.activeWheelConfig);
  if (recordSession && preorderLotIds.length > 0) {
    const confirmation = confirmGamePreorderConsumption(vm, {
      lotIds: preorderLotIds,
      sessionKey: `wheel:${vm.activeWheelConfig?.id ?? vm.activeWheelConfigId}`,
      configSnapshot: {
        activeConfig: vm.activeWheelConfig,
        displayConfig: vm.wheelDisplayConfig,
        displaySlots: vm.wheelDisplaySlots
      },
      isCurrentOperation: isCurrent
    });
    // The helper clears stale approvals synchronously, including received-only draws.
    const hasAwaitingSource = preorderLotIds.some((lotId) =>
      (vm.lots || []).some((lot) => lot.id === lotId && Boolean(lot.expectedReceiptDate))
    );
    if (hasAwaitingSource) return confirmation;
  }
  return undefined;
}

function captureWinningChase(
  context: WheelSpinCommandContext, slot: WheelSlot, slotIndex: number,
  recordController: ReturnType<typeof getWheelController>, isCurrent: () => boolean
): void {
  const config = (context.wheelConfigs || []).find((entry) => entry.id === context.activeWheelConfigId);
  const obligation = config ? preparePendingChaseObligation(context, slot, slotIndex, config) : null;
  if (!obligation) throw new Error("The winning chase source could not be captured.");
  context.wheelPendingChase = obligation;
  context.wheelChasePendingTierId = obligation.tierId;
  context.wheelChasePreviewMode = false;
  context.wheelChaseReplacementSinglesId = null;
  if (obligation.saleDraft) {
    const issues = normalizeWheelPendingInventoryIssues(context.wheelPendingInventoryIssues);
    issues.push({
      pendingSale: obligation.saleDraft,
      pendingSaleLotId: obligation.originalPrize.lotId ?? undefined,
      slotName: obligation.originalPrize.slotLabel,
      slotColor: obligation.originalPrize.slotColor,
      slotCost: obligation.originalTier.costPerTier,
      slotTier: obligation.tierId,
      slotPacksCount: obligation.originalTier.packsCount,
      slotDeductionType: obligation.originalTier.deductionType,
      slotIndex,
      selectedLotId: obligation.originalPrize.lotId,
      spinNumber: obligation.spinNumber,
      slotSinglesId: obligation.originalPrize.singlesEntryId,
      writeAttempted: false
    });
    assignWheelPendingInventoryIssues(context as unknown as Record<string, unknown>, issues);
  }
  try {
    context.saveWheelSession({ strict: true });
  } catch (error) {
    context.wheelChaseDialog = true;
    recordController.wheelInventoryWarning = translateAppMessage(context.preferredLanguage, "wheelChaseDecisionSaveFailed");
    throw error;
  }
  if (!isCurrent()) {
    context.wheelChaseDialog = true;
    recordController.wheelInventoryWarning = translateAppMessage(context.preferredLanguage, "wheelChaseOriginalSourceChanged");
    return;
  }
}

function checkRegularSpinInventory(
  context: WheelSpinCommandContext, tier: WheelTier, slot: WheelSlot, slotIndex: number, lots: Lot[]
): boolean {
  const boundLot = lots.find((entry) => entry.id === tier.boundLotId!);
  if (slot.deductionType === "singles") {
    if (tier.boundSinglesId) {
      const availableQuantity = getAvailableSinglesQuantityForWheelTier(
        context,
        tier.boundLotId!,
        tier.boundSinglesId
      );
      if (availableQuantity <= 0) {
        queuePendingInventoryIssue(context, {
          slot,
          slotIndex,
          boundLotId: tier.boundLotId!,
          boundSinglesId: tier.boundSinglesId,
          warningText: translateAppMessage(context.preferredLanguage, "wheelItemNoLongerAvailableInLot", {
            item: slot.name,
            lot: boundLot?.name || translateAppMessage(context.preferredLanguage, "wheelSelectedLotFallback")
          })
        });
        return false;
      }
    }
  } else if (slot.deductionType === "packs") {
    const remainingPacks = getRemainingPacksForWheelLot(context, tier.boundLotId!);
    if (remainingPacks < slot.packsCount) {
      queuePendingInventoryIssue(context, {
        slot,
        slotIndex,
        boundLotId: tier.boundLotId!,
        warningText: translateAppMessage(context.preferredLanguage, "wheelItemNeedsStock", {
          item: slot.name,
          needed: slot.packsCount,
          neededSuffix: slot.packsCount === 1 ? "" : "s",
          remaining: remainingPacks,
          lot: boundLot?.name || translateAppMessage(context.preferredLanguage, "wheelSelectedLotFallback")
        })
      });
      return false;
    }
  }
  return true;
}

async function settleRegularSpinSale(
  context: WheelSpinCommandContext, slot: WheelSlot, slotIndex: number,
  recordController: ReturnType<typeof getWheelController>,
  source: { config: WheelConfig; tier: WheelTier; lots: Lot[]; isCurrent: () => boolean }
): Promise<boolean> {
  const { config, tier, lots, isCurrent } = source;
  const sale = await settleSessionGameOutcomeSale({
    config: config!, tierId: slot.tier, cost: slot.cost,
    packsCount: slot.packsCount, deductionType: slot.deductionType,
    label: slot.name, lotId: tier.boundLotId!, lots,
    singlesEntryId: tier.boundSinglesId, slotIndex, slotColor: slot.color,
    whatnotFeeSummary: context.whatnotFeeSummary
  }, context, recordController, isCurrent);
  if (!isCurrent()) return false;
  if (!sale) {
    recordController.wheelInventoryWarning = translateAppMessage(context.preferredLanguage, "wheelSaleConfirmationFailed");
    context.saveWheelSession();
    return false;
  }
  return true;
}

function settleRegularSpin(
  context: WheelSpinCommandContext, slot: WheelSlot, slotIndex: number,
  recordController: ReturnType<typeof getWheelController>, isCurrent: () => boolean
): boolean | Promise<boolean> {
  const config = context.wheelDisplayConfig || context.activeWheelConfig;
  const tier = config?.tiers.find((t) => t.id === slot.tier);
  if (tier && isWheelTierMultiLot(tier)) {
    const candidateLotIds = getWheelTierSourceLotIds(tier)
      .filter((lotId) => {
        const lot = ((context.lots || []) as Lot[]).find((entry) => entry.id === lotId);
        return !isSinglesLot(lot);
      });
    queuePendingInventoryIssue(context, {
      slot,
      slotIndex,
      boundLotId: null,
      candidateLotIds,
      requiresLotSelection: true,
      warningText: `Resolve the pending lot selection for ${slot.name}.`
    });
    return false;
  }
  if (tier?.boundLotId) {
    if (slot.deductionType === "none" || (slot.packsCount || 0) <= 0) {
      recordController.wheelInventoryWarning = "";
      context.saveWheelSession();
      return false;
    }

    const lots = (context.lots || []) as Lot[];
    if (!checkRegularSpinInventory(context, tier, slot, slotIndex, lots)) return false;
    return settleRegularSpinSale(context, slot, slotIndex, recordController, { config: config!, tier, lots, isCurrent });
  }
  return true;
}

function animateWheelCelebration(
  context: WheelSpinCommandContext, landController: ReturnType<typeof getWheelController>, slotIndex: number
): void {
  // Cancel any existing celebration animation
  const existingHighlightTimeoutId = context._wheelHighlightTimeoutId;
  if (existingHighlightTimeoutId != null) {
    clearTimeout(existingHighlightTimeoutId);
  }
  const hasRAF = typeof requestAnimationFrame === "function";
  const existingAnimationId = context._wheelCelebrationAnimId;
  if (existingAnimationId != null && hasRAF) {
    cancelAnimationFrame(existingAnimationId);
  }

  landController.wheelHighlightedSlotIndex = slotIndex;
  const redraw = context.drawWheel;
  const getAngle = () => context.wheelCurrentAngle || 0;

  // Animated celebration loop — chaser lights + pulsing glow
  const celebrationDuration = 5000;

  if (hasRAF) {
    const celebrationStart = performance.now();
    const celebrationFrameIntervalMs = getCelebrationFrameIntervalMs(context);
    let lastCelebrationFrameTime = celebrationStart - celebrationFrameIntervalMs;
    const celebrateTick = (now: number) => {
      const elapsed = now - celebrationStart;
      if (elapsed >= celebrationDuration) {
        landController.wheelHighlightedSlotIndex = -1;
        context._wheelHighlightTime = 0;
        context._wheelCelebrationAnimId = undefined;
        redraw?.(getAngle());
        return;
      }
      if (now - lastCelebrationFrameTime >= celebrationFrameIntervalMs) {
        lastCelebrationFrameTime = now;
        const t = elapsed / 1000;
        context._wheelHighlightTime = t;
        redraw?.(getAngle());
      }
      context._wheelCelebrationAnimId = requestAnimationFrame(celebrateTick);
    };
    context._wheelCelebrationAnimId = requestAnimationFrame(celebrateTick);
  } else {
    // Fallback for non-browser environments
    redraw?.(getAngle());
    context._wheelHighlightTimeoutId = globalThis.setTimeout(() => {
      landController.wheelHighlightedSlotIndex = -1;
      context._wheelHighlightTimeoutId = undefined;
      redraw?.(getAngle());
    }, celebrationDuration) as unknown as number;
  }

}

function triggerWheelSlotCelebration(context: WheelSpinCommandContext, slot: WheelSlot, recordSession: boolean): void {
  {
    const config = context.wheelDisplayConfig || context.activeWheelConfig;
    const tier = config?.tiers.find((entry) => entry.id === slot.tier);
    const emoji = slot.celebrationEmoji || tier?.celebrationEmoji || undefined;
    const lot = tier?.boundLotId != null
      ? ((context.lots || []) as Lot[]).find((entry) => entry.id === tier.boundLotId)
      : null;
    const image = slot.isChase && tier?.boundSinglesId != null
      ? lot?.singlesPurchases?.find((entry) => entry.id === tier.boundSinglesId)?.image
      : undefined;
    context.triggerWheelCelebration?.({
      label: slot.name,
      color: slot.color,
      image,
      emoji,
      preview: !recordSession
    });
  }
}

function isOwnedWheelSpinCurrent(vm: WheelSpinCommandContext, operationId: number, isCurrent: () => boolean): boolean {
  return ownsWheelSpin(vm, operationId) && isCurrent();
}

function wobbleWheelPointer(
  vm: WheelSpinCommandContext, pointerEl: HTMLElement | null,
  state: { currentOffset: number; startAngle: number; sliceAngle: number; prevBoundaryCount: number; t: number }
): number {
  let { prevBoundaryCount } = state;
  const { currentOffset, startAngle, sliceAngle, t } = state;
  // Wobble pointer when a divider crosses
  if (pointerEl) {
    const totalAngleSwept = Math.abs(currentOffset - startAngle);
    const boundaryCount = Math.floor(totalAngleSwept / sliceAngle);
    if (boundaryCount > prevBoundaryCount) {
      prevBoundaryCount = boundaryCount;
      pointerEl.classList.remove("wheel-pointer--tick");
      void pointerEl.offsetWidth; // force reflow to restart animation
      pointerEl.classList.add("wheel-pointer--tick");
      // Tick volume fades as the wheel slows down
      const tickVolume = 0.04 + 0.06 * (1 - t);
      if (shouldPlayWheelSounds(vm)) {
        playWheelTick(tickVolume);
      }
    }
  }

  return prevBoundaryCount;
}

function getWheelSpinNumber(
  vm: WheelSpinCommandContext, controller: ReturnType<typeof getWheelController>, recordSession: boolean
): number {
  return Number(recordSession ? (vm.wheelTotalSpins || 0) : (controller.wheelPreviewTotalSpins || 0));
}

function isWheelFrameDue(progress: number, interval: number, elapsed: number): boolean {
  return progress >= 1 || interval <= 0 || elapsed >= interval;
}

function canStartWheelSpin(vm: WheelSpinCommandContext, slots: WheelSlot[], shouldRecordLiveSession: boolean): boolean {
  if (vm.wheelSpinning || activeWheelSpinOperations.has(vm) || !slots.length) return false;
  if (shouldRecordLiveSession && vm.wheelPendingChase) return false;
  if (shouldRecordLiveSession && vm.wheelSpinBlockedReason) {
    applyWheelSpinBlockedReason(vm, vm.wheelSpinBlockedReason);
    return false;
  }

  return true;
}

type WheelSpinAnimation = {
  operationId: number;
  isCurrentOutcome: () => boolean;
  plan: NonNullable<ReturnType<typeof createWheelSpinPlan>>;
  startTime: number;
  slots: WheelSlot[];
  targetIndex: number;
  shouldRecordLiveSession: boolean;
  fairnessResult: Awaited<ReturnType<typeof resolveWheelFairnessSpin>>;
  spinController: ReturnType<typeof getWheelController>;
};

function finishWheelSpin(vm: WheelSpinCommandContext, animation: WheelSpinAnimation, verificationUrl: string): void {
  const { fairnessResult, slots, targetIndex, shouldRecordLiveSession } = animation;
  const readableFairnessResult = { ...fairnessResult, verificationUrl };
  vm._gameSpectatorSpinAnimation = null;
  finalizeWheelSpinProof(vm, readableFairnessResult);
  vm.appendWheelFairnessHistory(buildWheelSpinFairnessEntry(vm, {
    fairnessResult: readableFairnessResult, slots, targetIndex, shouldRecordLiveSession
  }), { preview: !shouldRecordLiveSession });
  vm.saveWheelSession();
  vm.landOnSlot(targetIndex, { recordSession: shouldRecordLiveSession });
}

function drawWheelSpinFrame(vm: WheelSpinCommandContext, frame: {
  now: number; startTime: number; duration: number; startAngle: number; endAngle: number;
  sliceAngle: number; previousBoundaryCount: number; lastFrameTime: number; frameInterval: number;
  centerIcon: ReturnType<typeof getWheelCenterIcon>; pointer: HTMLElement | null;
}): { t: number; boundaryCount: number; lastFrameTime: number } {
  const { now, startTime, duration, startAngle, endAngle, sliceAngle, previousBoundaryCount,
    frameInterval, centerIcon, pointer } = frame;
  const t = Math.min((now - startTime) / duration, 1);
  const currentOffset = startAngle + (endAngle - startAngle) * easeOutQuart(t);
  let lastFrameTime = frame.lastFrameTime;
  if (isWheelFrameDue(t, frameInterval, now - lastFrameTime)) {
    lastFrameTime = now;
    setWheelAnimatedAngle(vm, currentOffset, centerIcon);
    vm.drawWheel(currentOffset);
  }
  const boundaryCount = wobbleWheelPointer(vm, pointer, {
    currentOffset, startAngle, sliceAngle, prevBoundaryCount: previousBoundaryCount, t
  });
  return { t, boundaryCount, lastFrameTime };
}

function settleWheelSpinVisuals(vm: WheelSpinCommandContext, endAngle: number, pointer: HTMLElement | null): void {
  vm.wheelCurrentAngle = endAngle;
  clearWheelAnimatedAngle(vm);
  vm.drawWheel(endAngle);
  pointer?.classList.remove("wheel-pointer--tick");
}

function getWheelSpinVerificationContext(vm: WheelSpinCommandContext, animation: WheelSpinAnimation) {
  const { spinController, shouldRecordLiveSession, slots, targetIndex, fairnessResult } = animation;
  const config = vm.wheelDisplayConfig || vm.activeWheelConfig;
  const spinNumber = getWheelSpinNumber(vm, spinController, shouldRecordLiveSession);
  const verificationUrl = buildWheelReadableVerificationUrl(fairnessResult.verificationUrl, {
    slotLabel: slots[targetIndex]?.name, wheelName: config?.name, spinNumber, slots
  });
  return { config, spinNumber, verificationUrl };
}

function getWheelPointer(vm: WheelSpinCommandContext): HTMLElement | null {
  return (vm.$refs?.wheelOuter as HTMLElement | null)?.querySelector(".wheel-pointer") as HTMLElement | null;
}

function startWheelSpinAnimation(
  vm: WheelSpinCommandContext,
  animation: WheelSpinAnimation
): void {
  const { operationId, isCurrentOutcome, plan, startTime, slots, targetIndex,
    fairnessResult } = animation;
  const { sliceAngle, endAngle, durationMs: duration, startAngle } = plan;
  let prevBoundaryCount = 0;
  const pointerEl = getWheelPointer(vm);
  const centerIcon = getWheelCenterIcon(vm);
  const spinFrameIntervalMs = getSpinFrameIntervalMs(vm);
  let lastSpinFrameTime = startTime - spinFrameIntervalMs;
  let spinFrameId: number | undefined;
  let spinCompleted = false;
  let visibilityChangeHandler: (() => void) | undefined;
  const cleanupSpinLoop = () => {
    spinCompleted = true;
    if (spinFrameId != null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(spinFrameId);
      spinFrameId = undefined;
    }
    if (visibilityChangeHandler && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", visibilityChangeHandler);
      visibilityChangeHandler = undefined;
    }
  };

  const tick = async (now: number) => {
    if (spinCompleted) return;
    if (!ownsWheelSpin(vm, operationId)) {
      cleanupSpinLoop();
      return;
    }
    if (!isCurrentOutcome()) {
      cleanupSpinLoop();
      keepPendingChaseVisible(vm);
      releaseWheelSpin(vm, operationId);
      return;
    }
    try {
      const frame = drawWheelSpinFrame(vm, {
        now, startTime, duration, startAngle, endAngle, sliceAngle,
        previousBoundaryCount: prevBoundaryCount, lastFrameTime: lastSpinFrameTime,
        frameInterval: spinFrameIntervalMs, centerIcon, pointer: pointerEl
      });
      prevBoundaryCount = frame.boundaryCount;
      lastSpinFrameTime = frame.lastFrameTime;
      const { t } = frame;

      if (t < 1) {
        spinFrameId = requestAnimationFrame(tick);
        return;
      }

      cleanupSpinLoop();
      settleWheelSpinVisuals(vm, endAngle, pointerEl);
      const verification = getWheelSpinVerificationContext(vm, animation);
      const { config, spinNumber } = verification;
      let { verificationUrl } = verification;
      if (fairnessResult.seed && fairnessResult.clientSeed) {
        try {
          const proofLink = await createWheelFairnessProofLink({
            serverSeed: fairnessResult.seed,
            clientSeed: fairnessResult.clientSeed,
            slotCount: slots.length,
            layoutHash: fairnessResult.layoutHash,
            layout: serializeWheelLayoutForFairness(slots),
            slotLabel: slots[targetIndex]?.name,
            wheelName: config?.name,
            spinNumber
          });
          verificationUrl = proofLink.verificationUrl;
        } catch (error) {
          reportRecoverableError("wheel.fairness.proof-url", error);
        }
      }
      if (!isOwnedWheelSpinCurrent(vm, operationId, isCurrentOutcome)) {
        keepPendingChaseVisible(vm);
        return;
      }
      finishWheelSpin(vm, animation, verificationUrl);
    } catch (error) {
      console.warn("[whatfees] Wheel spin completion failed", error);
      // A failed visual or completion effect must not leave the owning spin locked.
      cleanupSpinLoop();
    } finally {
      if (spinCompleted) releaseWheelSpin(vm, operationId);
    }
  };

  if (typeof document !== "undefined") {
    visibilityChangeHandler = () => {
      if (document.visibilityState !== "visible" || spinCompleted) return;
      if (spinFrameId != null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(spinFrameId);
        spinFrameId = undefined;
      }
      void tick(performance.now());
    };
    document.addEventListener("visibilitychange", visibilityChangeHandler);
  }

  spinFrameId = requestAnimationFrame(tick);
}

export const wheelSpinMethods = {
  drawWheel(this: WheelSpinCommandContext, offset = 0): void {
    const canvasEl = this.$refs?.wheelCanvas as HTMLCanvasElement | null;
    if (!canvasEl) return;
    const ctx = canvasEl.getContext("2d");
    if (!ctx) return;

    const drawController = getWheelController(this);
    const slots = getWheelSpinSlots(this);
    const size = Math.max(20, this.wheelCanvasSize);
    const dpr = getWheelCanvasDpr();

    ensureWheelCanvasSize(canvasEl, size, dpr);

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = true;

    ctx.clearRect(0, 0, size, size);

    if (!slots.length) {
      this._wheelStaticRenderCache = undefined;
      return;
    }

    const highlightedSlotIndex = Number(drawController.wheelHighlightedSlotIndex ?? -1);
    if (highlightedSlotIndex < 0) {
      const staticWheel = getStaticWheelRender(this as unknown as Record<string, unknown>, canvasEl, slots, size, dpr);
      if (staticWheel) {
        const cx = Math.round(size / 2);
        const cy = Math.round(size / 2);
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(offset);
        ctx.drawImage(staticWheel, -Math.round(size / 2), -Math.round(size / 2), size, size);
        ctx.restore();
        return;
      }
    }

    const highlightTime = Number(this._wheelHighlightTime ?? 0);

    renderWheelSurface(ctx, slots, size, { offset, highlightedSlotIndex, highlightTime });
  },

  async spinWheel(this: WheelSpinCommandContext): Promise<void> {
    await this.spinWheelInternal(true);
  },

  async testSpinWheel(this: WheelSpinCommandContext): Promise<void> {
    await this.spinWheelInternal(false);
  },

  async runWheelAutoPreviewAnimation(this: WheelSpinCommandContext | Record<string, unknown>): Promise<void> {
    const vm = this as WheelSpinCommandContext;
    const slots = getWheelSpinSlots(vm);
    if (vm.wheelSpinning || activeWheelSpinOperations.has(vm) || !slots.length) return;

    const currentAngle = (vm.wheelCurrentAngle || 0) as number;
    const targetIndex = chooseWheelPreviewTargetIndex(slots.length, Math.random());
    const plan = createWheelSpinPlan({
      slotCount: slots.length,
      targetIndex,
      currentAngle,
      extraRotations: resolveWheelPreviewExtraRotations(Math.random()),
      durationMs: resolveWheelPreviewDurationMs(Math.random()),
      startedAt: Date.now()
    });
    if (!plan) return;
    const { endAngle, durationMs: duration, startAngle } = plan;
    const startTime = performance.now();
    const centerIcon = getWheelCenterIcon(vm);
    const spinFrameIntervalMs = getSpinFrameIntervalMs(vm);
    let lastSpinFrameTime = startTime - spinFrameIntervalMs;

    vm.wheelSpinning = true;

    if (typeof requestAnimationFrame !== "function") {
      vm.wheelCurrentAngle = endAngle;
      vm.drawWheel(endAngle);
      vm.wheelSpinning = false;
      vm.scheduleNextWheelAutospin?.();
      return;
    }

    const tick = (now: number) => {
      const t = Math.min((now - startTime) / duration, 1);
      const currentOffset = startAngle + (endAngle - startAngle) * easeOutQuart(t);
      const shouldDrawFrame = isWheelFrameDue(t, spinFrameIntervalMs, now - lastSpinFrameTime);
      if (shouldDrawFrame) {
        lastSpinFrameTime = now;
        setWheelAnimatedAngle(vm, currentOffset, centerIcon);
        vm.drawWheel(currentOffset);
      }

      if (t < 1) {
        requestAnimationFrame(tick);
        return;
      }

      vm.wheelCurrentAngle = endAngle;
      clearWheelAnimatedAngle(vm);
      vm.drawWheel(endAngle);
      vm.wheelSpinning = false;
      if (vm.wheelAutospinEnabled) {
        vm.scheduleNextWheelAutospin?.();
      }
    };

    requestAnimationFrame(tick);
  },

  async spinWheelInternal(this: WheelSpinCommandContext | Record<string, unknown>, recordSession = true): Promise<void> {
    const vm = this as WheelSpinCommandContext;
    const spinController = getWheelController(vm);
    const slots = getWheelSpinSlots(vm).map((slot) => ({ ...slot }));
    const shouldRecordLiveSession = shouldRecordWheelLiveSession(vm, recordSession);
    if (!canStartWheelSpin(vm, slots, shouldRecordLiveSession)) return;

    const operationId = acquireWheelSpin(vm);
    const isCurrentOutcome = captureGameOutcomeGuard(vm);
    let animationStarted = false;
    try {
      const confirmation = confirmWheelPreorder(vm, shouldRecordLiveSession, isCurrentOutcome);
      if (confirmation && !await confirmation) return;
      if (!ownsWheelSpin(vm, operationId) || !isCurrentOutcome() || !startWheelSpin(vm, operationId)) return;

      const fairnessResult = await resolveWheelFairnessSpin(slots.length, slots);
      if (!isCurrentOutcome()) return;

      beginWheelSpin(vm, fairnessResult);

      const targetIndex = fairnessResult.resultIndex;
      const currentAngle = (vm.wheelCurrentAngle || 0) as number;
      const startedAt = Date.now();
      const plan = createWheelSpinPlan({
        slotCount: slots.length,
        targetIndex,
        currentAngle,
        extraRotations: resolveWheelLiveExtraRotations(Math.random()),
        durationMs: resolveWheelLiveDurationMs(Math.random()),
        startedAt,
        spinIdSeed: String(startedAt)
      });
      if (!plan) return;
      const startTime = performance.now();
      vm._gameSpectatorSpinAnimation = plan.spectatorAnimation;
      if (shouldRecordLiveSession) {
        if (!isCurrentOutcome()) return;
        await vm.recordSpinResult(targetIndex);
        if (!isCurrentOutcome()) {
          keepPendingChaseVisible(vm);
          return;
        }
      } else {
        vm.recordPreviewSpinResult(targetIndex);
      }
      vm.saveWheelSession();

      startWheelSpinAnimation(vm, {
        operationId, isCurrentOutcome, plan, startTime, slots, targetIndex,
        shouldRecordLiveSession, fairnessResult, spinController
      });
    animationStarted = true;
    } finally {
      if (!animationStarted) releaseWheelSpin(vm, operationId);
    }
  },

  recordPreviewSpinResult(this: WheelSpinCommandContext, slotIndex: number): void {
    const controller = getWheelController(this);
    const slots = getWheelSpinSlots(this);
    recordWheelSessionSpin(this, controller, "preview", slotIndex, slots.length);
  },

  async recordSpinResult(this: WheelSpinCommandContext, slotIndex: number): Promise<void> {
    const isCurrent = captureGameOutcomeGuard(this);
    const recordController = getWheelController(this);
    const slots = getWheelSpinSlots(this);
    const slot = slots[slotIndex];
    if (!slot) return;
    if (slot.isChase && this.wheelPendingChase) return;

    recordWheelSessionSpin(this, recordController, "live", slotIndex, slots.length);

    if (slot.isChase) {
      captureWinningChase(this, slot, slotIndex, recordController, isCurrent);
      return;
    }

    if (!slot.isChase) {
      const settlement = settleRegularSpin(this, slot, slotIndex, recordController, isCurrent);
      if (!(typeof settlement === "boolean" ? settlement : await settlement)) return;
    }
    this.saveWheelSession();
  },

  landOnSlot(this: WheelSpinCommandContext, slotIndex: number, options: { recordSession?: boolean } = {}): void {
    const landController = getWheelController(this);
    const slots = getWheelSpinSlots(this);
    const slot = slots[slotIndex];
    if (!slot) return;
    const recordSession = options.recordSession ?? true;

    animateWheelCelebration(this, landController, slotIndex);

    this.wheelLastResult = "🎉 " + slot.name;
    landController.wheelLastResultColor = slot.color;
    triggerWheelSlotCelebration(this, slot, recordSession);

    if (!recordSession) {
      if (slot.isChase) {
        this.stopWheelAutospin?.();
        this.wheelChasePendingTierId = slot.tier;
        this.wheelChaseReplacementSinglesId = null;
        this.wheelChasePreviewMode = true;
        this.wheelChaseDialog = true;
        this.saveWheelSession();
        return;
      }
      this.wheelChaseDialog = false;
      this.wheelChaseReplacementSinglesId = null;
      this.wheelChasePendingTierId = "";
      this.saveWheelSession();
      if (this.wheelAutospinEnabled) {
        this.scheduleNextWheelAutospin?.();
      }
      return;
    }

    if (slot.isChase) {
      this.wheelChasePreviewMode = false;
      this.wheelChasePendingTierId = slot.tier;
      this.wheelChaseReplacementSinglesId = null;
      this.wheelChaseDialog = true;
    }
    this.saveWheelSession();
    void broadcastWheelSession(this);
  }
};
