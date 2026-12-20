import { expect, test } from "@playwright/test";
import { seedVisualSmokeState } from "./helpers/visualSmokeState.ts";
import { waitForVisualAppReady } from "./helpers/visualAssertions.ts";

for (const theme of ["unionArenaLight", "unionArenaDark"] as const) {
  test(`@visual-smoke mobile bulk Live fits above the action dock in ${theme}`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile-smoke");
    await seedVisualSmokeState(page, { language: theme === "unionArenaDark" ? "fr" : "en", theme, lotType: "bulk" });
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto("/nologin");
    await waitForVisualAppReady(page);
    await page.locator(".app-shell-bottom-nav .v-btn").nth(1).click();
    const cards = page.locator(".live-pricing-card:visible");
    await expect(cards).toHaveCount(3);
    const dock = page.locator(".app-context-action-dock:visible");
    await expect(dock).toBeVisible();
    for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 412, height: 915 }]) {
      await page.setViewportSize(viewport);
      await expect.poll(async () => {
        const bottom = (await cards.last().boundingBox())!;
        const actions = (await dock.boundingBox())!;
        return bottom.y + bottom.height - actions.y;
      }).toBeLessThanOrEqual(1);
      await expect.poll(() => cards.locator(".live-pricing-card__price").evaluateAll(prices =>
        prices.filter(price => price.scrollWidth > price.clientWidth + 1).map(price => price.textContent)
      )).toEqual([]);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(1);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    }
    await page.screenshot({ path: testInfo.outputPath("live-mobile.png"), animations: "disabled" });
    await cards.first().locator(".live-pricing-card__compare-trigger").click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(page.locator(".app-shell-bottom-nav .v-btn--active > .v-btn__overlay")).toHaveCSS("opacity", "0");
  });
}
