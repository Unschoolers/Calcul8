// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { revealMountedApp } from "../src/startup-splash.ts";

afterEach(() => {
  vi.useRealTimers();
  document.body.className = "";
  document.body.innerHTML = "";
});

test("reveals the mounted app immediately and removes the splash after its exit", () => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="startup-splash"></div><div id="app" v-cloak></div>';
  revealMountedApp();
  expect(document.getElementById("app")?.hasAttribute("v-cloak")).toBe(false);
  expect(document.body.classList.contains("app-ready")).toBe(true);
  expect(document.getElementById("startup-splash")).not.toBeNull();
  vi.advanceTimersByTime(200);
  expect(document.getElementById("startup-splash")).toBeNull();
});
