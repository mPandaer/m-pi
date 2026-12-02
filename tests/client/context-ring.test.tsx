// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { ContextRing, formatTokens } from "../../client/src/components/composer/ContextRing.js";

it("数值按 K 格式化并保留一位小数", () => {
  expect(formatTokens(82400)).toBe("82.4K");
  expect(formatTokens(200000)).toBe("200K");
  expect(formatTokens(999)).toBe("999");
});

it("没有 contextUsage 或上限非法时不渲染", () => {
  const { container, rerender } = render(<ContextRing usage={null} />);
  expect(container).toBeEmptyDOMElement();
  rerender(<ContextRing usage={{ tokens: 10, contextWindow: 0, percent: 50 }} />);
  expect(container).toBeEmptyDOMElement();
});

it("tokens 为 null 时显示等待态而不是 0%", () => {
  render(<ContextRing usage={{ tokens: null, contextWindow: 200000, percent: null }} />);
  expect(screen.getByRole("button", { name: /上下文用量待更新/ })).toBeInTheDocument();
  expect(screen.queryByText(/0%/)).toBeNull();
});

it("可访问名称包含已用、上限与百分比", () => {
  render(<ContextRing usage={{ tokens: 82400, contextWindow: 200000, percent: 41.2 }} />);
  const ring = screen.getByRole("button", { name: /上下文/ });
  expect(ring).toHaveAccessibleName(/82\.4K/);
  expect(ring).toHaveAccessibleName(/200K/);
  expect(ring).toHaveAccessibleName(/41%/);
});

it("75%/90% 阈值改变色调", () => {
  const { rerender } = render(<ContextRing usage={{ tokens: 20, contextWindow: 100, percent: 20 }} />);
  expect(screen.getByTestId("context-ring")).toHaveAttribute("data-tone", "normal");
  rerender(<ContextRing usage={{ tokens: 80, contextWindow: 100, percent: 80 }} />);
  expect(screen.getByTestId("context-ring")).toHaveAttribute("data-tone", "warning");
  rerender(<ContextRing usage={{ tokens: 92, contextWindow: 100, percent: 92 }} />);
  expect(screen.getByTestId("context-ring")).toHaveAttribute("data-tone", "danger");
});

it("触摸点击展开数字，再次点击在焦点保留时也能关闭", async () => {
  const user = userEvent.setup();
  render(<ContextRing usage={{ tokens: 50000, contextWindow: 200000, percent: 25 }} />);
  const ring = screen.getByRole("button", { name: /上下文/ });

  await user.pointer({ keys: "[TouchA]", target: ring });
  expect(ring).toHaveFocus();
  expect(ring).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("剩余 150K")).toBeVisible();

  await user.pointer({ keys: "[TouchA]", target: ring });
  expect(ring).toHaveFocus();
  expect(ring).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("剩余 150K")).not.toBeInTheDocument();
});

it("鼠标悬停和键盘聚焦时，展开状态与 tooltip 可见性一致", async () => {
  const user = userEvent.setup();
  render(<ContextRing usage={{ tokens: 50000, contextWindow: 200000, percent: 25 }} />);
  const ring = screen.getByRole("button", { name: /上下文/ });

  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  await user.hover(ring);
  expect(ring).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByRole("tooltip")).toBeVisible();
  await user.unhover(ring);
  expect(ring).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

  await user.tab();
  expect(ring).toHaveFocus();
  expect(ring).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByRole("tooltip")).toBeVisible();
  await user.tab();
  expect(ring).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
});

it("鼠标点击两次收起，悬停与焦点不再接管", async () => {
  const user = userEvent.setup();
  render(<ContextRing usage={{ tokens: 50000, contextWindow: 200000, percent: 25 }} />);
  const ring = screen.getByRole("button", { name: /上下文/ });
  await user.hover(ring);
  await user.click(ring);
  expect(ring).toHaveAttribute("aria-expanded", "true");
  await user.click(ring);
  expect(ring).toHaveFocus();
  expect(ring).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  await user.unhover(ring);
  expect(ring).toHaveFocus();
  expect(ring).toHaveAttribute("aria-expanded", "false");

  await user.hover(ring);
  expect(ring).toHaveAttribute("aria-expanded", "true");
  await user.unhover(ring);
  expect(ring).toHaveFocus();
  expect(ring).toHaveAttribute("aria-expanded", "true");
  await user.tab();
  expect(ring).not.toHaveFocus();
  expect(ring).toHaveAttribute("aria-expanded", "false");

  await user.hover(ring);
  expect(ring).toHaveAttribute("aria-expanded", "true");
  await user.unhover(ring);
  expect(ring).toHaveAttribute("aria-expanded", "false");
});

it("Escape 关闭悬停提示，鼠标重新进入时恢复", async () => {
  const user = userEvent.setup();
  render(<ContextRing usage={{ tokens: 50000, contextWindow: 200000, percent: 25 }} />);
  const ring = screen.getByRole("button", { name: /上下文/ });
  await user.hover(ring);
  expect(ring).toHaveAttribute("aria-expanded", "true");

  await user.keyboard("{Escape}");
  expect(ring).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  await user.unhover(ring);
  expect(ring).toHaveAttribute("aria-expanded", "false");
  await user.hover(ring);
  expect(ring).toHaveAttribute("aria-expanded", "true");
});

it("鼠标连点未获得焦点时，Tab 聚焦恢复上下文提示", async () => {
  const user = userEvent.setup();
  render(<ContextRing usage={{ tokens: 50000, contextWindow: 200000, percent: 25 }} />);
  const ring = screen.getByRole("button", { name: /上下文/ });
  await user.hover(ring);
  fireEvent.click(ring);
  fireEvent.click(ring);
  expect(ring).not.toHaveFocus();
  expect(ring).toHaveAttribute("aria-expanded", "false");

  await user.tab();
  expect(ring).toHaveFocus();
  expect(ring).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByRole("tooltip")).toBeVisible();
  await user.unhover(ring);
  expect(ring).toHaveAttribute("aria-expanded", "true");
  await user.tab();
  expect(ring).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
});

it("触摸连点关闭后，迟到的焦点不会重新打开提示", async () => {
  render(<ContextRing usage={{ tokens: 50000, contextWindow: 200000, percent: 25 }} />);
  const ring = screen.getByRole("button", { name: /上下文/ });
  fireEvent.pointerDown(ring, { pointerType: "touch" });
  fireEvent.click(ring);
  expect(ring).toHaveAttribute("aria-expanded", "true");
  fireEvent.pointerDown(ring, { pointerType: "touch" });
  fireEvent.click(ring);
  expect(ring).toHaveAttribute("aria-expanded", "false");

  // 模拟焦点在点按事件及其微任务结束后才到达。
  await Promise.resolve();
  fireEvent.focus(ring);
  expect(ring).toHaveAttribute("aria-expanded", "false");
});

it("ArrowDown 清除显式关闭，让鼠标悬停重新打开提示", async () => {
  const user = userEvent.setup();
  render(<ContextRing usage={{ tokens: 50000, contextWindow: 200000, percent: 25 }} />);
  const ring = screen.getByRole("button", { name: /上下文/ });
  await user.hover(ring);
  fireEvent.click(ring);
  fireEvent.click(ring);
  expect(ring).toHaveAttribute("aria-expanded", "false");

  fireEvent.keyDown(document, { key: "ArrowDown" });
  expect(ring).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByRole("tooltip")).toBeVisible();
});

it("触控笔点按按点按语义开合并清除悬停/焦点接管", () => {
  render(<ContextRing usage={{ tokens: 50000, contextWindow: 200000, percent: 25 }} />);
  const ring = screen.getByRole("button", { name: /上下文/ });
  fireEvent.focus(ring);
  expect(ring).toHaveAttribute("aria-expanded", "true");
  fireEvent.pointerDown(ring, { pointerType: "pen", button: 0 });
  expect(ring).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(ring);
  expect(ring).toHaveAttribute("aria-expanded", "true");
  fireEvent.pointerDown(ring, { pointerType: "pen", button: 0 });
  fireEvent.click(ring);
  expect(ring).toHaveAttribute("aria-expanded", "false");
});

it("触控笔离开早于 click 时仍能连续点开点关", () => {
  render(<ContextRing usage={{ tokens: 50000, contextWindow: 200000, percent: 25 }} />);
  const ring = screen.getByRole("button", { name: /上下文/ });
  for (const expanded of ["true", "false"]) {
    fireEvent.pointerDown(ring, { pointerType: "pen", button: 0 });
    fireEvent.pointerUp(ring, { pointerType: "pen", button: 0 });
    fireEvent.pointerOut(ring, { pointerType: "pen" });
    fireEvent.click(ring);
    expect(ring).toHaveAttribute("aria-expanded", expanded);
  }
});

it("鼠标离开清除点击打开状态并恢复悬停开合", async () => {
  const user = userEvent.setup();
  render(<ContextRing usage={{ tokens: 50000, contextWindow: 200000, percent: 25 }} />);
  const ring = screen.getByRole("button", { name: /上下文/ });
  await user.hover(ring);
  // 单独触发 click，不让浏览器焦点掩盖 pointerleave 的复位效果。
  fireEvent.click(ring);
  expect(ring).toHaveAttribute("aria-expanded", "true");
  await user.unhover(ring);
  expect(ring).toHaveAttribute("aria-expanded", "false");
  await user.hover(ring);
  expect(ring).toHaveAttribute("aria-expanded", "true");
  await user.unhover(ring);
  expect(ring).toHaveAttribute("aria-expanded", "false");
});

it("超出预算时保留真实百分比，只有进度弧截到 100%", async () => {
  const user = userEvent.setup();
  render(<ContextRing usage={{ tokens: 300000, contextWindow: 200000, percent: 150 }} />);
  const ring = screen.getByRole("button", { name: /150%/ });
  expect(ring.querySelector("circle[data-arc-percent]")).toHaveAttribute("data-arc-percent", "100");
  await user.tab();
  expect(screen.getByRole("tooltip")).toHaveTextContent("上下文 300K / 200K · 150%");
});

it("percent 为 NaN 时按合法 token 数回算百分比", async () => {
  const user = userEvent.setup();
  render(<ContextRing usage={{ tokens: 50000, contextWindow: 200000, percent: Number.NaN }} />);
  const ring = screen.getByRole("button", { name: "上下文 50K / 200K · 25%" });
  expect(ring.querySelector("circle[data-arc-percent]")).toHaveAttribute("data-arc-percent", "25");
  await user.tab();
  expect(screen.getByRole("tooltip")).toHaveTextContent("25%");
  expect(screen.queryByText(/NaN/)).not.toBeInTheDocument();
});

it("percent 为 NaN 且没有合法 token 数时进入等待态", async () => {
  const user = userEvent.setup();
  render(<ContextRing usage={{ tokens: Number.NaN, contextWindow: 200000, percent: Number.NaN }} />);
  const ring = screen.getByRole("button", { name: "上下文用量待更新" });
  expect(ring.querySelectorAll("circle")).toHaveLength(1);
  await user.tab();
  expect(screen.getByRole("tooltip")).toHaveTextContent("上下文将在下一轮更新");
});
