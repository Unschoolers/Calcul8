import type { ScriptableScaleContext } from "chart.js";

const dark = {
  surface: "#29252E",
  text: "#FFF2E3",
  muted: "#CDBECE",
  grid: "#433B48",
  zero: "#807282",
  profit: "#72DFBA",
  loss: "#F47B9D",
  gold: "#FFD166",
  orange: "#FF914D",
  categories: ["#FF914D", "#FFD166", "#F47B9D", "#A99BFA", "#72DFBA", "#78CDEC", "#F2A6DC", "#C7DB87"]
};

const light = {
  surface: "#FFF8F0",
  text: "#342634",
  muted: "#66535E",
  grid: "#E7D7D3",
  zero: "#A88B9C",
  profit: "#167453",
  loss: "#B42655",
  gold: "#915B10",
  orange: "#B74A26",
  categories: ["#B74A26", "#915B10", "#B42655", "#6953AA", "#167453", "#1D6F88", "#9F4F89", "#606F29"]
};

export function buildPortfolioChartStyle(lightMode = false, compactMode = false) {
  const colors = lightMode ? light : dark;
  return {
    colors,
    ticks: {
      color: colors.muted,
      padding: 6,
      font: { size: compactMode ? 10 : 11 }
    },
    axisBorder: { display: false },
    grid: {
      drawTicks: false,
      color: (context: ScriptableScaleContext) => context.tick?.value === 0 ? colors.zero : colors.grid
    },
    tooltip: {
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
