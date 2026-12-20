import { buildPortfolioChartStyle } from "./portfolio-chart-style.ts";
import type {
  ChartConfiguration,
  TooltipItem
} from "chart.js";
import {
  calculatePortfolioSellThroughTimeline,
  calculateSaleNetRevenue,
} from "../../domain/calculations.ts";
import { convertAmountToCad, normalizeUsdToCadRate } from "../../domain/currency.ts";
import { DEFAULT_VALUES } from "../../constants.ts";
import { resolveLotBusinessDate } from "../../shared/lot-dates.ts";
import { calculateSaleConsumption } from "../../domain/box-inventory.ts";
import type {
  Lot,
  Sale
} from "../../types/app.ts";
import { translateAppMessage } from "../i18n/index.ts";
import { getTodayDate, toDateOnly } from "./config-shared.ts";
import {
  buildAdaptiveCurrencyTickCallback,
  buildCategoryTicks,
  buildCurrencyTickCallback,
  type FormatCurrency,
  type FormatDate,
  type PortfolioPerformanceRow
} from "./sales-chart-config.shared.ts";

function buildLinearTrend(values: number[]): number[] {
  if (values.length <= 1) return [...values];
  const n = values.length;
  const xMean = (n - 1) / 2;
  const yMean = values.reduce((sum, value) => sum + value, 0) / n;

  let numerator = 0;
  let denominator = 0;
  for (let index = 0; index < n; index += 1) {
    const xDelta = index - xMean;
    numerator += xDelta * (values[index] - yMean);
    denominator += xDelta * xDelta;
  }

  const slope = denominator > 0 ? numerator / denominator : 0;
  const intercept = yMean - (slope * xMean);
  return Array.from(values.keys(), index => intercept + (slope * index));
}

function buildPortfolioDateAxis(compactMode: boolean | undefined, offset: boolean, style: ReturnType<typeof buildPortfolioChartStyle>) {
  return {
    type: "category" as const,
    offset,
    grid: { display: false },
    border: style.axisBorder,
    ticks: { ...buildCategoryTicks(compactMode), maxTicksLimit: compactMode ? 4 : 8, ...style.ticks }
  };
  }

  function getEarliestSaleDate(sales: Sale[]): string | null {
  let earliest: string | null = null;
  for (const sale of sales) {
    const dateKey = toDateOnly(sale.date);
    if (!dateKey) continue;
    if (!earliest || dateKey < earliest) {
      earliest = dateKey;
    }
  }
  return earliest;
  }

  type PortfolioHistoryParams = {
  portfolioChartView: "trend" | "sellthrough";
  filteredLots: Lot[];
  allLotPerformance: PortfolioPerformanceRow[];
  salesByLotId: Map<number, Sale[]>;
  formatCurrency: FormatCurrency;
  formatDate: FormatDate;
  formatCompactDate?: FormatDate;
  compactMode?: boolean;
  lightMode?: boolean;
  overviewMode?: boolean;
  todayDate?: string;
  preferredLanguage?: string;
  };

  function buildSellThroughConfig(params: PortfolioHistoryParams, style: ReturnType<typeof buildPortfolioChartStyle>, labels: string[], values: number[], trend: { trendValues: number[]; yMax: number }): ChartConfiguration<"bar", number[], string> {
  const { trendValues, yMax } = trend;
  const t = (key: string) => translateAppMessage(params.preferredLanguage || "", key);
  return {
    type: "bar",
    data: {
      labels,
      datasets: [
        {
          type: "bar",
          order: 1,
          label: t("portfolioHistorySellThroughDatasetLabel"),
          data: values,
          backgroundColor: `${style.colors.orange}99`,
          borderColor: style.colors.orange,
          borderWidth: 1.5,
          borderRadius: 4,
          clip: 8,
          categoryPercentage: params.compactMode ? 0.96 : 0.9,
          barPercentage: params.compactMode ? 0.92 : 0.82,
          maxBarThickness: params.compactMode ? 24 : 32
        },
        {
          type: "line",
          order: 0,
          label: t("portfolioHistoryTrendDatasetLabel"),
          data: trendValues,
          borderColor: style.colors.gold,
          backgroundColor: "transparent",
          borderWidth: 2,
          borderDash: [5, 4],
          pointRadius: 0,
          pointHoverRadius: 0,
          tension: 0,
          fill: false
        }
      ]
    },
    options: {
      animation: false,
      responsive: true,
      maintainAspectRatio: false,
      layout: {
        padding: {
          left: params.compactMode ? 4 : 2,
          right: params.compactMode ? 4 : 2
        }
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          ...style.tooltip,
          callbacks: {
            label: (context: TooltipItem<"bar">) => {
              const value = Number(context.parsed?.y || 0);
              if (context.dataset?.label === t("portfolioHistoryTrendDatasetLabel")) {
                return `${t("portfolioHistoryTrendTooltipLabel")}: ${params.formatCurrency(value, 1)}%`;
              }
              return `${t("portfolioHistorySellThroughTooltipLabel")}: ${params.formatCurrency(value, 1)}%`;
            }
          }
        }
      },
      scales: {
        x: {
          ...buildPortfolioDateAxis(params.compactMode, true, style)
        },
        y: {
          border: style.axisBorder,
          grid: style.grid,
          min: 0,
          max: yMax,
          ticks: {
            ...style.ticks,
            callback: buildCurrencyTickCallback(params.formatCurrency, { suffix: "%", decimals: 0 })
          }
        }
      }
    }
  } as unknown as ChartConfiguration<"bar", number[], string>;
}

function calculateTargetProfit(params: PortfolioHistoryParams, performanceByLotId: Map<number, PortfolioPerformanceRow>): number {
  return params.filteredLots.reduce((sum, lot) => {
    const performance = performanceByLotId.get(lot.id);
    if (!performance) return sum;
    const lotTargetPercent = Math.max(0, Number(lot.targetProfitPercent) || 0);
    return sum + ((performance.totalCost || 0) * (lotTargetPercent / 100));
  }, 0);
}

function buildProfitHistoryConfig(params: PortfolioHistoryParams, style: ReturnType<typeof buildPortfolioChartStyle>, labels: string[], values: number[], performanceByLotId: Map<number, PortfolioPerformanceRow>): ChartConfiguration<"line", number[], string> {
  const t = (key: string) => translateAppMessage(params.preferredLanguage || "", key);
  const targetProfit = calculateTargetProfit(params, performanceByLotId);
  const targetValues = labels.map(() => targetProfit);

  // Unrecovered investment is tied-up capital, not a realized loss.
  const valueColor = (value: number) => value < 0 ? style.colors.orange : style.colors.profit;
  const pointColors = values.map(valueColor);
  // A single date has no line segment. Keep its only value visible and centered.
  const singleDate = values.length === 1;
  const pointRadius = singleDate ? 5 : params.overviewMode ? 0 : params.compactMode ? 1.5 : 2;
  const pointHoverRadius = params.compactMode ? 6 : 5;
  const pointHitRadius = params.compactMode ? 16 : 12;

  return {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: t("portfolioHistoryActualCumulativeProfitLabel"),
          data: values,
          borderColor: pointColors[pointColors.length - 1] ?? style.colors.profit,
          segment: {
            borderColor: (context) => {
              const start = Number(context.p0?.parsed?.y ?? 0);
              const end = Number(context.p1?.parsed?.y ?? 0);
              return start * end < 0 ? style.colors.zero : valueColor((start + end) / 2);
            }
          },
          backgroundColor: `${style.colors.orange}1F`,
          borderWidth: 3,
          pointRadius,
          pointBackgroundColor: pointColors,
          pointBorderColor: style.colors.surface,
          pointBorderWidth: 1,
          pointHoverRadius,
          pointHitRadius,
          tension: 0,
          fill: { target: "origin", above: `${style.colors.profit}1F`, below: `${style.colors.orange}1F` }
        },
        {
          label: t("portfolioHistoryTargetProfitLabel"),
          data: targetValues,
          borderColor: style.colors.gold,
          backgroundColor: "transparent",
          borderWidth: 2,
          borderDash: [7, 5],
          pointRadius: 0,
          pointHoverRadius: 0,
          tension: 0,
          fill: false,
          hidden: true
        }
      ]
    },
    options: {
      animation: false,
      responsive: true,
      maintainAspectRatio: false,
      interaction: {
        mode: "nearest",
        intersect: false
      },
      plugins: {
        legend: {
          display: !params.overviewMode,
          position: params.compactMode ? "bottom" : "top",
          labels: {
            color: style.colors.text,
            boxWidth: params.compactMode ? 10 : 14,
            font: { family: "Manrope Variable", size: params.compactMode ? 10 : 12 },
            usePointStyle: true
          }
        },
        tooltip: {
          ...style.tooltip,
          callbacks: {
            label: (context: TooltipItem<"line">) => {
              const datasetLabel = String(context.dataset?.label || "Value");
              return `${datasetLabel}: $${params.formatCurrency(Number(context.parsed?.y || 0))} CAD`;
            }
          }
        }
      },
      scales: {
        x: {
          ...buildPortfolioDateAxis(params.compactMode, singleDate, style)
        },
        y: {
          border: style.axisBorder,
          grid: style.grid,
          ticks: {
            ...style.ticks,
            callback: buildAdaptiveCurrencyTickCallback(params.formatCurrency, { prefix: "$" })
          }
        }
      }
    }
  };
}

function collectLotHistorySales(lot: Lot, sales: Sale[], state: { lotById: Map<number, Lot>; netByDate: Map<string, number>; soldByDate: Map<string, number> }): void {
  const { lotById, netByDate, soldByDate } = state;
  for (const sale of sales) {
    const lotFromMap = lotById.get(lot.id);
    if (!lotFromMap) continue;
    const saleDate = toDateOnly(sale.date);
    if (!saleDate) continue;
    const nativeLot = {
      ...lotFromMap,
      exchangeRate: normalizeUsdToCadRate(lotFromMap.exchangeRate, DEFAULT_VALUES.EXCHANGE_RATE)
    };
    const netRevenue = calculateSaleNetRevenue(sale, nativeLot.sellingTaxPercent, nativeLot);
    netByDate.set(
      saleDate,
      (netByDate.get(saleDate) ?? 0)
        + convertAmountToCad(netRevenue, nativeLot.sellingCurrency, nativeLot.exchangeRate, DEFAULT_VALUES.EXCHANGE_RATE)
    );
    const consumption = calculateSaleConsumption(lot, sale);
    const soldUnits = consumption.valid ? consumption.units : 0;
    if (soldUnits > 0) {
      soldByDate.set(saleDate, (soldByDate.get(saleDate) ?? 0) + soldUnits);
    }
  }
}

function collectPortfolioHistory(params: PortfolioHistoryParams, state: {
  lotById: Map<number, Lot>; performanceByLotId: Map<number, PortfolioPerformanceRow>;
  costByDate: Map<string, number>; netByDate: Map<string, number>; soldByDate: Map<string, number>; todayDate: string;
}): void {
  const { lotById, performanceByLotId, costByDate, netByDate, soldByDate, todayDate } = state;
  for (const lot of params.filteredLots) {
    const sales = params.salesByLotId.get(lot.id) ?? [];
    const performance = performanceByLotId.get(lot.id);
    if (!performance) continue;

    const lotCreatedDate =
      resolveLotBusinessDate({
        purchaseDate: lot.purchaseDate,
        createdAt: lot.createdAt,
        lotId: lot.id
      }) ??
      getEarliestSaleDate(sales) ??
      todayDate;
    costByDate.set(lotCreatedDate, (costByDate.get(lotCreatedDate) ?? 0) - performance.totalCost);

    collectLotHistorySales(lot, sales, { lotById, netByDate, soldByDate });
  }

}

export function buildPortfolioHistoryChartConfig(params: PortfolioHistoryParams): ChartConfiguration<"line", number[], string> | ChartConfiguration<"bar", number[], string> | null {
  const style = buildPortfolioChartStyle(params.lightMode, params.compactMode);
  const lotById = new Map(params.filteredLots.map((lot) => [lot.id, lot]));
  const performanceByLotId = new Map(params.allLotPerformance.map((row) => [row.lotId, row]));
  const labels: string[] = [];
  const values: number[] = [];
  const todayDate = params.todayDate ?? getTodayDate();
  const formatLabel = params.compactMode && typeof params.formatCompactDate === "function"
    ? params.formatCompactDate
    : params.formatDate;

  const netByDate = new Map<string, number>();
  const costByDate = new Map<string, number>();
  const soldByDate = new Map<string, number>();

  collectPortfolioHistory(params, { lotById, performanceByLotId, costByDate, netByDate, soldByDate, todayDate });

  const sortedDates = [...new Set([...costByDate.keys(), ...netByDate.keys(), ...soldByDate.keys()])].sort(
    (a, b) => new Date(a).getTime() - new Date(b).getTime()
  );
  if (sortedDates.length === 0) return null;

  if (params.portfolioChartView === "sellthrough") {
    const sellThroughTimeline = calculatePortfolioSellThroughTimeline({
      lots: params.filteredLots,
      allLotPerformance: params.allLotPerformance,
      salesByLotId: params.salesByLotId,
      todayDate
    });
    if (sellThroughTimeline.length === 0) return null;

    for (const point of sellThroughTimeline) {
      labels.push(formatLabel(point.label));
      values.push(point.percentage);
    }

    const trendValues = buildLinearTrend(values);
    const maxValue = [...values, ...trendValues].reduce((max, value) => Math.max(max, value), 0);
    const yMax = Math.max(100, Math.ceil(maxValue / 10) * 10);

    return buildSellThroughConfig(params, style, labels, values, { trendValues, yMax });
  }

  let cumulativeProfit = 0;
  for (const date of sortedDates) {
    cumulativeProfit += (costByDate.get(date) ?? 0) + (netByDate.get(date) ?? 0);
    labels.push(formatLabel(date));
    values.push(cumulativeProfit);
  }

  return buildProfitHistoryConfig(params, style, labels, values, performanceByLotId);

}
