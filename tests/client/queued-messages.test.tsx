// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { ChatEntry } from "../../src/shared/session.js";
import { ChatRowView } from "../../client/src/components/ChatEntryView.js";
import { ChatView } from "../../client/src/components/ChatView.js";
import { Composer } from "../../client/src/components/Composer.js";
import { rememberLocalImages } from "../../client/src/lib/session-images.js";
import type { ChatRow } from "../../client/src/lib/chat-rows.js";
import { useSessionStore } from "../../client/src/store/session.js";

function queuedRow(): ChatRow {
  return {
    kind: "entry",
    id: "user-c2",
    entry: { id: "user-c2", type: "user", text: "排队的消息", queued: true },
  };
}

function imageEntry(): ChatEntry {
  return {
    id: "user-img",
    type: "user",
    text: "看图",
    images: [{ mimeType: "image/png", bytes: 4 }],
    imageRef: "ref-1",
  };
}

beforeEach(() => {
  localStorage.clear();
  useSessionStore.setState({ modelStates: new Map() });
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: vi.fn((_blob: Blob) => `blob:local-${Math.random()}`),
  });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
});

it("排队气泡是虚线、带徽标、有立即发与撤回", async () => {
  const promote = vi.fn();
  const withdraw = vi.fn();
  render(
    <ChatRowView
      sessionId="s1"
      row={queuedRow()}
      expanded={new Set()}
      onToggle={() => {}}
      onPromote={promote}
      onWithdraw={withdraw}
    />,
  );

  expect(screen.getByText("排队中")).toBeInTheDocument();
  const bubble = screen.getByText("排队中").closest("article")!;
  expect(bubble.className).toContain("border-dashed");

  await userEvent.click(screen.getByRole("button", { name: "立即发" }));
  expect(promote).toHaveBeenCalledWith("user-c2");
  await userEvent.click(screen.getByRole("button", { name: "撤回排队消息" }));
  expect(withdraw).toHaveBeenCalledWith("user-c2");
});

it("运行中输入框可编辑，右下角是排队与停止两个按钮", () => {
  render(
    <Composer
      sessionId="s1"
      status="running"
      onSend={vi.fn()}
      onStop={vi.fn()}
      loadModelState={async () => ({ models: [], current: null, thinkingLevels: [], currentThinkingLevel: null })}
    />,
  );

  expect(screen.getByLabelText("输入消息")).not.toHaveAttribute("readonly");
  expect(screen.getByRole("button", { name: "排队发送" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "停止" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "发送" })).toBeNull();
});

it("运行中按 Enter 走排队发送", () => {
  const onSend = vi.fn();
  render(
    <Composer
      sessionId="s1"
      status="running"
      onSend={onSend}
      onStop={vi.fn()}
      loadModelState={async () => ({ models: [], current: null, thinkingLevels: [], currentThinkingLevel: null })}
    />,
  );
  const textarea = screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement;

  fireEvent.change(textarea, { target: { value: "hi" } });
  fireEvent.keyDown(textarea, { key: "Enter" });

  expect(onSend).toHaveBeenCalledWith("hi", undefined, "queue");
});

it("用户气泡渲染图片，本地对象 URL 优先", () => {
  rememberLocalImages("user-img", [new Blob(["x"], { type: "image/png" })]);
  render(
    <ChatRowView
      sessionId="s1"
      row={{ kind: "entry", id: "user-img", entry: imageEntry() }}
      expanded={new Set()}
      onToggle={() => {}}
    />,
  );

  const image = screen.getByRole("img") as HTMLImageElement;
  expect(image.src).toMatch(/^blob:/);
});

it("子代理行与输入区之间有留白", () => {
  render(
    <ChatView
      sessionId="s1"
      expectedSessionId="s1"
      entries={[]}
      onSend={() => undefined}
      subagents={[{ id: "a", agent: "explorer" }]}
    />,
  );

  const activity = screen.getByTestId("subagent-activity");
  const wrapper = activity.parentElement!;
  expect(wrapper.className).toContain("pt-[11px]");
  expect(wrapper.className).toContain("pb-[10px]");
});
