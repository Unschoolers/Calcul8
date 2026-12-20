// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";

const rendererState = vi.hoisted(() => ({ instances: [] as Array<{ render: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }> }));
vi.mock("three", async (importOriginal) => {
  const actual = await importOriginal<typeof import("three")>();
  class TestRenderer {
    domElement = document.createElement("canvas");
    render = vi.fn();
    dispose = vi.fn();
    setPixelRatio = vi.fn();
    setSize = vi.fn();
    constructor() { rendererState.instances.push(this); }
  }
  return { ...actual, WebGLRenderer: TestRenderer };
});

import { createGameStageOverlayScene } from "../src/components/windows/game/overlay/gameStageOverlayScene.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rendererState.instances.length = 0;
});

test("scene animates, cancels pending frames, and disposes its renderer", () => {
  const gradient = { addColorStop: vi.fn() };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    createLinearGradient: () => gradient,
    createRadialGradient: () => gradient,
    fillRect: vi.fn()
  } as unknown as CanvasRenderingContext2D);
  let frame: FrameRequestCallback | undefined;
  const request = vi.fn((callback: FrameRequestCallback) => { frame = callback; return 7; });
  const cancel = vi.fn();
  vi.stubGlobal("requestAnimationFrame", request);
  vi.stubGlobal("cancelAnimationFrame", cancel);
  const mount = document.createElement("div");
  const scene = createGameStageOverlayScene(mount);
  const renderer = rendererState.instances[0];
  expect(mount.children).toHaveLength(1);
  expect(renderer.render).toHaveBeenCalledTimes(1);

  const { stageEnter, dispose } = scene;
  stageEnter({});
  expect(request).toHaveBeenCalledOnce();
  frame?.(performance.now() + 1000);
  expect(renderer.render.mock.calls.length).toBeGreaterThan(1);
  dispose();
  expect(cancel).toHaveBeenCalledWith(7);
  expect(renderer.dispose).toHaveBeenCalledOnce();
  expect(mount.children).toHaveLength(0);
});
