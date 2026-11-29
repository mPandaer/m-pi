// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  ModelOption,
  ModelProviderInfo,
  ModelState,
} from "../../src/shared/session.js";
import { ModelPicker } from "../../client/src/components/ModelPicker.js";
import { useSessionStore } from "../../client/src/store/session.js";

const ORIGINAL = useSessionStore.getState();

const M0: ModelOption = {
  provider: "relay",
  modelId: "m0",
  label: "Relay Zero",
  reasoning: true,
  thinkingLevelMap: { off: null, low: "low", high: "high" },
};
const M1: ModelOption = {
  provider: "relay",
  modelId: "m1",
  label: "Relay One",
  reasoning: true,
  thinkingLevelMap: { off: null, low: "low", high: "high" },
};
const M2: ModelOption = {
  provider: "other",
  modelId: "m2",
  label: "Other Two",
};
const PROVIDERS: ModelProviderInfo[] = [
  { id: "relay", name: "Relay", managed: true },
  { id: "other", managed: false },
];

function makeState(partial: Partial<ModelState> = {}): ModelState {
  return {
    models: [M0, M1, M2],
    current: M0,
    thinkingLevels: ["low"],
    currentThinkingLevel: "low",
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
}

function installMocks(options: MockOptions = {}) {
  const setModel = vi.fn(async (
    _sessionId: string,
    provider: string,
    modelId: string,
  ): Promise<ModelState> => {
    if (options.rejectModel !== undefined) throw options.rejectModel;
    const state = useSessionStore.getState().modelStates.get("s1")!;
    const model = state.models.find(
      (item) => item.provider === provider && item.modelId === modelId,
    ) ?? null;
    const thinkingLevels = model?.reasoning === false ? [] : ["low", "medium", "high"];
    const next: ModelState = { ...state, current: model, thinkingLevels };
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

function modelsList() {
  return within(screen.getByRole("listbox", { name: "模型" }));
}

function renderPicker(onClose = vi.fn()) {
  const view = render(
    <ModelPicker
      sessionId="s1"
      anchor={{ top: 600, left: 320, width: 120, height: 20 }}
      onClose={onClose}
    />,
  );
  return { onClose, ...view };
}

beforeEach(() => {
  useSessionStore.setState({ modelStates: new Map(), error: null });
});

afterEach(() => {
  useSessionStore.setState({
    modelStates: new Map(),
    setModel: ORIGINAL.setModel,
    setThinkingLevel: ORIGINAL.setThinkingLevel,
    loadModelState: ORIGINAL.loadModelState,
  });
  vi.restoreAllMocks();
});

it("按供应商分组、显示前缀，选中模型后切换思考级别", async () => {
  const { setModel, setThinkingLevel } = installMocks();
  seed();
  const user = userEvent.setup();
  renderPicker();

  expect(modelsList().getByText("relay/m0")).toBeInTheDocument();
  expect(modelsList().getByText("relay/m1")).toBeInTheDocument();
  expect(modelsList().getByText("other/m2")).toBeInTheDocument();
  expect(modelsList().getByText("Relay")).toBeInTheDocument();
  expect(modelsList().getByText("other")).toBeInTheDocument();

  await user.click(screen.getByRole("option", { name: /relay\/m1/ }));
  expect(setModel).toHaveBeenCalledWith("s1", "relay", "m1");

  await user.click(await screen.findByRole("option", { name: "high" }));
  expect(setThinkingLevel).toHaveBeenCalledWith("s1", "high");
});

it("非当前模型按 thinkingLevelMap 推导级别：null 隐藏、xhigh 需映射", async () => {
  installMocks();
  seed();
  const user = userEvent.setup();
  renderPicker();

  // 鼠标悬停只移动高亮，不触发切换。
  await user.hover(screen.getByRole("option", { name: /relay\/m1/ }));

  expect(screen.queryByRole("option", { name: "off" })).toBeNull();
  expect(screen.queryByRole("option", { name: "xhigh" })).toBeNull();
  expect(screen.getByRole("option", { name: "medium" })).toBeInTheDocument();
  expect(screen.getByRole("option", { name: "high" })).toBeInTheDocument();
});

it("高亮非当前模型时，思考级别不显示当前生效的 ✓", async () => {
  installMocks();
  seed();
  const user = userEvent.setup();
  renderPicker();

  // 当前模型 M0、当前级别 low：唯一选项带 ✓。
  expect(screen.getByRole("option", { name: "low" }).textContent).toContain("✓");

  await user.hover(screen.getByRole("option", { name: /relay\/m1/ }));
  // M1 不是当前模型，即使同一级别也不该显示 ✓。
  expect(screen.getByRole("option", { name: "low" }).textContent).not.toContain("✓");
});

it("setModel 拒绝时保留旧选择并显示错误", async () => {
  installMocks({ rejectModel: new Error("模型不可用") });
  seed();
  const user = userEvent.setup();
  renderPicker();

  await user.click(screen.getByRole("option", { name: /relay\/m1/ }));

  expect(await screen.findByRole("alert")).toHaveTextContent("模型不可用");
  expect(screen.getByRole("option", { name: /relay\/m0/ })).toHaveAttribute(
    "data-current",
    "true",
  );
  expect(screen.getByRole("option", { name: /relay\/m1/ })).not.toHaveAttribute(
    "data-current",
    "true",
  );
});

it("当前模型不在可用列表时显示警告行并允许改选", async () => {
  const { setModel } = installMocks();
  seed({
    models: [M1, M2],
    current: { provider: "relay", modelId: "ghost" },
    thinkingLevels: [],
    currentThinkingLevel: null,
  });
  const user = userEvent.setup();
  renderPicker();

  expect(screen.getByText("当前模型不可用（relay/ghost）")).toBeInTheDocument();

  await user.click(screen.getByRole("option", { name: /relay\/m1/ }));
  expect(setModel).toHaveBeenCalledWith("s1", "relay", "m1");
});

it("搜索匹配供应商显示名、id 与模型显示名", async () => {
  installMocks();
  seed();
  const user = userEvent.setup();
  renderPicker();

  const search = screen.getByLabelText("搜索模型");

  await user.type(search, "Other Two");
  expect(modelsList().queryByText("relay/m0")).toBeNull();
  expect(modelsList().getByText("other/m2")).toBeInTheDocument();

  await user.clear(search);
  await user.type(search, "relay");
  expect(modelsList().getByText("relay/m0")).toBeInTheDocument();
  expect(modelsList().queryByText("other/m2")).toBeNull();
});

it("键盘 ↑/↓ 选模型、←/→ 切栏、Enter 应用、Esc 关闭", async () => {
  const { setModel, setThinkingLevel } = installMocks();
  seed();
  const { onClose } = renderPicker();
  const user = userEvent.setup();

  const search = screen.getByLabelText("搜索模型");
  expect(search).toHaveFocus();

  await user.keyboard("{ArrowDown}{Enter}");
  await waitFor(() => expect(setModel).toHaveBeenCalledWith("s1", "relay", "m1"));

  await user.keyboard("{ArrowRight}{ArrowDown}{Enter}");
  await waitFor(() => expect(setThinkingLevel).toHaveBeenCalledWith("s1", "medium"));

  await user.keyboard("{ArrowLeft}{ArrowUp}{Escape}");
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("非推理模型右栏显示“不支持思考”", () => {
  installMocks();
  const plain: ModelOption = { provider: "relay", modelId: "plain", reasoning: false };
  seed({
    models: [plain],
    current: plain,
    thinkingLevels: [],
    currentThinkingLevel: null,
  });
  renderPicker();

  expect(screen.getByText("不支持思考")).toBeInTheDocument();
});

it("模型状态加载失败时显示错误", async () => {
  useSessionStore.setState({
    modelStates: new Map(),
    loadModelState: vi.fn().mockRejectedValue(new Error("加载模型失败")),
  });
  renderPicker();

  expect(await screen.findByRole("alert")).toHaveTextContent("加载模型失败");
});

it("store 为空时，loadModelState 完成后搜索框自动聚焦且键盘立即可用", async () => {
  const { setModel } = installMocks();
  let resolveLoad!: (state: ModelState) => void;
  const loadModelState = vi.fn(
    () => new Promise<ModelState>((resolve) => {
      resolveLoad = resolve;
    }),
  );
  useSessionStore.setState({ loadModelState });

  const user = userEvent.setup();
  renderPicker();

  // 未预置 store：加载完成前列表尚未挂载。
  expect(screen.getByText("正在加载模型状态…")).toBeInTheDocument();

  const loadedState = makeState();
  await act(async () => {
    resolveLoad(loadedState);
    // 模拟 store.loadModelState 在解析后写入共享状态。
    useSessionStore.setState({ modelStates: new Map([["s1", loadedState]]) });
  });

  const search = await screen.findByLabelText("搜索模型");
  await waitFor(() => expect(search).toHaveFocus());

  // 无需先点击列表，键盘导航立即可用。
  await user.keyboard("{ArrowDown}{Enter}");
  await waitFor(() => expect(setModel).toHaveBeenCalledWith("s1", "relay", "m1"));
});

it("点击外部关闭浮层", async () => {
  installMocks();
  seed();
  const onClose = vi.fn();
  render(
    <div>
      <button type="button">外部</button>
      <ModelPicker
        sessionId="s1"
        anchor={{ top: 600, left: 320, width: 120, height: 20 }}
        onClose={onClose}
      />
    </div>,
  );

  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "外部" }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("移动端单栏：选模型后切到级别列表", async () => {
  const originalWidth = window.innerWidth;
  act(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 375 });
  });
  try {
    installMocks();
    seed();
    const user = userEvent.setup();
    renderPicker();

    const model = screen.getByRole("option", { name: /relay\/m1/ });
    await user.click(model);

    expect(await screen.findByRole("option", { name: "high" })).toBeInTheDocument();
    expect(screen.queryByRole("listbox", { name: "模型" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "返回模型列表" }));
    expect(modelsList().getByText("relay/m0")).toBeInTheDocument();
  } finally {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
  }
});
