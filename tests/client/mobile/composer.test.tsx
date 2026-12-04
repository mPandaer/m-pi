// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { CommandInfo, ImageInput, ModelState, SessionSnapshot } from "../../../src/shared/session.js";
import { mergeDraft } from "../../../client/src/core/draft.js";
import { useSessionStore } from "../../../client/src/core/store/session.js";
import type { SessionStore } from "../../../client/src/core/store/session.js";
import { Composer } from "../../../client/src/mobile/Composer.js";
import { setVisibleView } from "../view.js";

const imageAttachMock = vi.hoisted(() => ({
  compressImage: vi.fn(),
}));

vi.mock("../../../client/src/core/image-attach.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../client/src/core/image-attach.js")>();
  return {
    ...actual,
    compressImage: imageAttachMock.compressImage,
  };
});

const DRAFT_KEY = "m-pi:draft:s1";
const visionModel = { provider: "test", modelId: "vision", input: ["text", "image"] } satisfies NonNullable<ModelState["current"]>;

function setCurrentModel(current: ModelState["current"]): void {
  useSessionStore.setState({
    modelStates: new Map([["s1", {
      models: current === null ? [] : [current],
      current,
      thinkingLevels: [],
      currentThinkingLevel: null,
    }]]),
  });
}

function emptyModelState(): ModelState {
  return { models: [], current: null, thinkingLevels: [], currentThinkingLevel: null };
}

function imageFile(name: string): File {
  return new File([new Uint8Array(8)], name, { type: "image/png" });
}

/** 把带命令的快照装成当前可见视图；输入区从视图里取命令表。 */
function setCommands(commands: CommandInfo[]): void {
  const snapshot: SessionSnapshot = {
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
    commands,
  };
  setVisibleView(snapshot);
}

type SubmissionState = NonNullable<ReturnType<SessionStore["submissions"]["get"]>>;

/** 直接摆一份 store 里的待确认提交：超时（unknown）与迟到回执（accepted）都由它模拟。 */
function submission(entryId: string, outcome: SubmissionState["outcome"]): SubmissionState {
  return { entryId, blobs: [], draft: "", draftRevision: 0, timer: undefined, outcome };
}

function setup(props: Partial<Parameters<typeof Composer>[0]> = {}) {
  const onSend = vi.fn();
  const onStop = vi.fn();
  const view = render(
    <Composer
      sessionId="s1"
      status="completed-read"
      onSend={onSend}
      onStop={onStop}
      loadModelState={async () => emptyModelState()}
      {...props}
    />,
  );
  const input = screen.getByRole("textbox", { name: "输入消息" }) as HTMLTextAreaElement;
  return { onSend, onStop, input, ...view };
}

function fileInput(container: HTMLElement): HTMLInputElement {
  return container.querySelector('input[type="file"]') as HTMLInputElement;
}

beforeEach(() => {
  localStorage.clear();
  useSessionStore.setState({
    views: new Map(),
    modelStates: new Map(),
    submissions: new Map(),
    queueFeedback: new Map(),
    visibleId: null,
  });
  imageAttachMock.compressImage.mockReset();
  imageAttachMock.compressImage.mockImplementation(async (file: File) => ({
    id: `att-${file.name}-${file.size}`,
    blob: file,
    mimeType: "image/png" as const,
    bytes: file.size,
    previewUrl: `blob:test-${file.name}`,
  }));
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn(() => "blob:test") });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
});

it("Enter 只插入换行，不发送", () => {
  const { onSend, input } = setup();

  fireEvent.input(input, { target: { value: "第一行" } });
  // 返回 false 表示调用方 preventDefault 拦下了 Enter；换行必须交给浏览器默认行为。
  expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true);
  // 浏览器随后用一次 input 事件把换行写进 textarea。
  fireEvent.input(input, { target: { value: `${input.value}\n第二行` } });

  expect(input.value).toBe("第一行\n第二行");
  expect(onSend).not.toHaveBeenCalled();
  expect(localStorage.getItem(DRAFT_KEY)).toBe("第一行\n第二行");
});

it("输入法组合期间按 Enter 只确认候选，不发送", () => {
  const { onSend, input } = setup();

  fireEvent.compositionStart(input);
  fireEvent.input(input, { target: { value: "ni" } });
  // 组合中的 Enter 属于输入法：既不发送，也不能被 preventDefault 抢走。
  expect(fireEvent.keyDown(input, { key: "Enter", isComposing: true })).toBe(true);
  fireEvent.input(input, { target: { value: "你" } });
  fireEvent.compositionEnd(input, { data: "你" });

  expect(input.value).toBe("你");
  expect(onSend).not.toHaveBeenCalled();
  expect(localStorage.getItem(DRAFT_KEY)).toBe("你");
});

it("点发送才发出，发送后清空", () => {
  const { onSend, input } = setup();

  fireEvent.change(input, { target: { value: "你好" } });
  expect(onSend).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "发送" }));

  expect(onSend).toHaveBeenCalledExactlyOnceWith("你好", undefined, undefined);
  expect(input.value).toBe("");
  expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
});

it("应用命令走 runCommand，pi 命令与普通文本仍作为 prompt 发送", () => {
  setCommands([
    { name: "/new", source: "app", action: "new", description: "新建会话" },
    { name: "/model", source: "app", action: "model", description: "切换模型" },
    { name: "/review", source: "prompt", description: "代码审查" },
  ]);
  const onSend = vi.fn();
  const onRunCommand = vi.fn();
  const onOpenModel = vi.fn();
  const { input } = setup({ onSend, onRunCommand, onOpenModel });

  fireEvent.change(input, { target: { value: "/new" } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  expect(onRunCommand).toHaveBeenCalledExactlyOnceWith("/new", "");
  expect(onSend).not.toHaveBeenCalled();
  expect(input.value).toBe("");

  // /model 打开模型选择器，不能当成 prompt 发给 pi。
  fireEvent.change(input, { target: { value: "/model" } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  expect(onOpenModel).toHaveBeenCalledTimes(1);
  expect(onRunCommand).toHaveBeenCalledTimes(1);
  expect(onSend).not.toHaveBeenCalled();
  expect(input.value).toBe("");

  // pi 命令（模板/技能/扩展）走 sendMessage，参数原样带上。
  fireEvent.change(input, { target: { value: "/review 看下" } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  expect(onSend).toHaveBeenCalledExactlyOnceWith("/review 看下", undefined, undefined);
  expect(onRunCommand).toHaveBeenCalledTimes(1);
});

it("运行中显示排队与停止两个按钮，排队走 queue 模式", () => {
  const { onSend, onStop, input } = setup({ status: "running" });

  const queue = screen.getByRole("button", { name: "排队发送" });
  expect(queue).toHaveTextContent("排队");
  const stop = screen.getByRole("button", { name: "停止" });
  // 停止键必须带可见文字，不能只剩一个图标。
  expect(stop).toHaveTextContent("停止");
  expect(stop.querySelector('svg[data-icon="stop"]')).not.toBeNull();
  expect(queue.querySelector('svg[data-icon="queue"]')).not.toBeNull();
  expect(screen.queryByRole("button", { name: "发送" })).toBeNull();

  fireEvent.change(input, { target: { value: "等运行结束" } });
  fireEvent.click(queue);
  expect(onSend).toHaveBeenCalledExactlyOnceWith("等运行结束", undefined, "queue");

  fireEvent.click(screen.getByRole("button", { name: "停止" }));
  expect(onStop).toHaveBeenCalledTimes(1);
});

it("运行中停止请求待确认时两个按钮都不可再点", () => {
  const onStop = vi.fn();
  setup({ status: "running", stopStatus: "requested", onStop });

  expect(screen.getByRole("button", { name: "排队发送" })).toBeDisabled();
  const stopping = screen.getByRole("button", { name: "正在停止" });
  expect(stopping).toBeDisabled();
  expect(stopping).toHaveTextContent("正在停止");
  fireEvent.click(stopping);
  expect(onStop).not.toHaveBeenCalled();
});

it("连接断开时发送与停止都禁用", () => {
  const onSend = vi.fn();
  const onStop = vi.fn();
  const view = render(
    <Composer
      sessionId="s1"
      status="completed-read"
      connected={false}
      onSend={onSend}
      onStop={onStop}
      loadModelState={async () => emptyModelState()}
    />,
  );
  fireEvent.change(screen.getByRole("textbox", { name: "输入消息" }), { target: { value: "离线" } });
  expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();

  view.rerender(
    <Composer
      sessionId="s1"
      status="running"
      connected={false}
      onSend={onSend}
      onStop={onStop}
      loadModelState={async () => emptyModelState()}
    />,
  );
  expect(screen.getByRole("button", { name: "排队发送" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "停止" })).toBeDisabled();
});

it("草稿按会话保存，切换会话不丢", () => {
  const onSend = vi.fn();
  const onStop = vi.fn();
  const renderFor = (sessionId: string) => (
    <Composer
      sessionId={sessionId}
      status="completed-read"
      onSend={onSend}
      onStop={onStop}
      loadModelState={async () => emptyModelState()}
    />
  );
  const view = render(renderFor("s1"));
  const input = screen.getByRole("textbox", { name: "输入消息" }) as HTMLTextAreaElement;

  fireEvent.change(input, { target: { value: "半截草稿" } });
  expect(localStorage.getItem(DRAFT_KEY)).toBe("半截草稿");

  view.rerender(renderFor("s2"));
  expect((screen.getByRole("textbox", { name: "输入消息" }) as HTMLTextAreaElement).value).toBe("");
  fireEvent.change(screen.getByRole("textbox", { name: "输入消息" }), { target: { value: "另一个会话" } });
  expect(localStorage.getItem("m-pi:draft:s2")).toBe("另一个会话");

  view.rerender(renderFor("s1"));
  expect((screen.getByRole("textbox", { name: "输入消息" }) as HTMLTextAreaElement).value).toBe("半截草稿");
});

it("撤回排队消息把文字回填并把光标放到末尾", async () => {
  mergeDraft("s1", "排队消息");
  useSessionStore.setState({
    visibleId: "s1",
    queueFeedback: new Map([["s1", [{ blobs: [], imageCount: 0, focus: true }]]]),
  });
  const { input } = setup();

  await waitFor(() => expect(input).toHaveFocus());
  expect(input.value).toBe("排队消息");
  expect(input.selectionStart).toBe("排队消息".length);
  expect(useSessionStore.getState().queueFeedback.size).toBe(0);
});

it("模型不支持图片时禁用回形针并给可见提示", async () => {
  setCurrentModel({ provider: "test", modelId: "text-only", input: ["text"] });
  setup();

  const paperclip = screen.getByRole("button", { name: "添加图片" });
  expect(paperclip).toBeDisabled();
  expect(paperclip).toHaveAttribute("title", "当前模型不支持图片");
  expect(screen.getByRole("status")).toHaveTextContent("当前模型不支持图片");
});

it("一条消息最多 4 张图，超出时截断并提示", async () => {
  setCurrentModel(visionModel);
  const { container } = setup();

  fireEvent.change(fileInput(container), {
    target: { files: ["a", "b", "c", "d", "e"].map((name) => imageFile(`${name}.png`)) },
  });

  await waitFor(() => expect(screen.getAllByAltText("已添加的图片")).toHaveLength(4));
  expect(screen.getByRole("status")).toHaveTextContent("一条消息最多 4 张图片");
  expect(imageAttachMock.compressImage).toHaveBeenCalledTimes(4);
});

it("图片随消息一起发出，发送后清空", async () => {
  setCurrentModel(visionModel);
  const { onSend, container } = setup();

  fireEvent.change(fileInput(container), { target: { files: [imageFile("a.png")] } });
  await screen.findByAltText("已添加的图片");
  fireEvent.click(screen.getByRole("button", { name: "发送" }));

  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  const [text, images] = onSend.mock.calls[0] as [string, ImageInput[]];
  expect(text).toBe("");
  expect(images).toHaveLength(1);
  expect(images[0]).toMatchObject({ mimeType: "image/png" });
  expect(screen.queryByAltText("已添加的图片")).not.toBeInTheDocument();
});

it("发送未被连接接受时保留草稿并提示", () => {
  const onSend = vi.fn(() => false as const);
  const { input } = setup({ onSend });

  fireEvent.change(input, { target: { value: "还没连上" } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));

  expect(onSend).toHaveBeenCalledWith("还没连上", undefined, undefined);
  expect(input.value).toBe("还没连上");
  expect(localStorage.getItem(DRAFT_KEY)).toBe("还没连上");
  expect(screen.getByRole("status")).toHaveTextContent("未连接，消息未发送");
});

it("编码期间草稿被修改时不发送", async () => {
  setCurrentModel(visionModel);
  const onSend = vi.fn();
  const { container, input } = setup({ onSend });

  let resolveBytes!: (value: ArrayBuffer) => void;
  const bytes = new Promise<ArrayBuffer>((resolve) => { resolveBytes = resolve; });
  const file = imageFile("slow.png");
  file.arrayBuffer = vi.fn(() => bytes);
  fireEvent.change(fileInput(container), { target: { files: [file] } });
  await screen.findByAltText("已添加的图片");

  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  fireEvent.change(input, { target: { value: "新的文字" } });
  await act(async () => resolveBytes(new Uint8Array([1]).buffer));

  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("草稿或图片已修改"));
  expect(onSend).not.toHaveBeenCalled();
  expect(screen.getByAltText("已添加的图片")).toBeInTheDocument();
});

it("发送确认超时后给出可见提示，清除后可以重新发送", () => {
  const onSend = vi.fn(() => "user-1");
  const { input } = setup({ onSend });

  fireEvent.input(input, { target: { value: "可能已发出" } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  expect(onSend).toHaveBeenCalledTimes(1);

  // store 等不到回执时把提交标成 unknown；输入区必须把它摆成可见提示，而不是静默锁住发送。
  act(() => {
    useSessionStore.setState({
      submissions: new Map([["s1", submission("user-1", {
        status: "unknown",
        notice: "等待发送确认超时，结果未知",
      })]]),
    });
  });

  expect(screen.getByRole("status")).toHaveTextContent("等待发送确认超时，结果未知");
  expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();

  fireEvent.click(screen.getByRole("button", { name: "清除未确认的发送" }));

  expect(useSessionStore.getState().submissions.size).toBe(0);
  expect(screen.getByRole("status")).toHaveTextContent("已放弃确认，消息可能已经发出");
  expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
});

it("超时后迟到的接受回执仍然清掉已提交的附件", async () => {
  setCurrentModel(visionModel);
  const onSend = vi.fn(() => "user-1");
  const { container } = setup({ onSend });

  fireEvent.change(fileInput(container), { target: { files: [imageFile("a.png")] } });
  await screen.findByAltText("已添加的图片");
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

  act(() => {
    useSessionStore.setState({
      submissions: new Map([["s1", submission("user-1", {
        status: "unknown",
        notice: "等待发送确认超时，结果未知",
      })]]),
    });
  });
  // 结果未知时先留着图片：用户可能还要重发。
  expect(screen.getByAltText("已添加的图片")).toBeInTheDocument();

  act(() => {
    useSessionStore.setState({ submissions: new Map([["s1", submission("user-1", "accepted")]]) });
  });

  await waitFor(() => expect(screen.queryByAltText("已添加的图片")).not.toBeInTheDocument());
  expect(useSessionStore.getState().submissions.size).toBe(0);
});

it("视图未同步时排队与停止禁用，并说明原因", () => {
  const onSend = vi.fn();
  const onStop = vi.fn();
  const { input } = setup({ status: "running", synced: false, onSend, onStop });

  fireEvent.input(input, { target: { value: "等同步" } });

  expect(screen.getByRole("button", { name: "排队发送" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "停止" })).toBeDisabled();
  expect(screen.getByRole("status")).toHaveTextContent("会话尚未同步");
});
