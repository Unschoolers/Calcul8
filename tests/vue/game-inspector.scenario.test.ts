import { fireEvent, screen, within } from "@testing-library/vue";
import { readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import { defineComponent, h, nextTick, provide, reactive } from "vue";
import WheelHistoryPanel from "../../src/components/windows/game/inspector/WheelHistoryPanel.vue";
import WheelInspector from "../../src/components/windows/game/inspector/WheelInspector.vue";
import WheelSessionPanel from "../../src/components/windows/game/inspector/WheelSessionPanel.vue";
import WheelStageTopbar from "../../src/components/windows/game/stage/WheelStageTopbar.vue";
import WheelTierCard from "../../src/components/windows/game/inspector/WheelTierCard.vue";
import { createWheelControllerState } from "../../src/components/windows/game/services/gameSessionState.ts";
import { createGameHostState } from "../../src/components/windows/game/services/gameHostState.ts";
import { createGameController } from "../../src/components/windows/game/coordinator/gameControllerState.ts";
import { gameControllerKey } from "../../src/components/windows/game/coordinator/gameContext.ts";
import MysteryGridSurface from "../../src/components/windows/game/stage/MysteryGridSurface.vue";
import { renderWithApp } from "./render.ts";

describe("game inspector scenarios", () => {
  test("Wheel stage toolbar resolves its typed game boundary and dispatches commands", async () => {
    const openWheelCreateDialog = vi.fn();
    const context = reactive({
      ...createGameHostState(),
      ...createWheelControllerState(),
      preferredLanguage: "en",
      t: (key: string) => key,
      wheelStageTitle: "Wheel stage",
      wheelStageSlotsLabel: "9 slots",
      wheelStageSpinPriceLabel: "$5.00 per spin",
      wheelPresentationToggleTitle: "Toggle presentation",
      wheelSoundToggleTitle: "Toggle sound",
      wheelMotionToggleTitle: "Toggle motion",
      gameSpectatorActionLabel: "Spectators",
      gameSpectatorSessionStatus: "inactive",
      gameSpectatorSessionId: "",
      wheelConfigItems: [],
      activeWheelConfig: null,
      wheelDisplayConfig: null,
      wheelIsCompactLayout: false,
      openWheelCreateDialog,
      openWheelManageDialog: vi.fn(),
      toggleWheelSound: vi.fn(),
      toggleWheelReducedMotion: vi.fn(),
      handleWheelModeChange: vi.fn(),
      openGameSpectatorDialog: vi.fn()
    });

    const controller = createGameController(context as never);
    const ProvidedWheelStageTopbar = defineComponent({
      setup() {
        provide(gameControllerKey, controller);
        return () => h(WheelStageTopbar);
      }
    });
    renderWithApp(ProvidedWheelStageTopbar);

    expect(screen.getByText("9 slots")).toBeVisible();
    await fireEvent.click(screen.getByRole("button", { name: "wheelInspectorNewGameAction" }));
    expect(openWheelCreateDialog).toHaveBeenCalledOnce();
  });

  test("Game overlays use the shared dialog shell", () => {
    const paths = [
      "src/components/windows/game/coordinator/GameWindow.html",
      "src/components/windows/game/dialogs/WheelCreateGameDialog.html",
      "src/components/windows/game/dialogs/GameSpectatorDialog.html",
      "src/components/windows/game/bracket/BracketBattlePanel.html",
      "src/components/windows/game/inspector/WheelTierCard.html"
    ];

    for (const path of paths) {
      const template = readFileSync(path, "utf8");
      expect(template).not.toMatch(/<v-dialog\b/);
      expect(template).toMatch(/<app-(?:dialog-shell|confirm-dialog)\b/);
    }
  });

  test("renders the Mystery Grid builder and keeps its primary control interactive", async () => {
    const addTier = vi.fn();
    const applyWheelConfig = vi.fn();
    const config = {
      id: 7,
      name: "Mystery Grid",
      gameType: "grid",
      outcomeCount: 9,
      spinPrice: 5,
      targetMargin: 20,
      createdAt: "",
      tiers: [{
        id: "tier-1",
        label: "Prize",
        color: "#f0a500",
        slots: 9,
        chancePercent: 100,
        costPerTier: 2,
        packsCount: 1,
        deductionType: "packs",
        boundLotId: 1,
        sets: []
      }]
    };
    const context = reactive({
      wheelMobileInspectorOpen: false,
      wheelIsCompactLayout: false,
      wheelInspectorTab: "config",
      wheelInspectorPanelMeta: {
        icon: "mdi-grid",
        title: "Mystery Grid Builder",
        subtitle: "Configure the grid"
      },
      wheelInspectorTabItems: [
        { id: "config", icon: "mdi-tune", label: "Builder" },
        { id: "session", icon: "mdi-chart-box-outline", label: "Session" },
        { id: "history", icon: "mdi-history", label: "History" }
      ],
      wheelDisplayConfig: config,
      editingWheelConfig: config,
      preferredLanguage: "en",
      currentLotId: 1,
      sales: [],
      salesByLotId: new Map(),
      singlesSoldCountByPurchaseId: {},
      lots: [{ id: 1, name: "Bulk lot", lotType: "bulk", boxesPurchased: 1, packsPerBox: 9 }],
      loadSalesForLotId: () => [],
      getSalesCacheEntry: () => ({ sales: [], status: "loaded" }),
      wheelMode: "config",
      canApplyWheelConfig: true,
      wheelTotalSpins: 0,
      applyWheelConfig,
      t: (key: string) => ({
        wheelInspectorGridConfigTitle: "Mystery Grid Builder",
        wheelInspectorGridConfigSubtitle: "Configure the grid",
        wheelInspectorSpinPriceLabel: "Price per play ($)",
        wheelInspectorOutcomeCountLabel: "Grid cells",
        wheelInspectorWheelTiersTitle: "Grid tiers",
        wheelOddsSubtitle: "Set the odds",
        wheelInspectorTierCountLabel: "1 tier",
        wheelInspectorAddTierAction: "Add tier"
      }[key] || key),
      addTier,
      focusWheelInspector: vi.fn((tab: string) => {
        context.wheelInspectorTab = tab;
      }),
      closeWheelInspector: vi.fn()
    });

    renderWithApp(WheelInspector, {
      props: { ctx: context },
      global: {
        provide: { gameCtx: context },
        stubs: {
          WheelTierCard: { template: "<div data-testid=\"wheel-tier-card\">{{ tier.label }}</div>", props: ["tier"] },
          WheelSessionPanel: { template: "<div />" },
          WheelHistoryPanel: { template: "<div />" },
          BracketBattleBuilder: { template: "<div />" }
        }
      }
    });

    expect(screen.getByText("Mystery Grid Builder")).toBeVisible();
    expect(screen.getByTestId("wheel-tier-card")).toHaveTextContent("Prize");

    await fireEvent.click(screen.getByRole("button", { name: "Add tier" }));

    expect(addTier).toHaveBeenCalledOnce();
    const palette = screen.getByRole("button", { name: "wheelApplySunsetPalette" });
    expect(palette).toBeEnabled();
    await fireEvent.click(palette);
    expect(context.editingWheelConfig.tiers[0]?.color).toBe("#b86455");
    expect(applyWheelConfig).toHaveBeenCalledOnce();
    await fireEvent.click(palette);
    expect(applyWheelConfig).toHaveBeenCalledOnce();
    context.wheelTotalSpins = 1;
    await nextTick();
    expect(palette).toBeDisabled();
    await fireEvent.click(screen.getByRole("button", { name: "Session" }));
    expect(context.focusWheelInspector).toHaveBeenCalledWith("session");
    expect(context.wheelInspectorTab).toBe("session");
  });

  test("changing deducted units immediately updates the tier through the game command", async () => {
    const tier = {
      id: "tier-input",
      label: "Pack prize",
      color: "#f0a500",
      slots: 1,
      chancePercent: 100,
      costPerTier: 2,
      packsCount: 1,
      deductionType: "packs" as const,
      boundLotId: null,
      boundLotIds: [],
      sets: []
    };
    const config = {
      id: 9,
      name: "Input test",
      gameType: "wheel" as const,
      outcomeCount: 1,
      spinPrice: 5,
      targetMargin: 20,
      createdAt: "",
      tiers: [tier]
    };
    const onTierPacksChange = vi.fn((draft: typeof tier) => {
      draft.costPerTier = draft.packsCount * 2;
    });
    const context = reactive({
      ...createWheelControllerState(),
      canApplyWheelConfig: false,
      wheelConfigReady: true,
      editingWheelConfig: config,
      wheelDisplayConfig: config,
      bulkTierSourceItems: [],
      lots: [],
      t: (key: string) => key,
      onTierPacksChange,
      getCostPerPackForTier: () => 2,
      isBoundLotSingles: () => false,
      getTierInventoryMeta: () => null,
      getSinglesItemsForTier: () => [],
      canTierBeChase: () => false,
      applyWheelConfig: vi.fn(),
      removeTier: vi.fn()
    });
    renderWithApp(WheelTierCard, {
      props: { tier, tierIndex: 0 },
      global: { provide: { [gameControllerKey as symbol]: createGameController(context as never) } }
    });

    await fireEvent.click(screen.getByRole("button", { name: "wheelTierEditAction" }));
    const packsInputs = document.querySelectorAll<HTMLInputElement>(".wheel-tier-num-input");
    const packsInput = packsInputs.item(packsInputs.length - 1);
    expect(packsInput).not.toBeNull();
    await fireEvent.update(packsInput!, "3");

    expect(onTierPacksChange).toHaveBeenCalledOnce();
    expect(onTierPacksChange).toHaveBeenCalledWith(expect.objectContaining({ packsCount: 3, costPerTier: 6 }));
  });

  test("clicking a Mystery Grid tile does not emit an inspector render warning", async () => {
    const config = {
      id: 8,
      name: "Mystery Grid",
      gameType: "grid",
      outcomeCount: 9,
      spinPrice: 5,
      targetMargin: 20,
      createdAt: "",
      tiers: [{
        id: "tier-1",
        label: "Prize",
        color: "#f0a500",
        slots: 9,
        chancePercent: 100,
        costPerTier: 2,
        packsCount: 1,
        deductionType: "packs",
        boundLotId: 1,
        sets: []
      }]
    };
    const context = reactive({
      ...createWheelControllerState(),
      wheelMode: "config" as const,
      wheelDisplayConfig: config,
      editingWheelConfig: config,
      wheelTotalSpins: 1,
      wheelSpinCounts: [1],
      wheelLastResult: "Prize",
      wheelLastResultColor: "#f0a500",
      wheelFairnessHistory: [{
        spinNumber: 1,
        label: "Prize",
        color: "#f0a500",
        hash: "hash-1",
        seed: "seed-1",
        timestamp: 1
      }],
      wheelSpinHash: "hash-1",
      wheelSpinSeed: "seed-1",
      mysteryGridCells: Array.from({ length: 9 }, (_unused, index) => ({
        index,
        label: "",
        color: "",
        revealed: false,
        reveal: null
      })),
      preferredLanguage: "en",
      lots: [],
      sales: [],
      salesByLotId: new Map(),
      singlesSoldCountByPurchaseId: {},
      getSalesCacheEntry: vi.fn(),
      loadSalesForLotId: vi.fn(() => []),
      wheelEndingSession: false,
      wheelChaseDialog: false,
      requestWheelReset: vi.fn(),
      requestWheelSessionEnd: vi.fn(),
      t: (key: string) => key,
      revealMysteryGridCell: vi.fn(async (cellIndex: number) => {
        context.mysteryGridCells = context.mysteryGridCells.map((cell) => (
          cell.index === cellIndex
            ? { ...cell, label: "Prize", color: "#f0a500", revealed: true }
            : cell
        ));
        context.wheelPreviewGridReveals = [{
          cellIndex,
          slotIndex: cellIndex,
          label: "Prize",
          color: "#f0a500",
          tier: "tier-1",
          spinNumber: 1,
          timestamp: Date.now()
        }];
      })
    });
    const warnings: string[] = [];
    const Harness = defineComponent({
      setup() {
        provide("gameCtx", context);
        return () => h("div", [
          h(MysteryGridSurface, { ctx: context }),
          h(WheelSessionPanel, { ctx: context }),
          h(WheelHistoryPanel, { ctx: context })
        ]);
      },
    });

    const rendered = renderWithApp(Harness, {
      global: {
        config: {
          warnHandler: (message: string, _instance: unknown, trace: string) => warnings.push(`${message}\n${trace}`)
        }
      }
    });
    warnings.length = 0;

    expect(rendered.container.querySelectorAll("[data-mystery-grid-cell-index]")).toHaveLength(9);
    await fireEvent.click(rendered.container.querySelector("[data-mystery-grid-cell-index=\"0\"]")!);
    await nextTick();

    expect(warnings).toEqual([]);
  });

});

test("empty game builder offers an in-context create action", async () => {
  const openWheelCreateDialog = vi.fn();
  const context = {
    wheelMobileInspectorOpen: true,
    wheelIsCompactLayout: true,
    wheelInspectorTab: "config",
    wheelInspectorPanelMeta: { icon: "mdi-cog-outline", title: "Game Builder", subtitle: "Build tiers" },
    wheelDisplayConfig: null,
    editingWheelConfig: null,
    wheelMode: "config",
    preferredLanguage: "en",
    t: (key: string) => key,
    openWheelCreateDialog,
    closeWheelInspector: vi.fn()
  };

  renderWithApp(WheelInspector, {
    props: { ctx: context },
    global: {
      provide: { gameCtx: context },
      stubs: {
        WheelTierCard: { template: "<div />" },
        WheelSessionPanel: { template: "<div />" },
        WheelHistoryPanel: { template: "<div />" },
        BracketBattleBuilder: { template: "<div />" }
      }
    }
  });

  expect(screen.getByText("wheelInspectorEmptyState")).toBeVisible();
  await fireEvent.click(screen.getByRole("button", { name: "wheelCreateGameTitle" }));
  expect(openWheelCreateDialog).toHaveBeenCalledOnce();
});

test("mobile Config stage shows direct New game and Builder entry points", async () => {
  const openWheelCreateDialog = vi.fn();
  const openWheelInspector = vi.fn();
  const context = reactive({
    ...createGameHostState(),
    ...createWheelControllerState(),
    preferredLanguage: "en",
    t: (key: string) => ({
      wheelInspectorNewGameAction: "New game",
      wheelInspectorConfigTitle: "Game Builder"
    }[key] || key),
    wheelStageTitle: "Game stage",
    wheelStageSlotsLabel: "No game configured",
    wheelStageSpinPriceLabel: "",
    wheelPresentationToggleTitle: "Toggle presentation",
    wheelSoundToggleTitle: "Toggle sound",
    wheelMotionToggleTitle: "Toggle motion",
    gameSpectatorActionLabel: "Spectators",
    gameSpectatorSessionStatus: "inactive",
    gameSpectatorSessionId: "",
    wheelConfigItems: [],
    activeWheelConfig: null,
    activeWheelConfigId: null,
    wheelDisplayConfig: null,
    wheelIsCompactLayout: true,
    wheelMode: "config" as "config" | "live",
    openWheelCreateDialog,
    openWheelInspector,
    openWheelManageDialog: vi.fn(),
    toggleWheelSound: vi.fn(),
    toggleWheelReducedMotion: vi.fn(),
    handleWheelModeChange: vi.fn(),
    openGameSpectatorDialog: vi.fn()
  });
  const controller = createGameController(context as never);
  const ProvidedWheelStageTopbar = defineComponent({
    setup() {
      provide(gameControllerKey, controller);
      return () => h(WheelStageTopbar);
    }
  });
  renderWithApp(ProvidedWheelStageTopbar);

  expect(screen.getByText("New game")).toBeVisible();
  expect(screen.getByText("Game Builder")).toBeVisible();
  const mobileEntryActions = document.querySelector(".wheel-stage-mobile-entry-actions");
  expect(mobileEntryActions).not.toBeNull();
  await fireEvent.click(within(mobileEntryActions as HTMLElement).getByRole("button", { name: "New game" }));
  await fireEvent.click(screen.getByRole("button", { name: "Game Builder" }));
  expect(openWheelCreateDialog).toHaveBeenCalledOnce();
  expect(openWheelInspector).toHaveBeenCalledWith("config");

  context.wheelMode = "live";
  await nextTick();
  expect(screen.getByRole("button", { name: "Game Builder" })).toBeVisible();
  await fireEvent.click(screen.getByRole("button", { name: "Game Builder" }));
  expect(openWheelInspector).toHaveBeenCalledTimes(2);
  expect(openWheelInspector).toHaveBeenLastCalledWith("config");
});
