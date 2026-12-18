import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import { SHOPIFY_ICON_PATH } from "./icons/shopify.ts";

export const vuetify = createVuetify({
  components,
  directives,
  icons: { aliases: { shopify: [SHOPIFY_ICON_PATH] } },
  theme: {
    defaultTheme: "unionArenaDark",
    themes: {
      unionArenaDark: {
        dark: true,
        colors: {
          primary: "#FF914D",
          secondary: "#FFD166",
          success: "#72DFBA",
          error: "#F47B9D",
          warning: "#FFBB72",
          info: "#89D2F0",
          "on-primary": "#29252E",
          "on-secondary": "#29252E",
          "on-success": "#142A25",
          "on-error": "#2D1120",
          "on-warning": "#29252E",
          "on-info": "#152632",
          background: "#19171D",
          surface: "#29252E",
          "surface-bright": "#392F3A",
          "surface-variant": "#463944",
          "on-surface": "#FFF4ED",
          "on-background": "#FFF4ED",
          chrome: "#242029"
        }
      },
      unionArenaLight: {
        dark: false,
        colors: {
          primary: "#B04520",
          secondary: "#835609",
          success: "#167453",
          error: "#B42655",
          warning: "#98520C",
          info: "#206482",
          "on-primary": "#FFFFFF",
          "on-secondary": "#FFFFFF",
          "on-success": "#FFFFFF",
          "on-error": "#FFFFFF",
          "on-warning": "#FFFFFF",
          "on-info": "#FFFFFF",
          background: "#F8F3EE",
          surface: "#FFFCF8",
          "surface-bright": "#FFFFFF",
          "surface-variant": "#EFDFD6",
          "on-surface": "#29252E",
          "on-background": "#29252E",
          chrome: "#FFFCF8"
        }
      }
    }
  }
});
