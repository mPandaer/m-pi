// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import type { ChatEntry } from "../../../src/shared/session.js";
import { CodeBlock } from "../../../client/src/core/ui/CodeBlock.js";
import { DiffCard } from "../../../client/src/core/ui/DiffCard.js";
import { ChatFeed } from "../../../client/src/mobile/ChatFeed.js";
import { PathSheet } from "../../../client/src/mobile/PathSheet.js";

const PATH = "/home/lwh/agent-work/m-pi/client/src/mobile/ChatFeed.tsx";

function userEntry(overrides: Partial<ChatEntry> = {}): ChatEntry {
  return { id: "u1", type: "user", text: "你好", ...overrides };
}

it("手机端复制按钮常显在气泡内，不越过气泡右边界", () => {
  render(<ChatFeed sessionId="s1" entries={[
    userEntry(),
    { id: "a1", type: "assistant", text: "回复", assistantEnd: "final" },
  ]} />);

  const article = screen.getByText("你好").closest("article")!;
  const slot = within(article).getByTestId("user-copy");
  expect(slot.className).toContain("right-1");
  expect(slot.className).not.toContain("opacity-0");
  expect(slot.className).not.toContain("group-hover");
  // 外置定位会让复制按钮落在气泡左侧、窄屏时挤出屏幕；手机端改成气泡内右上角。
  expect(slot).not.toHaveStyle({ right: "calc(100% + 6px)" });
  // 气泡右侧留出按钮宽度，正文不会跑到按钮下面。
  expect(article.className).toContain("pr-12");

  const assistant = screen.getByText("回复").closest("article")!;
  const assistantCopy = within(assistant).getByRole("button", { name: "复制回复" });
  expect(assistantCopy.parentElement!.className).not.toContain("opacity-0");
});

it("点缩略图把大图交给外壳，由顶层浮层打开预览", () => {
  const onOpenImage = vi.fn();
  const entry = userEntry({
    id: "u-img",
    text: "",
    imageRef: "ref-1",
    images: [{ mimeType: "image/png", bytes: 8 }],
  });
  render(<ChatFeed sessionId="s1" entries={[entry]} onOpenImage={onOpenImage} />);

  const thumbnail = screen.getByRole("button", { name: "图片 1" });
  fireEvent.click(thumbnail);

  // 预览不归对话流渲染：带触发元素交给壳层，与其它浮层共用一个顶层。
  expect(onOpenImage).toHaveBeenCalledWith({
    sessionId: "s1",
    source: "/api/sessions/s1/images/ref-1/0",
    alt: "图片 1",
    entryId: "u-img",
    index: 0,
    trigger: thumbnail,
  });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("对话里的路径点击后交给外壳，由底部 sheet 显示完整路径", () => {
  const onOpenPath = vi.fn();
  render(<ChatFeed
    sessionId="s1"
    entries={[{ id: "a1", type: "assistant", text: `改了 ${PATH} 这个文件` }]}
    onOpenPath={onOpenPath}
  />);

  fireEvent.click(screen.getByRole("button", { name: PATH }));
  expect(onOpenPath).toHaveBeenCalledWith(PATH);
});

it("路径 sheet 显示完整路径、可复制，关闭后焦点回到触发元素", async () => {
  const user = userEvent.setup();
  // userEvent 会在 navigator 上装一份可用的剪贴板实现，直接观察它的调用。
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();

  function Harness() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>打开路径</button>
        {open ? <PathSheet path={PATH} onClose={() => setOpen(false)} /> : null}
      </>
    );
  }
  render(<Harness />);

  const opener = screen.getByRole("button", { name: "打开路径" });
  await user.click(opener);
  const sheet = screen.getByRole("dialog", { name: "文件路径" });
  // 完整路径整段可见、可换行，不是被截断的一段。
  expect(within(sheet).getByTestId("path-sheet-value")).toHaveTextContent(PATH);
  expect(within(sheet).getByTestId("path-sheet-value").className).toContain("break-all");

  await user.click(within(sheet).getByRole("button", { name: "复制路径" }));
  expect(copy).toHaveBeenCalledWith(PATH);
  await waitFor(() => expect(within(sheet).getByRole("status")).toHaveTextContent("已复制"));

  await user.click(within(sheet).getByRole("button", { name: "关闭" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(opener).toHaveFocus();
});

it("diff 与代码块各自横向滚动，行不折行", () => {
  render(<DiffCard diff={"--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-old\n+new"} file="x.ts" />);
  const diff = screen.getByRole("region", { name: "代码差异" });
  expect(diff).toHaveClass("mpi-scroll-x");
  for (const line of within(diff).getAllByText(/^(-old|\+new)/)) {
    // whitespace-pre：窄屏下长行横向滚动，不在卡片里折行。
    expect(line).toHaveClass("whitespace-pre");
  }

  render(<CodeBlock code={"const answer = 42;"} language="text" />);
  const code = screen.getByRole("region", { name: "代码" });
  expect(code.tagName).toBe("PRE");
  expect(code).toHaveClass("mpi-scroll-x");
});
