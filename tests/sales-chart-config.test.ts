import assert from "node:assert/strict";
import { test } from "vitest";
import type { Lot, LotPerformanceSummary, Sale } from "../src/types/app.ts";
import {
  buildPortfolioBreakdownChartConfig,
  buildPortfolioMarginChartConfig,
  buildPortfolioSalesByUserChartConfig,
  buildPortfolioHistoryChartConfig,
  buildSalesPieChartConfig,
  buildSalesProfitTrendChartConfig,
  buildSalesTrendChartConfig
} from "../src/app-core/methods/sales-chart-config.ts";

function formatCurrency(value: number, decimals = 2): string {
  return Number(value).toFixed(decimals);
}

function formatDate(value: string): string {
  return `D:${value}`;
}

function makeSale(overrides: Partial<Sale> = {}): Sale {
  return {
    id: 1,
    type: "pack",
    quantity: 1,
    packsCount: 1,
    price: 10,
    buyerShipping: 0,
    date: "2026-02-21",
    ...overrides
  };
}

function makeLot(overrides: Partial<Lot> = {}): Lot {
  return {
    id: 1700000000000,
    name: "Lot 1",
    boxPriceCost: 0,
    boxesPurchased: 0,
    packsPerBox: 16,
    spotsPerBox: 16,
    costInputMode: "perBox",
    currency: "CAD",
    sellingCurrency: "CAD",
    exchangeRate: 1.4,
    purchaseDate: "2026-02-01",
    purchaseShippingCost: 0,
    purchaseTaxPercent: 0,
    sellingTaxPercent: 15,
    sellingShippingPerOrder: 3,
    feeProfilePreset: "none",
    platformFeePercent: 0,
    additionalFeePercent: 0,
    additionalFeeAppliesTo: "sale_only",
    fixedFeePerOrder: 0,
    includeTax: true,
    spotPrice: 0,
    boxPriceSell: 0,
    packPrice: 0,
    targetProfitPercent: 15,
    ...overrides
  };
}

function makePerformance(
  overrides: Partial<LotPerformanceSummary & { lotId: number; lotName: string; realizedCost?: number; realizedProfit?: number; realizedMarginPercent?: number | null }> = {}
) {
  return {
    lotId: 1700000000000,
    lotName: "Lot 1",
    salesCount: 1,
    totalRevenue: 120,
    totalCost: 80,
    totalProfit: 40,
    marginPercent: 50,
    realizedCost: 80,
    realizedProfit: 40,
    realizedMarginPercent: 33.3333,
    soldPacks: 2,
    totalPacks: 10,
    lastSaleDate: "2026-02-21",
    ...overrides
  };
}

test("buildSalesTrendChartConfig returns null when there are no sales", () => {
  const config = buildSalesTrendChartConfig({
    sales: [],
    totalCaseCost: 100,
    sellingTaxPercent: 15,
    formatCurrency,
    formatDate,
    formatCompactDate: (value) => `C:${value}`
  });

  assert.equal(config, null);
});

test("buildSalesTrendChartConfig uses the first sale date for the initial label", () => {
  const config = buildSalesTrendChartConfig({
    sales: [makeSale({ date: "2026-02-20" })],
    totalCaseCost: 100,
    sellingTaxPercent: 15,
    formatCurrency,
    formatDate,
    formatCompactDate: (value) => `C:${value}`
  });

  assert.equal(config?.type, "line");
  assert.deepEqual(config?.data.labels, ["", "C:2026-02-20"]);
  assert.equal(config?.data.datasets[0]?.borderColor, "#72DFBA");
  assert.deepEqual(config?.data.datasets[0]?.pointRadius, [0, 3]);
  assert.deepEqual(config?.data.datasets[0]?.pointHoverRadius, [0, 5]);
  const tooltipTitle = (config?.options?.plugins?.tooltip?.callbacks?.title as ((items: Array<{ dataIndex?: number }>) => string) | undefined)?.([{ dataIndex: 1 }]);
  assert.equal(tooltipTitle, "D:2026-02-20");
});

test("buildSalesProfitTrendChartConfig plots cumulative realized sale profit", () => {
  const config = buildSalesProfitTrendChartConfig({
    sales: [
      makeSale({ id: 1, date: "2026-02-20" }),
      makeSale({ id: 2, date: "2026-02-22" })
    ],
    calculateSaleProfit: (sale) => sale.id === 1 ? -5 : 12,
    formatCurrency,
    formatDate,
    formatCompactDate: (value) => `C:${value}`
  });

  assert.equal(config?.type, "line");
  assert.deepEqual(config?.data.labels, ["", "C:2026-02-20", "C:2026-02-22"]);
  assert.deepEqual(config?.data.datasets[0]?.data, [0, -5, 7]);
  assert.equal(config?.data.datasets[0]?.borderColor, "#72DFBA");
  const tooltipTitle = (config?.options?.plugins?.tooltip?.callbacks?.title as ((items: Array<{ dataIndex?: number }>) => string) | undefined)?.([{ dataIndex: 2 }]);
  const tooltipLabel = (config?.options?.plugins?.tooltip?.callbacks?.label as ((context: { parsed?: { y?: number } }) => string) | undefined)?.({ parsed: { y: 7 } });
  assert.equal(tooltipTitle, "D:2026-02-22");
  assert.equal(tooltipLabel, "Realized profit: $7.00");
});

test("buildSalesPieChartConfig uses card inventory labels for singles lots", () => {
  const config = buildSalesPieChartConfig({
    soldPacks: 3,
    totalPacks: 10,
    currentLotType: "singles",
    soldNet: 77,
    unsoldNet: 21,
    formatCurrency,
    compactMode: true
  });

  assert.equal(config.type, "pie");
  assert.deepEqual(config.data.labels, ["Sold items: 3", "Remaining items: 7"]);
  assert.deepEqual(config.data.datasets[0]?.data, [3, 7]);
  assert.deepEqual(config.data.datasets[0]?.backgroundColor, ["#FF914D", "#FFD166"]);
  assert.equal(config.options?.maintainAspectRatio, true);
  assert.equal(config.options?.aspectRatio, 2);
  assert.equal(config.options?.plugins?.legend?.position, "bottom");
});

test("buildPortfolioBreakdownChartConfig uses compact bottom legend and Sunset colors", () => {
  const config = buildPortfolioBreakdownChartConfig({
    rows: [makePerformance()],
    compactLegend: true,
    formatCurrency
  });

  assert.equal(config?.type, "pie");
  assert.equal(config?.options?.plugins?.legend?.display, true);
  assert.equal(config?.options?.plugins?.legend?.position, "bottom");
  assert.equal(config?.options?.maintainAspectRatio, true);
  assert.equal(config?.options?.aspectRatio, 2);
  assert.equal(config?.data.labels?.[0], "Lot 1");
  const backgroundColor = config?.data.datasets[0]?.backgroundColor as readonly string[] | undefined;
  assert.equal(backgroundColor?.[0], "#FF914D");
  assert.equal(config?.data.datasets[0]?.borderColor, "#29252E");
});

test("buildPortfolioMarginChartConfig creates a sorted horizontal bar chart and keeps unsold lots at 0%", () => {
  const config = buildPortfolioMarginChartConfig({
    rows: [
      makePerformance({ lotId: 1, lotName: "Lot 1", realizedMarginPercent: 12.5, realizedProfit: 25 }),
      makePerformance({ lotId: 2, lotName: "Lot 2", realizedMarginPercent: -4.5, realizedProfit: -9 }),
      makePerformance({ lotId: 3, lotName: "Lot 3", realizedMarginPercent: 33.3, realizedProfit: 50 }),
      makePerformance({ lotId: 4, lotName: "Lot 4", salesCount: 0, soldPacks: 0, totalPacks: 10, realizedMarginPercent: null, realizedProfit: 0 })
    ],
    compactMode: true,
    formatCurrency
  });

  assert.equal(config?.type, "bar");
  assert.equal(config?.options?.indexAxis, "y");
  assert.deepEqual(config?.data.labels, ["Lot 3", "Lot 1", "Lot 4", "Lot 2"]);
  const values = config?.data.datasets[0]?.data as number[];
  assert.deepEqual(values.slice(0, 3), [33.3, 12.5, 0]);
  assert.ok(values[3]! < 0 && values[3]! > -4.5, "losses use the compressed visual scale");
  assert.equal(config?.data.datasets[0]?.label, "Sold profit margin %");
  assert.equal(config?.options?.scales?.y?.ticks?.autoSkip, false);
});

test("margin chart keeps modest gains visible beside an extreme loss without changing the tooltip value", () => {
  const config = buildPortfolioMarginChartConfig({
    rows: [
      makePerformance({ lotId: 1, lotName: "Small gain", realizedMarginPercent: 9.9 }),
      makePerformance({ lotId: 2, lotName: "Severe loss", realizedMarginPercent: -25_000 }),
      makePerformance({ lotId: 3, lotName: "Moderate loss", realizedMarginPercent: -100 })
    ],
    compactMode: true,
    formatCurrency
  });
  assert.deepEqual(config?.data.labels, ["Small gain", "Moderate loss", "Severe loss"]);
  const plotted = config?.data.datasets[0]?.data as number[];
  assert.equal(plotted[0], 9.9);
  assert.ok(plotted[2]! < plotted[1]! && plotted[1]! < 0, "larger losses still extend farther left");
  const x = config?.options?.scales?.x;
  const minimum = Number(x?.min);
  const maximum = Number(x?.max);
  assert.ok(-minimum / (maximum - minimum) <= 0.25, "losses occupy at most a quarter of the plot");
  assert.ok(plotted[0]! / (maximum - minimum) >= 0.6, "a 9.9% gain stays prominent beside extreme losses");
  assert.ok(plotted[2]! >= minimum, "the most negative bar is not clipped");
  const label = config?.options?.plugins?.tooltip?.callbacks?.label as ((context: { dataIndex?: number }) => string) | undefined;
  assert.equal(label?.({ dataIndex: 0 }), "Small gain: Sold margin 9.9%");
  assert.equal(label?.({ dataIndex: 1 }), "Moderate loss: Sold margin -100.0%");
  assert.equal(label?.({ dataIndex: 2 }), "Severe loss: Sold margin -25000.0%");
});

function marginAxisFor(values: number[], compactMode = true) {
  const config = buildPortfolioMarginChartConfig({
    rows: values.map((realizedMarginPercent, index) => makePerformance({ lotId: index, realizedMarginPercent })),
    compactMode,
    formatCurrency
  })!;
  const x = config.options!.scales!.x!;
  const axis = { ticks: [] as Array<{ value: number }> };
  (x.afterBuildTicks as ((scale: typeof axis) => void) | undefined)?.(axis);
  const label = x.ticks!.callback as (value: number) => string;
  return { config, min: Number(x.min), max: Number(x.max), ticks: axis.ticks, labels: axis.ticks.map((tick) => label(tick.value)) };
}

test("margin chart uses rounded actual percentage ticks and reserves most of the screenshot's plot for gains", () => {
  for (const compactMode of [true, false]) {
    const axis = marginAxisFor([14.8, 11.2, 9.9, 3.7, 0.1, 0, -15_000, -20_205], compactMode);
    assert.deepEqual(axis.labels, ["-30000%", "0%", "5%", "10%", "15%"]);
    assert.equal(axis.max, 15);
    assert.ok(-axis.min / (axis.max - axis.min) <= 0.25);
    assert.deepEqual(axis.config.data.datasets[0]!.data.slice(0, 6), [14.8, 11.2, 9.9, 3.7, 0.1, 0]);
    assert.ok(axis.ticks.every((tick, i) => i === 0 || tick.value > axis.ticks[i - 1]!.value));
  }
});

test("margin chart keeps one-sided and fractional axes finite without duplicate rounded labels", () => {
  for (const values of [[14.8, 9.9], [-20_205, -100], [0, 0], [0.1, -0.3], [-0.1], [Number.NaN, Number.POSITIVE_INFINITY]]) {
    const axis = marginAxisFor(values);
    assert.ok(Number.isFinite(axis.min) && Number.isFinite(axis.max) && axis.min < axis.max);
    assert.ok(axis.ticks.length >= 2);
    assert.equal(new Set(axis.labels).size, axis.labels.length);
    assert.ok(axis.labels.every((label) => /^-?\d+%$/.test(label) && label !== "-0%"));
    assert.equal(axis.labels.filter((label) => label === "0%").length, 1);
    if (!values.some((value) => value < 0)) assert.equal(axis.min, 0);
    if (values.some((value) => value < 0) && !values.some((value) => value > 0)) assert.equal(axis.max, 0);
    for (const value of axis.config.data.datasets[0]!.data) {
      assert.ok(Number.isFinite(value) && value >= axis.min && value <= axis.max);
    }
  }
});

test("margin chart does not overflow its axis for a finite extreme loss", () => {
  for (const values of [[10, -Number.MAX_VALUE], [Number.MAX_VALUE, -10]]) {
    const axis = marginAxisFor(values);
    assert.ok(Number.isFinite(axis.min) && Number.isFinite(axis.max));
    assert.ok(axis.config.data.datasets[0]!.data.every(Number.isFinite));
  }
});

test("Portfolio chart builders localize labels and tooltip plurals for French while preserving data", () => {
  const margin = buildPortfolioMarginChartConfig({
    rows: [makePerformance({ lotName: "Lot vendu" }), makePerformance({ lotId: 2, lotName: "Lot sans vente", salesCount: 0, realizedMarginPercent: null, soldPacks: 0 })],
    compactMode: false,
    formatCurrency,
    preferredLanguage: "fr-CA"
  });
  assert.equal(margin?.data.datasets[0]?.label, "Marge sur les ventes (%)");
  assert.deepEqual(margin?.data.datasets[0]?.data, [33.3333, 0]);
  const marginTip = margin?.options?.plugins?.tooltip?.callbacks?.label as ((context: { dataIndex?: number }) => string) | undefined;
  assert.equal(marginTip?.({ dataIndex: 0 }), "Lot vendu: Marge sur les ventes 33.3%");
  assert.equal(marginTip?.({ dataIndex: 1 }), "Lot sans vente: Marge sur les ventes 0.0% (aucune vente pour le moment)");
  const marginEnglish = buildPortfolioMarginChartConfig({
    rows: [makePerformance({ lotName: "Lot without sale", salesCount: 0, realizedMarginPercent: null, soldPacks: 0 })],
    compactMode: false, formatCurrency, preferredLanguage: "en"
  })!;
  assert.equal(marginEnglish.data.datasets[0]?.label, "Sold profit margin %");
  const marginEnglishTip = marginEnglish.options?.plugins?.tooltip?.callbacks?.label as ((context: { dataIndex?: number }) => string) | undefined;
  assert.equal(marginEnglishTip?.({ dataIndex: 0 }), "Lot without sale: Sold margin 0.0% (no sales yet)");

  const byUser = (metric: "revenue" | "profit" | "count") => buildPortfolioSalesByUserChartConfig({
    chartData: { weeks: [{ key: "w", label: "Semaine" }], series: [{ key: "self", label: "Vous", values: [1], total: 1, color: "#fff" }] },
    metric,
    compactMode: false,
    formatCurrency,
    preferredLanguage: "fr-CA"
  });
  for (const metric of ["revenue", "profit", "count"] as const) {
    const chart = byUser(metric)!;
    const tooltip = chart.options?.plugins?.tooltip?.callbacks?.label as ((context: { parsed?: { y?: number }; dataset?: { label?: string } }) => string) | undefined;
    assert.equal(tooltip?.({ parsed: { y: 1 }, dataset: { label: "Vous" } }), metric === "count" ? "Vous: 1 vente" : `Vous: $1.00 CAD`);
    assert.equal(chart.options?.scales?.y?.title?.text, {
      revenue: "Revenu net (CAD)",
      profit: "Profit des ventes réalisées (CAD)",
      count: "Nombre de ventes"
    }[metric]);
  }
  const count = byUser("count")!;
  const countTip = count.options?.plugins?.tooltip?.callbacks?.label as ((context: { parsed?: { y?: number }; dataset?: { label?: string } }) => string) | undefined;
  assert.equal(countTip?.({ parsed: { y: 0 }, dataset: { label: "Vous" } }), "Vous: 0 ventes");
  assert.equal(countTip?.({ parsed: { y: 2 }, dataset: { label: "Vous" } }), "Vous: 2 ventes");
  const englishCount = buildPortfolioSalesByUserChartConfig({
    chartData: { weeks: [{ key: "w", label: "Week" }], series: [{ key: "self", label: "You", values: [2], total: 2, color: "#fff" }] },
    metric: "count", compactMode: false, formatCurrency
  })!;
  assert.equal(englishCount.data.datasets[0]?.label, "You");
  const englishCountTip = englishCount.options?.plugins?.tooltip?.callbacks?.label as ((context: { parsed?: { y?: number }; dataset?: { label?: string } }) => string) | undefined;
  assert.equal(englishCountTip?.({ parsed: { y: 0 }, dataset: { label: "You" } }), "You: 0 sales");
  assert.equal(englishCountTip?.({ parsed: { y: 1 }, dataset: { label: "You" } }), "You: 1 sale");
  assert.equal(englishCountTip?.({ parsed: { y: 2 }, dataset: { label: "You" } }), "You: 2 sales");
  const explicitEnglishRevenue = buildPortfolioSalesByUserChartConfig({
    chartData: { weeks: [{ key: "w", label: "Week" }], series: [{ key: "self", label: "You", values: [1], total: 1, color: "#fff" }] },
    metric: "revenue", compactMode: false, formatCurrency, preferredLanguage: "en"
  })!;
  assert.equal(explicitEnglishRevenue.options?.scales?.y?.title?.text, "Revenue (CAD)");

  const historyParams: Parameters<typeof buildPortfolioHistoryChartConfig>[0] = {
    portfolioChartView: "trend", filteredLots: [makeLot()], allLotPerformance: [makePerformance()],
    salesByLotId: new Map([[1700000000000, [makeSale()]]]), formatCurrency, formatDate, todayDate: "2026-02-22"
  };
  const history = buildPortfolioHistoryChartConfig({ ...historyParams, preferredLanguage: "fr-CA" })!;
  assert.equal(history.data.datasets[0]?.label, "Investissement récupéré à ce jour");
  assert.equal(history.data.datasets[1]?.label, "Objectif de récupération de l’investissement");
  const historyEnglish = buildPortfolioHistoryChartConfig(historyParams)!;
  const historyExplicitEnglish = buildPortfolioHistoryChartConfig({ ...historyParams, preferredLanguage: "en" })!;
  assert.equal(historyExplicitEnglish.data.datasets[0]?.label, "Investment recovered so far");
  assert.equal(historyExplicitEnglish.data.datasets[1]?.label, "Investment recovery target");
  assert.deepEqual(history.data.datasets.map((dataset) => dataset.data), historyEnglish.data.datasets.map((dataset) => dataset.data));
  assert.deepEqual(history.data.labels, historyEnglish.data.labels);

  const sellThrough = buildPortfolioHistoryChartConfig({ ...historyParams, portfolioChartView: "sellthrough", preferredLanguage: "fr-CA" })!;
  assert.equal(sellThrough.data.datasets[0]?.label, "Écoulement (%)");
  assert.equal(sellThrough.data.datasets[1]?.label, "Tendance");
  const historyTooltip = sellThrough.options?.plugins?.tooltip?.callbacks?.label as ((context: { parsed?: { y?: number }; dataset?: { label?: string } }) => string) | undefined;
  assert.equal(historyTooltip?.({ parsed: { y: 12.5 }, dataset: { label: "Tendance" } }), "Tendance: 12.5%");
  assert.equal(historyTooltip?.({ parsed: { y: 12.5 }, dataset: { label: "Écoulement (%)" } }), "Écoulement: 12.5%");
  const sellThroughEnglish = buildPortfolioHistoryChartConfig({ ...historyParams, portfolioChartView: "sellthrough" })!;
  assert.equal(sellThroughEnglish.data.datasets[0]?.label, "Sell-through %");
  assert.equal(sellThroughEnglish.data.datasets[1]?.label, "Trend");
});

test("buildPortfolioHistoryChartConfig creates a trend config with target dataset", () => {
  const config = buildPortfolioHistoryChartConfig({
    portfolioChartView: "trend",
    filteredLots: [makeLot()],
    allLotPerformance: [makePerformance()],
    salesByLotId: new Map([[1700000000000, [makeSale({ quantity: 2, packsCount: 2, price: 12, buyerShipping: 1 })]]]),
    formatCurrency,
    formatDate,
    todayDate: "2026-02-22"
  });

  assert.equal(config?.type, "line");
  assert.equal(config?.data.datasets.length, 2);
  assert.equal(config?.data.datasets[0]?.label, "Investment recovered so far");
  assert.equal(config?.data.datasets[1]?.label, "Investment recovery target");
  const segment = config?.data.datasets[0]?.segment as { borderColor?: unknown } | undefined;
  assert.equal(typeof segment?.borderColor, "function");
  assert.ok(Array.isArray(config?.data.datasets[0]?.pointBackgroundColor));
  const tick = config?.options?.scales?.y?.ticks?.callback as ((value: number, index: number, ticks: Array<{ value: number }>) => string) | undefined;
  const oneRange = [0, 0.2, 0.4, 0.6, 0.8, 1].map((value) => ({ value }));
  const twoRange = [0, 0.4, 0.8, 1.2, 1.6, 2].map((value) => ({ value }));
  assert.equal(tick?.(0.4, 2, oneRange), "$0.4");
  assert.equal(tick?.(1.2, 3, twoRange), "$1.2");
  assert.equal(tick?.(-0.0000004, 0, [{ value: -0.0000004 }, { value: 0 }]), "$0");
});

test("an overview with a single trading date still paints a recovery point", () => {
  const lot = makeLot();
  const chart = buildPortfolioHistoryChartConfig({
    portfolioChartView: "trend", overviewMode: true, filteredLots: [lot],
    allLotPerformance: [makePerformance()],
    salesByLotId: new Map([[lot.id, [makeSale({ date: lot.purchaseDate })]]]),
    formatCurrency, formatDate, todayDate: "2026-02-22"
  });
  assert.equal(chart?.data.labels?.length, 1);
  assert.ok(chart?.type === "line");
  assert.ok(Number(chart.data.datasets[0]?.pointRadius) >= 4);
});

test("portfolio overview plots the actual recovery data without the hidden target legend", () => {
  const params: Parameters<typeof buildPortfolioHistoryChartConfig>[0] = {
    portfolioChartView: "trend", filteredLots: [makeLot()], allLotPerformance: [makePerformance()],
    salesByLotId: new Map([[1700000000000, [makeSale({ quantity: 2, packsCount: 2, price: 12 })]]]),
    formatCurrency, formatDate, todayDate: "2026-02-22"
  };
  const analytics = buildPortfolioHistoryChartConfig(params)!;
  const overview = buildPortfolioHistoryChartConfig({ ...params, overviewMode: true })!;
  assert.deepEqual(overview.data.labels, analytics.data.labels);
  assert.deepEqual(overview.data.datasets.map(dataset => dataset.data), analytics.data.datasets.map(dataset => dataset.data));
  assert.equal(overview.options?.plugins?.legend?.display, false);
  assert.equal(analytics.options?.plugins?.legend?.display, true);
  assert.equal(overview.data.datasets[1]?.hidden, true);
});

test("buildPortfolioHistoryChartConfig uses stored net revenue so the final point matches portfolio totals", () => {
  const config = buildPortfolioHistoryChartConfig({
    portfolioChartView: "trend",
    filteredLots: [makeLot()],
    allLotPerformance: [makePerformance({ totalCost: 100, totalProfit: -70 })],
    salesByLotId: new Map([[1700000000000, [makeSale({ date: "2026-02-20", price: 50, packsCount: 1, netRevenue: 30 })]]]),
    formatCurrency,
    formatDate,
    todayDate: "2026-02-22"
  });

  assert.equal(config?.type, "line");
  assert.deepEqual(config?.data.datasets[0]?.data, [-100, -70]);
});

test("portfolio history chart converts native USD sale revenue to CAD", () => {
  const lot = makeLot({ sellingCurrency: "USD", exchangeRate: 1.35 });
  const config = buildPortfolioHistoryChartConfig({
    portfolioChartView: "trend",
    filteredLots: [lot],
    allLotPerformance: [makePerformance({ totalCost: 135, totalProfit: -94.5 })],
    salesByLotId: new Map([[lot.id, [makeSale({ date: "2026-02-20", price: 50, packsCount: 1, netRevenue: 30 })]]]),
    formatCurrency,
    formatDate,
    todayDate: "2026-02-22"
  });
  assert.deepEqual(config?.data.datasets[0]?.data, [-135, -94.5]);
  const tooltip = config?.options?.plugins?.tooltip?.callbacks?.label as ((context: unknown) => string) | undefined;
  assert.ok(tooltip);
  assert.match(tooltip?.({ dataset: { label: "Investment recovered so far" }, parsed: { y: -94.5 } }) ?? "", /CAD$/);
});

test("buildPortfolioHistoryChartConfig uses compact mobile labels and legend settings", () => {
  const config = buildPortfolioHistoryChartConfig({
    portfolioChartView: "trend",
    filteredLots: [makeLot()],
    allLotPerformance: [makePerformance()],
    salesByLotId: new Map([[1700000000000, [makeSale({ quantity: 2, packsCount: 2, price: 12, buyerShipping: 1 })]]]),
    formatCurrency,
    formatDate,
    formatCompactDate: (value) => `M:${value.slice(5)}`,
    compactMode: true,
    todayDate: "2026-02-22"
  });

  assert.equal(config?.type, "line");
  assert.ok((config?.data.labels?.[0] || "").startsWith("M:"));
  assert.equal(config?.options?.plugins?.legend?.position, "bottom");
  assert.equal(config?.options?.scales?.x?.type, "category");
  assert.equal(config?.options?.scales?.x?.offset, false);
  assert.equal(config?.options?.scales?.x?.ticks?.callback, undefined);
  assert.equal(config?.options?.scales?.x?.ticks?.maxTicksLimit, 4);
  assert.equal(config?.data.datasets[0]?.pointHoverRadius, 6);
  assert.equal(config?.data.datasets[0]?.tension, 0);
  assert.equal(config?.data.datasets[0]?.pointHitRadius, 16);
  assert.equal(config?.options?.interaction?.intersect, false);
});

test("buildPortfolioHistoryChartConfig creates a sell-through bar config", () => {
  const config = buildPortfolioHistoryChartConfig({
    portfolioChartView: "sellthrough",
    filteredLots: [makeLot()],
    allLotPerformance: [makePerformance()],
    salesByLotId: new Map([[1700000000000, [makeSale({ quantity: 2, packsCount: 2, price: 12, buyerShipping: 1 })]]]),
    formatCurrency,
    formatDate,
    todayDate: "2026-02-22"
  });

  assert.equal(config?.type, "bar");
  assert.equal(config?.data.datasets[0]?.label, "Sell-through %");
  assert.equal(config?.data.datasets[1]?.label, "Trend");
  assert.equal(config?.data.datasets[1]?.type, "line");
  assert.equal(config?.options?.scales?.y?.max, 100);
});

test("buildPortfolioHistoryChartConfig uses compact tick settings for sell-through mobile charts", () => {
  const config = buildPortfolioHistoryChartConfig({
    portfolioChartView: "sellthrough",
    filteredLots: [makeLot()],
    allLotPerformance: [makePerformance()],
    salesByLotId: new Map([[1700000000000, [makeSale({ quantity: 2, packsCount: 2, price: 12, buyerShipping: 1 })]]]),
    formatCurrency,
    formatDate,
    formatCompactDate: (value) => `M:${value.slice(5)}`,
    compactMode: true,
    todayDate: "2026-02-22"
  });

  assert.equal(config?.type, "bar");
  assert.ok((config?.data.labels?.[0] || "").startsWith("M:"));
  assert.equal(config?.options?.scales?.x?.type, "category");
  assert.equal(config?.options?.scales?.x?.offset, true);
  assert.equal(config?.options?.scales?.x?.ticks?.callback, undefined);
  assert.equal(config?.options?.scales?.x?.ticks?.maxTicksLimit, 4);
  const padding = config?.options?.layout?.padding as { left?: number; right?: number } | undefined;
  assert.equal(padding?.left, 4);
  assert.equal(padding?.right, 4);
  assert.equal(config?.data.datasets[0]?.clip, 8);
  assert.equal(config?.data.datasets[0]?.categoryPercentage, 0.96);
  assert.equal(config?.data.datasets[0]?.barPercentage, 0.92);
});

test("buildPortfolioHistoryChartConfig uses historical inventory for past sell-through bars", () => {
  const lot1 = makeLot({
    id: 1706745600000,
    purchaseDate: "2026-02-01"
  });
  const lot2 = makeLot({
    id: 1740787200000,
    purchaseDate: "2026-03-01",
    name: "Lot 2"
  });
  const config = buildPortfolioHistoryChartConfig({
    portfolioChartView: "sellthrough",
    filteredLots: [lot1, lot2],
    allLotPerformance: [
      makePerformance({
        lotId: 1706745600000,
        lotName: "Lot 1",
        totalPacks: 10
      }),
      makePerformance({
        lotId: 1740787200000,
        lotName: "Lot 2",
        totalPacks: 10,
        totalRevenue: 0,
        totalCost: 80,
        totalProfit: -80,
        marginPercent: null,
        soldPacks: 0,
        salesCount: 0,
        lastSaleDate: null
      })
    ],
    salesByLotId: new Map([
      [1706745600000, [makeSale({ date: "2026-02-10", packsCount: 2 })]],
      [1740787200000, []]
    ]),
    formatCurrency,
    formatDate,
    todayDate: "2026-03-10"
  });

  assert.equal(config?.type, "bar");
  assert.deepEqual(config?.data.labels, ["D:2026-02-10", "D:2026-03-01"]);
  assert.deepEqual(
    (config?.data.datasets[0]?.data || []).map((value) => Number(Number(value).toFixed(2))),
    [20, 10]
  );
});

test("buildPortfolioSalesByUserChartConfig creates a stacked area line chart with teammate series", () => {
  const config = buildPortfolioSalesByUserChartConfig({
    chartData: {
      weeks: [
        { key: "2026-03-02", label: "Mar 2" },
        { key: "2026-03-09", label: "Mar 9" },
        { key: "2026-03-16", label: "Mar 16" }
      ],
      series: [
        { key: "owner-1", label: "Jules", values: [0, 20, 120], total: 140, color: "#F7B500" },
        { key: "member-2", label: "Wyatt", values: [10, 0, 40], total: 50, color: "#72DFBA" }
      ]
    },
    metric: "revenue",
    compactMode: true,
    formatCurrency
  });

  assert.equal(config?.type, "line");
  assert.deepEqual(config?.data.labels, ["Mar 2", "Mar 9", "Mar 16"]);
  assert.equal(config?.data.datasets.length, 2);
  assert.equal(config?.data.datasets[0]?.stack, "portfolio-sales-by-user");
  assert.equal(config?.data.datasets[0]?.fill, "origin");
  assert.equal(config?.data.datasets[1]?.fill, "-1");
  assert.equal(config?.options?.plugins?.legend?.position, "bottom");
  assert.equal(config?.options?.scales?.y?.stacked, true);
  assert.equal(config?.options?.interaction?.mode, "index");
  assert.equal(config?.options?.interaction?.intersect, false);
});

test("portfolio sales by user profit ticks keep near-zero values precise without negative zero", () => {
  const config = buildPortfolioSalesByUserChartConfig({
    chartData: {
      weeks: [{ key: "2026-03-02", label: "Mar 2" }],
      series: [{ key: "owner-1", label: "Jules", values: [-0.4], total: -0.4, color: "#F7B500" }]
    },
    metric: "profit",
    compactMode: true,
    formatCurrency
  });
  const callback = config?.options?.scales?.y?.ticks?.callback;

  assert.equal(typeof callback, "function");
  const tick = callback as ((value: number, index: number, ticks: Array<{ value: number }>) => string) | undefined;
  const oneRange = [0, 0.2, 0.4, 0.6, 0.8, 1].map((value) => ({ value }));
  const twoRange = [0, 0.4, 0.8, 1.2, 1.6, 2].map((value) => ({ value }));
  assert.equal(tick?.(-0.4, 0, oneRange), "$-0.4 CAD");
  assert.equal(tick?.(0, 0, oneRange), "$0 CAD");
  assert.equal(tick?.(0.4, 2, oneRange), "$0.4 CAD");
  assert.equal(tick?.(1.2, 3, twoRange), "$1.2 CAD");
  assert.equal(tick?.(-0.0000004, 0, [{ value: -0.0000004 }, { value: 0 }]), "$0 CAD");
  assert.equal(tick?.(12, 1, [{ value: 0 }, { value: 12 }]), "$12 CAD");
});

test("portfolio margin style distinguishes losses and profits in each theme without changing geometry", () => {
  const rows = [
    makePerformance({ lotId: 1, salesCount: 1, realizedMarginPercent: 12 }),
    makePerformance({ lotId: 2, salesCount: 1, realizedMarginPercent: -500 })
  ];
  const dark = buildPortfolioMarginChartConfig({ rows, compactMode: true, formatCurrency });
  const light = buildPortfolioMarginChartConfig({ rows, compactMode: true, formatCurrency, lightMode: true });

  assert.deepEqual(dark?.data.datasets[0]?.backgroundColor, ["#72DFBA", "#F47B9D"]);
  assert.deepEqual(light?.data.datasets[0]?.backgroundColor, ["#167453", "#B42655"]);
  assert.deepEqual(dark?.data.datasets[0]?.data, light?.data.datasets[0]?.data);
  assert.equal(dark?.options?.plugins?.tooltip?.bodyColor, "#FFF2E3");
  assert.equal(light?.options?.plugins?.tooltip?.bodyColor, "#342634");
});

test("sales charts adapt their readable colors to the theme without changing values", () => {
  const base = { soldPacks: 3, totalPacks: 10, currentLotType: "singles" as const,
    soldNet: 30, unsoldNet: 70, formatCurrency: (value: number) => String(value), compactMode: true };
  const dark = buildSalesPieChartConfig(base);
  const light = buildSalesPieChartConfig({ ...base, lightMode: true });
  assert.deepEqual(dark.data.datasets[0]?.data, light.data.datasets[0]?.data);
  assert.notDeepEqual(dark.data.datasets[0]?.backgroundColor, light.data.datasets[0]?.backgroundColor);
  assert.notEqual(dark.options?.plugins?.legend?.labels?.color, light.options?.plugins?.legend?.labels?.color);
  assert.notEqual(dark.options?.plugins?.tooltip?.backgroundColor, light.options?.plugins?.tooltip?.backgroundColor);
});

test("sales charts localize dataset and tooltip labels without changing values", () => {
  const common = { sales: [makeSale({ date: "2026-02-20" })], formatCurrency, formatDate, formatCompactDate: formatDate };
  const revenue = buildSalesTrendChartConfig({ ...common, totalCaseCost: 100, sellingTaxPercent: 15, preferredLanguage: "fr-CA" });
  const profit = buildSalesProfitTrendChartConfig({ ...common, calculateSaleProfit: () => 7, preferredLanguage: "fr-CA" });
  assert.equal(revenue?.data.datasets[0]?.label, "Revenus des ventes");
  assert.equal(profit?.data.datasets[0]?.label, "Profit réalisé");
  const label = profit?.options?.plugins?.tooltip?.callbacks?.label as ((context: { parsed: { y: number } }) => string);
  assert.equal(label({ parsed: { y: 7 } }), "Profit réalisé: $7.00");
  assert.deepEqual(profit?.data.datasets[0]?.data, [0, 7]);
});

test("sales pie labels localize both inventory and monetary views", () => {
  const common = { soldPacks: 3, totalPacks: 10, soldNet: 30, unsoldNet: 70, formatCurrency, preferredLanguage: "fr-CA" };
  const singles = buildSalesPieChartConfig({ ...common, currentLotType: "singles" });
  assert.deepEqual(singles.data.labels, ["Articles vendus : 3", "Articles restants : 7"]);
  const other = buildSalesPieChartConfig({ ...common, currentLotType: "sealed" as never });
  assert.deepEqual(other.data.labels, ["Vendu (net) : $30.00 | 3 articles", "Invendu (net estimé) : $70.00 | 7 articles"]);
  assert.deepEqual(other.data.datasets[0]?.data, [30, 70]);
});
