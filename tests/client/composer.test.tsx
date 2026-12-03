// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { ImageInput, ModelState } from "../../src/shared/session.js";
import { ChatView } from "../../client/src/desktop/ChatView.js";
import { Composer } from "../../client/src/desktop/Composer.js";
import { useSessionStore } from "../../client/src/core/store/session.js";

const imageAttachMock = vi.hoisted(() => ({
  compressImage: vi.fn(),
}));

vi.mock("../../client/src/core/image-attach.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../client/src/core/image-attach.js")>();
  return {
    ...actual,
    compressImage: imageAttachMock.compressImage,
  };
});

const DRAFT_KEY = "m-pi:draft:s1";
const visionModel = { provider: "test", modelId: "vision", input: ["text", "image"] } satisfies NonNullable<ModelState["current"]>;

function setCurrentModel(current: ModelState["current"], sessionId = "s1") {
  const modelStates = new Map(useSessionStore.getState().modelStates);
  modelStates.set(sessionId, { models: [visionModel], current, thinkingLevels: [], currentThinkingLevel: null });
  useSessionStore.setState({ modelStates });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function pasteImage(textarea: HTMLElement, file: File) {
  fireEvent.paste(textarea, { clipboardData: { files: [file] } });
}

function delayEncoding(textarea: HTMLElement) {
  const bytes = deferred<ArrayBuffer>();
  const file = imageFile("sending.png");
  file.arrayBuffer = vi.fn(() => bytes.promise);
  pasteImage(textarea, file);
  return bytes;
}

function imageFile(name: string, size = 16): File {
  return new File([new Uint8Array(size)], name, { type: "image/png" });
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
      loadModelState={async () => ({
        models: [],
        current: null,
        thinkingLevels: [],
        currentThinkingLevel: null,
      })}
      {...props}
    />,
  );
  const textarea = screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement;
  return { onSend, onStop, textarea, ...view };
}

beforeEach(() => {
  localStorage.clear();
  useSessionStore.setState({ modelStates: new Map() });
  imageAttachMock.compressImage.mockReset();
  imageAttachMock.compressImage.mockImplementation(async (file: File) => ({
    id: `att-${file.name}-${file.size}`,
    blob: file,
    mimeType: "image/png" as const,
    bytes: file.size,
    previewUrl: `blob:test-${file.name}`,
  }));
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn(() => "blob:test") });
});

it("输入文本按 Enter 调 onSend 并清空输入框", () => {
  const { onSend, textarea } = setup();

  fireEvent.change(textarea, { target: { value: "hello" } });
  fireEvent.keyDown(textarea, { key: "Enter" });

  expect(onSend).toHaveBeenCalledWith("hello");
  expect(textarea.value).toBe("");
});

it("Shift+Enter 只换行不发送", () => {
  const { onSend, textarea } = setup();

  fireEvent.change(textarea, { target: { value: "第一行" } });
  fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });

  expect(onSend).not.toHaveBeenCalled();
  expect(textarea.value).toBe("第一行");
});

it("中文输入法组合期间 Enter 不发送，组合结束后恢复", () => {
  const { onSend, textarea } = setup();

  fireEvent.change(textarea, { target: { value: "你好" } });
  fireEvent.compositionStart(textarea);
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(onSend).not.toHaveBeenCalled();

  fireEvent.compositionEnd(textarea);
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(onSend).toHaveBeenCalledWith("你好");
});

it("草稿按会话保存，发送后清除，切换会话恢复对应草稿", () => {
  const onSend = vi.fn();
  const onStop = vi.fn();
  const view = render(
    <Composer sessionId="s1" status="completed-read" onSend={onSend} onStop={onStop} />,
  );
  const textarea = screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement;

  fireEvent.change(textarea, { target: { value: "半截草稿" } });
  expect(localStorage.getItem(DRAFT_KEY)).toBe("半截草稿");

  view.rerender(<Composer sessionId="s2" status="completed-read" onSend={onSend} onStop={onStop} />);
  expect((screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement).value).toBe("");

  fireEvent.change(screen.getByPlaceholderText(/输入消息/), { target: { value: "另一个会话" } });
  expect(localStorage.getItem("m-pi:draft:s2")).toBe("另一个会话");

  view.rerender(<Composer sessionId="s1" status="completed-read" onSend={onSend} onStop={onStop} />);
  const restored = screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement;
  expect(restored.value).toBe("半截草稿");

  fireEvent.keyDown(restored, { key: "Enter" });
  expect(onSend).toHaveBeenCalledWith("半截草稿");
  expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
  expect(restored.value).toBe("");
});

it("运行中按钮显示排队发送与停止，Enter 走排队，停止调 onStop", () => {
  localStorage.setItem(DRAFT_KEY, "等运行结束");
  const { onSend, onStop, textarea } = setup({ status: "running" });

  expect(textarea.value).toBe("等运行结束");
  expect(textarea.readOnly).toBe(false);
  expect(screen.getByRole("button", { name: "排队发送" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "停止" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "发送" })).not.toBeInTheDocument();

  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(onSend).toHaveBeenCalledWith("等运行结束", undefined, "queue");

  fireEvent.click(screen.getByRole("button", { name: "停止" }));
  expect(onStop).toHaveBeenCalledTimes(1);
});

it("模型 chip 只显示 label，不含 provider 与思考级别", async () => {
  const onOpenModel = vi.fn();
  const loadModelState = vi.fn().mockResolvedValue({
    models: [{ provider: "anthropic", modelId: "claude-sonnet-4", label: "claude-sonnet-4.5" }],
    current: { provider: "anthropic", modelId: "claude-sonnet-4", label: "claude-sonnet-4.5" },
    thinkingLevels: ["low"],
    currentThinkingLevel: "low",
  });
  setup({ onOpenModel, loadModelState });

  const label = await screen.findByTestId("composer-model");
  expect(label).toHaveTextContent("claude-sonnet-4.5");
  expect(label).not.toHaveTextContent("anthropic/");
  expect(label).not.toHaveTextContent("思考");

  fireEvent.click(label);
  expect(onOpenModel).toHaveBeenCalledTimes(1);
});

it("连接未打开时不发送，提示未发送并保留草稿", () => {
  const onSend = vi.fn(() => false);
  const { textarea } = setup({ onSend });

  fireEvent.change(textarea, { target: { value: "还没连上" } });
  fireEvent.keyDown(textarea, { key: "Enter" });

  expect(onSend).toHaveBeenCalledWith("还没连上");
  expect(textarea.value).toBe("还没连上");
  expect(localStorage.getItem(DRAFT_KEY)).toBe("还没连上");
  expect(screen.getByRole("status").textContent).toContain("未连接，消息未发送");
});

it("chip 读取共享 modelStates 并随 store 更新", async () => {
  const state: ModelState = {
    models: [{ provider: "anthropic", modelId: "claude-sonnet-4", label: "Claude Sonnet" }],
    current: { provider: "anthropic", modelId: "claude-sonnet-4", label: "Claude Sonnet" },
    thinkingLevels: ["low", "high"],
    currentThinkingLevel: "low",
  };
  useSessionStore.setState({ modelStates: new Map([["s1", state]]) });

  render(
    <Composer sessionId="s1" status="completed-read" onSend={vi.fn()} onStop={vi.fn()} />,
  );

  const chip = await screen.findByTestId("composer-model");
  expect(chip).toHaveTextContent("Claude Sonnet");

  act(() => {
    useSessionStore.setState({
      modelStates: new Map([["s1", {
        ...state,
        current: { ...state.current!, label: "Sonnet 4.5" },
      }]]),
    });
  });
  expect(chip).toHaveTextContent("Sonnet 4.5");
});

it("当前模型不可用时 chip 保留原值并标警告", async () => {
  const state: ModelState = {
    models: [{ provider: "anthropic", modelId: "claude-sonnet-4" }],
    current: { provider: "relay", modelId: "ghost" },
    thinkingLevels: [],
    currentThinkingLevel: null,
  };
  useSessionStore.setState({ modelStates: new Map([["s1", state]]) });

  render(
    <Composer sessionId="s1" status="completed-read" onSend={vi.fn()} onStop={vi.fn()} />,
  );

  const chip = await screen.findByTestId("composer-model");
  expect(chip).toHaveTextContent("ghost");
  expect(chip).toHaveAttribute("data-unavailable", "true");
});

it("停止请求待确认或状态未知时禁用停止按钮并显示文字状态", () => {
  const onStop = vi.fn();
  const loadModelState = async () => ({
    models: [],
    current: null,
    thinkingLevels: [],
    currentThinkingLevel: null,
  });
  const view = render(
    <Composer
      sessionId="s1"
      status="running"
      onSend={vi.fn()}
      onStop={onStop}
      stopStatus="requested"
      loadModelState={loadModelState}
    />,
  );
  const stopping = screen.getByRole("button", { name: "正在停止" });
  expect(stopping).toBeDisabled();
  fireEvent.click(stopping);
  expect(onStop).not.toHaveBeenCalled();

  view.rerender(
    <Composer
      sessionId="s1"
      status="running"
      onSend={vi.fn()}
      onStop={onStop}
      stopStatus="unknown"
      loadModelState={loadModelState}
    />,
  );
  expect(screen.getByRole("button", { name: "停止状态未知" })).toBeDisabled();
});

it("发送与停止使用图标按钮并保留可访问名称", () => {
  const { textarea } = setup();
  fireEvent.change(textarea, { target: { value: "图标" } });

  const send = screen.getByRole("button", { name: "发送" });
  expect(send).toHaveAccessibleName("发送");
  expect(send).toHaveAttribute("title", "发送");
  expect(send.querySelector("svg")).not.toBeNull();
  expect(send.textContent).toBe("");
});

it("运行中改用停止图标，停止请求待确认时改回文字状态", () => {
  const loadModelState = async () => ({
    models: [],
    current: null,
    thinkingLevels: [],
    currentThinkingLevel: null,
  });
  const view = render(
    <Composer
      sessionId="s1"
      status="running"
      onSend={vi.fn()}
      onStop={vi.fn()}
      loadModelState={loadModelState}
    />,
  );

  const stop = screen.getByRole("button", { name: "停止" });
  expect(stop).toHaveAttribute("title", "停止");
  expect(stop.querySelector("svg")).not.toBeNull();
  expect(stop.textContent).toBe("");

  view.rerender(
    <Composer
      sessionId="s1"
      status="running"
      onSend={vi.fn()}
      onStop={vi.fn()}
      stopStatus="requested"
      loadModelState={loadModelState}
    />,
  );
  const stopping = screen.getByRole("button", { name: "正在停止" });
  expect(stopping).toBeDisabled();
  expect(stopping.textContent).toBe("正在停止");
});

it("连接未打开时禁用发送入口", () => {
  const onSend = vi.fn();
  render(
    <Composer
      sessionId="s1"
      status="completed-read"
      onSend={onSend}
      onStop={vi.fn()}
      connected={false}
      loadModelState={async () => ({
        models: [],
        current: null,
        thinkingLevels: [],
        currentThinkingLevel: null,
      })}
    />,
  );
  fireEvent.change(screen.getByPlaceholderText(/输入消息/), { target: { value: "离线" } });
  expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
});

it("传入 contextUsage 时在发送键左侧渲染上下文环", () => {
  setup({ contextUsage: { tokens: 50000, contextWindow: 200000, percent: 25 } });
  const ring = screen.getByRole("button", { name: /上下文/ });
  expect(ring).toBeInTheDocument();
  // 环在发送键之前（DOM 顺序即视觉顺序）。
  const send = screen.getByRole("button", { name: "发送" });
  expect(ring.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("粘贴图片后出现 64px 缩略图与删除按钮", async () => {
  setCurrentModel(visionModel);
  const { textarea } = setup();
  fireEvent.paste(textarea, { clipboardData: { files: [imageFile("a.png")] } });

  const img = await screen.findByAltText("已添加的图片");
  expect(img).toHaveAttribute("src", "blob:test-a.png");
  expect(img).toHaveClass("size-16");

  const remove = screen.getByRole("button", { name: "移除图片" });
  fireEvent.click(remove);
  expect(screen.queryByAltText("已添加的图片")).not.toBeInTheDocument();
});

it("点回形针触发隐藏的 file 输入", () => {
  setCurrentModel(visionModel);
  const clickSpy = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
  try {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "添加图片" }));
    expect(clickSpy).toHaveBeenCalledTimes(1);
  } finally {
    clickSpy.mockRestore();
  }
});

it("超过 4 张时截断并提示", async () => {
  setCurrentModel(visionModel);
  const { textarea } = setup();
  const files = ["a", "b", "c", "d", "e"].map((name) => imageFile(`${name}.png`));
  fireEvent.paste(textarea, { clipboardData: { files } });

  expect(await screen.findByRole("status")).toHaveTextContent("一条消息最多 4 张图片");
  await waitFor(() => expect(screen.getAllByAltText("已添加的图片")).toHaveLength(4));
});

it("文字为空但有图也允许发送，图片随消息一起发出", async () => {
  setCurrentModel(visionModel);
  const { onSend, textarea } = setup();
  fireEvent.paste(textarea, { clipboardData: { files: [imageFile("a.png")] } });
  await screen.findByAltText("已添加的图片");

  const send = screen.getByRole("button", { name: "发送" });
  expect(send).not.toBeDisabled();
  fireEvent.click(send);

  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  const [text, images] = onSend.mock.calls[0] as [string, ImageInput[]];
  expect(text).toBe("");
  expect(images).toHaveLength(1);
  expect(images[0]).toMatchObject({ mimeType: "image/png" });
  expect(images[0].data).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
  expect(screen.queryByAltText("已添加的图片")).not.toBeInTheDocument();
});

it("发送失败时保留附件与提示", async () => {
  setCurrentModel(visionModel);
  const onSend = vi.fn(() => false);
  const { textarea } = setup({ onSend });
  fireEvent.paste(textarea, { clipboardData: { files: [imageFile("a.png")] } });
  await screen.findByAltText("已添加的图片");

  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(screen.getByAltText("已添加的图片")).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("未连接，消息未发送");
});

it("模型不支持图片时禁用回形针并提示", async () => {
  const state: ModelState = {
    models: [{ provider: "anthropic", modelId: "text-only", input: ["text"] }],
    current: { provider: "anthropic", modelId: "text-only", input: ["text"] },
    thinkingLevels: [],
    currentThinkingLevel: null,
  };
  useSessionStore.setState({ modelStates: new Map([["s1", state]]) });

  render(<Composer sessionId="s1" status="completed-read" onSend={vi.fn()} onStop={vi.fn()} />);

  const paperclip = await screen.findByRole("button", { name: "添加图片" });
  expect(paperclip).toBeDisabled();
  expect(paperclip).toHaveAttribute("title", "当前模型不支持图片");
});

it("两批压缩重叠时为第一批预留名额，仅追加四张", async () => {
  setCurrentModel(visionModel);
  const { textarea } = setup();
  const pending = deferred<void>();
  const compress = imageAttachMock.compressImage.getMockImplementation()!;
  imageAttachMock.compressImage.mockImplementation(async (file: File) => {
    if (file.name.startsWith("first")) await pending.promise;
    return compress(file);
  });

  fireEvent.paste(textarea, { clipboardData: { files: [imageFile("first-a"), imageFile("first-b"), imageFile("first-c")] } });
  fireEvent.drop(textarea, { dataTransfer: { files: [imageFile("second-a"), imageFile("second-b")] } });
  await act(async () => pending.resolve());

  expect(imageAttachMock.compressImage).toHaveBeenCalledTimes(4);
  expect(screen.getAllByAltText("已添加的图片").map((img) => img.getAttribute("src"))).toEqual([
    "blob:test-first-a", "blob:test-first-b", "blob:test-first-c", "blob:test-second-a",
  ]);
  expect(screen.getByRole("status")).toHaveTextContent("一条消息最多 4 张图片");
});

it("同批图片逆序压缩完成时，缩略图和发送仍按导入顺序", async () => {
  setCurrentModel(visionModel);
  const { container, onSend } = setup();
  const firstPage = new File(["1"], "page-1.png", { type: "image/png" });
  const secondPage = new File(["2"], "page-2.png", { type: "image/png" });
  const pending = deferred<void>();
  const compress = imageAttachMock.compressImage.getMockImplementation()!;
  imageAttachMock.compressImage.mockImplementationOnce(async (file: File) => {
    await pending.promise;
    return compress(file);
  });

  const fileInput = container.querySelector('input[type="file"]')!;
  fireEvent.change(fileInput, { target: { files: [firstPage, secondPage] } });
  expect(await screen.findByAltText("已添加的图片")).toHaveAttribute("src", "blob:test-page-2.png");
  const send = screen.getByRole("button", { name: "发送" });
  fireEvent.click(send);
  expect(onSend).not.toHaveBeenCalled();

  await act(async () => pending.resolve());
  const previews = screen.getAllByAltText("已添加的图片").map((img) => img.getAttribute("src"));
  await act(async () => { fireEvent.click(send); });
  expect(onSend).toHaveBeenCalledExactlyOnceWith("", [
    { mimeType: "image/png", data: "MQ==" },
    { mimeType: "image/png", data: "Mg==" },
  ], undefined, [firstPage, secondPage]);
  expect(previews).toEqual(["blob:test-page-1.png", "blob:test-page-2.png"]);
});

it("发送编码期间由 ChatView 切换到已就绪的新会话，旧图文不会调用发送", async () => {
  setCurrentModel(visionModel);
  setCurrentModel(visionModel, "s2");
  const onSend = vi.fn();
  const chat = (sessionId: string) => <ChatView sessionId={sessionId} expectedSessionId={sessionId} entries={[]} onSend={onSend} />;
  const { rerender } = render(chat("s1"));
  const textarea = screen.getByRole("textbox", { name: "输入消息" });
  fireEvent.change(textarea, { target: { value: "旧会话草稿" } });
  const bytes = delayEncoding(textarea);
  await screen.findByAltText("已添加的图片");
  fireEvent.keyDown(textarea, { key: "Enter" });

  rerender(chat("s2"));
  fireEvent.change(screen.getByRole("textbox", { name: "输入消息" }), { target: { value: "新会话草稿" } });
  await act(async () => bytes.resolve(new Uint8Array([1]).buffer));

  expect(onSend).not.toHaveBeenCalled();
  expect(localStorage.getItem(DRAFT_KEY)).toBe("旧会话草稿");
  expect(localStorage.getItem("m-pi:draft:s2")).toBe("新会话草稿");
});

it("编码期间锁定重复提交，原图发送成功后保留新增附件", async () => {
  setCurrentModel(visionModel);
  const { textarea, onSend } = setup();
  const bytes = delayEncoding(textarea);
  await screen.findByAltText("已添加的图片");
  fireEvent.change(textarea, { target: { value: "原始文字" } });
  fireEvent.keyDown(textarea, { key: "Enter" });
  fireEvent.keyDown(textarea, { key: "Enter" });
  pasteImage(textarea, imageFile("later.png"));
  await waitFor(() => expect(screen.getAllByAltText("已添加的图片")).toHaveLength(2));
  await act(async () => bytes.resolve(new Uint8Array([1]).buffer));

  expect(onSend).toHaveBeenCalledExactlyOnceWith("原始文字", [{ mimeType: "image/png", data: "AQ==" }], undefined, [expect.any(Blob)]);
  expect(screen.getByAltText("已添加的图片")).toHaveAttribute("src", "blob:test-later.png");
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:test-sending.png");
});

it.each(["编辑草稿", "移除待发送的图片"])("编码期间%s使发送快照失效", async (change) => {
  setCurrentModel(visionModel);
  const { textarea, onSend } = setup();
  const bytes = delayEncoding(textarea);
  await screen.findByAltText("已添加的图片");
  fireEvent.change(textarea, { target: { value: "原始文字" } });
  fireEvent.keyDown(textarea, { key: "Enter" });
  if (change === "编辑草稿") fireEvent.change(textarea, { target: { value: "新文字" } });
  else fireEvent.click(screen.getByRole("button", { name: "移除图片" }));
  await act(async () => bytes.resolve(new Uint8Array([1]).buffer));

  expect(onSend).not.toHaveBeenCalled();
  expect(localStorage.getItem(DRAFT_KEY)).toBe(change === "编辑草稿" ? "新文字" : "原始文字");
});

it("卸载后完成的压缩立即回收生成的预览 URL", async () => {
  setCurrentModel(visionModel);
  const { textarea, unmount } = setup();
  const pending = deferred<void>();
  const compress = imageAttachMock.compressImage.getMockImplementation()!;
  imageAttachMock.compressImage.mockImplementationOnce(async (file: File) => {
    await pending.promise;
    return compress(file);
  });
  pasteImage(textarea, imageFile("late.png"));
  unmount();
  await act(async () => pending.resolve());

  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:test-late.png");
});

it("模型缺省 input 时禁用选择，也拦截粘贴和拖放", () => {
  setCurrentModel({ provider: "test", modelId: "unspecified" });
  const { textarea } = setup();
  pasteImage(textarea, imageFile("paste.png"));
  fireEvent.drop(textarea, { dataTransfer: { files: [imageFile("drop.png")] } });

  expect(imageAttachMock.compressImage).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "添加图片" })).toBeDisabled();
  expect(screen.getByRole("status")).toHaveTextContent("当前模型不支持图片");
});

it("带图切换到纯文本模型后，保留草稿并提示移除图片或切回", async () => {
  setCurrentModel(visionModel);
  const { textarea, onSend } = setup();
  pasteImage(textarea, imageFile("a.png"));
  await screen.findByAltText("已添加的图片");
  fireEvent.change(textarea, { target: { value: "保留文字" } });
  act(() => setCurrentModel({ provider: "test", modelId: "text-only", input: ["text"] }));
  await act(async () => { fireEvent.keyDown(textarea, { key: "Enter" }); });

  expect(onSend).not.toHaveBeenCalled();
  expect(screen.getByRole("status")).toHaveTextContent(/移除图片.*切换/);
  expect(screen.getByAltText("已添加的图片")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "移除图片" }));
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(onSend).toHaveBeenCalledExactlyOnceWith("保留文字");
});

it("编码期间切换到纯文本模型会阻止提交", async () => {
  setCurrentModel(visionModel);
  const { textarea, onSend } = setup();
  const bytes = delayEncoding(textarea);
  await screen.findByAltText("已添加的图片");
  fireEvent.keyDown(textarea, { key: "Enter" });
  act(() => setCurrentModel({ provider: "test", modelId: "text-only", input: ["text"] }));
  await act(async () => bytes.resolve(new Uint8Array([1]).buffer));

  expect(onSend).not.toHaveBeenCalled();
  expect(screen.getByAltText("已添加的图片")).toBeInTheDocument();
});

it.each([
  { label: "技能", source: "skill", name: "/skill:describe" },
  { label: "提示模板", source: "prompt", name: "/review" },
] as const)("从面板选择「$label」并按 Enter 提交时带上图片", async ({ source, name }) => {
  setCurrentModel(visionModel);
  const onRunCommand = vi.fn();
  const { textarea, onSend } = setup({ commands: [{ name, source }], onRunCommand });
  pasteImage(textarea, new File(["1"], "scan.png", { type: "image/png" }));
  await screen.findByAltText("已添加的图片");

  fireEvent.change(textarea, { target: { value: "/" } });
  fireEvent.click(screen.getByRole("option", { name }));
  expect(textarea.value).toBe(`${name} `);
  expect(onSend).not.toHaveBeenCalled();
  const prompt = `${textarea.value}看这张图`;
  fireEvent.change(textarea, { target: { value: prompt } });
  await act(async () => { fireEvent.keyDown(textarea, { key: "Enter" }); });

  expect(onSend).toHaveBeenCalledExactlyOnceWith(prompt, [{ mimeType: "image/png", data: "MQ==" }], undefined, [expect.any(Blob)]);
  expect(onRunCommand).not.toHaveBeenCalled();
  expect(textarea.value).toBe("");
  expect(screen.queryByAltText("已添加的图片")).not.toBeInTheDocument();
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:test-scan.png");
});

it("暂存图片时手输 /model 仍打开模型选择器并保留附件", async () => {
  setCurrentModel(visionModel);
  const onOpenModel = vi.fn();
  const { textarea, onSend } = setup({ onOpenModel });
  pasteImage(textarea, imageFile("a.png"));
  await screen.findByAltText("已添加的图片");
  fireEvent.change(textarea, { target: { value: "/model" } });
  // 点击发送直接覆盖提交路由，避免被命令面板的 Enter 选择处理短路。
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "发送" })); });

  expect(onOpenModel).toHaveBeenCalledWith(expect.any(Object), "models");
  expect(onSend).not.toHaveBeenCalled();
  expect(textarea.value).toBe("");
  expect(screen.getByAltText("已添加的图片")).toBeInTheDocument();
});
