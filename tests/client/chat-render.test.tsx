// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { ChatEntry } from "../../src/shared/session.js";
import { ChatEntryView } from "../../client/src/components/ChatEntryView.js";
import { ChatView } from "../../client/src/components/ChatView.js";
import { ToolCard } from "../../client/src/components/ToolCard.js";
import { createViewState, reducePiLine } from "../../src/server/sessions/events.js";
import { resetChatDisclosure } from "../../client/src/lib/chat-disclosure.js";
import { projectChatRows } from "../../client/src/lib/chat-rows.js";
import type { ChatRow } from "../../client/src/lib/chat-rows.js";
import { entriesToChat } from "../../src/server/sessions/history.js";
import {
  BASH_CALL_ID,
  chatProcessEditEntries,
  chatProcessEntries,
  EDIT_DIFF,
} from "../fixtures/chat-process.js";
import { TOOL_RESULT_FIXTURES } from "../fixtures/tool-results.js";

beforeEach(() => {
  resetChatDisclosure();
});

function renderChat(entries: ChatEntry[]) {
  return render(<ChatView sessionId="s1" expectedSessionId="s1" entries={entries} />);
}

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

it("用户气泡的复制按钮绝对定位在气泡外，不再参与宽度", () => {
  renderChat([{ id: "u", type: "user", text: "你好" }]);
  const article = screen.getByText("你好").closest("article")!;
  expect(article.className).not.toMatch(/\bgap-2\b/);
  // 复制按钮的定位容器：绝对定位到气泡左侧，不再占据气泡内部宽度。
  const copySlot = screen.getByTestId("user-copy");
  expect(copySlot.className).toMatch(/\babsolute\b/);
  expect(copySlot).toHaveStyle({ right: "calc(100% + 6px)" });
  expect(within(copySlot).getByRole("button", { name: "复制消息" })).toBeInTheDocument();
});

it("用户气泡复制失败时复制槽不折行，按钮可访问名不变", async () => {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error("拒绝")) } });
  Object.defineProperty(document, "execCommand", { configurable: true, value: () => false });
  renderChat([{ id: "u", type: "user", text: "你好" }]);

  const copy = screen.getByRole("button", { name: "复制消息" });
  fireEvent.click(copy);
  const slot = screen.getByTestId("user-copy");
  await waitFor(() => expect(within(slot).getByRole("status")).toHaveTextContent("复制失败"));
  expect(slot).toHaveClass("whitespace-nowrap");
  expect(copy).toHaveAccessibleName("复制消息");
});

it("单字用户气泡复制失败时原位显示红叉，不遮挡正文或改变布局", async () => {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockRejectedValue(new Error("拒绝")) },
  });
  Object.defineProperty(document, "execCommand", { configurable: true, value: () => false });
  renderChat([{ id: "u", type: "user", text: "好" }]);

  const message = screen.getByText("好");
  const article = message.closest("article")!;
  const slot = within(article).getByTestId("user-copy");
  const copy = within(slot).getByRole("button", { name: "复制消息" });
  const bubbleClass = article.className;
  const buttonClass = copy.className;

  fireEvent.click(copy);
  await waitFor(() => expect(copy).toHaveAttribute("data-state", "failed"));
  expect(copy.querySelector('[data-icon="x"]')).toHaveClass("text-red-300");
  expect(within(slot).getByRole("status")).toHaveTextContent("复制失败");
  expect(copy).toHaveAttribute("title", "复制失败");
  expect(copy).toHaveAccessibleName("复制消息");
  expect(copy).toHaveClass("w-7", "h-7");
  expect(copy.className).toBe(buttonClass);
  expect(article).toHaveClass("relative", "ml-auto", "w-fit", "max-w-[90%]", "px-3", "py-2");
  expect(article.className).toBe(bubbleClass);
  expect(article).not.toHaveClass("min-w-[5rem]");
  expect([...article.children]).toEqual([message, slot]);
  expect(slot).toHaveStyle({ right: "calc(100% + 6px)" });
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

it("执行过程默认收起：正文可见，摘要给出工具与失败计数", () => {
  renderChat(entriesToChat(chatProcessEntries()));

  const summary = screen.getByRole("button", { name: /执行过程/ });
  expect(summary).toHaveAttribute("aria-expanded", "false");
  expect(summary).toHaveTextContent("2 次工具调用");
  expect(summary).toHaveTextContent("1 次失败");
  // 用户气泡留在主对话，并排在本轮过程摘要之前。
  const bubble = screen.getByText("帮我修复登录问题。");
  expect(bubble).toBeVisible();
  expect(bubble.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  // 折叠时最终正文在主流里，过程细节不渲染。
  expect(screen.getByText("登录问题已修复。")).toBeVisible();
  expect(screen.queryByText("先读。再查。")).not.toBeInTheDocument();
  expect(screen.queryByText("tests failed")).not.toBeInTheDocument();
});

it("展开执行过程与指定工具后显示参数与输出", () => {
  renderChat(entriesToChat(chatProcessEntries()));

  fireEvent.click(screen.getByRole("button", { name: /执行过程/ }));
  expect(screen.getByRole("button", { name: /执行过程/ })).toHaveAttribute("aria-expanded", "true");
  // 思考、进度文字与工具按条目顺序进入过程。
  expect(screen.getByText("先确认问题。再确认影响。")).toBeVisible();
  expect(screen.getByText("先读。再查。")).toBeVisible();
  // 二级工具卡默认仍收起。
  expect(screen.queryByText("tests failed")).not.toBeVisible();

  fireEvent.click(screen.getByText("bash").closest("summary")!);
  expect(screen.getAllByText("npm test").length).toBeGreaterThan(0);
  expect(screen.getByText("tests failed")).toBeVisible();

  fireEvent.click(screen.getByText("read").closest("summary")!);
  expect(screen.getByText("src/login.ts")).toBeVisible();
});

it("同轮状态更新后保持展开，失败计数只算可确认的失败", () => {
  const entries = entriesToChat(chatProcessEntries());
  const view = renderChat(entries);
  fireEvent.click(screen.getByRole("button", { name: /执行过程/ }));

  const turn = entries.find((entry) => entry.type === "turn")!;
  const stopped = entries.map((entry) => (
    entry.id === turn.id ? { ...entry, turnState: "stopped" as const } : entry
  ));
  view.rerender(<ChatView sessionId="s1" expectedSessionId="s1" entries={stopped} />);

  const summary = screen.getByRole("button", { name: /执行过程/ });
  expect(summary).toHaveAttribute("aria-expanded", "true");
  expect(summary).toHaveTextContent("2 次工具调用");
  expect(summary).toHaveTextContent("1 次失败");
  // 停止后状态记录跟随本轮正文。
  expect(screen.getByText("已停止")).toBeVisible();
});

it("展开执行过程时最终正文不重复出现在过程里", () => {
  renderChat([
    { id: "u", type: "user", text: "你好" },
    { id: "t", type: "turn", text: "", turnId: "t", turnState: "completed" },
    { id: "a", type: "assistant", text: "最终答复", thinking: "先想清楚", turnId: "t", assistantEnd: "final" },
  ]);

  fireEvent.click(screen.getByRole("button", { name: /执行过程/ }));
  expect(screen.getByText("先想清楚")).toBeVisible();
  // 正文留在主对话，过程里只补思考，不重复同一段文字。
  expect(screen.getAllByText("最终答复")).toHaveLength(1);
});

it("条目数组就地追加时聊天行随视图更新", () => {
  // 实时补丁直接向同一个 entries 数组追加，聊天行不能依赖数组引用是否变化。
  const entries: ChatEntry[] = [];
  const view = render(<ChatView sessionId="s1" expectedSessionId="s1" entries={entries} />);
  expect(screen.getByText("开始新的对话")).toBeInTheDocument();

  const user: ChatEntry = { id: "u", type: "user", text: "就地追加" };
  entries.push(user);
  view.rerender(<ChatView sessionId="s1" expectedSessionId="s1" entries={entries} />);
  expect(screen.getByText("就地追加")).toBeVisible();
});

it("没有执行过程的普通问答不显示过程按钮", () => {
  renderChat([
    { id: "u", type: "user", text: "你好" },
    { id: "t", type: "turn", text: "", turnId: "t", turnState: "completed" },
    { id: "a", type: "assistant", text: "普通答复", turnId: "t", assistantEnd: "final" },
  ]);

  expect(screen.queryByRole("button", { name: /执行过程/ })).not.toBeInTheDocument();
  expect(screen.getByText("普通答复")).toBeVisible();
  expect(screen.queryByText("已停止")).not.toBeInTheDocument();
});

it("停止但没有正文时仍显示已停止", () => {
  renderChat([
    { id: "u", type: "user", text: "帮我修复登录问题" },
    { id: "t", type: "turn", text: "", turnId: "t", turnState: "stopped" },
  ]);

  expect(screen.getByText("已停止")).toBeVisible();
});

it("流式更新只重算受影响的轮次，已完成轮的投影复用", () => {
  const entries = entriesToChat(chatProcessEntries());
  const first = projectChatRows(entries, new Set());
  const streaming: ChatEntry[] = [
    ...entries,
    { id: "turn-2", type: "turn", text: "", turnState: "running" },
    { id: "assistant-3", type: "assistant", text: "新", turnId: "turn-2", pending: true },
  ];
  const second = projectChatRows(streaming, new Set());

  const process = (rows: ReturnType<typeof projectChatRows>) => rows.find((row) => row.kind === "process");
  expect(process(first)).toBeDefined();
  expect(process(second)).toBe(process(first));
});

function longHistory(turns: number): ChatEntry[] {
  const entries: ChatEntry[] = [];
  for (let index = 0; index < turns; index += 1) {
    entries.push(
      { id: `u${index}`, type: "user", text: `问题 ${index}` },
      { id: `t${index}`, type: "turn", text: "", turnState: "completed" },
      { id: `a${index}`, type: "assistant", text: `答复 ${index}`, turnId: `t${index}`, assistantEnd: "final" },
      {
        id: `tool-${index}`,
        type: "tool",
        text: "",
        toolCallId: `call-${index}`,
        toolName: "bash",
        toolPhase: "finished",
        turnId: `t${index}`,
        details: { command: "npm test", exitCode: 0 },
      },
    );
  }
  return entries;
}

it("超过 128 轮时流式更新仍复用已完成轮的投影", () => {
  const entries = longHistory(130);
  const first = projectChatRows(entries, new Set());
  // 只往最后一轮追加流式助手消息：其余 129 轮的投影必须原样复用。
  const streaming: ChatEntry[] = [
    ...entries,
    { id: "a-last", type: "assistant", text: "追加", turnId: "t129", pending: true },
  ];
  const second = projectChatRows(streaming, new Set());

  const processes = (rows: ChatRow[]): ChatRow[] => rows.filter((row) => row.kind === "process");
  const before = processes(first);
  const after = processes(second);
  expect(before).toHaveLength(130);
  expect(after).toHaveLength(130);
  expect(after.slice(0, 129).every((row, index) => row === before[index])).toBe(true);
  expect(after[129]).not.toBe(before[129]);
});

it("权威快照换新条目对象后重新派生该轮投影", () => {
  const entries = entriesToChat(chatProcessEntries());
  const first = projectChatRows(entries, new Set());
  // 快照重建会整体换新条目对象：同一轮 id 也必须重新派生，不能沿用旧摘要。
  const rebuilt = entries.map((entry) => ({ ...entry }));
  const second = projectChatRows(rebuilt, new Set());

  const process = (rows: ChatRow[]): ChatRow | undefined => rows.find((row) => row.kind === "process");
  expect(process(first)).toBeDefined();
  expect(process(second)).not.toBe(process(first));
});

it("切换会话再返回仍保留过程与工具的展开选择", () => {
  const entries = entriesToChat(chatProcessEntries());
  const first = render(<ChatView sessionId="a" expectedSessionId="a" entries={entries} />);
  fireEvent.click(screen.getByRole("button", { name: /执行过程/ }));
  const tool = screen.getByText("bash").closest("details")!;
  fireEvent.click(within(tool).getByText("bash"));
  // jsdom 的 <details> 点击不会派发 toggle；真实浏览器由 e2e 覆盖。
  fireEvent(tool, new Event("toggle"));
  expect(screen.getByText("tests failed")).toBeVisible();
  first.unmount();

  // AppShell 在等待新会话快照时会先把 ChatView 移出树。
  const other = render(<ChatView sessionId="b" expectedSessionId="b" entries={[]} />);
  expect(screen.getByText("开始新的对话")).toBeInTheDocument();
  other.unmount();

  render(<ChatView sessionId="a" expectedSessionId="a" entries={entries} />);
  expect(screen.getByRole("button", { name: /执行过程/ })).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("tests failed")).toBeVisible();
});

it("没有思考证据时不显示正在思考", () => {
  // 新的空 pending 助手消息不代表已经在思考；同轮还有工具时要继续显示处理中。
  renderChat([
    { id: "u", type: "user", text: "你好" },
    { id: "t", type: "turn", text: "", turnState: "running" },
    {
      id: "tool-1", type: "tool", text: "", toolCallId: "call-1", toolName: "bash",
      toolPhase: "finished", turnId: "t", details: { command: "npm test", exitCode: 0 },
    },
    { id: "a", type: "assistant", text: "", pending: true, turnId: "t" },
  ]);

  const summary = screen.getByRole("button", { name: /执行过程/ });
  expect(summary).toHaveTextContent("处理中");
  expect(summary).not.toHaveTextContent("正在思考");
});

it("助手有已确认的思考内容时显示正在思考", () => {
  renderChat([
    { id: "u", type: "user", text: "你好" },
    { id: "t", type: "turn", text: "", turnState: "running" },
    { id: "a", type: "assistant", text: "", thinking: "先想", pending: true, turnId: "t" },
  ]);

  expect(screen.getByRole("button", { name: /执行过程/ })).toHaveTextContent("正在思考");
});

function expectInterruptionAfterReply(state: "stopped" | "interrupted"): void {
  renderChat([
    { id: "u", type: "user", text: "帮我修复" },
    { id: "t", type: "turn", text: "", turnState: state },
    { id: "sys", type: "system", text: "系统提示" },
    { id: "compaction", type: "compaction", text: "" },
    { id: "a", type: "assistant", text: "半截回复", turnId: "t" },
  ]);

  const reply = screen.getByText("半截回复");
  const marker = screen.getByText(state === "stopped" ? "已停止" : "已中断");
  expect(reply.compareDocumentPosition(marker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

it("系统行与压缩分隔符不把已停止挤到半截回复之前", () => {
  expectInterruptionAfterReply("stopped");
});

it("系统行与压缩分隔符不把已中断挤到半截回复之前", () => {
  expectInterruptionAfterReply("interrupted");
});

it("下一轮用户消息之前收束已停止", () => {
  renderChat([
    { id: "u1", type: "user", text: "第一问" },
    { id: "t1", type: "turn", text: "", turnState: "stopped" },
    { id: "u2", type: "user", text: "第二问" },
  ]);

  const stopped = screen.getByText("已停止");
  const next = screen.getByText("第二问");
  expect(stopped.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("没有归属证据的独立回复排在上一轮的已停止之后", () => {
  // 历史重建会把缺少终止原因的旧助手正文作为独立条目输出（没有 turnId）。
  renderChat([
    { id: "u", type: "user", text: "帮我修复", turnId: "t" },
    { id: "t", type: "turn", text: "", turnState: "stopped" },
    { id: "a1", type: "assistant", text: "调用工具", turnId: "t", assistantEnd: "tool" },
    {
      id: "tool-1", type: "tool", text: "", toolCallId: "call-1", toolName: "bash",
      toolPhase: "finished", turnId: "t", details: { command: "npm test", exitCode: 0 },
    },
    { id: "a2", type: "assistant", text: "半截回复", turnId: "t", assistantEnd: "aborted" },
    { id: "a3", type: "assistant", text: "独立回复" },
  ]);

  expect(screen.getByRole("button", { name: /执行过程/ })).toHaveTextContent("1 次工具调用");
  const partial = screen.getByText("半截回复");
  const stopped = screen.getByText("已停止");
  const standalone = screen.getByText("独立回复");
  // 状态行紧跟本轮最后一个成员，不能被下一条不属于该轮的正文越过。
  expect(partial.compareDocumentPosition(stopped) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(stopped.compareDocumentPosition(standalone) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("复制回复显示对勾与读屏提示，失败时给出可见反馈", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  renderChat([{ id: "a", type: "assistant", text: "答复正文", assistantEnd: "final" }]);

  const copy = screen.getByRole("button", { name: "复制回复" });
  fireEvent.click(copy);
  expect(await screen.findByRole("status")).toHaveTextContent("已复制");
  expect(copy.querySelector('[data-icon="check"]')).not.toBeNull();
  expect(writeText).toHaveBeenCalledWith("答复正文");

  // 剪贴板被拒且没有降级实现：给出可见失败反馈，按钮仍可识别。
  writeText.mockRejectedValueOnce(new Error("拒绝"));
  Object.defineProperty(document, "execCommand", { configurable: true, value: undefined });
  fireEvent.click(copy);
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("复制失败"));
  expect(copy.querySelector('[data-icon="x"]')).toHaveClass("text-red-300");
  expect(copy).toHaveClass("w-7", "h-7");
  expect(copy).toHaveAttribute("title", "复制失败");
  expect(copy).toHaveAccessibleName("复制回复");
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

it.each([
  ["edit", chatProcessEditEntries, "+after"],
  ["bash", chatProcessEntries, "退出码 1"],
] as const)("工具 %s 的实时包装与历史卡片显示相同结果", (toolName, history, visible) => {
  const raw = history();
  const result = raw.map((entry) => entry.message).find((message) =>
    (message as { role?: string; toolName?: string }).role === "toolResult"
    && (message as { toolName?: string }).toolName === toolName) as Record<string, unknown>;
  const live = createViewState();
  reducePiLine(live, { kind: "event", name: "tool_execution_end", data: {
    toolCallId: result.toolCallId, toolName, isError: result.isError,
    result: { content: result.content, details: result.details },
  } });
  const rebuilt = entriesToChat(raw).find((entry) => entry.toolCallId === result.toolCallId)!;
  const { rerender } = render(<ToolCard entry={live.entries[0]!} expanded />);
  expect(screen.getByText(visible)).toBeVisible();
  rerender(<ToolCard entry={rebuilt} expanded />);
  expect(screen.getByText(visible)).toBeVisible();
});

it("工具进度与最终结果分开，停止后保留进度但显示结果未知", () => {
  const view = createViewState();
  const event = (name: string, data: Record<string, unknown> = {}) => reducePiLine(view, { kind: "event", name, data });
  event("agent_start");
  event("message_update", { assistantMessageEvent: { type: "toolcall_end", toolCall: { id: "progress", name: "bash" } } });
  const card = () => <ToolCard entry={view.entries.find((entry) => entry.toolCallId === "progress")!} expanded />;
  const { rerender } = render(card());
  expect(screen.getByText("已声明")).toBeVisible();
  event("tool_execution_update", { toolCallId: "progress", partialResult: {
    content: [{ type: "text", text: "已读取一半" }], details: { exitCode: 1 },
  } });
  rerender(card());
  expect(screen.getByText("执行中")).toBeVisible();
  expect(screen.getByRole("region", { name: "工具进度" })).toHaveTextContent("已读取一半");
  expect(screen.queryByText(/退出码|exit 1/)).not.toBeInTheDocument();
  event("agent_settled", { aborted: true });
  rerender(card());
  expect(screen.getByText("结果未知")).toBeVisible();
  expect(screen.getByRole("region", { name: "工具进度" })).toHaveTextContent("已读取一半");
  expect(projectChatRows(view.entries, new Set()).find((row) => row.kind === "process")).toMatchObject({ failedCount: 0 });
});

it.each([
  [{ status: 200 }, 0],
  [{ code: 42 }, 0],
  [{ exitCode: 1 }, 1],
  [{ exit_code: 1 }, 1],
  [{ isError: true }, 1],
] as const)("执行过程只统计明确的工具失败（%j）", (details, failedCount) => {
  const view = createViewState();
  const event = (name: string, data: Record<string, unknown> = {}) => reducePiLine(view, { kind: "event", name, data });
  event("agent_start");
  event("tool_execution_end", { toolCallId: "result", toolName: "request", result: { details } });
  event("agent_settled");
  expect(projectChatRows(view.entries, new Set()).find((row) => row.kind === "process"))
    .toMatchObject({ toolCount: 1, failedCount });
});

it("输入区上方渲染子代理行，空名单不占位", () => {
  const base = {
    sessionId: "s1",
    expectedSessionId: "s1",
    entries: [] as ChatEntry[],
    onSend: () => undefined,
  };
  const view = render(<ChatView {...base} subagents={[{ id: "a", agent: "explorer" }]} />);

  const row = screen.getByTestId("subagent-activity");
  expect(screen.getByText("1 个运行中")).toBeVisible();
  // 行在当前会话的输入区列内，排在输入框之前。
  expect(within(screen.getByTestId("composer-column")).getByTestId("subagent-activity")).toBe(row);
  const composer = screen.getByTestId("composer");
  expect(row.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  view.rerender(<ChatView {...base} subagents={[]} />);
  expect(screen.queryByTestId("subagent-activity")).not.toBeInTheDocument();
  view.rerender(<ChatView {...base} />);
  expect(screen.queryByTestId("subagent-activity")).not.toBeInTheDocument();
  // 没有输入区时也不单独渲染子代理行。
  view.rerender(<ChatView sessionId="s1" expectedSessionId="s1" entries={[]} subagents={[{ id: "a", agent: "explorer" }]} />);
  expect(screen.queryByTestId("subagent-activity")).not.toBeInTheDocument();
});

it("切换会话时子代理行复位为收起", () => {
  // 行的展开态是本地状态：会话切换必须重挂，不能沿用上一个会话的展开选择。
  // 行宽 125、计数与 +N 各 30、名字各 40：三个名字只能放下一部分，收起态必然出现 +N。
  const measureRect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      const text = this.dataset.text;
      const width = this.dataset.testid === "subagent-activity"
        ? 125
        : text === undefined || text.startsWith("+") || text.includes("个运行中") ? 30 : 40;
      return new DOMRect(0, 0, width, 0);
    });
  const roster = [
    { id: "a", agent: "explorer" },
    { id: "b", agent: "reviewer" },
    { id: "c", agent: "builder" },
  ];
  const chat = (sessionId: string, subagents: typeof roster) => (
    <ChatView
      sessionId={sessionId}
      expectedSessionId={sessionId}
      entries={[]}
      onSend={() => undefined}
      subagents={subagents}
    />
  );

  try {
    const view = render(chat("a", roster));
    fireEvent.click(screen.getByRole("button", { name: "+2", expanded: false }));
    expect(screen.getByRole("button", { name: "收起", expanded: true })).toBeInTheDocument();
    expect(screen.getByText("builder")).toBeVisible();

    // 同名同形但全新对象：展开态不应因为 roster 换了引用就被重置，只应跟随会话。
    view.rerender(chat("b", roster.map((agent) => ({ ...agent }))));
    expect(screen.getByRole("button", { name: "+2", expanded: false })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "收起" })).not.toBeInTheDocument();
    expect(screen.queryByText("builder")).not.toBeInTheDocument();
  } finally {
    measureRect.mockRestore();
  }
});
