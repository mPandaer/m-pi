// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  ModelOption,
  ModelProviderInfo,
  ModelState,
} from "../../src/shared/session.js";
import { ModelPicker } from "../../client/src/components/ModelPicker.js";
import * as api from "../../client/src/lib/api.js";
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
  levelResponse?: Promise<void>;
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
    if (options.levelResponse !== undefined) await options.levelResponse;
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

function renderPicker(onClose = vi.fn(), anchor = { top: 600, left: 320, width: 120, height: 20 }) {
  const view = render(<ModelPicker sessionId="s1" anchor={anchor} onClose={onClose} />);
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

it("平铺模型列表：顺序沿用供应商排序，每行显示 provider/modelId，无分组标题", () => {
  installMocks();
  seed();
  renderPicker();

  const options = within(screen.getByRole("listbox", { name: "模型" })).getAllByRole("option");
  expect(options.map((option) => option.getAttribute("data-model-key")))
    .toEqual(["relay/m0", "relay/m1", "other/m2"]);
  // 分组标题不再渲染。
  expect(screen.queryByText("Relay")).toBeNull();
  expect(screen.queryByText("other")).toBeNull();
  // 每行主标题保留完整 key。
  expect(options[0]).toHaveAccessibleName(/relay\/m0/);
  expect(options[0]).toHaveTextContent("relay/m0");
});

it("接管供应商在前，外部供应商按 id 排序，同一供应商内保持原顺序", () => {
  installMocks();
  seed({
    models: [M2, M1, { provider: "alpha", modelId: "m3" }, M0],
    providers: [PROVIDERS[1]!, PROVIDERS[0]!, { id: "alpha", managed: false }],
  });
  renderPicker();

  expect(modelsList().getAllByRole("option").map((option) => option.getAttribute("data-model-key")))
    .toEqual(["relay/m1", "relay/m0", "alpha/m3", "other/m2"]);
});

it("provider 或 modelId 含斜杠时两行仍是不同条目", () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const tricky: ModelState = {
    models: [
      { provider: "a/b", modelId: "c", label: "Slash One" },
      { provider: "a", modelId: "b/c", label: "Slash Two" },
    ],
    current: { provider: "a/b", modelId: "c" },
    thinkingLevels: ["low"],
    currentThinkingLevel: "low",
    providers: [{ id: "a/b", managed: false }, { id: "a", managed: false }],
  };
  useSessionStore.setState({ modelStates: new Map([["s1", tricky]]) });
  renderPicker();

  const options = screen.getAllByRole("option");
  expect(options).toHaveLength(2);
  // 显示 key 相同，但必须是两个不同条目。
  expect(options.map((option) => option.getAttribute("data-model-key")))
    .toEqual(["a/b/c", "a/b/c"]);
  const slashOne = screen.getByRole("option", { name: /Slash One/ });
  const slashTwo = screen.getByRole("option", { name: /Slash Two/ });
  expect(slashOne).not.toBe(slashTwo);

  const duplicateKeyWarnings = consoleError.mock.calls.filter((call) =>
    call.some((arg) => typeof arg === "string" && /same key|unique "key"/i.test(arg)),
  );
  expect(duplicateKeyWarnings).toEqual([]);

  expect(slashOne).toHaveAttribute("data-current", "true");
  expect(slashTwo).not.toHaveAttribute("data-current");
  expect(options.filter((option) => option.getAttribute("data-current") === "true"))
    .toHaveLength(1);
});

it("悬停非当前模型只做视觉高亮，不触发切换", async () => {
  const { setModel } = installMocks();
  seed();
  const user = userEvent.setup();
  renderPicker();
  await user.hover(screen.getByRole("option", { name: /relay\/m1/ }));
  expect(setModel).not.toHaveBeenCalled();
});

it("悬停非当前模型后，点击档位仍只编辑当前模型", async () => {
  const { setModel, setThinkingLevel } = installMocks();
  seed({ thinkingLevels: ["low", "high"] });
  const user = userEvent.setup();
  renderPicker();

  await user.hover(screen.getByRole("option", { name: /relay\/m1/ }));
  const slider = screen.getByRole("slider", { name: "思考强度" });
  expect(slider).toHaveAttribute("max", "1");
  expect(slider).toHaveAttribute("aria-valuetext", "low");
  await user.click(screen.getByRole("button", { name: "high" }));
  expect(setThinkingLevel).toHaveBeenCalledWith("s1", "high");
  expect(setModel).not.toHaveBeenCalled();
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
  expect(modelsList().queryByRole("option", { name: /relay\/m0/ })).toBeNull();
  expect(modelsList().getByRole("option", { name: /other\/m2/ })).toBeInTheDocument();

  await user.clear(search);
  await user.type(search, "relay");
  expect(modelsList().getByRole("option", { name: /relay\/m0/ })).toBeInTheDocument();
  expect(modelsList().queryByRole("option", { name: /other\/m2/ })).toBeNull();
});

it("搜索可只命中供应商 ID，并返回该供应商的所有模型", async () => {
  installMocks();
  const provider = { id: "zephyr-id", name: "Zephyr Relay Lab", managed: false };
  seed({
    providers: [...PROVIDERS, provider],
    models: [M0, M1, M2,
      { provider: provider.id, modelId: "m3", label: "North" },
      { provider: provider.id, modelId: "m4", label: "South" },
    ],
  });
  const user = userEvent.setup();
  renderPicker();

  await user.type(screen.getByLabelText("搜索模型"), "-id");
  expect(modelsList().queryAllByRole("option").map((option) => option.getAttribute("data-model-key")))
    .toEqual(["zephyr-id/m3", "zephyr-id/m4"]);
});

it("搜索可只命中供应商显示名", async () => {
  installMocks();
  seed({ providers: [{ id: "other", name: "Other Lab", managed: false }, ...PROVIDERS] });
  const user = userEvent.setup();
  renderPicker();

  await user.type(screen.getByLabelText("搜索模型"), "lab");
  expect(modelsList().getAllByRole("option")).toHaveLength(1);
  expect(modelsList().getByRole("option", { name: /other\/m2/ })).toBeInTheDocument();
});

it("搜索可只命中模型显示名", async () => {
  installMocks();
  seed();
  const user = userEvent.setup();
  renderPicker();

  await user.type(screen.getByLabelText("搜索模型"), "Zero");
  expect(modelsList().getAllByRole("option")).toHaveLength(1);
  expect(modelsList().getByRole("option", { name: /relay\/m0/ })).toBeInTheDocument();
});

it("搜索按 modelId 匹配且忽略大小写，无结果时给出空态", async () => {
  installMocks();
  seed();
  const user = userEvent.setup();
  renderPicker();
  const search = screen.getByLabelText("搜索模型");

  await user.type(search, "M0");
  const options = modelsList().getAllByRole("option");
  expect(options).toHaveLength(1);
  expect(options[0]).toHaveAttribute("data-model-key", "relay/m0");

  await user.clear(search);
  await user.type(search, "zzz");
  expect(modelsList().queryAllByRole("option")).toHaveLength(0);
  expect(screen.getByText("没有匹配的模型")).toBeInTheDocument();
});

it("键盘 ↑/↓ 移动模型高亮、Enter 应用、Esc 关闭", async () => {
  const { setModel, setThinkingLevel } = installMocks();
  seed();
  const { onClose } = renderPicker();
  const user = userEvent.setup();

  const search = screen.getByLabelText("搜索模型");
  expect(search).toHaveFocus();

  await user.keyboard("{ArrowRight}{ArrowDown}");
  expect(modelsList().getByRole("option", { name: /relay\/m1/ })).toHaveAttribute("aria-selected", "true");
  expect(setModel).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  expect(setModel).toHaveBeenCalledWith("s1", "relay", "m1");
  expect(setThinkingLevel).not.toHaveBeenCalled();

  await user.keyboard("{Escape}");
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("滑杆按当前模型的服务端级别生成档位，拖动后只在松手时提交一次", async () => {
  vi.useFakeTimers();
  try {
    const { setThinkingLevel, setModel } = installMocks();
    seed({ thinkingLevels: ["low", "medium", "high"], currentThinkingLevel: "low" });
    renderPicker();

    const slider = screen.getByRole("slider", { name: "思考强度" });
    expect(slider).toHaveAttribute("aria-valuetext", "low");
    expect(slider).toHaveAttribute("max", "2");

    fireEvent.pointerDown(slider, { button: 0, pointerId: 1 });
    fireEvent.change(slider, { target: { value: "1" } });
    fireEvent.change(slider, { target: { value: "2" } });
    expect(slider).toHaveAttribute("aria-valuetext", "high");
    await act(async () => vi.advanceTimersByTime(300));
    expect(setThinkingLevel).not.toHaveBeenCalled();
    await act(async () => fireEvent.pointerUp(slider, { pointerId: 2 }));
    expect(setThinkingLevel).not.toHaveBeenCalled();
    await act(async () => fireEvent.pointerUp(slider, { pointerId: 1 }));
    await act(async () => vi.advanceTimersByTime(150));
    expect(setThinkingLevel).toHaveBeenCalledTimes(1);
    expect(setThinkingLevel).toHaveBeenCalledWith("s1", "high");
    expect(setModel).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("思考强度滑杆把纵向手势让给面板滚动", async () => {
  seed();
  renderPicker();
  const slider = await screen.findByRole("slider", { name: "思考强度" });
  expect(slider.className).toContain("[touch-action:pan-y]");
});

it("键盘方向键调级别并按 150ms 去抖合并提交", async () => {
  vi.useFakeTimers();
  try {
    const { setModel, setThinkingLevel } = installMocks();
    seed({ thinkingLevels: ["low", "medium", "high"], currentThinkingLevel: "low" });
    renderPicker();
    const slider = screen.getByRole("slider", { name: "思考强度" });
    // jsdom 不会执行 range 的原生键盘默认行为，补发默认行为产生的 change。
    expect(fireEvent.keyDown(slider, { key: "ArrowUp" })).toBe(true);
    fireEvent.change(slider, { target: { value: "1" } });
    fireEvent.keyUp(slider, { key: "ArrowUp" });
    await act(async () => vi.advanceTimersByTime(100));
    expect(fireEvent.keyDown(slider, { key: "End" })).toBe(true);
    fireEvent.change(slider, { target: { value: "2" } });
    fireEvent.keyUp(slider, { key: "End" });
    // 没有对应的拖动起点，右键释放不得提前提交键盘改动。
    await act(async () => fireEvent.pointerUp(slider, { button: 2, pointerId: 1 }));
    await act(async () => vi.advanceTimersByTime(149));
    expect(setThinkingLevel).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1));
    expect(setThinkingLevel).toHaveBeenCalledTimes(1);
    expect(setThinkingLevel).toHaveBeenCalledWith("s1", "high");
    expect(setModel).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])("保存新会话默认时等待键盘级别回包（已过防抖：%s）", async (debounced) => {
  let resolveLevel!: () => void;
  const levelResponse = new Promise<void>((resolve) => { resolveLevel = resolve; });
  const { setThinkingLevel } = installMocks({ levelResponse });
  vi.spyOn(api, "fetchNewSessionDefault").mockResolvedValue(null);
  const saveDefault = vi.spyOn(api, "setNewSessionDefault").mockImplementation(async (value) => value);
  seed({ thinkingLevels: ["low", "medium", "high"] });

  vi.useFakeTimers();
  try {
    renderPicker();
    const slider = screen.getByRole("slider", { name: "思考强度" });
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    fireEvent.change(slider, { target: { value: "1" } });
    fireEvent.keyUp(slider, { key: "ArrowRight" });
    expect(slider).toHaveAttribute("aria-valuetext", "medium");
    expect(setThinkingLevel).not.toHaveBeenCalled();
    if (debounced) await act(async () => vi.advanceTimersByTimeAsync(150));

    const save = screen.getByRole("button", { name: "设为新会话默认" });
    const clear = screen.getByRole("button", { name: "跟随 pi 默认" });
    await act(async () => { fireEvent.click(save); });
    expect(saveDefault).not.toHaveBeenCalled();
    expect(setThinkingLevel).toHaveBeenCalledExactlyOnceWith("s1", "medium");
    expect(save).toBeDisabled();
    expect(clear).toBeDisabled();

    await act(async () => { resolveLevel(); });
    expect(saveDefault).toHaveBeenCalledExactlyOnceWith({ provider: "relay", modelId: "m0", thinkingLevel: "medium" });
    expect(slider).toHaveAttribute("aria-valuetext", "medium");
    expect(save).toBeEnabled();
    expect(clear).toBeEnabled();
  } finally {
    vi.useRealTimers();
  }
});

it("保存默认时级别提交失败，不写入旧档位", async () => {
  installMocks({ rejectLevel: new Error("级别不可用") });
  vi.spyOn(api, "fetchNewSessionDefault").mockResolvedValue(null);
  const saveDefault = vi.spyOn(api, "setNewSessionDefault").mockResolvedValue(null);
  seed({ thinkingLevels: ["low", "medium", "high"] });
  renderPicker();

  const slider = screen.getByRole("slider", { name: "思考强度" });
  fireEvent.change(slider, { target: { value: "1" } });
  const save = screen.getByRole("button", { name: "设为新会话默认" });
  await act(async () => { fireEvent.click(save); });
  expect(saveDefault).not.toHaveBeenCalled();
  expect(screen.getByRole("alert")).toHaveTextContent("级别不可用");
  expect(slider).toHaveAttribute("aria-valuetext", "low");
  expect(save).toBeEnabled();
});

it("点击档位文字立即提交该档位", async () => {
  const { setThinkingLevel } = installMocks();
  seed({ thinkingLevels: ["low", "medium", "high"], currentThinkingLevel: "low" });
  const user = userEvent.setup();
  renderPicker();
  await user.click(screen.getByRole("button", { name: "medium" }));
  expect(setThinkingLevel).toHaveBeenCalledWith("s1", "medium");
  await user.click(screen.getByRole("button", { name: "medium" }));
  expect(setThinkingLevel).toHaveBeenCalledTimes(1);
});

it("切换模型后滑杆显示服务端返回的 currentThinkingLevel，不自动提交", async () => {
  const { setModel, setThinkingLevel } = installMocks();
  seed({ thinkingLevels: ["low", "medium", "high"], currentThinkingLevel: "low" });
  renderPicker();

  vi.useFakeTimers();
  try {
    const slider = screen.getByRole("slider", { name: "思考强度" });
    fireEvent.change(slider, { target: { value: "1" } });
    await act(async () => fireEvent.click(screen.getByRole("option", { name: /relay\/m1/ })));
    // installMocks 只更新 current 与 thinkingLevels，手工模拟 pi 夹取后的级别。
    act(() => {
      const state = useSessionStore.getState().modelStates.get("s1")!;
      useSessionStore.setState({ modelStates: new Map([["s1", { ...state, currentThinkingLevel: "high" }]]) });
    });
    await act(async () => vi.advanceTimersByTime(150));

    expect(screen.getByRole("slider", { name: "思考强度" })).toHaveAttribute("aria-valuetext", "high");
    expect(setThinkingLevel).not.toHaveBeenCalled();
    expect(setModel).toHaveBeenCalledWith("s1", "relay", "m1");
  } finally {
    vi.useRealTimers();
  }
});

it("提交思考级别失败时恢复服务端级别并显示错误", async () => {
  installMocks({ rejectLevel: new Error("级别不可用") });
  seed({ thinkingLevels: ["low", "medium", "high"] });
  const user = userEvent.setup();
  renderPicker();

  await user.click(screen.getByRole("button", { name: "medium" }));

  expect(await screen.findByRole("alert")).toHaveTextContent("级别不可用");
  expect(screen.getByRole("slider", { name: "思考强度" })).toHaveAttribute("aria-valuetext", "low");
});

it("键盘去抖提交立即被拒绝时恢复服务端级别并显示错误", async () => {
  vi.useFakeTimers();
  try {
    const { setThinkingLevel } = installMocks({ rejectLevel: new Error("连接已关闭") });
    seed({ thinkingLevels: ["low", "medium", "high"] });
    renderPicker();
    const slider = screen.getByRole("slider", { name: "思考强度" });
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    fireEvent.change(slider, { target: { value: "1" } });
    fireEvent.keyUp(slider, { key: "ArrowRight" });
    expect(slider).toHaveAttribute("aria-valuetext", "medium");
    expect(setThinkingLevel).not.toHaveBeenCalled();

    await act(async () => vi.advanceTimersByTimeAsync(150));

    expect(setThinkingLevel).toHaveBeenCalledWith("s1", "medium");
    expect(screen.getByRole("alert")).toHaveTextContent("连接已关闭");
    expect(slider).toHaveAttribute("aria-valuetext", "low");
  } finally {
    vi.useRealTimers();
  }
});

it("不支持思考的模型显示禁用滑杆", () => {
  installMocks();
  const plain: ModelOption = { provider: "relay", modelId: "plain", reasoning: false };
  seed({ models: [plain], current: plain, thinkingLevels: [], currentThinkingLevel: null });
  renderPicker();
  expect(screen.getByText("该模型不支持思考")).toBeInTheDocument();
  expect(screen.queryByRole("slider", { name: "思考强度" })).toBeNull();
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

it.each([
  { top: 355, edge: "bottom", offset: "53px", maxHeight: "347px" },
  { top: 150, edge: "top", offset: "178px", maxHeight: "222px" },
  { top: 205, edge: "bottom", offset: "203px", maxHeight: "197px" },
] as const)("桌面按展开侧限制面板高度（锚点高度 $top）", ({ top, edge, offset, maxHeight }) => {
  vi.stubGlobal("innerWidth", 1024);
  vi.stubGlobal("innerHeight", 400);
  try {
    installMocks();
    seed();
    renderPicker(vi.fn(), { top, left: 320, width: 120, height: 20 });
    const dialog = screen.getByRole("dialog", { name: "模型与思考级别" });
    expect(dialog.style[edge]).toBe(offset);
    expect(dialog.style.maxHeight).toBe(maxHeight);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("桌面 300px 高视口中面板限高并允许滚动到默认按钮", () => {
  vi.stubGlobal("innerWidth", 1024);
  vi.stubGlobal("innerHeight", 300);
  try {
    installMocks();
    seed();
    renderPicker(vi.fn(), { top: 155, left: 320, width: 120, height: 20 });
    const panel = screen.getByTestId("model-panel");
    expect(panel.style.maxHeight).toBe("147px");
    expect(panel).toHaveClass("overflow-y-auto");
    expect(within(panel).getByRole("button", { name: "设为新会话默认" })).toBeInTheDocument();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("面板固定行不可被压缩", async () => {
  installMocks();
  seed();
  renderPicker();
  for (const id of ["model-panel-header", "model-panel-levels", "model-panel-footer"]) {
    const row = screen.getByTestId(id);
    expect(row.className).toContain("shrink-0");
    expect(row).toBeVisible();
  }
});

it("窄屏面板随软键盘改变的 visualViewport 缩放和移动", () => {
  const visualViewport = Object.assign(new EventTarget(), { height: 800, offsetTop: 0 });
  vi.stubGlobal("innerWidth", 390);
  vi.stubGlobal("innerHeight", 800);
  vi.stubGlobal("visualViewport", visualViewport);
  try {
    installMocks();
    seed();
    renderPicker();
    const dialog = screen.getByRole("dialog", { name: "模型与思考级别" });
    expect(dialog.style.bottom).toBe("0px");

    act(() => {
      visualViewport.height = 400;
      visualViewport.dispatchEvent(new Event("resize"));
    });
    expect(dialog.style.bottom).toBe("400px");
    expect(dialog.style.maxHeight).toBe("340px");

    act(() => {
      visualViewport.offsetTop = 50;
      visualViewport.dispatchEvent(new Event("scroll"));
    });
    expect(dialog.style.bottom).toBe("350px");
    expect(dialog.style.maxHeight).toBe("340px");

    act(() => {
      visualViewport.height = 150;
      visualViewport.dispatchEvent(new Event("resize"));
    });
    const panel = screen.getByTestId("model-panel");
    expect(panel.style.bottom).toBe("600px");
    expect(panel.style.maxHeight).toBe("127.5px");
    expect(panel).toHaveClass("overflow-y-auto");
    expect(within(panel).getByRole("slider", { name: "思考强度" })).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "设为新会话默认" })).toBeInTheDocument();

    act(() => {
      visualViewport.height = 800;
      visualViewport.offsetTop = 0;
      visualViewport.dispatchEvent(new Event("resize"));
    });
    expect(dialog.style.bottom).toBe("0px");
    expect(dialog.style.maxHeight).toBe("680px");
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([390, 1024])("仅窄屏底部面板显示装饰拖动条（宽度 %s）", (width) => {
  vi.stubGlobal("innerWidth", width);
  try {
    installMocks();
    seed();
    renderPicker();
    const dialog = screen.getByRole("dialog", { name: "模型与思考级别" });
    const grabber = within(dialog).queryByTestId("model-sheet-grabber");
    if (width < 768) {
      expect(grabber).toHaveAttribute("aria-hidden", "true");
      expect(dialog.firstElementChild).toBe(grabber);
    } else {
      expect(grabber).toBeNull();
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it("窄屏时面板渲染为底部面板，遮罩点击关闭", async () => {
  const originalWidth = window.innerWidth;
  act(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  });
  try {
    const { setModel } = installMocks();
    seed();
    const onClose = vi.fn();
    renderPicker(onClose);
    const dialog = screen.getByRole("dialog", { name: "模型与思考级别" });
    expect(dialog).toHaveStyle({ position: "fixed", left: "0px", right: "0px", bottom: "0px" });
    expect(dialog.style.maxHeight).toBe("85vh");
    const user = userEvent.setup();
    await user.click(screen.getByRole("option", { name: /relay\/m1/ }));
    expect(setModel).toHaveBeenCalledWith("s1", "relay", "m1");
    expect(modelsList().getByRole("option", { name: /relay\/m1/ })).toBeInTheDocument();
    expect(screen.getByRole("slider", { name: "思考强度" })).toBeInTheDocument();
    await user.click(screen.getByTestId("model-sheet-backdrop"));
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
  }
});
