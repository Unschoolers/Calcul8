import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { expectNoPageOverflow, waitForVisualAppReady } from "./helpers/visualAssertions.ts";
import { seedVisualSmokeState } from "./helpers/visualSmokeState.ts";

type SmokeTab = "config" | "live" | "sales" | "wheel" | "portfolio";

const smokeTabs: SmokeTab[] = ["config", "live", "sales", "wheel", "portfolio"];
const tabIndexes: Record<SmokeTab, number> = {
  config: 0,
  live: 1,
  sales: 2,
  wheel: 3,
  portfolio: 4
};

async function waitForTabTransitionToSettle(page: Page): Promise<void> {
  await page.waitForFunction(() => Array.from(document.querySelectorAll(".v-window-item--active"))
    .every((element) => !/\btransition-(enter|leave)-/.test(element.className)));
}

async function openSmokeTab(page: Page, tab: SmokeTab): Promise<void> {
  const button = page.locator(".app-shell-bottom-nav .v-btn").nth(tabIndexes[tab]);
  await button.click();
  await expect(button).toHaveClass(/v-btn--active/);
  await waitForTabTransitionToSettle(page);
}

function seedOptionsForProject(testInfo: TestInfo): Parameters<typeof seedVisualSmokeState>[1] {
  if (testInfo.project.name === "mobile-smoke") {
    return {
      language: "fr",
      theme: "unionArenaDark"
    };
  }

  return {
    language: "en",
    theme: "unionArenaLight"
  };
}

test.describe("@visual-smoke real app screens", () => {
  test("@layout-regression four singles fit without the add button covering inventory on short phones", async ({ page }, testInfo) => {
    await seedVisualSmokeState(page, { ...seedOptionsForProject(testInfo), extraSingles: 4 });
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto("/nologin");
    await waitForVisualAppReady(page);
    const fourth = page.locator(".singles-mobile-item:visible").nth(3);
    const add = page.locator("#guided-onboarding-singles-add-fab:visible");
    const first = page.locator(".singles-mobile-item:visible").first();
    const nav = page.locator(".app-shell-bottom-nav");
    await expect(fourth).toBeVisible();
    await expect(add).toBeVisible();
    await expect.poll(async () => {
      const top = (await first.boundingBox())!;
      const row = (await fourth.boundingBox())!;
      const button = (await add.boundingBox())!;
      const bottom = (await nav.boundingBox())!;
      return Math.max(button.y + button.height - top.y, row.y + row.height - bottom.y);
    }).toBeLessThanOrEqual(1);
    const labels = nav.locator(".v-btn__content > span:visible");
    await expect(labels).toHaveCount(5);
    await expect.poll(() => labels.evaluateAll(items => items.every(item => {
      const text = item.getBoundingClientRect();
      const tab = item.closest("button")!.getBoundingClientRect();
      return text.left >= tab.left && text.right <= tab.right;
    }))).toBe(true);
    await add.click();
    await expect(page.locator(".singles-editor-sheet")).toBeVisible();
  });

  test("@layout-regression paired profit amounts fit in the sales ledger", async ({ page }, testInfo) => {
    await seedVisualSmokeState(page, seedOptionsForProject(testInfo));
    await page.goto("/nologin");
    await waitForVisualAppReady(page);
    await openSmokeTab(page, "sales");
    const amounts = page.locator(".sales-history-ledger__profit-value .app-financial-value__amount");
    await expect(amounts).toHaveCount(3);
    await expect.poll(() => amounts.evaluateAll(nodes => nodes.filter(node =>
      node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1
    ).map(node => node.textContent))).toEqual([]);
  });

  test("@layout-regression game mode text fits its button on tablet", async ({ page }, testInfo) => {
    await seedVisualSmokeState(page, seedOptionsForProject(testInfo));
    await page.setViewportSize({ width: 820, height: 1180 });
    await page.goto("/nologin");
    await waitForVisualAppReady(page);
    await openSmokeTab(page, "wheel");
    const labels = page.locator(".wheel-mode-toggle__label");
    await expect(labels).toHaveCount(2);
    await expect.poll(() => labels.evaluateAll(nodes => nodes.filter(node => {
      const box = node.closest("button")!.getBoundingClientRect();
      const label = node.getBoundingClientRect();
      return label.left < box.left - 1 || label.right > box.right + 1 || node.scrollWidth > node.clientWidth + 1;
    }).map(node => node.textContent))).toEqual([]);
  });

  test("@layout-regression sales-by-person header stays readable across viewport sizes", async ({ page }, testInfo) => {
    await seedVisualSmokeState(page, seedOptionsForProject(testInfo));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/nologin");
    await waitForVisualAppReady(page);
    await openSmokeTab(page, "portfolio");
    await page.locator(".portfolio-section-toggle .v-btn").nth(1).click();
    await expect(page.locator(".portfolio-analysis-section")).toBeVisible();
    await page.locator(".portfolio-analysis-select").click();
    const salesOptionName = testInfo.project.name === "mobile-smoke"
      ? /^Ventes(?: par personne)?$/
      : /^Sales(?: by person)?$/;
    await page.getByRole("option", { name: salesOptionName }).click();

    const card = page.locator(".portfolio-sales-by-user-card");
    await expect(card).toBeVisible();
    const widths = testInfo.project.name === "mobile-smoke" ? [360, 412, 600] : [1366];
    for (const width of widths) {
      await page.setViewportSize({ width, height: 915 });
      await card.scrollIntoViewIfNeeded();
      await expect(async () => {
        const geometry = await card.evaluate(element => {
          const rect = (selector: string) => element.querySelector(selector)!.getBoundingClientRect();
          const title = element.querySelector(".portfolio-section-eyebrow")!;
          return {
            head: rect(".portfolio-chart-head").toJSON(),
            main: rect(".portfolio-section-head-main").toJSON(),
            copy: rect(".portfolio-section-head-copy").toJSON(),
            title: title.getBoundingClientRect().toJSON(),
            titleLineHeight: Number.parseFloat(getComputedStyle(title).lineHeight),
            toolbar: rect(".portfolio-sales-by-user-toolbar").toJSON()
          };
        });
        expect(geometry.title.height).toBeLessThanOrEqual(geometry.titleLineHeight * 3);
        if (width <= 600) {
          expect(geometry.copy.width).toBeGreaterThan(120);
          expect(geometry.main.bottom).toBeLessThanOrEqual(geometry.toolbar.top + 1);
        }
      }).toPass({ timeout: 2000 });
      await expectNoPageOverflow(page);
    }
    await card.screenshot({ path: testInfo.outputPath("sales-by-person-header.png"), animations: "disabled" });
  });

  test("@layout-regression add-sale action fits its icon and translated label above navigation", async ({ page }, testInfo) => {
    await seedVisualSmokeState(page, seedOptionsForProject(testInfo));
    await page.emulateMedia({ reducedMotion: "reduce" });
    if (testInfo.project.name === "mobile-smoke") await page.setViewportSize({ width: 360, height: 915 });
    await page.goto("/nologin");
    await waitForVisualAppReady(page);
    await openSmokeTab(page, "sales");

    const action = page.locator(".app-context-action-wrap .v-fab .v-btn");
    await expect(action).toBeVisible();
    await expect(action).toHaveAccessibleName(testInfo.project.name === "mobile-smoke" ? "Ajouter une vente" : "Add sale");
    const bounds = await action.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.width).toBeGreaterThan(bounds!.height);
    await expect(action.locator(".mdi-cart-plus")).toBeVisible();
    const contentBounds = await action.locator(".v-btn__content").boundingBox();
    expect(contentBounds!.x).toBeGreaterThanOrEqual(bounds!.x);
    expect(contentBounds!.x + contentBounds!.width).toBeLessThanOrEqual(bounds!.x + bounds!.width);
    const navigation = await page.locator(".app-shell-bottom-nav").boundingBox();
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(navigation!.y);
    await expectNoPageOverflow(page);
    await action.screenshot({ path: testInfo.outputPath("add-sale-action.png"), animations: "disabled" });
    await action.click();
    await expect(page.locator(".sales-speed-action").first()).toBeVisible();
  });

  test("@startup auth startup resolves into a visible sign-in gate without exposing app actions", async ({ page }) => {
    const failures: string[] = [];
    page.on("pageerror", error => failures.push(error.message));
    page.on("console", message => {
      if (message.type() === "error" && message.text().includes("[bootstrap]")) failures.push(message.text());
    });
    await page.goto("/", { waitUntil: "domcontentloaded" });

    const gate = page.locator(".auth-gate-card");
    await expect(gate.or(page.locator('#startup-splash-actions[data-visible="true"]'))).toBeVisible({ timeout: 20_000 });
    expect(failures).toEqual([]);
    await expect(gate).toBeVisible();
    await expect(page.locator("body")).toHaveClass(/app-ready/);
    await expect(page.locator("#startup-splash")).toHaveCount(0);
    await expect(page.locator("#google-signin-button, .auth-gate-btn").first()).toBeVisible();
    await expect(page.locator(".app-shell-bottom-nav")).toHaveCount(0);
  });

  test("context action dock stays in the shell layer while tabs transition", async ({ page }, testInfo) => {
    test.slow();
    await seedVisualSmokeState(page, seedOptionsForProject(testInfo));
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto("/nologin", { waitUntil: "domcontentloaded" });
    await waitForVisualAppReady(page);
    await openSmokeTab(page, "portfolio");

    const portfolioFabBounds = await page.locator(".app-shell-action-zone > .app-context-action").boundingBox();
    expect(portfolioFabBounds).not.toBeNull();

    const liveTab = page.locator(".app-shell-bottom-nav .v-btn").nth(tabIndexes.live);
    await liveTab.click();
    const dock = page.locator(".app-shell-action-zone > .app-context-action-dock");
    await expect(dock).toBeVisible();
    await expect(dock).toHaveCount(1);

    const positions = await dock.evaluate((element) => new Promise<Array<{ x: number; y: number }>>((resolve) => {
      const samples: Array<{ x: number; y: number }> = [];
      const sample = () => {
        const bounds = element.getBoundingClientRect();
        samples.push({ x: bounds.x, y: bounds.y });
        if (samples.length >= 8) resolve(samples);
        else requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    }));
    const xPositions = positions.map(({ x }) => x);
    const yPositions = positions.map(({ y }) => y);
    expect(Math.max(...xPositions) - Math.min(...xPositions)).toBeLessThanOrEqual(1);
    expect(Math.max(...yPositions) - Math.min(...yPositions)).toBeLessThanOrEqual(1);

    const livePrimaryBounds = await dock.locator(".app-context-action-dock__primary").boundingBox();
    expect(livePrimaryBounds).not.toBeNull();
    expect(Math.abs(
      (livePrimaryBounds!.x + livePrimaryBounds!.width)
      - (portfolioFabBounds!.x + portfolioFabBounds!.width)
    )).toBeLessThanOrEqual(1);
  });

  test("top-level seeded shell tabs do not overflow and write local screenshots", async ({ page }, testInfo) => {
    await seedVisualSmokeState(page, seedOptionsForProject(testInfo));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/nologin");
    await waitForVisualAppReady(page);

    for (const tab of smokeTabs) {
      await openSmokeTab(page, tab);
      if (tab === "wheel" && testInfo.project.name === "mobile-smoke") {
        await expect(page.getByRole("button", { name: "Session", exact: true })).toBeVisible();
        await page.getByRole("button", { name: "Commandes du jeu" }).click();
        await expect(page.getByText("Historique", { exact: true })).toBeVisible();
        await expect(page.locator(".app-context-action-dock__menu").getByText("Configuration", { exact: true })).toBeVisible();
        const inspector = page.locator(".wheel-inspector-panel");
        await page.locator(".app-context-action-dock__menu").getByText("Configuration", { exact: true }).click();
        await expect(inspector).toHaveClass(/wheel-inspector-panel--mobile-open/);
        await expectNoPageOverflow(page);
        await page.locator(".wheel-inspector-mobile-close").click();
        await expect(inspector).not.toHaveClass(/wheel-inspector-panel--mobile-open/);
      }
      await expectNoPageOverflow(page);
      await page.screenshot({
        path: testInfo.outputPath(`${tab}.png`),
        animations: "disabled",
        caret: "hide",
        fullPage: true,
        mask: [page.locator("canvas")]
      });
    }
  });

  test("portfolio performance sheet stays readable across viewport sizes", async ({ page }, testInfo) => {
    await seedVisualSmokeState(page, seedOptionsForProject(testInfo));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/nologin");
    await waitForVisualAppReady(page);
    await openSmokeTab(page, "portfolio");
    await page.locator(".portfolio-section-toggle .v-btn").nth(2).click();

    const performanceSheet = page.locator(".portfolio-performance-card");
    await expect(performanceSheet).toBeVisible();
    await performanceSheet.locator(".portfolio-performance-mode-toggle .v-btn").nth(1).click();
    const customerGrid = performanceSheet.locator(".portfolio-customer-performance");
    const customerRow = customerGrid.locator(".portfolio-performance-grid__row").first();
    await expect(customerRow).toBeVisible();
    const fontSize = await customerRow.evaluate(element => Number.parseFloat(getComputedStyle(element).fontSize));
    expect(fontSize).toBeGreaterThanOrEqual(12);
    const customerSort = customerGrid.locator(".portfolio-performance-grid__sort").first();
    if (testInfo.project.name === "mobile-smoke") {
      await customerSort.click();
      await expect(customerSort).toHaveClass(/is-active/);
    }
    await performanceSheet.scrollIntoViewIfNeeded();
    await expectNoPageOverflow(page);
    await performanceSheet.locator(".portfolio-performance-mode-toggle .v-btn").nth(0).click();
    await expect(performanceSheet.locator(".portfolio-lot-performance .portfolio-performance-grid__row").first()).toBeVisible();
    await expectNoPageOverflow(page);
    await performanceSheet.locator(".portfolio-performance-mode-toggle .v-btn").nth(1).click();
    await performanceSheet.screenshot({
      path: testInfo.outputPath(`portfolio-performance-sheet-${testInfo.project.name}.png`),
      animations: "disabled",
      caret: "hide"
    });
  });
});
