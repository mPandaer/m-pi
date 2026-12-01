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

it("点击展开数字（触摸设备没有 hover 时的入口）", async () => {
  const user = userEvent.setup();
  render(<ContextRing usage={{ tokens: 50000, contextWindow: 200000, percent: 25 }} />);
  const ring = screen.getByRole("button", { name: /上下文/ });
  // Tooltip 始终挂载以支持 CSS 悬停与聚焦。本测试检查点击控制的展开状态。
  const tooltip = screen.getByRole("tooltip", { hidden: true });
  expect(ring).toHaveAttribute("aria-expanded", "false");
  expect(tooltip).toHaveClass("hidden");

  await user.click(ring);
  expect(ring).toHaveAttribute("aria-expanded", "true");
  expect(tooltip).not.toHaveClass("hidden");
  expect(screen.getByText(/剩余 150K/)).toBeInTheDocument();
});
