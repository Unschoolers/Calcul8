import { isShopifyLotLink, type ShopifyLotLink } from "../../../domain/shopify-binding-summary.ts";
import { getPortfolioLotPrimaryProfit } from "../../../app-core/computed/portfolio-performance.ts";
import { resolveVuetifySlotString, resolveVuetifySlotValue } from "../../../app-core/shared/vuetify-slot-items.ts";
import { isLotAwaitingReceipt } from "../../../shared/lot-receipt.ts";

export type PortfolioLotFilterDisplayItem = {
  title: string;
  value: number | null;
  subtitle: string;
  lotType: "bulk" | "singles";
  symbolIcon: string;
  completionIcon: string | null;
  groupLabel: string | null;
  shopifyLink?: ShopifyLotLink;
};

export type PortfolioDashboardPresetDisplayItem = {
  title: string;
  value: string;
  subtitle: string;
  icon: string;
};

type PortfolioLotProfitDisplayRow = {
  salesCount?: number;
  realizedProfit?: number;
  forecastProfitAverage?: number | null;
  soldPacks?: number;
  totalPacks?: number;
  totalProfit?: number;
  expectedReceiptDate?: string;
};

export function getPortfolioLotPrimaryProfitDisplay(row: PortfolioLotProfitDisplayRow): ReturnType<typeof getPortfolioLotPrimaryProfit> | null {
  if (isLotAwaitingReceipt(row)) {
    if (Number(row.salesCount ?? 0) <= 0) return null;
    const value = Number(row.realizedProfit ?? 0);
    const normalized = Number.isFinite(value) ? value : 0;
    return { value: normalized, projected: false, tone: normalized >= 0 ? "success" : "error" };
  }
  return getPortfolioLotPrimaryProfit(row);
}

function toDisplayNumber(value: unknown): number | null {
  const normalized = Number(value);
  return Number.isFinite(normalized) ? normalized : null;
}

function toDisplayString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function resolvePortfolioLotFilterDisplayItem(item: unknown): PortfolioLotFilterDisplayItem {
  const lotType = resolveVuetifySlotString(item, ["lotType"]) === "singles" ? "singles" : "bulk";
  const shopifyLink = resolveVuetifySlotValue(item, ["shopifyLink"]);
  return {
    title: resolveVuetifySlotString(item, ["title"]),
    value: toDisplayNumber(resolveVuetifySlotValue(item, ["value"])),
    subtitle: resolveVuetifySlotString(item, ["subtitle"]),
    lotType,
    symbolIcon: resolveVuetifySlotString(item, ["symbolIcon"]) || (lotType === "singles" ? "mdi-cards-outline" : "mdi-cube-outline"),
    completionIcon: resolveVuetifySlotString(item, ["completionIcon"]) === "mdi-check-circle" ? "mdi-check-circle" : null,
    groupLabel: resolveVuetifySlotString(item, ["groupLabel"]) || null,
    ...(isShopifyLotLink(shopifyLink) ? { shopifyLink } : {})
  };
}

export function resolvePortfolioDashboardPresetDisplayItem(item: unknown): PortfolioDashboardPresetDisplayItem {
  return {
    title: resolveVuetifySlotString(item, ["title"]),
    value: toDisplayString(resolveVuetifySlotValue(item, ["value"])),
    subtitle: resolveVuetifySlotString(item, ["subtitle"]),
    icon: resolveVuetifySlotString(item, ["icon"]) || "mdi-view-dashboard-outline"
  };
}

export function getPortfolioLotStatusTone(row: {
  salesCount?: number;
  totalProfit?: number;
  forecastProfitAverage?: number | null;
  expectedReceiptDate?: string;
}): "positive" | "negative" | "neutral" {
  if (isLotAwaitingReceipt(row)) {
    const profit = getPortfolioLotPrimaryProfitDisplay(row);
    return profit ? (profit.tone === "success" ? "positive" : "negative") : "neutral";
  }
  const totalProfit = Number(row?.totalProfit ?? 0);
  const forecastProfitAverage = row?.forecastProfitAverage;
  if (totalProfit < 0) return "negative";
  if (totalProfit > 0) return "positive";
  if (typeof forecastProfitAverage === "number" && forecastProfitAverage !== 0) {
    return forecastProfitAverage > 0 ? "positive" : "negative";
  }
  return row?.salesCount ? "positive" : "neutral";
}
