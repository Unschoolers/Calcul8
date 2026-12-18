import type { ScriptableScaleContext } from "chart.js";
import { chartPalette } from "../shared/chart-palette.ts";

export function buildPortfolioChartStyle(lightMode = false, compactMode = false) {
  const colors = chartPalette(lightMode);
  return {
    colors,
    ticks: {
      color: colors.muted,
      padding: 6,
      font: { family: "Manrope Variable", size: compactMode ? 10 : 11 }
    },
    axisBorder: { display: false },
    grid: {
      drawTicks: false,
      color: (context: ScriptableScaleContext) => context.tick?.value === 0 ? colors.zero : colors.grid
    },
    tooltip: {
      titleFont: { family: "Manrope Variable" },
      bodyFont: { family: "Manrope Variable" },
      backgroundColor: colors.surface,
      titleColor: colors.text,
      bodyColor: colors.text,
      borderColor: colors.zero,
      borderWidth: 1,
      cornerRadius: 8,
      padding: 10,
      bodySpacing: 5
    }
  };
}
