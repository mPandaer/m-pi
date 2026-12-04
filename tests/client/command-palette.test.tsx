// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { CommandInfo } from "../../src/shared/session.js";
import {
  RECENT_COMMANDS_KEY,
  commandQuery,
  filterCommands,
  fuzzyScore,
  routeInput,
} from "../../client/src/core/commands.js";
import { CommandPalette } from "../../client/src/desktop/CommandPalette.js";
import { Composer } from "../../client/src/desktop/Composer.js";

function command(partial: Partial<CommandInfo> & { name: string }): CommandInfo {
  return { source: "app", ...partial };
}

const commands: CommandInfo[] = [
  command({ name: "/new", description: "新建会话", action: "new" }),
  command({ name: "/name", description: "重命名当前会话", action: "name", argumentHint: "<标题>" }),
  command({ name: "/model", description: "切换模型", action: "model" }),
  command({ name: "/thinking", description: "调整思考级别", action: "thinking" }),
  command({ name: "/settings", description: "终端设置" }),
];

function optionNames(): string[] {
  return screen.getAllByRole("option").map((el) => el.getAttribute("data-command") ?? "");
}

beforeEach(() => {
  localStorage.clear();
});

it("commandQuery 只在前导空白后的第一个 token 且以 / 开头时返回查询", () => {
  expect(commandQuery("/na", 3)).toEqual({ query: "na" });
  expect(commandQuery("  /na", 5)).toEqual({ query: "na" });
  expect(commandQuery("hello /na", 9)).toBeNull();
  expect(commandQuery("/na foo", 5)).toBeNull();
  expect(commandQuery("/na", 0)).toBeNull();
  expect(commandQuery("/", 1)).toEqual({ query: "" });
});

it("fuzzyScore 做子序列匹配，无匹配返回 -1", () => {
  expect(fuzzyScore("na", "/name")).toBeGreaterThan(-1);
  expect(fuzzyScore("nm", "/name")).toBeGreaterThan(-1);
  expect(fuzzyScore("xyz", "/name")).toBe(-1);
  expect(fuzzyScore("", "/name")).toBe(0);
});

it("filterCommands 过滤不以 / 开头的内部命令（如 m-pi:reload）", () => {
  const list = filterCommands(
    [
      command({ name: "m-pi:reload", source: "extension" }),
      command({ name: "deploy", source: "extension" }),
      command({ name: "/deploy", source: "extension" }),
    ],
    "",
  );
  expect(list.map((item) => item.name)).toEqual(["/deploy"]);
});

it("filterCommands 按名称/描述模糊匹配，名称命中优先，应用命令优先", () => {
  const list = filterCommands(
    [
      command({ name: "/other", description: "name related", source: "extension" }),
      command({ name: "/name", source: "app" }),
      command({ name: "/unrelated", source: "app" }),
    ],
    "name",
  );
  expect(list.map((item) => item.name)).toEqual(["/name", "/other"]);

  const empty = filterCommands(
    [
      command({ name: "/z", source: "extension" }),
      command({ name: "/a", source: "app" }),
    ],
    "",
  );
  expect(empty.map((item) => item.name)).toEqual(["/a", "/z"]);
});

it("命令面板按应用/扩展/模板/技能分组，并隐藏 TUI 独有命令", () => {
  const grouped: CommandInfo[] = [
    command({ name: "/app", source: "app" }),
    command({ name: "/ext", source: "extension" }),
    command({ name: "/prompt", source: "prompt" }),
    command({ name: "/skill", source: "skill" }),
    command({ name: "/settings", source: "app" }),
  ];
  render(<CommandPalette commands={grouped} onPick={() => {}} onClose={() => {}} />);

  const sources = screen.getAllByTestId("command-group").map((el) => el.getAttribute("data-source"));
  expect(sources).toEqual(["app", "extension", "prompt", "skill"]);
  expect(screen.queryByText("/settings")).not.toBeInTheDocument();
});

it("命令行带矢量图标：应用命令按动作，其余按来源", () => {
  render(
    <CommandPalette
      commands={[
        command({ name: "/new", source: "app", action: "new" }),
        command({ name: "/deploy", source: "extension" }),
      ]}
      onPick={() => {}}
      onClose={() => {}}
    />,
  );

  const rows = screen.getAllByRole("option");
  expect(rows[0]!.querySelector('svg[data-icon="command-new"]')).not.toBeNull();
  expect(rows[1]!.querySelector('svg[data-icon="command-extension"]')).not.toBeNull();
});

it("命令面板展示描述、来源标签与参数提示，最近使用置顶", () => {
  localStorage.setItem(RECENT_COMMANDS_KEY, JSON.stringify(["/name"]));
  render(
    <CommandPalette
      commands={[
        command({ name: "/name", description: "重命名当前会话", argumentHint: "<标题>", sourceTag: "内置" }),
        command({ name: "/new", description: "新建会话" }),
      ]}
      onPick={() => {}}
      onClose={() => {}}
    />,
  );

  expect(screen.getByText("重命名当前会话")).toBeInTheDocument();
  expect(screen.getByText("内置")).toBeInTheDocument();
  expect(screen.getByText("<标题>")).toBeInTheDocument();

  const first = screen.getAllByTestId("command-group")[0];
  expect(first.getAttribute("data-source")).toBe("recent");
  expect(first.textContent).toContain("/name");
});

it("命令面板支持 ↓/Tab/Enter 选择与 Esc 关闭", () => {
  const onPick = vi.fn();
  const onClose = vi.fn();
  render(<CommandPalette commands={commands} onPick={onPick} onClose={onClose} />);

  const names = optionNames();
  const palette = screen.getByTestId("command-palette");
  fireEvent.keyDown(palette, { key: "ArrowDown" });
  fireEvent.keyDown(palette, { key: "Enter" });
  expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ name: names[1] }));

  fireEvent.keyDown(palette, { key: "Tab" });
  fireEvent.keyDown(palette, { key: "Enter" });
  expect(onPick).toHaveBeenLastCalledWith(expect.objectContaining({ name: names[2] }));

  fireEvent.keyDown(palette, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("鼠标点击选择命令", () => {
  const onPick = vi.fn();
  render(<CommandPalette commands={commands} onPick={onPick} onClose={() => {}} />);

  fireEvent.click(screen.getByText("/model"));
  expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ name: "/model" }));
});

it("disabledReason 显示，且 Enter/点击都不执行", () => {
  const onPick = vi.fn();
  render(
    <CommandPalette
      commands={[command({ name: "/blocked", description: "被禁用", disabledReason: "当前不可用" })]}
      onPick={onPick}
      onClose={() => {}}
    />,
  );

  expect(screen.getByText("当前不可用")).toBeInTheDocument();
  fireEvent.keyDown(screen.getByTestId("command-palette"), { key: "Enter" });
  fireEvent.click(screen.getByText("/blocked"));
  expect(onPick).not.toHaveBeenCalled();
});

it("routeInput 优先拦截 TUI 独有命令，应用命令走 runApp，未知 / 文本按普通输入发送", () => {
  const handlers = { runApp: vi.fn(), sendPrompt: vi.fn(), unsupported: vi.fn() };

  routeInput("/settings", commands, handlers);
  expect(handlers.unsupported).toHaveBeenCalledWith("/settings");
  expect(handlers.sendPrompt).not.toHaveBeenCalled();

  routeInput("/name foo", commands, handlers);
  expect(handlers.runApp).toHaveBeenCalledWith("/name", "foo");

  routeInput("/unknown", commands, handlers);
  expect(handlers.sendPrompt).toHaveBeenCalledWith("/unknown");

  routeInput("hello", commands, handlers);
  expect(handlers.sendPrompt).toHaveBeenLastCalledWith("hello");
});

it("扩展/模板/技能命令按 prompt 发送，不进入 runApp", () => {
  const handlers = { runApp: vi.fn(), sendPrompt: vi.fn(), unsupported: vi.fn() };

  routeInput("/deploy prod", [command({ name: "/deploy", source: "extension" })], handlers);
  expect(handlers.sendPrompt).toHaveBeenCalledWith("/deploy prod");
  expect(handlers.runApp).not.toHaveBeenCalled();

  routeInput("/review", [command({ name: "/review", source: "prompt" })], handlers);
  expect(handlers.sendPrompt).toHaveBeenLastCalledWith("/review");
  expect(handlers.runApp).not.toHaveBeenCalled();

  routeInput("/explain", [command({ name: "/explain", source: "skill" })], handlers);
  expect(handlers.sendPrompt).toHaveBeenLastCalledWith("/explain");
  expect(handlers.runApp).not.toHaveBeenCalled();
});

function renderComposer(extra: Partial<Parameters<typeof Composer>[0]> = {}) {
  const onSend = vi.fn();
  const onStop = vi.fn();
  const onRunCommand = vi.fn();
  const onOpenModel = vi.fn();
  const onOpenThinking = vi.fn();
  const view = render(
    <Composer
      sessionId="s1"
      status="completed-read"
      onSend={onSend}
      onStop={onStop}
      commands={commands}
      onRunCommand={onRunCommand}
      onOpenModel={onOpenModel}
      onOpenThinking={onOpenThinking}
      loadModelState={async () => ({
        models: [],
        current: null,
        thinkingLevels: [],
        currentThinkingLevel: null,
      })}
      {...extra}
    />,
  );
  const textarea = screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement;
  return { onSend, onStop, onRunCommand, onOpenModel, onOpenThinking, textarea, ...view };
}

it("输入 / 打开命令面板，空格切到参数后关闭", () => {
  const { textarea } = renderComposer();

  fireEvent.change(textarea, { target: { value: "/na" } });
  expect(screen.getByTestId("command-palette")).toBeInTheDocument();
  expect(optionNames()).toEqual(["/name"]);

  fireEvent.change(textarea, { target: { value: "/na foo" } });
  expect(screen.queryByTestId("command-palette")).not.toBeInTheDocument();
});

it("面板打开时 Enter 选择命令而不是发送消息，Esc 关闭", () => {
  const { onSend, textarea } = renderComposer();

  fireEvent.change(textarea, { target: { value: "/na" } });
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(onSend).not.toHaveBeenCalled();
  expect(textarea.value).toBe("/name ");

  fireEvent.change(textarea, { target: { value: "/na" } });
  expect(screen.getByTestId("command-palette")).toBeInTheDocument();
  fireEvent.keyDown(textarea, { key: "Escape" });
  expect(screen.queryByTestId("command-palette")).not.toBeInTheDocument();
  expect(onSend).not.toHaveBeenCalled();
});

it("中文输入法组合期间不打开面板、不拦截 Enter", () => {
  const { onSend, textarea } = renderComposer();

  fireEvent.change(textarea, { target: { value: "/na" } });
  expect(screen.getByTestId("command-palette")).toBeInTheDocument();

  fireEvent.compositionStart(textarea);
  expect(screen.queryByTestId("command-palette")).not.toBeInTheDocument();
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(onSend).not.toHaveBeenCalled();

  fireEvent.compositionEnd(textarea);
  fireEvent.change(textarea, { target: { value: "/na" } });
  expect(screen.getByTestId("command-palette")).toBeInTheDocument();
});

it("选中带参数的应用命令时插入命令并把光标放到末尾", () => {
  const { textarea } = renderComposer();

  fireEvent.change(textarea, { target: { value: "/na" } });
  fireEvent.click(screen.getByText("/name"));

  expect(textarea.value).toBe("/name ");
  expect(textarea.selectionStart).toBe(6);
  expect(screen.queryByTestId("command-palette")).not.toBeInTheDocument();
});

it("/model、/thinking 打开选择器，其它应用命令走 onRunCommand", () => {
  const { onSend, onRunCommand, onOpenModel, onOpenThinking, textarea } = renderComposer();

  fireEvent.change(textarea, { target: { value: "/model" } });
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(onOpenModel).toHaveBeenCalledTimes(1);
  expect(onSend).not.toHaveBeenCalled();

  fireEvent.change(textarea, { target: { value: "/thinking" } });
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(onOpenThinking).toHaveBeenCalledTimes(1);

  fireEvent.change(textarea, { target: { value: "/name 新标题" } });
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(onRunCommand).toHaveBeenCalledWith("/name", "新标题");
  expect(onSend).not.toHaveBeenCalled();
  expect(textarea.value).toBe("");
});

it("disabled 命令即使面板已关闭或光标在参数区，Enter 也不执行", () => {
  const { onSend, onRunCommand, textarea } = renderComposer({
    commands: [command({ name: "/blocked", action: "new", disabledReason: "当前不可用" })],
  });

  // 面板只有 disabled 项：Enter 冒泡到 Composer 的发送路径，也不能执行命令。
  fireEvent.change(textarea, { target: { value: "/blocked" } });
  expect(screen.getByTestId("command-palette")).toBeInTheDocument();
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(onRunCommand).not.toHaveBeenCalled();
  expect(onSend).not.toHaveBeenCalled();
  expect(screen.getByRole("status").textContent).toContain("当前不可用");

  // 空格进入参数区后面板关闭，仍不能绕过 disabledReason。
  fireEvent.change(textarea, { target: { value: "/blocked foo" } });
  expect(screen.queryByTestId("command-palette")).not.toBeInTheDocument();
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(onRunCommand).not.toHaveBeenCalled();
  expect(onSend).not.toHaveBeenCalled();
});

it("从面板选择扩展命令时插入命令而不是执行 runCommand，Enter 后按 prompt 发送", () => {
  const { onSend, onRunCommand, textarea } = renderComposer({
    commands: [command({ name: "/deploy", source: "extension", description: "部署到测试环境" })],
  });

  fireEvent.change(textarea, { target: { value: "/dep" } });
  fireEvent.click(screen.getByText("/deploy"));

  expect(onRunCommand).not.toHaveBeenCalled();
  expect(textarea.value).toBe("/deploy ");

  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(onSend).toHaveBeenCalledWith("/deploy ");
  expect(onRunCommand).not.toHaveBeenCalled();
});

it("未知 / 文本按普通消息发送，TUI 独有命令不发送", () => {
  const { onSend, textarea } = renderComposer();

  fireEvent.change(textarea, { target: { value: "/unknown" } });
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(onSend).toHaveBeenCalledWith("/unknown");

  fireEvent.change(textarea, { target: { value: "/settings" } });
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("status").textContent).toContain("Web 端暂不支持");
});
