// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { APP_HEIGHT_VAR, APP_TOP_VAR, useAppHeight } from "../../client/src/core/hooks/useAppHeight.js";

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

it("按 visualViewport 写入壳高度与顶部偏移，并在 resize 和 scroll 后更新", () => {
  const vv = viewer(600, 40);
  vi.stubGlobal("visualViewport", vv);
  const { unmount } = render(<Probe />);
  expect(document.documentElement.style.getPropertyValue(APP_HEIGHT_VAR)).toBe("600px");
  expect(document.documentElement.style.getPropertyValue(APP_TOP_VAR)).toBe("40px");
  vv.height = 480;
  vv.dispatchEvent(new Event("resize"));
  expect(document.documentElement.style.getPropertyValue(APP_HEIGHT_VAR)).toBe("480px");
  vv.offsetTop = 72;
  vv.dispatchEvent(new Event("scroll"));
  expect(document.documentElement.style.getPropertyValue(APP_TOP_VAR)).toBe("72px");
  expect(document.documentElement.style.getPropertyValue(APP_HEIGHT_VAR)).toBe("480px");
  unmount();
  expect(document.documentElement.style.getPropertyValue(APP_HEIGHT_VAR)).toBe("");
});

it("没有 visualViewport 时不留壳高度并回落到 100dvh，顶部偏移归零，且不抛错", () => {
  vi.stubGlobal("visualViewport", undefined);
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 720 });
  // 先写一个高度，确认丢失 visualViewport 后变量被移除，CSS 的 100dvh 回退才能生效。
  document.documentElement.style.setProperty(APP_HEIGHT_VAR, "600px");
  render(<Probe />);
  expect(document.documentElement.style.getPropertyValue(APP_HEIGHT_VAR)).toBe("");
  expect(document.documentElement.style.getPropertyValue(APP_TOP_VAR)).toBe("0px");
});
