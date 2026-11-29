// @vitest-environment jsdom
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { ChatEntryView } from "../../client/src/components/ChatEntryView.js";
import { ChatView } from "../../client/src/components/ChatView.js";
import { entriesToChat } from "../../src/server/sessions/history.js";
import {
  BASH_CALL_ID,
  chatProcessEditEntries,
  chatProcessEntries,
  EDIT_DIFF,
} from "../fixtures/chat-process.js";
import { TOOL_RESULT_FIXTURES } from "../fixtures/tool-results.js";

it("助手 Markdown 渲染表格与代码高亮，思考默认折叠", async () => {
  render(<ChatEntryView entry={{ id: "a", type: "assistant", text: "|a|b|\n|-|-|\n|1|2|", thinking: "先想" }} />);
  expect(await screen.findByRole("table")).toBeInTheDocument();
  expect(screen.queryByText("先想")).not.toBeVisible();
});

it("工具卡片按 toolCallId 显示名称与摘要，edit 用 diff 卡片", () => {
  render(<ChatEntryView entry={{ id: "t", type: "tool", text: "", toolCallId: "t1", toolName: "edit", details: { diff: "--- a\n+++ b\n-old\n+new" } }} />);
  expect(screen.getByText("edit")).toBeInTheDocument();
  expect(screen.getByText("-old")).toBeInTheDocument();
  expect(screen.getByText("+new")).toBeInTheDocument();
});

it("Markdown 不渲染原始 HTML，javascript: 链接被拒绝", () => {
  render(<ChatEntryView entry={{ id: "h", type: "assistant", text: '<script>alert(1)</script>[x](javascript:alert(1))' }} />);
  expect(screen.queryByText("alert(1)")).not.toBeInTheDocument();
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
});

it("快照会话与期望会话不一致时不渲染旧条目", () => {
  render(
    <ChatView
      sessionId="old-session"
      expectedSessionId="new-session"
      entries={[{ id: "u", type: "user", text: "旧会话消息" }]}
    />,
  );
  expect(screen.queryByText("旧会话消息")).not.toBeInTheDocument();
});

it("助手正文中的绝对路径可点击，代码片段中的路径不转换", () => {
  render(
    <ChatView
      sessionId="s1"
      expectedSessionId="s1"
      entries={[{
        id: "a",
        type: "assistant",
        text: "请查看 /home/me/projects/x 目录，命令是 `cat /etc/passwd`。",
      }]}
    />,
  );

  expect(screen.getByText("cat /etc/passwd")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "/etc/passwd" })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "/home/me/projects/x" }));

  const dialog = screen.getByRole("dialog", { name: "路径信息" });
  expect(within(dialog).getByText("/home/me/projects/x")).toBeInTheDocument();
});

it("bash 完成后展开仍显示命令与结果", () => {
  const { container } = render(
    <ChatEntryView entry={{
      id: "t", type: "tool", toolCallId: "t1", toolName: "bash", text: "bash",
      details: {
        arguments: { command: "npm test" },
        result: { content: [{ type: "text", text: "ok" }], details: {} },
        durationMs: 1200,
        isError: false,
      },
    }} />,
  );
  const details = container.querySelector("details");
  expect(details).not.toBeNull();
  fireEvent.click(details!.querySelector("summary")!);
  expect(screen.getAllByText(/npm test/).length).toBeGreaterThan(0);
  expect(screen.getByText("ok")).toBeVisible();
});

it("重新打开后 edit 工具卡仍显示 diff", () => {
  const edit = entriesToChat(chatProcessEditEntries()).find((entry) => entry.type === "tool")!;
  const { container } = render(<ChatEntryView entry={edit} />);
  fireEvent.click(container.querySelector("summary")!);
  expect(screen.getByText("-before")).toBeInTheDocument();
  expect(screen.getByText("+after")).toBeInTheDocument();
});

it("重新打开后 bash 工具卡仍显示退出码与结果", () => {
  const bash = entriesToChat(chatProcessEntries()).find((entry) => entry.toolCallId === BASH_CALL_ID)!;
  const { container } = render(<ChatEntryView entry={bash} />);
  fireEvent.click(container.querySelector("summary")!);
  expect(screen.getAllByText(/npm test/).length).toBeGreaterThan(0);
  expect(screen.getByText("tests failed")).toBeInTheDocument();
  expect(screen.getByText("退出码 1")).toBeInTheDocument();
});

it("bash 规范字段渲染退出码、耗时与红色 stderr", () => {
  render(
    <ChatEntryView
      entry={{ id: "b", type: "tool", text: "", toolCallId: "bash-1", toolName: "bash", details: TOOL_RESULT_FIXTURES.bash }}
    />,
  );

  expect(screen.getByText("退出码 1")).toBeInTheDocument();
  expect(screen.getByText("耗时 1.2s")).toBeInTheDocument();
  expect(screen.getByText("deprecation warning").className).toContain("text-red-300");
});

it("bash 字段别名 output / exit_code / duration_ms 也能渲染", () => {
  render(
    <ChatEntryView
      entry={{
        id: "b2",
        type: "tool",
        text: "",
        toolCallId: "bash-2",
        toolName: "bash",
        details: { command: "ls", output: "file.txt", exit_code: 0, duration_ms: 50 },
      }}
    />,
  );

  expect(screen.getByText("file.txt")).toBeInTheDocument();
  expect(screen.getByText("退出码 0")).toBeInTheDocument();
  expect(screen.getByText("耗时 50ms")).toBeInTheDocument();
});

it("write 规范字段渲染路径与写入内容", () => {
  render(
    <ChatEntryView
      entry={{ id: "w", type: "tool", text: "", toolCallId: "write-1", toolName: "write", details: TOOL_RESULT_FIXTURES.write }}
    />,
  );

  expect(screen.getByText("/home/me/projects/x/a.ts")).toBeInTheDocument();
  expect(screen.getByText("+export const a = 1;")).toBeInTheDocument();
});

it("代码与表格各自提供可聚焦的横滚区域", () => {
  const text = "```text\nlong code\n```\n\n| 标题 |\n| --- |\n| 内容 |";
  render(<ChatEntryView entry={{ id: "scroll", type: "assistant", text }} />);
  for (const name of ["代码", "表格"]) {
    const region = screen.getByRole("region", { name });
    expect(region).toHaveAttribute("tabindex", "0");
    expect(region).toHaveClass("mpi-scroll-x");
  }
});
