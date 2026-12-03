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

it("可视视口只比布局视口少一截工具栏时，不算软键盘：壳贴页面顶部，高度铺满页面", () => {
  const vv = viewer(700, 40);
  vi.stubGlobal("visualViewport", vv);
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 768 });
  render(<Probe />);
  // 浏览器自己报的 40px 顶部偏移在这里不可信：跟着移就会在顶上露出页面底色。
  expect(document.documentElement.style.getPropertyValue(APP_TOP_VAR)).toBe("0px");
  // 底边仍按可视视口补回：700 + 40 = 740，不足布局视口 768 时用布局视口。
  expect(document.documentElement.style.getPropertyValue(APP_HEIGHT_VAR)).toBe("740px");
});

it("可视视口的偏移大于布局视口能容纳的范围时，高度不超过布局视口", () => {
  const vv = viewer(760, 200);
  vi.stubGlobal("visualViewport", vv);
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 768 });
  render(<Probe />);
  expect(document.documentElement.style.getPropertyValue(APP_TOP_VAR)).toBe("0px");
  expect(document.documentElement.style.getPropertyValue(APP_HEIGHT_VAR)).toBe("768px");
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
