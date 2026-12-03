// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatEntry, SessionSnapshot } from "../../src/shared/session.js";
import { ChatRowView } from "../../client/src/components/ChatEntryView.js";
import { ChatView } from "../../client/src/components/ChatView.js";
import { Composer } from "../../client/src/components/Composer.js";
import { forgetLocalImages, localImageBlobs, localImageUrls, rememberLocalImages } from "../../client/src/lib/session-images.js";
import type { ChatRow } from "../../client/src/lib/chat-rows.js";
import { QUEUE_REQUEST_TIMEOUT_MS, SUBMISSION_FEEDBACK_TTL_MS, useSessionStore, viewFromSnapshot } from "../../client/src/store/session.js";

import { useAppStore } from "../../client/src/store/app.js";
import { createSessionSocket } from "../../client/src/lib/socket.js";
import type { ClientMessage, ServerMessage } from "../../src/shared/ws.js";

vi.mock("../../client/src/lib/socket.js", () => ({ createSessionSocket: vi.fn() }));

function queuedRow(): ChatRow {
  return {
    kind: "entry",
    id: "user-c2",
    entry: { id: "user-c2", type: "user", text: "排队的消息", queued: true },
  };
}

function imageEntry(): ChatEntry {
  return {
    id: "user-img",
    type: "user",
    text: "看图",
    images: [{ mimeType: "image/png", bytes: 4 }],
    imageRef: "ref-1",
  };
}

beforeEach(() => {
  localStorage.clear();
  useSessionStore.getState().disconnect();
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: vi.fn((_blob: Blob) => `blob:local-${Math.random()}`),
  });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
});

it("排队气泡是虚线、带徽标、有立即发与撤回", async () => {
  const promote = vi.fn();
  const withdraw = vi.fn();
  render(
    <ChatRowView
      sessionId="s1"
      row={queuedRow()}
      expanded={new Set()}
      onToggle={() => {}}
      onPromote={promote}
      onWithdraw={withdraw}
    />,
  );

  expect(screen.getByText("排队中")).toBeInTheDocument();
  const bubble = screen.getByText("排队中").closest("article")!;
  expect(bubble.className).toContain("border-dashed");

  await userEvent.click(screen.getByRole("button", { name: "立即发" }));
  expect(promote).toHaveBeenCalledWith("user-c2");
  await userEvent.click(screen.getByRole("button", { name: "撤回排队消息" }));
  expect(withdraw).toHaveBeenCalledWith("user-c2");
});

it("运行中输入框可编辑，右下角是排队与停止两个按钮", () => {
  render(
    <Composer
      sessionId="s1"
      status="running"
      onSend={vi.fn()}
      onStop={vi.fn()}
      loadModelState={async () => ({ models: [], current: null, thinkingLevels: [], currentThinkingLevel: null })}
    />,
  );

  expect(screen.getByLabelText("输入消息")).not.toHaveAttribute("readonly");
  expect(screen.getByRole("button", { name: "排队发送" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "停止" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "发送" })).toBeNull();
});

it("运行中按 Enter 走排队发送", () => {
  const onSend = vi.fn();
  render(
    <Composer
      sessionId="s1"
      status="running"
      onSend={onSend}
      onStop={vi.fn()}
      loadModelState={async () => ({ models: [], current: null, thinkingLevels: [], currentThinkingLevel: null })}
    />,
  );
  const textarea = screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement;

  fireEvent.change(textarea, { target: { value: "hi" } });
  fireEvent.keyDown(textarea, { key: "Enter" });

  expect(onSend).toHaveBeenCalledWith("hi", undefined, "queue");
});

it("用户气泡渲染图片，本地对象 URL 优先", () => {
  rememberLocalImages("user-img", [new Blob(["x"], { type: "image/png" })]);
  render(
    <ChatRowView
      sessionId="s1"
      row={{ kind: "entry", id: "user-img", entry: imageEntry() }}
      expanded={new Set()}
      onToggle={() => {}}
    />,
  );

  const image = screen.getByRole("img") as HTMLImageElement;
  expect(image.src).toMatch(/^blob:/);
});

it("子代理行与输入区之间有留白", () => {
  render(
    <ChatView
      sessionId="s1"
      expectedSessionId="s1"
      entries={[]}
      onSend={() => undefined}
      subagents={[{ id: "a", agent: "explorer" }]}
    />,
  );

  const activity = screen.getByTestId("subagent-activity");
  const wrapper = activity.parentElement!;
  expect(wrapper.className).toContain("pt-[11px]");
  expect(wrapper.className).toContain("pb-[10px]");
});


afterEach(() => {
  useSessionStore.getState().disconnect();
  forgetLocalImages("user-img");
});

const imageModel = {
  models: [], current: { provider: "test", modelId: "image", input: ["image" as const] },
  thinkingLevels: [], currentThinkingLevel: null,
};

function sessionHarness(entries: ChatEntry[] = []) {
  const sent: ClientMessage[] = [];
  const snapshot: SessionSnapshot = {
    sessionId: "s1", revision: 1, entries,
    state: {
      status: "running", title: "会话", lastActivityAt: "", lastCompletedAt: null,
      lastReadAt: null, error: null, needsAction: false,
    },
    commands: [], pendingExtensions: [],
  };
  let onStatus: Parameters<typeof createSessionSocket>[0]["onStatus"];
  vi.mocked(createSessionSocket).mockImplementation((handlers) => {
    onStatus = handlers.onStatus;
    return {
      connect() {}, close() {}, subscribe() {}, unsubscribe() {},
      send(message) { sent.push(message); return true; },
    };
  });
  useSessionStore.setState({
    visibleId: "s1", connection: "open",
    views: new Map([["s1", viewFromSnapshot(snapshot)]]),
    modelStates: new Map([["s1", imageModel], ["s2", imageModel]]),
  });
  const store = useSessionStore.getState();
  function receive(message: ServerMessage) {
    act(() => store.handleMessage(message));
  }
  function withdraw(entryId: string, data: { text: string; imageCount: number }, beforeReceipt?: () => void) {
    act(() => store.withdrawQueued(entryId));
    const request = sent.find((message) => message.type === "queue.withdraw")!;
    beforeReceipt?.();
    receive({ type: "commandResult", sessionId: "s1", requestId: request.requestId, ok: true, data });
  }
  function composer(sessionId = "s1", onStop = vi.fn(), status = snapshot.state.status) {
    return <Composer key={sessionId} sessionId={sessionId} status={status} onSend={store.sendMessage} onStop={onStop} />;
  }
  return {
    sent, receive, withdraw, composer, snapshot,
    status: (value: Parameters<typeof onStatus>[0]) => act(() => onStatus(value)),
  };
}

function queuedImage(text: string): ChatEntry {
  return { ...imageEntry(), id: "user-withdraw-image", text, queued: true, imageRef: undefined };
}

it.each(["撤回的文字", ""])("同标签页撤回图文或纯图（%j），删除气泡补丁先到也能恢复 Blob", (text) => {
  const entry = queuedImage(text);
  const { composer, receive, sent, withdraw } = sessionHarness();
  const blob = new Blob(["image data"], { type: "image/png" });
  const submission = useSessionStore.getState().sendMessage(text, [{ mimeType: "image/png", data: "eA==" }], "queue", [blob]);
  const trackedEntry = { ...entry, id: `user-${sent.find((message) => message.type === "prompt")!.clientMessageId}` };
  receive({ type: "patch", protocolVersion: 3, sessionId: "s1", baseRevision: 1, revision: 2, ops: [{ op: "entry.upsert", entry: trackedEntry }] });
  expect(submission).toBe(trackedEntry.id);
  const bubbleUrl = localImageUrls(trackedEntry.id)![0];
  render(composer());
  const input = screen.getByRole("textbox");
  if (text !== "") fireEvent.change(input, { target: { value: "正在写" } });
  withdraw(trackedEntry.id, { text, imageCount: 1 }, () => {
    receive({ type: "patch", protocolVersion: 3, sessionId: "s1", baseRevision: 2, revision: 3, ops: [{ op: "entry.remove", id: trackedEntry.id }] });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(bubbleUrl);
  });
  expect(input).toHaveValue(text === "" ? "" : `正在写\n${text}`);
  expect(input).toHaveFocus();
  expect(screen.getByAltText("已添加的图片")).toBeInTheDocument();
  expect(URL.createObjectURL).toHaveBeenLastCalledWith(blob);
  expect(screen.queryByText(/图片已丢弃/)).not.toBeInTheDocument();
});

it("撤回没有本地副本的图片时按回执的 imageCount 提示", () => {
  const { composer, withdraw } = sessionHarness();
  render(composer());
  withdraw("user-remote", { text: "从别处发的", imageCount: 2 });
  expect(screen.getByRole("textbox")).toHaveValue("从别处发的");
  expect(screen.getByRole("status")).toHaveTextContent("2 张图片已丢弃");
});

it("服务器拒绝第六条图文消息时保留原输入，在 composer 提示，停止按钮仍可用", async () => {
  // 本地仅看到四条，第五条可能来自另一客户端。服务端拒绝仍须保留草稿。
  const entries = Array.from({ length: 4 }, (_, i): ChatEntry => ({ id: `user-${i}`, type: "user", text: `排队 ${i}`, queued: true }));
  const { composer, receive, sent } = sessionHarness(entries);
  const stop = vi.fn();
  render(composer("s1", stop));
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "第六条" } });
  fireEvent.paste(input, { clipboardData: { files: [new File(["gif"], "test.gif", { type: "image/gif" })] } });
  await screen.findByAltText("已添加的图片");
  fireEvent.click(screen.getByRole("button", { name: "排队发送" }));
  await waitFor(() => expect(sent.some((message) => message.type === "prompt")).toBe(true));
  const prompt = sent.find((message) => message.type === "prompt")!;
  const bubbleUrl = localImageUrls(`user-${prompt.clientMessageId}`)![0];
  fireEvent.click(screen.getByRole("button", { name: "停止" }));
  expect(stop).toHaveBeenCalledOnce();
  const notice = "本轮已排 5 条，等一条发完再加";
  receive({ type: "error", code: "internal", sessionId: "s1", requestId: prompt.clientMessageId!, message: notice });
  expect(input).toHaveValue("第六条");
  expect(screen.getByAltText("已添加的图片")).toBeInTheDocument();
  expect(await within(screen.getByTestId("composer")).findByRole("status")).toHaveTextContent(notice);
  expect(useSessionStore.getState().error).toBeNull();
  expect(localImageUrls(`user-${prompt.clientMessageId}`)).toBeUndefined();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith(bubbleUrl);
});

it.each([false, true])("普通提交被拒仍保留输入（空闲回退乐观行：%s）", async (fallback) => {
  const { composer, receive, sent } = sessionHarness();
  render(composer("s1", vi.fn(), fallback ? "running" : "completed-read"));
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "原草稿" } });
  fireEvent.keyDown(input, { key: "Enter" });
  const prompt = sent.find((message) => message.type === "prompt")!;
  expect(prompt.send).toBe(fallback ? "queue" : undefined);
  if (fallback) {
    receive({ type: "patch", protocolVersion: 3, sessionId: "s1", baseRevision: 1, revision: 2, ops: [{
      op: "entry.upsert", entry: { id: `user-${prompt.clientMessageId}`, type: "user", text: "原草稿", promptPending: true },
    }] });
    // Give any mistaken success callback a chance to clear the input before the error arrives.
    await act(async () => {});
  }
  expect(input).toHaveValue("原草稿");
  const message = fallback ? "pi 拒绝了消息" : "本轮已排 5 条，等一条发完再加";
  receive({ type: "error", code: "internal", sessionId: "s1", requestId: prompt.clientMessageId!, message });
  expect(await within(screen.getByTestId("composer")).findByRole("status")).toHaveTextContent(message);
  expect(input).toHaveValue("原草稿");
  expect(useSessionStore.getState().error).toBeNull();
});

it("空闲发送确认只清理提交时的草稿，等待期间的新文字仍保留", () => {
  const { composer, receive, sent } = sessionHarness();
  render(composer("s1", vi.fn(), "completed-read"));
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "原草稿" } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  const prompt = sent.find((message) => message.type === "prompt")!;
  const entry: ChatEntry = { id: `user-${prompt.clientMessageId}`, type: "user", text: "原草稿" };
  fireEvent.change(input, { target: { value: "下一条草稿" } });
  receive({ type: "patch", protocolVersion: 3, sessionId: "s1", baseRevision: 1, revision: 2, ops: [{ op: "entry.upsert", entry }] });
  expect(input).toHaveValue("下一条草稿");
  expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
  expect(localStorage.getItem("m-pi:draft:s1")).toBe("下一条草稿");
});

async function submitImageOnly(sent: ClientMessage[]) {
  fireEvent.paste(screen.getByRole("textbox"), {
    clipboardData: { files: [new File(["gif"], "test.gif", { type: "image/gif" })] },
  });
  await screen.findByAltText("已添加的图片");
  fireEvent.click(screen.getByRole("button", { name: "排队发送" }));
  await waitFor(() => expect(sent.some((message) => message.type === "prompt")).toBe(true));
  return sent.find((message) => message.type === "prompt")!;
}

it("图片提交被拒时返回原会话仍可见附件与提示", async () => {
  const { composer, receive, sent } = sessionHarness();
  const { rerender } = render(composer());
  const prompt = await submitImageOnly(sent);
  const [blob] = localImageBlobs(`user-${prompt.clientMessageId}`)!;
  act(() => useSessionStore.setState({ visibleId: "s2" }));
  rerender(composer("s2"));
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "另一会话的草稿" } });
  receive({ type: "error", code: "internal", sessionId: "s1", requestId: prompt.clientMessageId!, message: "原会话拒绝了这张图" });
  expect(input).toHaveValue("另一会话的草稿");
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  act(() => useSessionStore.setState({ visibleId: "s1" }));
  rerender(composer());
  expect(await screen.findByRole("status")).toHaveTextContent("原会话拒绝了这张图");
  expect(screen.getAllByAltText("已添加的图片")).toHaveLength(1);
  expect(URL.createObjectURL).toHaveBeenLastCalledWith(blob);
});

it("断线后快照确认排队接受，撤回仍恢复同一 Blob", async () => {
  const { composer, receive, sent, snapshot, status, withdraw } = sessionHarness();
  render(composer());
  const prompt = await submitImageOnly(sent);
  const entry = { ...queuedImage(""), id: `user-${prompt.clientMessageId}` };
  const [blob] = localImageBlobs(entry.id)!;
  const [url] = localImageUrls(entry.id)!;
  status("reconnecting");
  expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
  expect(localImageUrls(entry.id)).toBeUndefined();
  expect(localImageBlobs(entry.id)).toEqual([blob]);
  status("open");
  receive({ ...snapshot, type: "snapshot", protocolVersion: 3 });
  // A snapshot can precede the result of a request still being handled on the server.
  expect(screen.getByAltText("已添加的图片")).toBeInTheDocument();
  expect(localImageBlobs(entry.id)).toEqual([blob]);
  receive({ ...snapshot, type: "snapshot", protocolVersion: 3, revision: 2, entries: [entry] });
  await waitFor(() => expect(screen.queryByAltText("已添加的图片")).not.toBeInTheDocument());
  expect(localImageBlobs(entry.id)).toEqual([blob]);
  withdraw(entry.id, { text: "", imageCount: 1 });
  expect(screen.getByAltText("已添加的图片")).toBeInTheDocument();
  expect(URL.createObjectURL).toHaveBeenLastCalledWith(blob);
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it("从会话列表移除时清理未消费的撤回反馈和气泡 Blob", async () => {
  const { sent, receive, withdraw } = sessionHarness();
  const oldSessions = useAppStore.getState().sessions;
  const summary = { id: "s1" } as (typeof oldSessions)[number];
  const blob = new Blob(["gif"], { type: "image/gif" });
  useAppStore.setState({ sessions: [summary] });
  try {
    const store = useSessionStore.getState();
    store.sendMessage("", [{ mimeType: "image/gif", data: "eA==" }], "queue", [blob]);
    const entry = { ...queuedImage(""), id: `user-${sent.find((message) => message.type === "prompt")!.clientMessageId}` };
    receive({ type: "patch", protocolVersion: 3, sessionId: "s1", baseRevision: 1, revision: 2, ops: [{ op: "entry.upsert", entry }] });
    withdraw(entry.id, { text: "", imageCount: 1 }, () => {
      useSessionStore.setState({ visibleId: "s2" });
    });
    expect(useSessionStore.getState().queueFeedback.get("s1")).toHaveLength(1);
    // Another request from the same session is still in flight when the list drops it.
    act(() => {
      useSessionStore.setState({ visibleId: "s1" });
      store.sendMessage("", [{ mimeType: "image/gif", data: "eA==" }], "queue", [blob]);
      useSessionStore.setState({ visibleId: "s2" });
    });
    const lastPrompt = sent.filter((message) => message.type === "prompt").at(-1)!;
    const pendingId = `user-${lastPrompt.clientMessageId}`;
    expect(localImageBlobs(pendingId)).toEqual([blob]);
    useAppStore.setState({ sessions: [] });
    expect(useSessionStore.getState().submissions.has("s1")).toBe(false);
    expect(localImageBlobs(pendingId)).toBeUndefined();
    receive({ type: "error", code: "internal", sessionId: "s1", requestId: lastPrompt.clientMessageId!, message: "迟到的拒绝" });
    expect(useSessionStore.getState().submissions.has("s1")).toBe(false);
    expect(useSessionStore.getState().queueFeedback.has("s1")).toBe(false);
    expect(localImageBlobs(entry.id)).toBeUndefined();
    expect(localImageUrls(entry.id)).toBeUndefined();
  } finally {
    useAppStore.setState({ sessions: oldSessions });
  }
});

it("无人消费的撤回反馈、超时提交和被淘汰的气泡副本均有期限", () => {
  vi.useFakeTimers();
  try {
    const { sent, receive, withdraw } = sessionHarness();
    const store = useSessionStore.getState();
    const blob = new Blob(["gif"], { type: "image/gif" });
    const images = [{ mimeType: "image/gif" as const, data: "eA==" }];
    const queuedId = store.sendMessage("", images, "queue", [blob]);
    expect(queuedId).toEqual(expect.any(String));
    const queued = { ...queuedImage(""), id: queuedId as string };
    receive({ type: "patch", protocolVersion: 3, sessionId: "s1", baseRevision: 1, revision: 2, ops: [{ op: "entry.upsert", entry: queued }] });
    withdraw(queued.id, { text: "撤回", imageCount: 1 });
    expect(useSessionStore.getState().queueFeedback.get("s1")).toEqual([{ blobs: [blob], imageCount: 1, focus: true }]);
    const timedOut = store.sendMessage("", images, "queue", [blob]) as string;
    act(() => vi.advanceTimersByTime(QUEUE_REQUEST_TIMEOUT_MS));
    const prompt = sent.filter((message) => message.type === "prompt").at(-1)!;
    receive({ type: "error", code: "internal", sessionId: "s1", requestId: prompt.clientMessageId!, message: "迟到的拒绝" });
    expect(useSessionStore.getState().submissions.get("s1")?.outcome).toEqual({ notice: "等待发送确认超时，结果未知" });
    expect(localImageBlobs(timedOut)).toBeUndefined();
    receive({ type: "patch", protocolVersion: 3, sessionId: "s1", baseRevision: 2, revision: 3, ops: [{ op: "state.patch", state: { status: "completed-read" } }] });
    store.touchHot("s1");
    useSessionStore.setState({ visibleId: "s7" });
    for (const session of ["s2", "s3", "s4", "s5", "s6", "s7"]) store.touchHot(session);
    expect(useSessionStore.getState().views.has("s1")).toBe(false);
    expect(localImageUrls(queued.id)).toBeUndefined();
    expect(localImageBlobs(queued.id)).toEqual([blob]);
    act(() => vi.advanceTimersByTime(SUBMISSION_FEEDBACK_TTL_MS));
    expect(useSessionStore.getState().submissions.has("s1")).toBe(false);
    expect(useSessionStore.getState().queueFeedback.has("s1")).toBe(false);
    expect(localImageBlobs(queued.id)).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("切换已挂载的 composer 后，撤回回执只更新发起会话的草稿，不抢焦点", () => {
  const { composer, withdraw } = sessionHarness();
  const { rerender } = render(composer());
  const outside = document.createElement("button");
  document.body.append(outside);
  try {
    withdraw("user-c2", { text: "回到 s1", imageCount: 0 }, () => {
      act(() => useSessionStore.setState({ visibleId: "s2" }));
      rerender(composer("s2"));
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "s2 草稿" } });
      outside.focus();
    });
    expect(screen.getByRole("textbox")).toHaveValue("s2 草稿");
    expect(outside).toHaveFocus();
    expect(localStorage.getItem("m-pi:draft:s1")).toBe("回到 s1");
  } finally {
    outside.remove();
  }
});

it("虚拟行滚出窗口后大图仍可用且可用 Esc 关闭", async () => {
  const entries: ChatEntry[] = [imageEntry(), ...Array.from({ length: 239 }, (_, index): ChatEntry => ({
    type: "user", id: `user-scroll-${index}`, text: `消息 ${index}`,
  }))];
  const clientHeight = vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.dataset.testid === "chat-scroll" ? 400 : 0;
  });
  const offsetHeight = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(96);
  try {
    render(<ChatView sessionId="s1" expectedSessionId="s1" entries={entries} />);
    const feed = screen.getByTestId("chat-scroll");
    fireEvent.scroll(feed, { target: { scrollTop: 0 } });
    const trigger = await screen.findByRole("button", { name: "图片 1" });
    await userEvent.click(trigger);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.scroll(feed, { target: { scrollTop: 12_000 } });
    await waitFor(() => expect(screen.queryByRole("button", { name: "图片 1" })).not.toBeInTheDocument());
    const dialog = screen.getByRole("dialog");
    expect(feed).not.toContainElement(dialog);
    expect(within(dialog).getByRole("img")).toBeInTheDocument();
    const close = within(dialog).getByRole("button", { name: "关闭图片预览" });
    expect(close).toHaveFocus();
    await userEvent.tab();
    expect(close).toHaveFocus();
    await userEvent.tab({ shift: true });
    expect(close).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(feed).toHaveFocus();
  } finally {
    offsetHeight.mockRestore();
    clientHeight.mockRestore();
  }
});

it("Esc 关闭大图时恢复仍挂载的图片按钮焦点", async () => {
  render(<ChatView sessionId="s1" expectedSessionId="s1" entries={[imageEntry()]} />);
  const trigger = screen.getByRole("button", { name: "图片 1" });
  await userEvent.click(trigger);
  expect(trigger).not.toHaveFocus();
  await userEvent.keyboard("{Escape}");
  expect(trigger).toHaveFocus();
});

it("纯图消息无图片来源时，显示图片数量占位", () => {
  const entry = { ...queuedImage(""), id: "user-unavailable" };
  render(<ChatView sessionId="s1" expectedSessionId="s1" entries={[entry]} />);
  expect(screen.getByText("含 1 张图片")).toBeInTheDocument();
});

it("排队接受后清除已提交内容，回读可用后释放气泡 URL，已打开的大图仍可用", async () => {
  const { composer, receive, sent } = sessionHarness();
  const { rerender } = render(composer());
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "排队图片" } });
  fireEvent.paste(input, { clipboardData: { files: [new File(["gif"], "test.gif", { type: "image/gif" })] } });
  await screen.findByAltText("已添加的图片");
  fireEvent.click(screen.getByRole("button", { name: "排队发送" }));
  await waitFor(() => expect(sent.some((message) => message.type === "prompt")).toBe(true));
  expect(input).toHaveValue("排队图片");
  const prompt = sent.find((message) => message.type === "prompt")!;
  const entry = { ...queuedImage("排队图片"), id: `user-${prompt.clientMessageId}` };
  receive({ type: "patch", protocolVersion: 3, sessionId: "s1", baseRevision: 1, revision: 2, ops: [{ op: "entry.upsert", entry }] });
  await waitFor(() => expect(input).toHaveValue(""));
  expect(screen.queryByAltText("已添加的图片")).not.toBeInTheDocument();
  const chat = (message: ChatEntry) => <ChatView sessionId="s1" expectedSessionId="s1" entries={[message]} />;
  rerender(chat(entry));
  const bubbleUrl = localImageUrls(entry.id)![0];
  expect(screen.getByRole("img")).toHaveAttribute("src", bubbleUrl);
  fireEvent.click(screen.getByRole("button", { name: "图片 1" }));
  const dialog = screen.getByRole("dialog");
  const lightboxUrl = within(dialog).getByRole("img").getAttribute("src");
  expect(lightboxUrl).toMatch(/^blob:/);
  expect(lightboxUrl).not.toBe(bubbleUrl);
  const confirmed = { ...entry, queued: false, imageRef: "persisted" };
  receive({ type: "patch", protocolVersion: 3, sessionId: "s1", baseRevision: 2, revision: 3, ops: [{ op: "entry.upsert", entry: confirmed }] });
  rerender(chat(confirmed));
  expect(URL.revokeObjectURL).toHaveBeenCalledWith(bubbleUrl);
  expect(localImageUrls(entry.id)).toBeUndefined();
  expect(screen.getByRole("button", { name: "图片 1" }).querySelector("img")).toHaveAttribute("src", "/api/sessions/s1/images/persisted/0");
  expect(within(dialog).getByRole("img")).toHaveAttribute("src", lightboxUrl);
  expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(lightboxUrl);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(URL.revokeObjectURL).toHaveBeenCalledWith(lightboxUrl);
});

it("HTTP 图片加载失败时显示图片数量占位", () => {
  render(<ChatView sessionId="s1" expectedSessionId="s1" entries={[{ ...imageEntry(), text: "" }]} />);
  fireEvent.error(screen.getByRole("img"));
  expect(screen.getByText("含 1 张图片")).toBeInTheDocument();
  expect(screen.queryByRole("img")).not.toBeInTheDocument();
});
