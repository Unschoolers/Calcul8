import { expect, test } from "vitest";
import { vuetify } from "../../src/vuetify.ts";

function luminance(hex: unknown) {
  if (typeof hex !== "string" || !/^#[0-9a-f]{6}$/i.test(hex)) {
    throw new Error(`Expected a six-digit theme color, got ${String(hex)}`);
  }
  const channels = [1, 3, 5].map(offset => {
    const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function contrast(foreground: unknown, background: unknown) {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test.each(["unionArenaLight", "unionArenaDark"])("%s has distinct, legible actions, gains and losses", name => {
  const colors = vuetify.theme.themes.value[name].colors;
  const roles = ["primary", "secondary", "success", "error", "warning", "info"];
  expect(new Set(roles.map(role => colors[role])).size).toBe(roles.length);
  for (const role of roles) {
    for (const surface of ["background", "surface"]) {
      expect(contrast(colors[role], colors[surface]), role + " on " + surface).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(colors["on-" + role], colors[role]), "on-" + role).toBeGreaterThanOrEqual(4.5);
  }
});
