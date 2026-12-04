// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, expect, it } from "vitest";
import type { ChatEntry } from "../../../src/shared/session.js";
import { resetChatDisclosure } from "../../../client/src/core/chat-disclosure.js";
import { ChatFeed } from "../../../client/src/mobile/ChatFeed.js";

beforeEach(() => {
  resetChatDisclosure();
});

const user = (text: string): ChatEntry => ({ id: "u1", type: "user", text });

function tool(
  id: string,
  toolName: string,
  argumentsValue: Record<string, unknown>,
  toolPhase: "running" | "finished",
): ChatEntry {
  return {
    id,
    type: "tool",
    text: toolName,
    toolCallId: `call-${id}`,
    toolName,
    turnId: "t1",
    toolPhase,
    details: { arguments: argumentsValue },
  };
}

/** 展开选择由测试持有，行为和 MobileShell 里按会话保存的存储一致。 */
function Harness({ entries }: { entries: ChatEntry[] }) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  return (
    <ChatFeed
      sessionId="s1"
      entries={entries}
      expanded={expanded}
      onToggle={(id, open) => setExpanded((current) => {
        const next = new Set(current);
        if (open) next.add(id);
        else next.delete(id);
        return next;
      })}
    />
  );
}

const RUNNING: ChatEntry[] = [
  user("跑测试"),
  { id: "t1", type: "turn", text: "", turnState: "running" },
  tool("x1", "read", { path: "client/src/mobile/Composer.tsx" }, "finished"),
  tool("x2", "bash", { command: "pnpm test" }, "running"),
];

it("运行中只显示一行概括，点开后出现步骤明细", () => {
  render(<Harness entries={RUNNING} />);

  expect(screen.getByTestId("mobile-chat-feed")).toBeInTheDocument();
  const card = screen.getByRole("button", { name: /执行中/ });
  expect(card).toHaveTextContent("正在运行 pnpm test");
  expect(card).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText(/Composer\.tsx/)).not.toBeInTheDocument();

  fireEvent.click(card);
  expect(card).toHaveAttribute("aria-expanded", "true");
  expect(screen.getAllByText(/Composer\.tsx/).length).toBeGreaterThan(0);
  expect(screen.getAllByText("pnpm test").length).toBeGreaterThan(0);
});

const COMPLETED: ChatEntry[] = [
  user("跑测试"),
  { id: "t1", type: "turn", text: "", turnState: "completed" },
  tool("x1", "read", { path: "client/src/mobile/Composer.tsx" }, "finished"),
  tool("x2", "bash", { command: "pnpm test" }, "finished"),
  { id: "a1", type: "assistant", text: "修复完成。", assistantEnd: "final" },
];

it("完成后卡片收成一行，仍可展开回看", () => {
  render(<Harness entries={COMPLETED} />);

  const card = screen.getByRole("button", { name: /执行完成/ });
  expect(card).toHaveTextContent("执行完成");
  expect(card).not.toHaveTextContent("正在运行");
  expect(screen.queryByText(/Composer\.tsx/)).not.toBeInTheDocument();
  expect(screen.getByText("修复完成。")).toBeInTheDocument();

  fireEvent.click(card);
  expect(card).toHaveAttribute("aria-expanded", "true");
  expect(screen.getAllByText("pnpm test").length).toBeGreaterThan(0);
});

it("卡内明细显示过渡正文，最终答复只留在主对话", () => {
  render(<Harness entries={[
    user("两步"),
    { id: "t1", type: "turn", text: "", turnState: "completed" },
    { id: "a1", type: "assistant", text: "先看看现状", assistantEnd: "final", turnId: "t1" },
    tool("x1", "bash", { command: "pnpm test" }, "finished"),
    { id: "a2", type: "assistant", text: "最终答复", assistantEnd: "final", turnId: "t1" },
  ]} />);

  expect(screen.getAllByText("最终答复")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: /执行完成/ }));
  expect(screen.getByText("先看看现状")).toBeInTheDocument();
  expect(screen.getAllByText("最终答复")).toHaveLength(1);
});

it("一次提问一张卡，连续两条提问各自出卡", () => {
  render(<Harness entries={[
    user("第一问"),
    { id: "t1", type: "turn", text: "", turnState: "completed" },
    tool("x1", "bash", { command: "pnpm test" }, "finished"),
    { id: "a1", type: "assistant", text: "第一答", assistantEnd: "final" },
    { id: "u2", type: "user", text: "第二问" },
    { id: "t2", type: "turn", text: "", turnState: "completed" },
    tool("x2", "bash", { command: "pnpm build" }, "finished"),
    { id: "a2", type: "assistant", text: "第二答", assistantEnd: "final" },
  ]} />);

  expect(screen.getAllByRole("button", { name: /执行完成/ })).toHaveLength(2);
  expect(screen.getByText("第二答")).toBeInTheDocument();
});

it("结论带思考时，思考只在卡内出现一次", () => {
  render(<Harness entries={[
    user("想清楚再动手"),
    { id: "t1", type: "turn", text: "", turnState: "completed" },
    tool("x1", "bash", { command: "pnpm test" }, "finished"),
    {
      id: "a1",
      type: "assistant",
      text: "结论正文",
      thinking: "先想清楚再回答",
      assistantEnd: "final",
      turnId: "t1",
    },
  ]} />);

  // 主对话行不渲染思考：收起时全文没有思考内容。
  expect(screen.queryByText("先想清楚再回答")).not.toBeInTheDocument();
  expect(screen.getAllByText("结论正文")).toHaveLength(1);

  fireEvent.click(screen.getByRole("button", { name: /执行完成/ }));
  // 卡内展开能看到思考，正文仍只有主对话那一份。
  expect(screen.getAllByText("先想清楚再回答")).toHaveLength(1);
  expect(screen.getAllByText("结论正文")).toHaveLength(1);
});

it("空会话显示开始新的对话", () => {
  render(<Harness entries={[]} />);

  expect(screen.getByText("开始新的对话", { exact: true })).toBeInTheDocument();
  expect(screen.getByTestId("mobile-chat-feed")).toBeInTheDocument();
});

it("用户与助手复制按钮在气泡内常显，不依赖 hover", () => {
  render(<Harness entries={[
    user("你好"),
    { id: "a1", type: "assistant", text: "回复", assistantEnd: "final" },
  ]} />);

  const userArticle = screen.getByText("你好").closest("article")!;
  const userSlot = screen.getByTestId("user-copy");
  expect(userArticle).toContainElement(userSlot);
  expect(userSlot.className).not.toContain("opacity-0");
  expect(userSlot.className).not.toContain("group-hover");
  expect(userSlot).not.toHaveStyle({ right: "calc(100% + 6px)" });
  // 气泡内常显的复制按钮垂直居中：44px 点击区贴顶会让图标低于文字、还溢出气泡底边。
  expect(userSlot.classList.contains("top-1/2")).toBe(true);
  expect(userSlot.classList.contains("-translate-y-1/2")).toBe(true);
  expect(userSlot.classList.contains("top-1")).toBe(false);

  const assistantArticle = screen.getByText("回复").closest("article")!;
  const assistantCopy = screen.getByRole("button", { name: "复制回复" });
  expect(assistantArticle).toContainElement(assistantCopy);
  expect(assistantCopy.parentElement!.className).not.toContain("opacity-0");
});


it("排队消息的撤回和立即发各有 44px 触控区", () => {
  render(<Harness entries={[{ ...user("排队消息"), queued: true }]} />);
  expect(screen.getByRole("button", { name: "撤回排队消息" })).toHaveClass("size-11");
  expect(screen.getByRole("button", { name: "立即发" })).toHaveClass("min-h-11", "min-w-11");
});
