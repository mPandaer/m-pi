// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { SubagentInfo } from "../../../src/shared/session.js";
import { useSessionStore } from "../../../client/src/core/store/session.js";
import { Composer } from "../../../client/src/mobile/Composer.js";
import { SubagentHint } from "../../../client/src/mobile/SubagentHint.js";

const roster: SubagentInfo[] = [
  { id: "a", agent: "explorer" },
  { id: "b", agent: "reviewer" },
  { id: "c", agent: "reviewer" },
];

beforeEach(() => {
  localStorage.clear();
  useSessionStore.setState({
    views: new Map(),
    modelStates: new Map(),
    submissions: new Map(),
    queueFeedback: new Map(),
    visibleId: null,
  });
});

it("空名单不渲染提示行", () => {
  const { container } = render(<SubagentHint subagents={[]} />);
  expect(container).toBeEmptyDOMElement();
});

it("提示行显示数量与名字，点开展开全部名字", async () => {
  const user = userEvent.setup();
  render(<SubagentHint subagents={roster} />);

  const row = screen.getByTestId("subagent-hint");
  expect(row).toHaveTextContent(/^3 个运行中·explorer、reviewer 1、reviewer 2$/);
  // 运行标记是转动的矢量图标，不是字形字符。
  expect(row.querySelector('svg[data-icon="running"]')).toHaveClass("animate-spin");
  expect(row).toHaveAccessibleName("3 个子代理运行中：explorer、reviewer 1、reviewer 2");
  expect(row).toHaveAttribute("aria-expanded", "false");
  // 收起时单行截断，不换行、不占两行高度。
  const names = screen.getByText("explorer、reviewer 1、reviewer 2");
  expect(names).toHaveClass("truncate");
  expect(names).not.toHaveClass("whitespace-normal");

  await user.click(row);

  expect(row).toHaveAttribute("aria-expanded", "true");
  expect(names).toHaveClass("whitespace-normal");
  expect(names).not.toHaveClass("truncate");

  await user.click(row);
  expect(row).toHaveAttribute("aria-expanded", "false");
  expect(names).toHaveClass("truncate");
});

it("输入区上方显示子代理提示行，名单清空后消失", () => {
  const { rerender } = render(
    <Composer
      sessionId="s1"
      status="running"
      onSend={vi.fn()}
      onStop={vi.fn()}
      subagents={roster}
    />,
  );

  const hint = screen.getByTestId("subagent-hint");
  expect(hint).toHaveTextContent("3 个运行中");
  // 提示行在输入框上方：DOM 顺序上是输入框之前的兄弟。
  const input = screen.getByRole("textbox", { name: "输入消息" });
  expect(hint.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  rerender(
    <Composer
      sessionId="s1"
      status="running"
      onSend={vi.fn()}
      onStop={vi.fn()}
      subagents={[]}
    />,
  );
  expect(screen.queryByTestId("subagent-hint")).not.toBeInTheDocument();
});
