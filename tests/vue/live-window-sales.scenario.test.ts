import { fireEvent, screen } from "@testing-library/vue";
import { nextTick, reactive } from "vue";
import { expect, test, vi } from "vitest";
import { translateAppMessage } from "../../src/app-core/i18n/index.ts";
import LiveWindow from "../../src/components/windows/live/LiveWindow.vue";
import { liveWindowPortsKey } from "../../src/components/windows/live/liveWindowPorts.ts";
import { makeSale } from "../helpers/fixtures.ts";
import { renderWithApp } from "./render.ts";

test("Live routes each displayed price to the correct sale draft and updates available stock", async () => {
  const openAddSaleModal = vi.fn();
  const ports = reactive({
    currentTab: "live",
    currentLotType: "bulk",
    hasProAccess: true,
    hasLotSelected: true,
    canUsePaidActions: true,
    livePackPrice: 10,
    liveBoxPriceSell: 22,
    liveSpotPrice: 16,
    totalPacks: 4,
    totalSpots: 2,
    boxesPurchased: 1,
    packsPerBox: 4,
    sales: [] as Array<ReturnType<typeof makeSale>>,
    remainingPacksCount: 4,
    remainingBoxesEquivalent: 1,
    remainingSpotsEquivalent: 2,
    totalCaseCost: 20,
    totalRevenue: 0,
    sellingShippingPerOrder: 0,
    targetProfitPercent: 10,
    requiredPackPriceFromNow: 11,
    requiredBoxPriceFromNow: 44,
    requiredSpotPriceFromNow: 22,
    calculateProfit: () => 0,
    netFromGross: (gross: number) => gross,
    formatCurrency: (value: number, decimals = 2) => value.toFixed(decimals),
    openAddSaleModal,
    t: (key: string) => translateAppMessage("en-CA", key)
  });
  renderWithApp(LiveWindow, {
    global: {
      provide: { [liveWindowPortsKey as symbol]: ports },
      stubs: { ContextActionDock: true }
    }
  });

  await fireEvent.click(screen.getByRole("button", { name: "Sell Item" }));
  await fireEvent.click(screen.getByRole("button", { name: "Sell Box" }));
  await fireEvent.click(screen.getByRole("button", { name: "Sell Random hit" }));
  expect(openAddSaleModal.mock.calls).toEqual([
    ["pack", { liveUnitPrice: 10 }],
    ["box", { liveUnitPrice: 22 }],
    ["rtyh", { liveUnitPrice: 16 }]
  ]);

  ports.sales.push(makeSale({ quantity: 1, packsCount: 1 }));
  ports.remainingPacksCount = 3;
  ports.remainingBoxesEquivalent = 0.75;
  await nextTick();
  expect(screen.getByText("Stock 3")).toBeVisible();
  expect(screen.getByText("Items left 3")).toBeVisible();
  expect(screen.getByRole("button", { name: "Sell Box" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Sell Random hit" })).toBeEnabled();
  expect(ports.currentTab).toBe("live");
});
