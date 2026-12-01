// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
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
