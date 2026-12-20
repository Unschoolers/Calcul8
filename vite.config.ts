import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import vuetify from "vite-plugin-vuetify";
import packageJson from "./package.json";

const appVersion = packageJson.version ?? "0.0.0";
const appBuildId = process.env.GITHUB_SHA?.trim() || appVersion;

export default defineConfig({
  base: "./",
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    __APP_BUILD_ID__: JSON.stringify(appBuildId)
  },
  plugins: [
    vue(),
    vuetify({
      autoImport: true
    })
  ],
  build: {
    target: "es2019",
    sourcemap: false,
    minify: "esbuild",
    chunkSizeWarningLimit: 650,
    rollupOptions: {
      onwarn(warning, warn) {
        if (warning.code === "CIRCULAR_CHUNK") throw new Error(warning.message);
        warn(warning);
      },
      input: {
        main: "index.html",
        spectator: "spectator.html"
      },
      output: {
        manualChunks(id) {
          // Keep shared UI dependencies in Rollup's graph. Splitting by screen can
          // make eagerly registered Vue components depend on each other at startup.
          if (id.includes("/src/app-core/computed") || id.includes("/src/app-core/methods") || id.includes("/src/app-core/watch") || id.includes("/src/app-core/lifecycle") || id.includes("/src/app-core/state")) {
            return "app-core";
          }

          if (!id.includes("node_modules")) return;
          if (id.includes("vuetify")) return "vuetify";
          if (id.includes("chart.js")) return "chartjs";
          return "vendor";
        }
      }
    }
  }
});
