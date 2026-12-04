// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it } from "vitest";
import type { CommandInfo, ModelState, SessionSnapshot } from "../../../src/shared/session.js";
import { useSessionStore } from "../../../client/src/core/store/session.js";
import { setVisibleView } from "../view.js";
import { Composer } from "../../../client/src/mobile/Composer.js";

const commands: CommandInfo[] = [
  { name: "/new", source: "app", action: "new", description: "新建会话" },
  { name: "/model", source: "app", action: "model", description: "切换模型" },
  { name: "/deploy", source: "extension", description: "部署命令" },
];

function emptyModelState(): ModelState {
  return { models: [], current: null, thinkingLevels: [], currentThinkingLevel: null };
}

function snapshot(list: CommandInfo[]): SessionSnapshot {
  return {
    sessionId: "s1",
    revision: 1,
    state: {
      status: "completed-read",
      title: "会话",
      lastActivityAt: "2026-01-02T00:00:00.000Z",
      lastCompletedAt: "2026-01-02T00:00:00.000Z",
      lastReadAt: null,
      error: null,
      needsAction: false,
    },
    entries: [],
    pendingExtensions: [],
    commands: list,
  };
}

function setup(list: CommandInfo[] = commands) {
  setVisibleView(snapshot(list));
  render(
    <Composer
      sessionId="s1"
      status="completed-read"
      onSend={() => {}}
      onStop={() => {}}
      loadModelState={async () => emptyModelState()}
    />,
  );
  return screen.getByRole("textbox", { name: "输入消息" }) as HTMLTextAreaElement;
}

function palette(): HTMLElement | null {
  return screen.queryByRole("listbox", { name: "命令面板" });
}

beforeEach(() => {
  localStorage.clear();
  useSessionStore.setState({
    views: new Map(),
    visibleId: null,
    hot: [],
    modelStates: new Map(),
    submissions: new Map(),
    queueFeedback: new Map(),
  });
});

it("输入 / 时浮出面板，点选插入命令", () => {
  const input = setup();

  fireEvent.change(input, { target: { value: "/" } });
  expect(palette()).toBeInTheDocument();
  fireEvent.click(screen.getByRole("option", { name: /\/new/ }));
  expect(input).toHaveValue("/new ");
  expect(input).toHaveFocus();
  expect(palette()).not.toBeInTheDocument();
});

it("查询只保留匹配命令，光标离开行首 / token 后收起", () => {
  const input = setup();

  fireEvent.change(input, { target: { value: "/dep" } });
  expect(screen.getByRole("option", { name: /\/deploy/ })).toBeInTheDocument();
  expect(screen.queryByRole("option", { name: /\/new/ })).not.toBeInTheDocument();

  // 参数区或正文里的 / 不是命令 token。
  fireEvent.change(input, { target: { value: "/deploy 项目" } });
  expect(palette()).not.toBeInTheDocument();
  fireEvent.change(input, { target: { value: "hello /" } });
  expect(palette()).not.toBeInTheDocument();
});

it("外接键盘按 Esc 收起面板", () => {
  const input = setup();

  fireEvent.change(input, { target: { value: "/" } });
  screen.getByRole("option", { name: /\/new/ }).focus();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(palette()).not.toBeInTheDocument();
  expect(input).toHaveFocus();
});

it("面板按来源分组，点选过的命令进入最近使用", () => {
  const input = setup();

  fireEvent.change(input, { target: { value: "/" } });
  expect(screen.getAllByTestId("command-group").map((group) => group.getAttribute("data-source")))
    .toEqual(["app", "extension"]);

  fireEvent.click(screen.getByRole("option", { name: /\/deploy/ }));
  fireEvent.change(input, { target: { value: "/" } });
  const groups = screen.getAllByTestId("command-group");
  expect(groups[0]?.getAttribute("data-source")).toBe("recent");
  expect(groups[0]?.textContent).toContain("/deploy");
});

it("命令条目前有矢量图标，应用命令按动作取图标", () => {
  const input = setup();

  fireEvent.change(input, { target: { value: "/" } });
  const newRow = screen.getByRole("option", { name: /\/new/ });
  const deployRow = screen.getByRole("option", { name: /\/deploy/ });
  expect(newRow.querySelector('svg[data-icon="command-new"]')).not.toBeNull();
  expect(deployRow.querySelector('svg[data-icon="command-extension"]')).not.toBeNull();
});

it("没有匹配命令时给出空结果，不渲染任何选项", () => {
  const input = setup();

  fireEvent.change(input, { target: { value: "/zzz" } });
  expect(palette()).toBeInTheDocument();
  expect(screen.queryAllByRole("option")).toHaveLength(0);
  expect(screen.getByText("没有匹配的命令")).toBeInTheDocument();
});
