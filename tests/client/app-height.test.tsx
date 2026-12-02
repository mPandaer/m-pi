// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { APP_HEIGHT_VAR, APP_TOP_VAR, useAppHeight } from "../../client/src/hooks/useAppHeight.js";

function Probe(): null {
  useAppHeight();
  return null;
}

function viewer(height: number, offsetTop = 0) {
  return Object.assign(new EventTarget(), { height, offsetTop });
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute("style");
});

it("按 visualViewport 写入壳高度与顶部偏移，并在 resize 后更新", () => {
  const vv = viewer(600, 40);
  vi.stubGlobal("visualViewport", vv);
  const { unmount } = render(<Probe />);
  expect(document.documentElement.style.getPropertyValue(APP_HEIGHT_VAR)).toBe("600px");
  expect(document.documentElement.style.getPropertyValue(APP_TOP_VAR)).toBe("40px");
  vv.height = 480;
  vv.dispatchEvent(new Event("resize"));
  expect(document.documentElement.style.getPropertyValue(APP_HEIGHT_VAR)).toBe("480px");
  unmount();
  expect(document.documentElement.style.getPropertyValue(APP_HEIGHT_VAR)).toBe("");
});

it("没有 visualViewport 时回落到 innerHeight，且不抛错", () => {
  vi.stubGlobal("visualViewport", undefined);
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 720 });
  render(<Probe />);
  expect(document.documentElement.style.getPropertyValue(APP_HEIGHT_VAR)).toBe("720px");
});
