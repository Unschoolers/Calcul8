import { screen, fireEvent } from "@testing-library/vue";
import { expect, test, vi } from "vitest";
import { reactive } from "vue";
import { translateAppMessage, type AppTranslationKey } from "../../src/app-core/i18n/index.ts";
import LotSelectorOnboardingBlock from "../../src/components/shell/LotSelectorOnboardingBlock.vue";
import { createDefaultSystemPricingDefaults } from "../../src/app-core/shared/system-pricing-defaults.ts";
import { shellPortsKey } from "../../src/components/shell/shellPorts.ts";
import { renderWithApp } from "./render.ts";

test.each([
  ["en", "Add inventory"],
  ["fr-CA", "Ajouter un inventaire"]
])("after skipping onboarding, the %s empty state opens the existing add inventory flow", async (language, actionLabel) => {
  const ports = reactive({
    activeScopeType: "personal",
    currentLotId: null,
    currentTab: "portfolio",
    firstInventoryPurchaseDraft: null,
    guidedOnboardingStatus: "dismissed",
    hasLotSelected: false,
    showNewLotModal: false,
    preferredLanguage: language,
    lotItems: [],
    t: (key: string) => translateAppMessage(language, key)
  });
  renderWithApp(LotSelectorOnboardingBlock, { global: { provide: { [shellPortsKey as symbol]: ports } } });

  await fireEvent.click(screen.getByRole("button", { name: actionLabel }));

  expect(ports.showNewLotModal).toBe(true);
});

test.each([
  { language: "en", mode: "Grouped inventory", type: "bulk", costLabel: "Total paid (CAD)", quantityLabel: "Sellable items", cost: "20", quantity: "2", price: "13.25", invalidCost: "Enter an amount above zero", invalidQuantity: "Enter a whole number" },
  { language: "fr-CA", mode: "Articles individuels", type: "singles", costLabel: "Total payé (CAD)", quantityLabel: "Quantité", cost: "20,50", quantity: "2", price: "13,67", invalidCost: "Entrez un montant positif", invalidQuantity: "Entrez un nombre entier" }
])("estimates a per-item price in $language before opening setup", async ({
  language, mode, type, costLabel, quantityLabel, cost, quantity, price, invalidCost, invalidQuantity
}) => {
  const ports = reactive({
    activeScopeType: "personal",
    currentLotId: null,
    currentTab: "config",
    firstInventoryPurchaseDraft: null,
    guidedOnboardingStatus: "available",
    hasLotSelected: false,
    hasProAccess: true,
    systemPricingDefaults: language === "en" ? createDefaultSystemPricingDefaults(15) : {
      ...createDefaultSystemPricingDefaults(20),
      platformFeePercent: 10,
      additionalFeePercent: 0,
      fixedFeePerOrder: 0
    },
    showNewLotModal: false,
    startGuidedOnboarding: vi.fn(),
    dismissGuidedOnboarding: vi.fn(),
    lotItems: [],
    preferredLanguage: language,
    t: (key: AppTranslationKey, params?: Parameters<typeof translateAppMessage>[2]) => translateAppMessage(language, key, params)
  });
  renderWithApp(LotSelectorOnboardingBlock, { global: { provide: { [shellPortsKey as symbol]: ports } } });

  expect(screen.queryByRole("status")).toBeNull();
  await fireEvent.click(screen.getByRole("button", { name: mode }));
  expect(ports.startGuidedOnboarding).not.toHaveBeenCalled();
  expect(ports.showNewLotModal).toBe(false);
  await fireEvent.update(screen.getByLabelText(costLabel), "-2");
  expect(screen.getByText(new RegExp(invalidCost))).toBeVisible();
  await fireEvent.update(screen.getByLabelText(costLabel), cost);
  expect(screen.queryByText(new RegExp(invalidCost))).toBeNull();
  await fireEvent.update(screen.getByLabelText(quantityLabel), "0");
  expect(screen.getByText(new RegExp(invalidQuantity))).toBeVisible();
  expect(screen.queryByRole("status")).toBeNull();
  await fireEvent.update(screen.getByLabelText(quantityLabel), quantity);
  expect(screen.getByRole("status")).toHaveTextContent(price);
  expect(ports.currentLotId).toBeNull();
  expect(ports.startGuidedOnboarding).not.toHaveBeenCalled();

  await fireEvent.click(screen.getByTestId("onboarding-preview-setup"));
  expect(ports.startGuidedOnboarding).toHaveBeenCalledExactlyOnceWith(type, { lotType: type, totalCost: Number(cost.replace(",", ".")), quantity: Number(quantity), currency: "CAD" });
});
