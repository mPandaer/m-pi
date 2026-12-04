// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  ModelOption,
  ModelProviderInfo,
  ModelState,
  NewSessionDefaults,
  SessionSnapshot,
} from "../../../src/shared/session.js";
import type { SessionSummary } from "../../../src/shared/types.js";
import * as api from "../../../client/src/core/api.js";
import { resetDefaultWritesForTest } from "../../../client/src/core/default-writes.js";
import { useAppStore } from "../../../client/src/core/store/app.js";
import { useSessionStore } from "../../../client/src/core/store/session.js";
import { MobileShell } from "../../../client/src/mobile/MobileShell.js";
import { ModelSheet } from "../../../client/src/mobile/ModelSheet.js";
import { setVisibleView } from "../view.js";

const ORIGINAL = useSessionStore.getState();

const SONNET: ModelOption = {
  provider: "anthropic",
  modelId: "claude-sonnet-4.5",
  label: "Sonnet 4.5",
  reasoning: true,
  contextWindow: 200000,
};
const OPUS: ModelOption = {
  provider: "anthropic",
  modelId: "claude-opus-4.1",
  label: "Opus 4.1",
  reasoning: true,
  contextWindow: 200000,
};
const CODEX: ModelOption = {
  provider: "openrouter",
  modelId: "gpt-5.1-codex",
  contextWindow: 128000,
};
const PROVIDERS: ModelProviderInfo[] = [
  { id: "anthropic", name: "Anthropic", managed: true },
  { id: "openrouter", name: "OpenRouter", managed: false },
];

function makeState(partial: Partial<ModelState> = {}): ModelState {
  return {
    models: [SONNET, OPUS, CODEX],
    current: SONNET,
    thinkingLevels: ["low", "medium", "high"],
    currentThinkingLevel: "high",
    providers: PROVIDERS,
    ...partial,
  };
}

function seed(partial: Partial<ModelState> = {}): ModelState {
  const state = makeState(partial);
  useSessionStore.setState({ modelStates: new Map([["s1", state]]) });
  return state;
}

interface MockOptions {
  rejectModel?: Error;
  rejectLevel?: Error;
  pendingModel?: boolean;
}

function installMocks(options: MockOptions = {}) {
  const setModel = vi.fn(async (
    _sessionId: string,
    provider: string,
    modelId: string,
  ): Promise<ModelState> => {
    if (options.pendingModel === true) await new Promise<never>(() => undefined);
    if (options.rejectModel !== undefined) throw options.rejectModel;
    const state = useSessionStore.getState().modelStates.get("s1")!;
    const model = state.models.find(
      (item) => item.provider === provider && item.modelId === modelId,
    ) ?? null;
    const next: ModelState = { ...state, current: model };
    useSessionStore.setState({ modelStates: new Map([["s1", next]]) });
    return next;
  });
  const setThinkingLevel = vi.fn(async (
    _sessionId: string,
    level: string,
  ): Promise<ModelState> => {
    if (options.rejectLevel !== undefined) throw options.rejectLevel;
    const state = useSessionStore.getState().modelStates.get("s1")!;
    const next: ModelState = { ...state, currentThinkingLevel: level };
    useSessionStore.setState({ modelStates: new Map([["s1", next]]) });
    return next;
  });
  useSessionStore.setState({
    setModel,
    setThinkingLevel,
    loadModelState: vi.fn(async () => seed()),
  });
  return { setModel, setThinkingLevel };
}

function renderSheet(onClose = vi.fn()) {
  const view = render(<ModelSheet sessionId="s1" onClose={onClose} />);
  return { onClose, ...view };
}

function modelList() {
  return within(screen.getByRole("listbox", { name: "模型" }));
}

beforeEach(() => {
  localStorage.clear();
  resetDefaultWritesForTest();
  useSessionStore.setState({ modelStates: new Map(), error: null });
});

afterEach(() => {
  useSessionStore.setState({
    modelStates: new Map(),
    setModel: ORIGINAL.setModel,
    setThinkingLevel: ORIGINAL.setThinkingLevel,
    loadModelState: ORIGINAL.loadModelState,
  });
  useAppStore.setState({ sessions: [], selectedSessionId: null });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("思考强度是 chips，模型是可搜索列表", () => {
  installMocks();
  seed();
  render(<ModelSheet sessionId="s1" onClose={() => {}} />);
  expect(screen.getByRole("button", { name: "high" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.change(screen.getByPlaceholderText("搜索模型"), { target: { value: "opus" } });
  expect(screen.queryByText("claude-sonnet-4.5")).not.toBeInTheDocument();
});

it("模型按供应商分组，当前模型打勾", () => {
  installMocks();
  seed();
  renderSheet();

  const anthropic = modelList().getByRole("group", { name: "Anthropic" });
  expect(within(anthropic).getAllByRole("option").map((option) => option.getAttribute("data-model-key")))
    .toEqual(["anthropic/claude-sonnet-4.5", "anthropic/claude-opus-4.1"]);
  const openrouter = modelList().getByRole("group", { name: "OpenRouter" });
  expect(within(openrouter).getAllByRole("option").map((option) => option.getAttribute("data-model-key")))
    .toEqual(["openrouter/gpt-5.1-codex"]);

  const current = modelList().getByRole("option", { name: /claude-sonnet-4\.5/ });
  expect(current).toHaveAttribute("aria-selected", "true");
  expect(current.querySelector('svg[data-icon="current"]')).not.toBeNull();
  expect(modelList().getAllByRole("option", { selected: true })).toHaveLength(1);
});

it("点思考强度 chip 立即生效并保持打开", async () => {
  const { setThinkingLevel } = installMocks();
  seed({ currentThinkingLevel: "low" });
  const { onClose } = renderSheet();
  const user = userEvent.setup();

  const high = screen.getByRole("button", { name: "high" });
  expect(high).toHaveAttribute("aria-pressed", "false");
  await user.click(high);

  expect(setThinkingLevel).toHaveBeenCalledExactlyOnceWith("s1", "high");
  expect(high).toHaveAttribute("aria-pressed", "true");
  expect(onClose).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog", { name: "模型与思考强度" })).toBeInTheDocument();
});

it("点模型立即生效并收起 sheet", async () => {
  const { setModel } = installMocks();
  seed();
  const { onClose } = renderSheet();
  const user = userEvent.setup();

  await user.click(modelList().getByRole("option", { name: /claude-opus-4\.1/ }));

  expect(setModel).toHaveBeenCalledExactlyOnceWith("s1", "anthropic", "claude-opus-4.1");
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("连续点选时只提交第一次，避免竞态", async () => {
  const { setModel } = installMocks({ pendingModel: true });
  seed();
  renderSheet();
  const user = userEvent.setup();

  await user.click(modelList().getByRole("option", { name: /claude-opus-4\.1/ }));
  await user.click(modelList().getByRole("option", { name: /gpt-5\.1-codex/ }));

  expect(setModel).toHaveBeenCalledExactlyOnceWith("s1", "anthropic", "claude-opus-4.1");
});

it("提交模型失败时保留原选择、显示错误且不关闭", async () => {
  installMocks({ rejectModel: new Error("模型不可用") });
  seed();
  const { onClose } = renderSheet();
  const user = userEvent.setup();

  await user.click(modelList().getByRole("option", { name: /claude-opus-4\.1/ }));

  expect(await screen.findByRole("alert")).toHaveTextContent("模型不可用");
  expect(onClose).not.toHaveBeenCalled();
  expect(modelList().getByRole("option", { selected: true })).toHaveAccessibleName(/claude-sonnet-4\.5/);
});

it("当前模型不支持思考时整行 chips 不出现", () => {
  installMocks();
  const plain: ModelOption = { provider: "anthropic", modelId: "claude-haiku-4", reasoning: false };
  seed({ models: [plain], current: plain, thinkingLevels: [], currentThinkingLevel: null });
  renderSheet();

  expect(screen.queryByRole("group", { name: "思考强度" })).toBeNull();
  expect(screen.queryByRole("button", { name: "high" })).toBeNull();
  // 模型本身仍可选。
  expect(modelList().getByRole("option", { name: /claude-haiku-4/ })).toBeInTheDocument();
});

it("打开时不自动聚焦搜索框，点击后才聚焦", async () => {
  installMocks();
  seed();
  renderSheet();
  const user = userEvent.setup();
  const search = screen.getByPlaceholderText("搜索模型");

  // 手机上打开就弹键盘会盖住列表，所以焦点先落在 sheet 本身。
  expect(screen.getByRole("dialog", { name: "模型与思考强度" })).toHaveFocus();
  expect(search).not.toHaveFocus();

  await user.click(search);
  expect(search).toHaveFocus();
});

it("当前模型不可用时在列表顶部提示", () => {
  installMocks();
  seed({ models: [OPUS, CODEX], current: { provider: "anthropic", modelId: "claude-ghost" }, thinkingLevels: [], currentThinkingLevel: null });
  renderSheet();

  expect(screen.getByText("当前模型不可用（anthropic/claude-ghost）")).toBeInTheDocument();
  expect(screen.queryByRole("option", { selected: true })).toBeNull();
});

it("设为默认写入当前模型与思考档位，写入期间禁用按钮", async () => {
  installMocks();
  seed({ currentThinkingLevel: "medium" });
  let resolveWrite!: (value: NewSessionDefaults) => void;
  const saveDefault = vi.spyOn(api, "setNewSessionDefault").mockImplementation(
    () => new Promise((resolve) => { resolveWrite = resolve; }),
  );
  renderSheet();
  const user = userEvent.setup();

  const save = screen.getByRole("button", { name: "设为默认" });
  await user.click(save);
  expect(saveDefault).toHaveBeenCalledExactlyOnceWith({
    provider: "anthropic",
    modelId: "claude-sonnet-4.5",
    thinkingLevel: "medium",
  });
  expect(save).toBeDisabled();
  expect(screen.getByRole("button", { name: "跟随 pi" })).toBeDisabled();

  await act(async () => {
    resolveWrite({ provider: "anthropic", modelId: "claude-sonnet-4.5", thinkingLevel: "medium" });
  });
  expect(save).toBeEnabled();
  expect(screen.getByText(/新会话默认：anthropic\/claude-sonnet-4\.5 · medium/)).toBeInTheDocument();
});

it("跟随 pi 把新会话默认写回 null", async () => {
  installMocks();
  seed();
  const saveDefault = vi.spyOn(api, "setNewSessionDefault").mockResolvedValue(null);
  renderSheet();
  const user = userEvent.setup();

  await user.click(screen.getByRole("button", { name: "跟随 pi" }));

  expect(saveDefault).toHaveBeenCalledExactlyOnceWith(null);
  expect(screen.getByText(/新会话默认：跟随 pi 默认/)).toBeInTheDocument();
});

it("初始读取比「设为默认」的写回晚时，不覆盖新显示值", async () => {
  installMocks();
  seed();
  let resolveRead!: (value: NewSessionDefaults | null) => void;
  vi.spyOn(api, "fetchNewSessionDefault").mockImplementation(
    () => new Promise((resolve) => { resolveRead = resolve; }),
  );
  vi.spyOn(api, "setNewSessionDefault").mockResolvedValue(null);
  renderSheet();
  const user = userEvent.setup();

  await user.click(screen.getByRole("button", { name: "跟随 pi" }));
  expect(screen.getByText(/新会话默认：跟随 pi 默认/)).toBeInTheDocument();

  // 旧值迟到：它属于上一个代际，不能把刚写入的「跟随 pi 默认」改回去。
  await act(async () => {
    resolveRead({ provider: "anthropic", modelId: "claude-sonnet-4.5", thinkingLevel: "low" });
  });
  expect(screen.getByText(/新会话默认：跟随 pi 默认/)).toBeInTheDocument();
  expect(screen.queryByText(/claude-sonnet-4\.5 · low/)).toBeNull();
});

it("Esc 与遮罩都能关闭 sheet", async () => {
  installMocks();
  seed();
  const { onClose } = renderSheet();
  const user = userEvent.setup();

  await user.keyboard("{Escape}");
  expect(onClose).toHaveBeenCalledTimes(1);

  await user.click(screen.getByTestId("model-sheet-backdrop"));
  expect(onClose).toHaveBeenCalledTimes(2);
});

const SESSION: SessionSummary = {
  id: "s1",
  sessionFile: "/p/a/s1.jsonl",
  projectPath: "/p/a",
  title: "任务",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastActivityAt: "2026-01-02T00:00:00.000Z",
  lastCompletedAt: "2026-01-02T00:00:00.000Z",
  lastReadAt: "2026-01-02T00:00:00.000Z",
  running: false,
  lastError: null,
  titleSyncPending: false,
};

function shellSnapshot(): SessionSnapshot {
  return {
    sessionId: "s1",
    revision: 1,
    state: {
      status: "completed-read",
      title: "任务",
      lastActivityAt: "2026-01-02T00:00:00.000Z",
      lastCompletedAt: "2026-01-02T00:00:00.000Z",
      lastReadAt: "2026-01-02T00:00:00.000Z",
      error: null,
      needsAction: false,
    },
    entries: [],
    pendingExtensions: [],
    commands: [],
  };
}

/** 手机壳只关心连接是否可用；这里不真连网。 */
class SilentWebSocket {
  static readonly OPEN = 1;
  readonly readyState = 1;
  binaryType = "";
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send(): void {}
  close(): void {}
}

async function renderShellWithSession(): Promise<void> {
  installMocks();
  seed();
  useAppStore.setState({ sessions: [SESSION], selectedSessionId: "s1" });
  vi.stubGlobal("WebSocket", SilentWebSocket);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/projects") return Response.json({ projects: [] });
    // 列表装载会覆盖 store 里的会话列表，所以这里必须把会话摆回去。
    if (url === "/api/sessions") return Response.json({ sessions: [SESSION] });
    if (url === "/api/settings/new-session-default") return Response.json(null);
    throw new Error(`Unexpected request: ${url}`);
  });
  render(<MobileShell />);
  // 订阅副作用会把缓存视图标成 stale，直到服务端确认；发送键还要求连接已打开。
  // 两条都由服务端在真实环境给出，这里直接摆成已同步、已连接。
  act(() => {
    setVisibleView(shellSnapshot());
    useSessionStore.setState({ connection: "open" });
  });
}

it("点输入区的模型 chip 打开模型选择器", async () => {
  await renderShellWithSession();
  const user = userEvent.setup();

  await user.click(await screen.findByTestId("composer-model"));

  expect(screen.getByRole("dialog", { name: "模型与思考强度" })).toBeInTheDocument();
});

it("/model 与 /thinking 打开模型选择器并清空输入框", async () => {
  await renderShellWithSession();
  const user = userEvent.setup();
  const input = await screen.findByRole("textbox", { name: "输入消息" }) as HTMLTextAreaElement;

  for (const command of ["/model", "/thinking"]) {
    fireEvent.change(input, { target: { value: command } });
    await user.click(screen.getByRole("button", { name: "发送" }));

    expect(input).toHaveValue("");
    expect(screen.getByRole("dialog", { name: "模型与思考强度" })).toBeInTheDocument();

    await user.click(screen.getByTestId("model-sheet-backdrop"));
    expect(screen.queryByRole("dialog", { name: "模型与思考强度" })).toBeNull();
  }
});
