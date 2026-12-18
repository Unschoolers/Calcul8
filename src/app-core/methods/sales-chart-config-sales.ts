import type { ChartConfiguration } from "chart.js";
import { translateAppMessage } from "../i18n/index.ts";
import { buildPortfolioChartStyle } from "./portfolio-chart-style.ts";
import {
  calculateSaleNetRevenue,
  calculateSparklineData
} from "../../domain/calculations.ts";
import type { LotType, Sale } from "../../types/app.ts";
import {
  buildBottomLegendOptions,
  type FormatCurrency,
  type FormatDate
} from "./sales-chart-config.shared.ts";

function sortSalesByDateAsc(sales: Sale[]): Sale[] {
  return [...sales].sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
}

function buildSalesLineChartConfig(params: {
  preferredLanguage?: string;
  lightMode?: boolean;
  values: number[];
  sortedSales: Sale[];
  label: string;
  tooltipLabel: string;
  formatCurrency: FormatCurrency;
  formatDate: FormatDate;
  formatCompactDate: FormatDate;
}): ChartConfiguration<"line", number[], string> {
  const fullLabels = ["", ...params.sortedSales.map((sale) => params.formatDate(sale.date))];
  const compactLabels = ["", ...params.sortedSales.map((sale) => params.formatCompactDate(sale.date))];
  const finalValue = params.values[params.values.length - 1] ?? 0;
  const style = buildPortfolioChartStyle(params.lightMode);
  const lineColor = finalValue >= 0 ? style.colors.profit : style.colors.loss;
  const fillColor = `${lineColor}29`;
  const pointRadius = Array.from(params.values.keys(), index => (index === 0 ? 0 : 3));
  const pointHoverRadius = Array.from(params.values.keys(), index => (index === 0 ? 0 : 5));
  const pointHitRadius = Array.from(params.values.keys(), index => (index === 0 ? 0 : 10));

  return {
    type: "line",
    data: {
      labels: compactLabels,
      datasets: [
        {
          label: params.label,
          data: params.values,
          borderColor: lineColor,
          backgroundColor: fillColor,
          borderWidth: 3,
          pointRadius,
          pointHoverRadius,
          pointHitRadius,
          pointBackgroundColor: lineColor,
          pointBorderColor: style.colors.surface,
          pointBorderWidth: 1.5,
          tension: 0.3,
          fill: true
        }
      ]
    },
    options: {
      animation: false,
      responsive: true,
      maintainAspectRatio: false,
      layout: {
        padding: {
          top: 2,
          bottom: 2,
          left: 2,
          right: 2
        }
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          ...style.tooltip,
          callbacks: {
            title(items: Array<{ dataIndex?: number }>) {
              const index = Number(items?.[0]?.dataIndex ?? 0);
              return fullLabels[index] || fullLabels[1] || translateAppMessage(params.preferredLanguage, "salesChartSaleFallback");
            },
            label: (context) => `${params.tooltipLabel}: $${params.formatCurrency(Number(context.parsed?.y || 0))}`
          }
        }
      },
      scales: {
        x: {
          display: true,
          grid: { display: false },
          ticks: {
            ...style.ticks,
            autoSkip: true,
            maxTicksLimit: 5,
            maxRotation: 0
          }
        },
        y: {
          display: true,
          grid: style.grid,
          ticks: {
            ...style.ticks,
            callback: (value) => `$${params.formatCurrency(Number(value), 0)}`
          }
        }
      }
    }
  };
}

function buildCumulativeProfitData(params: {
  sortedSales: Sale[];
  calculateSaleProfit: (sale: Sale) => number;
}): number[] {
  let cumulativeProfit = 0;
  const values = [0];
  for (const sale of params.sortedSales) {
    cumulativeProfit += Number(params.calculateSaleProfit(sale)) || 0;
    values.push(cumulativeProfit);
  }
  return values;
}

function buildCumulativeRevenueData(params: {
  sortedSales: Sale[];
  sellingTaxPercent: number;
}): number[] {
  let cumulativeRevenue = 0;
  const values = [0];
  for (const sale of params.sortedSales) {
    cumulativeRevenue += calculateSaleNetRevenue(sale, params.sellingTaxPercent);
    values.push(cumulativeRevenue);
  }
  return values;
}

export function buildSalesTrendChartConfig(params: {
  preferredLanguage?: string;
  lightMode?: boolean;
  sales: Sale[];
  totalCaseCost: number;
  sellingTaxPercent: number;
  formatCurrency: FormatCurrency;
  formatDate: FormatDate;
  formatCompactDate: FormatDate;
}): ChartConfiguration<"line", number[], string> | null {
  if (params.sales.length === 0) return null;

  const sortedSales = sortSalesByDateAsc(params.sales);
  const legacyData = calculateSparklineData(params.sales, params.totalCaseCost, params.sellingTaxPercent);
  const revenueData = buildCumulativeRevenueData({
    sortedSales,
    sellingTaxPercent: params.sellingTaxPercent
  });
  const data = legacyData.length === revenueData.length ? revenueData : legacyData;

  return buildSalesLineChartConfig({
    preferredLanguage: params.preferredLanguage,
    lightMode: params.lightMode,
    values: data,
    sortedSales,
    label: translateAppMessage(params.preferredLanguage, "salesChartRevenueLabel"),
    tooltipLabel: translateAppMessage(params.preferredLanguage, "salesChartRevenueLabel"),
    formatCurrency: params.formatCurrency,
    formatDate: params.formatDate,
    formatCompactDate: params.formatCompactDate
  });
}

export function buildSalesProfitTrendChartConfig(params: {
  preferredLanguage?: string;
  lightMode?: boolean;
  sales: Sale[];
  calculateSaleProfit: (sale: Sale) => number;
  formatCurrency: FormatCurrency;
  formatDate: FormatDate;
  formatCompactDate: FormatDate;
}): ChartConfiguration<"line", number[], string> | null {
  if (params.sales.length === 0) return null;

  const sortedSales = sortSalesByDateAsc(params.sales);
  return buildSalesLineChartConfig({
    preferredLanguage: params.preferredLanguage,
    lightMode: params.lightMode,
    values: buildCumulativeProfitData({
      sortedSales,
      calculateSaleProfit: params.calculateSaleProfit
    }),
    sortedSales,
    label: translateAppMessage(params.preferredLanguage, "salesChartProfitLabel"),
    tooltipLabel: translateAppMessage(params.preferredLanguage, "salesChartProfitLabel"),
    formatCurrency: params.formatCurrency,
    formatDate: params.formatDate,
    formatCompactDate: params.formatCompactDate
  });
}

export function buildSalesPieChartConfig(params: {
  preferredLanguage?: string;
  lightMode?: boolean;
  soldPacks: number;
  totalPacks: number;
  currentLotType: LotType;
  soldNet: number;
  unsoldNet: number;
  formatCurrency: FormatCurrency;
  compactMode?: boolean;
}): ChartConfiguration<"pie", number[], string> {
  const unsoldPacks = Math.max(0, params.totalPacks - params.soldPacks);
  const isSinglesLot = params.currentLotType === "singles";
  const labels = isSinglesLot
    ? [
      translateAppMessage(params.preferredLanguage, "salesChartSoldItems", { count: params.soldPacks }),
      translateAppMessage(params.preferredLanguage, "salesChartRemainingItems", { count: unsoldPacks })
    ]
    : [
      translateAppMessage(params.preferredLanguage, "salesChartSoldNet", { amount: params.formatCurrency(params.soldNet), count: params.soldPacks }),
      translateAppMessage(params.preferredLanguage, "salesChartUnsoldNet", { amount: params.formatCurrency(params.unsoldNet), count: unsoldPacks })
    ];
  const data = isSinglesLot
    ? [Math.max(0, params.soldPacks), Math.max(0, unsoldPacks)]
    : [Math.max(0, params.soldNet), Math.max(0, params.unsoldNet)];
  const style = buildPortfolioChartStyle(params.lightMode, params.compactMode);
  const colors = [style.colors.orange, style.colors.gold];

  return {
    type: "pie",
    data: {
      labels,
      datasets: [
        {
          data,
          backgroundColor: colors,
          borderColor: style.colors.surface,
          borderWidth: 1
        }
      ]
    },
    options: {
      animation: false,
      responsive: true,
      maintainAspectRatio: true,
      aspectRatio: 2,
      plugins: {
        legend: {
          ...buildBottomLegendOptions(params.compactMode),
          labels: { ...buildBottomLegendOptions(params.compactMode).labels, color: style.colors.text }
        },
        tooltip: {
          ...style.tooltip,
          callbacks: {
            label(context: { label?: string }) {
              return context.label;
            }
          }
        }
      }
    }
  };
}
