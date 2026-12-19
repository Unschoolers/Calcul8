import { invalidateGamePreorderConfirmationIfSourceChanged } from "../services/gamePreorderConfirmation.ts";
import { nextTick } from "vue";
import { translateAppMessage } from "../../../../app-core/i18n/index.ts";
import {
    resolveVuetifySlotString
} from "../../../../app-core/shared/vuetify-slot-items.ts";
import type { WheelConfig } from "../../../../types/app.ts";
import {
    applyBracketBattleHostState,
    type BracketBattleSessionStatePayload
} from "../bracket/bracketBattleHostFlow.ts";
import { gameSpectatorMethods } from "../commands/gameSpectatorMethods.ts";
import {
    buildMysteryGridCells,
    isMysteryGridConfig,
    mysteryGridMethods
} from "../commands/mysteryGridMethods.ts";
import { wheelConfigMethods } from "../commands/wheelConfigMethods.ts";
import { wheelSessionMethods } from "../commands/wheelSessionMethods.ts";
import { wheelSpinMethods } from "../commands/wheelSpinMethods.ts";
import {
    type GameStageOverlayCommand
} from "../overlay/gameStageOverlayTypes.ts";
import { cloneGameConfig } from "../services/gameConfigTemplates.ts";
import { invalidateGameOutcomeSettlements } from "../services/gameOutcomeSettlement.ts";
import { buildSlotsFromConfig, createWheelGridLayoutSeed } from "../services/wheelSlots.ts";
import { gameComputeds } from "./gameComputeds.ts";
import {
    createGameController, createGameWindowState, getWheelController,
    type GameWindowThis
} from "./gameControllerState.ts";
import { useGameCoordinatorPorts } from "./gameCoordinatorPorts.ts";
import { gameControllerKey } from "./gameContext.ts";
import {
    WHEEL_COMPACT_LAYOUT_BREAKPOINT,
    isWheelCompactViewport,
    resolveWheelCanvasTargetSize,
    resolveWheelLayoutMode
} from "./gameLayoutPolicy.ts";

function getWheelCanvasTargetSize(panel: HTMLElement | null, presentationMode: boolean): number {
  return resolveWheelCanvasTargetSize({
    panelWidth: panel?.clientWidth,
    viewportWidth: typeof window !== "undefined" ? window.innerWidth : null,
    viewportHeight: typeof window !== "undefined" ? window.innerHeight : null,
    presentationMode
  });
}

function getWheelInspectorScrollTarget(source: unknown): { scrollIntoView: (options?: ScrollIntoViewOptions) => void } | null {
  if (source && typeof source === "object") {
    const directTarget = source as {
      scrollIntoView?: ((options?: ScrollIntoViewOptions) => void) | unknown;
      $el?: unknown;
    };
    if (typeof directTarget.scrollIntoView === "function") {
      return directTarget as { scrollIntoView: (options?: ScrollIntoViewOptions) => void };
    }
    if (directTarget.$el && typeof (directTarget.$el as { scrollIntoView?: unknown }).scrollIntoView === "function") {
      return directTarget.$el as { scrollIntoView: (options?: ScrollIntoViewOptions) => void };
    }
  }
  return null;
}

function getCurrentViewportWidth(): number {
  return typeof window !== "undefined" ? window.innerWidth : WHEEL_COMPACT_LAYOUT_BREAKPOINT + 1;
}

function clearGameWindowTimeout(context: GameWindowThis, key: string): void {
  const state = context as Record<string, unknown>;
  const timeoutId = state[key] as number | undefined;
  if (timeoutId == null) return;
  window.clearTimeout(timeoutId);
  state[key] = undefined;
}

const WHEEL_AUTOSPIN_DELAY_MS = 650;
const WHEEL_CANVAS_REFRESH_RETRY_MS = 90;
const WHEEL_CANVAS_REFRESH_MAX_RETRIES = 12;

type GameWindowOverlayThis = GameWindowThis & {
  handleGameStageOverlayMountedChange(mounted: boolean): void;
  setGameStageOverlayCommand(command: GameStageOverlayCommand | null): void;
  syncGameStageOverlayState(): void;
};

function ensureWheelEditorSlots(controller: ReturnType<typeof getWheelController>, activeConfig: WheelConfig): boolean {
  let repaired = false;
  if (!Array.isArray(controller.activeWheelSlots) || controller.activeWheelSlots.length === 0) {
    if (activeConfig.gameType === "grid" && !controller.wheelGridLayoutSeed) {
      controller.wheelGridLayoutSeed = createWheelGridLayoutSeed();
    }
    controller.activeWheelSlots = buildSlotsFromConfig(activeConfig, {
      layoutSeed: activeConfig.gameType === "grid" ? controller.wheelGridLayoutSeed : undefined
    });
    repaired = true;
  }

  if (!Array.isArray(controller.wheelPreviewSlots) || controller.wheelPreviewSlots.length === 0) {
    if (activeConfig.gameType === "grid") {
      controller.wheelPreviewGridLayoutSeed = controller.wheelPreviewGridLayoutSeed || controller.wheelGridLayoutSeed || createWheelGridLayoutSeed();
      controller.wheelPreviewSlots = buildSlotsFromConfig(activeConfig, { layoutSeed: controller.wheelPreviewGridLayoutSeed });
    } else {
      controller.wheelPreviewSlots = [...controller.activeWheelSlots];
    }
    repaired = true;
  }

  return repaired;
}

export const gameWindowDefinition = {
  name: "GameWindow",
  data() {
    return {
      ...createGameWindowState(),
      wheelViewportWidth: getCurrentViewportWidth()
      , wheelConfigSavedSnackbar: false
    };
  },
  computed: {
    ...gameComputeds,
    wheelIsCompactLayout(this: GameWindowThis): boolean {
      return resolveWheelLayoutMode(this.wheelViewportWidth as number) === "compact";
    },
    wheelCompactStageSummaryLabel(this: GameWindowThis): string {
      return translateAppMessage(String(this.preferredLanguage ?? ""), "wheelCompactProfitCostLabel");
    },
    wheelCompactStageSummaryValue(this: GameWindowThis): string {
      return this.wheelMode === "live"
        ? (this.wheelSessionMarginDisplay as string)
        : (this.expectedMarginDisplay as string);
    },
    wheelCompactStageSummaryColor(this: GameWindowThis): string {
      return this.wheelMode === "live"
        ? (this.wheelSessionMarginColor as string)
        : (this.expectedMarginColor as string);
    },
    wheelIsMysteryGrid(this: GameWindowThis): boolean {
      return isMysteryGridConfig(this.wheelDisplayConfig as WheelConfig | null);
    },
    wheelIsBracketBattle(this: GameWindowThis): boolean {
      return (this.wheelDisplayConfig as WheelConfig | null)?.gameType === "bracket";
    },
    mysteryGridCells(this: GameWindowThis) {
      return buildMysteryGridCells(this as unknown as Record<string, unknown>);
    },
    wheelBatchRecordAllDisabled(this: GameWindowThis): boolean {
      return this.wheelPendingInventoryIssues.every((entry) => this.isPendingChaseInventoryIssue(entry) || !entry.selectedLotId);
    }
  },
  provide(this: GameWindowThis) {
    const gameController = createGameController(this);
    return {
      gameCtx: this,
      [gameControllerKey]: gameController,
      gameController
    };
  },
  watch: {
    lots: {
      handler(this: GameWindowThis) {
        invalidateGamePreorderConfirmationIfSourceChanged(this);
      },
      deep: true,
      flush: "sync" as const
    },
    currentTab(this: GameWindowOverlayThis, nextTab: string) {
      this.syncGameStageOverlayState();
      if (nextTab !== "wheel") return;
      this._wheelCanvasRefreshRetryCount = 0;
      this.refreshWheelCanvas();
    },
    wheelConfigs: {
      handler(this: GameWindowOverlayThis) {
        if (this.wheelRealtimeApplyRevision > this._wheelAppliedRealtimeRevision) return;
        if (this._wheelSkipConfigReload === true) {
          this._wheelSkipConfigReload = false;
          return;
        }
        this.loadWheelConfig();
        this.syncGameStageOverlayState();
      },
      deep: true
    },
    activeWheelConfigId(this: GameWindowOverlayThis) {
      if (this.wheelRealtimeApplyRevision > this._wheelAppliedRealtimeRevision) return;
      this.persistLastWheelConfigSelection();
      this.loadWheelConfig();
      this.ensureWheelEditorState();
      this.syncGameStageOverlayState();
    },
    wheelRealtimeApplyRevision(this: GameWindowOverlayThis) {
      this.applyRealtimeWheelSession();
    },
    wheelDisplaySlots: {
      handler(this: GameWindowThis) {
        this.refreshWheelCanvas();
      },
      deep: true
    },
    wheelViewportWidth(this: GameWindowThis) {
      this.normalizeWheelCompactInspectorState();
    },
    editingWheelConfig: {
      handler(this: GameWindowThis) {
        this.queueWheelConfigSync();
      },
      deep: true
    },
    wheelPresentationMode(this: GameWindowThis, presMode: boolean) {
      if (presMode) {
        this.wheelMobileInspectorOpen = false;
      }
      // Recalculate canvas size for the new mode, then redraw once CSS settles
      nextTick(() => {
        setTimeout(() => {
          const panel = (this.$refs as Record<string, unknown>).wheelSpinnerPanel as HTMLElement | null;
          const w = getWheelCanvasTargetSize(panel, presMode);
          if (w > 0) {
            this.wheelCanvasSize = w;
          }
          nextTick(() => {
            this.drawWheel((this.wheelCurrentAngle as number) || 0);
          });
        }, 60);
      });
      if (!presMode) {
        this.normalizeWheelCompactInspectorState();
      }
    },
    gameSpectatorSessionId(this: GameWindowThis) {
      this.syncGameSpectatorCountPolling();
    },
    gameSpectatorSessionStatus(this: GameWindowThis) {
      this.syncGameSpectatorCountPolling();
    }
  },
  methods: {
    resolveVuetifySlotString,
    ...wheelConfigMethods,
    ...wheelSpinMethods,
    ...wheelSessionMethods,
    ...gameSpectatorMethods,
    ...mysteryGridMethods,
    activateWheelContextAction(this: GameWindowThis, actionId: string): void {
      if (actionId === "session") this.openWheelInspector("session");
      else if (actionId === "builder") this.openWheelInspector("config");
      else if (actionId === "history") this.openWheelInspector("history");
      else if (actionId === "end") this.requestWheelSessionEnd();
    },
    hasUnselectedPendingWheelInventoryIssues(this: GameWindowThis): boolean {
      return this.wheelPendingInventoryIssues.some(entry => !entry.selectedLotId);
    },
    applyRealtimeWheelSession(this: GameWindowOverlayThis): void {
      this._wheelAppliedRealtimeRevision = this.wheelRealtimeApplyRevision;
      const config = this.activeWheelConfig as WheelConfig | null;
      this.editingWheelConfig = config ? cloneGameConfig(config) : null;
      this.appliedWheelConfigSnapshot = config ? cloneGameConfig(config) : null;
      const controller = getWheelController(this);
      if (config?.gameType === "grid") {
        controller.wheelGridLayoutSeed ||= createWheelGridLayoutSeed();
        controller.wheelPreviewGridLayoutSeed ||= controller.wheelGridLayoutSeed;
      }
      const canRender = config != null && config.gameType !== "bracket";
      controller.activeWheelSlots = canRender
        ? buildSlotsFromConfig(config, { layoutSeed: config.gameType === "grid" ? controller.wheelGridLayoutSeed : undefined })
        : [];
      controller.wheelPreviewSlots = canRender
        ? buildSlotsFromConfig(config, { layoutSeed: config.gameType === "grid" ? controller.wheelPreviewGridLayoutSeed : undefined })
        : [];
      this.persistLastWheelConfigSelection();
      this.ensureWheelEditorState();
      if (this.wheelPendingChase) {
        this.reopenPendingChaseDecision();
      } else if (this.wheelChaseDialog && !this.wheelChasePreviewMode) {
        this.wheelChaseDialog = false;
        this.wheelChasePendingTierId = "";
        this.wheelChaseReplacementSinglesId = null;
      }
      this.syncGameStageOverlayState();
    },
    handleGameStageOverlayMountedChange(this: GameWindowOverlayThis, mounted: boolean): void {
      this.gameStageOverlayMounted = mounted;
    },
    setGameStageOverlayCommand(this: GameWindowOverlayThis, command: GameStageOverlayCommand | null): void {
      this.gameStageOverlayActiveCommand = command;
      if (command?.type === "rollMatchResolve") {
        this.gameStageOverlayLastResolvedAt = Date.now();
      }
    },
    syncBracketBattleState(this: GameWindowThis, payload: BracketBattleSessionStatePayload): void {
      void applyBracketBattleHostState(this, payload);
    },
    syncGameStageOverlayState(this: GameWindowOverlayThis): void {
      const nextEnabled = this.currentTab === "wheel" && this.wheelIsBracketBattle === true;
      this.gameStageOverlayEnabled = nextEnabled;
      if (!nextEnabled) {
        this.gameStageOverlayMounted = false;
        if (this.gameStageOverlayActiveCommand) {
          this.setGameStageOverlayCommand(null);
        }
        return;
      }
    },
    showWheelConfigSaved(this: GameWindowThis) {
      this.wheelConfigSavedSnackbar = true;
      setTimeout(() => {
        this.wheelConfigSavedSnackbar = false;
      }, 1800);
    },
    normalizeWheelCompactInspectorState(this: GameWindowThis): void {
      const viewportWidth = (this.wheelViewportWidth as number) || getCurrentViewportWidth();
      const isCompact = isWheelCompactViewport(viewportWidth);
      if (!isCompact || this.wheelPresentationMode) {
        this.wheelMobileInspectorOpen = false;
      }
    },
    handleWheelModeChange(this: GameWindowThis, nextMode: "config" | "live"): void {
      if (nextMode === this.wheelMode) return;
      invalidateGameOutcomeSettlements(this);
      this.stopWheelAutospin?.();
      if (nextMode === "live") {
        this.wheelRequestedMode = nextMode;
        this.wheelLiveConfirmDialog = true;
        return;
      }
      this.wheelMode = nextMode;
      this.wheelInspectorTab = "config";
    },
    confirmWheelModeChange(this: GameWindowThis): void {
      const requestedMode = this.wheelRequestedMode as "config" | "live" | null;
      const startSpectatorAfterConfirm = requestedMode === "live"
        && this.gameSpectatorStartAfterLiveConfirm === true;
      this.gameSpectatorStartAfterLiveConfirm = false;
      if (requestedMode) {
        if (requestedMode !== this.wheelMode) invalidateGameOutcomeSettlements(this);
        if (requestedMode !== "config") {
          this.stopWheelAutospin?.();
        }
        this.wheelMode = requestedMode;
        this.wheelInspectorTab = requestedMode === "live" ? "session" : "config";
      }
      this.wheelRequestedMode = null;
      this.wheelLiveConfirmDialog = false;
      if (startSpectatorAfterConfirm) {
        this.gameSpectatorDialog = true;
        void this.startGameSpectatorMode();
      }
    },
    cancelWheelModeChange(this: GameWindowThis): void {
      this.wheelRequestedMode = null;
      this.wheelLiveConfirmDialog = false;
    },
    isWheelMobileViewport(this: GameWindowThis): boolean {
      return isWheelCompactViewport((this.wheelViewportWidth as number) || getCurrentViewportWidth());
    },
    openWheelInspector(this: GameWindowThis, tab: "config" | "session" | "history"): void {
      this.wheelInspectorTab = tab;
      if (this.isWheelMobileViewport()) {
        this.wheelMobileInspectorOpen = true;
        return;
      }
      nextTick(() => {
        const panel = getWheelInspectorScrollTarget((this.$refs as Record<string, unknown>).wheelInspectorPanel);
        panel?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    },
    closeWheelInspector(this: GameWindowThis): void {
      this.wheelMobileInspectorOpen = false;
      if (this.wheelEndSessionReviewActive) {
        this.wheelEndSessionReviewActive = false;
        nextTick(() => {
          this.wheelConfirmAction = "end";
          this.wheelConfirmDialog = true;
        });
      }
    },
    openWheelManageDialog(this: GameWindowThis): void {
      const editing = this.editingWheelConfig as WheelConfig | null;
      this.wheelManageName = editing?.name || "";
      this.wheelManageDialog = true;
    },
    closeWheelManageDialog(this: GameWindowThis): void {
      this.wheelManageDialog = false;
    },
    applyWheelManageDialog(this: GameWindowThis): void {
      const editing = this.editingWheelConfig as WheelConfig | null;
      if (editing) {
        const nextName = String(this.wheelManageName || "").trim();
        if (nextName) {
          editing.name = nextName;
        }
      }
      this.wheelManageDialog = false;
    },
    ensureWheelEditorState(this: GameWindowThis): void {
      const activeConfig = this.activeWheelConfig as WheelConfig | null;
      if (!activeConfig) return;

      const controller = getWheelController(this);
      let repaired = false;

      const editing = this.editingWheelConfig as WheelConfig | null;
      if (!editing || editing.id !== activeConfig.id) {
        this.editingWheelConfig = cloneGameConfig(activeConfig);
        repaired = true;
      }

      if (activeConfig.gameType === "bracket") {
        return;
      }

      repaired = ensureWheelEditorSlots(controller, activeConfig) || repaired;

      if (
        (!Array.isArray(this.wheelSpinCounts)
          || (this.wheelSpinCounts as number[]).length === 0)
        && controller.activeWheelSlots.length > 0
        && !Number(this.wheelTotalSpins || 0)
      ) {
        this.wheelSpinCounts = new Array(controller.activeWheelSlots.length).fill(0);
        repaired = true;
      }

      if (
        (!Array.isArray(controller.wheelPreviewSpinCounts) || controller.wheelPreviewSpinCounts.length === 0)
        && controller.wheelPreviewSlots.length > 0
        && !Number(controller.wheelPreviewTotalSpins || 0)
      ) {
        controller.wheelPreviewSpinCounts = new Array(controller.wheelPreviewSlots.length).fill(0);
        repaired = true;
      }

      if (repaired) {
        nextTick(() => {
          this.drawWheel((this.wheelCurrentAngle as number) || 0);
        });
      }
    },
    getWindowComponentContext(this: GameWindowThis): Record<string, unknown> {
      return this;
    },
    focusWheelInspector(this: GameWindowThis, tab: "config" | "session" | "history"): void {
      this.wheelInspectorTab = tab;
      if (isWheelCompactViewport((this.wheelViewportWidth as number) || getCurrentViewportWidth())) {
        this.wheelMobileInspectorOpen = true;
        return;
      }
      nextTick(() => {
        const panel = getWheelInspectorScrollTarget((this.$refs as Record<string, unknown>).wheelInspectorPanel);
        panel?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    },
    refreshWheelCanvas(this: GameWindowThis): void {
      this.wheelViewportWidth = getCurrentViewportWidth();
      this.normalizeWheelCompactInspectorState();
      nextTick(() => {
        const retryRefresh = () => {
          const retryCount = Number(this._wheelCanvasRefreshRetryCount || 0);
          if (retryCount >= WHEEL_CANVAS_REFRESH_MAX_RETRIES) return;
          this._wheelCanvasRefreshRetryCount = retryCount + 1;
          if (this._wheelCanvasRefreshTimeoutId != null) {
            window.clearTimeout(this._wheelCanvasRefreshTimeoutId);
          }
          this._wheelCanvasRefreshTimeoutId = window.setTimeout(() => {
            this._wheelCanvasRefreshTimeoutId = undefined;
            this.refreshWheelCanvas();
          }, WHEEL_CANVAS_REFRESH_RETRY_MS);
        };
        const run = () => {
          const panel = (this.$refs as Record<string, unknown>).wheelSpinnerPanel as HTMLElement | null;
          const canvas = (this.$refs as Record<string, unknown>).wheelCanvas as HTMLCanvasElement | null;
          if (this.wheelIsMysteryGrid) {
            this._wheelCanvasRefreshRetryCount = 0;
            clearGameWindowTimeout(this, "_wheelCanvasRefreshTimeoutId");
            return;
          }
          if (!panel || !canvas) {
            retryRefresh();
            return;
          }
          const panelWidth = panel.clientWidth;
          if (panelWidth <= 0 || canvas.offsetParent == null) {
            retryRefresh();
            return;
          }
          this._wheelCanvasRefreshRetryCount = 0;
          clearGameWindowTimeout(this, "_wheelCanvasRefreshTimeoutId");
          const targetWidth = getWheelCanvasTargetSize(
            panel,
            Boolean(this.wheelPresentationMode)
          );
          if (targetWidth > 0) {
            this.wheelCanvasSize = targetWidth;
          }
          nextTick(() => {
            this.drawWheel((this.wheelCurrentAngle as number) || 0);
          });
        };
        window.requestAnimationFrame(run);
      });
    },
    runWheelPrimarySpin(this: GameWindowThis): void {
      if (this.wheelIsMysteryGrid) {
        this.revealMysteryGridRandomCell(this.wheelMode !== "config");
        return;
      }
      if (this.wheelMode === "config") {
        this.testSpinWheel();
        return;
      }
      this.spinWheel();
    },
    toggleWheelAutospin(this: GameWindowThis): void {
      if (this.wheelAutospinEnabled) {
        this.stopWheelAutospin();
        return;
      }
      this.startWheelAutospin();
    },
    toggleWheelSound(this: GameWindowThis): void {
      this.wheelSoundEnabled = !this.wheelSoundEnabled;
    },
    toggleWheelReducedMotion(this: GameWindowThis): void {
      this.wheelReducedMotion = !this.wheelReducedMotion;
    },
    startWheelAutospin(this: GameWindowThis): void {
      const slots = ((this.wheelDisplaySlots || []) as unknown[]);
      if (this.wheelMode !== "config" || slots.length === 0) return;
      this.wheelAutospinEnabled = true;
      if (!this.wheelSpinning && !this.wheelChaseDialog) {
        this.scheduleNextWheelAutospin(0);
      }
    },
    stopWheelAutospin(this: GameWindowThis): void {
      this.wheelAutospinEnabled = false;
      const timeoutId = this._wheelAutospinTimeoutId as number | undefined;
      if (timeoutId != null) {
        clearTimeout(timeoutId);
        this._wheelAutospinTimeoutId = undefined;
      }
    },
    scheduleNextWheelAutospin(this: GameWindowThis, delayMs = WHEEL_AUTOSPIN_DELAY_MS): void {
      const existingTimeoutId = this._wheelAutospinTimeoutId as number | undefined;
      if (existingTimeoutId != null) {
        clearTimeout(existingTimeoutId);
        this._wheelAutospinTimeoutId = undefined;
      }

      const slots = ((this.wheelDisplaySlots || []) as unknown[]);
      if (!this.wheelAutospinEnabled) return;
      if (this.wheelMode !== "config"
        || this.wheelChaseDialog
        || this.wheelEndingSession
        || slots.length === 0) {
        this.stopWheelAutospin();
        return;
      }

      this._wheelAutospinTimeoutId = globalThis.setTimeout(() => {
        this._wheelAutospinTimeoutId = undefined;
        const currentSlots = ((this.wheelDisplaySlots || []) as unknown[]);
        if (!this.wheelAutospinEnabled) return;
        if (this.wheelMode !== "config"
          || this.wheelChaseDialog
          || currentSlots.length === 0) {
          this.stopWheelAutospin();
          return;
        }
        if (this.wheelSpinning || this.wheelGridRevealAnimating) {
          return;
        }
        if (this.wheelIsMysteryGrid) {
          void this.runMysteryGridAutoPreviewAnimation();
          return;
        }
        void this.runWheelAutoPreviewAnimation();
      }, Math.max(0, delayMs)) as unknown as number;
    },
    triggerWheelCelebration(this: GameWindowThis, payload: { label: string; color: string; image?: string; emoji?: string; preview?: boolean }): void {
      const timeoutId = this._wheelCelebrationTimeoutId as number | undefined;
      if (timeoutId != null) {
        clearTimeout(timeoutId);
      }
      this.wheelCelebrationLabel = payload.label;
      this.wheelCelebrationColor = payload.color;
      this.wheelCelebrationImage = payload.image || "";
      this.wheelCelebrationEmoji = payload.emoji || "";
      this.wheelCelebrationPreview = payload.preview === true;
      this.wheelCelebrationNonce = ((this.wheelCelebrationNonce as number) || 0) + 1;
      this.wheelCelebrationVisible = false;
      nextTick(() => {
        this.wheelCelebrationVisible = true;
        this._wheelCelebrationTimeoutId = window.setTimeout(() => {
          this.wheelCelebrationVisible = false;
          this._wheelCelebrationTimeoutId = undefined;
        }, 3200);
      });
    }
  },
  mounted(this: GameWindowOverlayThis) {
    const configs = (this.wheelConfigs || []) as WheelConfig[];
    if (configs.length > 0) {
      if (this.wheelRealtimeApplyRevision > this._wheelAppliedRealtimeRevision) {
        this.applyRealtimeWheelSession();
      } else {
        this.restoreLastWheelConfigSelection();
        this.loadWheelConfig();
      }
      this.ensureWheelEditorState();
    }
    this.syncGameStageOverlayState();

    // Resize canvas for container
    nextTick(() => {
      this.wheelViewportWidth = getCurrentViewportWidth();
      this.normalizeWheelCompactInspectorState();
      const panel = (this.$refs as Record<string, unknown>).wheelSpinnerPanel as HTMLElement | null;
      const availableWidth = getWheelCanvasTargetSize(
        panel,
        Boolean(this.wheelPresentationMode)
      );
      if (availableWidth > 0) {
        this.wheelCanvasSize = availableWidth;
      }
      this.drawWheel(this.wheelCurrentAngle || 0);
      this.wheelConfigReady = true;
      if (this.currentTab === "wheel") {
        this.refreshWheelCanvas();
      }
      this.syncGameSpectatorCountPolling();

      // Watch the spinner panel for size changes (window resize, layout shifts)
      if (panel) {
        const ro = new ResizeObserver((entries) => {
          const entry = entries[0];
          if (!entry) return;
          const presMode = this.wheelPresentationMode as boolean;
          const panelWidth = panel?.clientWidth ?? entry.contentRect.width;
          const w = Math.min(
            getWheelCanvasTargetSize(
              { clientWidth: panelWidth } as HTMLElement,
              presMode
            ),
            entry.contentRect.width
          );
          if (w > 0 && w !== this.wheelCanvasSize) {
            this.wheelCanvasSize = w;
            nextTick(() => this.drawWheel(this.wheelCurrentAngle || 0));
          }
        });
        ro.observe(panel);
        this._wheelResizeObserver = ro;
      }

      const handleViewportResize = () => {
        this.wheelViewportWidth = getCurrentViewportWidth();
        this.normalizeWheelCompactInspectorState();
      };
      window.addEventListener("resize", handleViewportResize);
      this._wheelViewportResizeHandler = handleViewportResize;
    });
  },
  beforeUnmount(this: GameWindowThis) {
    const ro = this._wheelResizeObserver as ResizeObserver | undefined;
    if (ro) {
      ro.disconnect();
      this._wheelResizeObserver = undefined;
    }
    const resizeHandler = this._wheelViewportResizeHandler as (() => void) | undefined;
    if (resizeHandler) {
      window.removeEventListener("resize", resizeHandler);
      this._wheelViewportResizeHandler = undefined;
    }
    clearGameWindowTimeout(this, "_wheelCelebrationTimeoutId");
    clearGameWindowTimeout(this, "_wheelHighlightTimeoutId");
    clearGameWindowTimeout(this, "_wheelAutospinTimeoutId");
    clearGameWindowTimeout(this, "_wheelDraftSaveTimeoutId");
    clearGameWindowTimeout(this, "_wheelCanvasRefreshTimeoutId");
    this.stopGameSpectatorCountPolling();
  },
  setup() {
    return useGameCoordinatorPorts();
  }
};
