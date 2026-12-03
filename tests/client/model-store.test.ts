import { afterEach, expect, it, vi } from "vitest";
import type { ModelProviderInfo, ModelState } from "@shared/session.js";
import type { ClientMessage } from "@shared/ws.js";
import { createSessionStore } from "../../client/src/core/store/session.js";
import type { SessionSocket } from "../../client/src/core/socket.js";

function fakeSocket(sent: ClientMessage[]): SessionSocket {
  return {
    connect: () => {},
    close: () => {},
    send: (message) => { sent.push(message); return true; },
    subscribe: () => {},
    unsubscribe: () => {},
  };
}

function createStore(sent: ClientMessage[] = []) {
  return createSessionStore({ createSocket: () => fakeSocket(sent) });
}

function modelState(currentModelId: string, providers?: ModelProviderInfo[]): ModelState {
  const state: ModelState = {
    models: [{ provider: "relay", modelId: currentModelId, label: currentModelId.toUpperCase() }],
    current: { provider: "relay", modelId: currentModelId },
    thinkingLevels: ["low", "high"],
    currentThinkingLevel: "high",
  };
  if (providers !== undefined) state.providers = providers;
  return state;
}

function lastSent<T extends ClientMessage["type"]>(
  sent: ClientMessage[],
  type: T,
): Extract<ClientMessage, { type: T }> {
  const message = [...sent].reverse().find((item) => item.type === type);
  if (message === undefined) throw new Error(`未发送 ${type}`);
  return message as Extract<ClientMessage, { type: T }>;
}

const PROVIDERS: ModelProviderInfo[] = [
  { id: "relay", name: "Relay", managed: true },
];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("setModel 在收到 modelState 前不更新；收到回执后 resolve", async () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  store.setState({ connection: "open" });

  const pending = store.getState().setModel("s1", "relay", "m1");
  expect(store.getState().modelStates.get("s1")?.current?.modelId).not.toBe("m1");

  const request = lastSent(sent, "setModel");
  expect(request).toMatchObject({ sessionId: "s1", provider: "relay", modelId: "m1" });
  expect(typeof request.requestId).toBe("string");

  store.getState().handleMessage({
    type: "modelState",
    sessionId: "s1",
    requestId: request.requestId,
    state: modelState("m1"),
  });

  await expect(pending).resolves.toMatchObject({ current: { modelId: "m1" } });
  expect(store.getState().modelStates.get("s1")?.current?.modelId).toBe("m1");
});

it("setThinkingLevel 使用同一套回执机制并合并 providers", async () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  store.setState({ connection: "open" });
  store.setState({ modelStates: new Map([["s1", modelState("m1", PROVIDERS)]]) });

  const pending = store.getState().setThinkingLevel("s1", "low");
  const request = lastSent(sent, "setThinkingLevel");
  expect(typeof request.requestId).toBe("string");

  // hub 直接读 manager.getModelState，回执不带 providers。
  store.getState().handleMessage({
    type: "modelState",
    sessionId: "s1",
    requestId: request.requestId,
    state: modelState("m1"),
  });

  await expect(pending).resolves.toMatchObject({ currentThinkingLevel: "high" });
  expect(store.getState().modelStates.get("s1")?.providers).toEqual(PROVIDERS);
});

it("同一 requestId 的 error 会 reject，且不推进本地状态", async () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  store.setState({ connection: "open" });
  store.setState({ modelStates: new Map([["s1", modelState("old")]]) });

  const pending = store.getState().setModel("s1", "relay", "m1");
  const request = lastSent(sent, "setModel");

  store.getState().handleMessage({
    type: "error",
    sessionId: "s1",
    code: "internal",
    message: "切换失败",
    requestId: request.requestId,
  });

  await expect(pending).rejects.toThrow("切换失败");
  expect(store.getState().modelStates.get("s1")?.current?.modelId).toBe("old");
});

it("15 秒无回执时超时 reject", async () => {
  vi.useFakeTimers();
  const store = createStore();
  store.setState({ connection: "open" });

  const pending = store.getState().setModel("s1", "relay", "m1");
  const expectation = expect(pending).rejects.toThrow(/超时/);
  await vi.advanceTimersByTimeAsync(15_000);
  await expectation;
  expect(store.getState().modelStates.get("s1")).toBeUndefined();
});

it("连接未打开时直接 reject 且不发送", async () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);

  await expect(store.getState().setModel("s1", "relay", "m1")).rejects.toThrow(/连接/);
  await expect(store.getState().setThinkingLevel("s1", "low")).rejects.toThrow(/连接/);
  expect(sent).toEqual([]);
});

it("loadModelState 拉取接口并写入 modelStates", async () => {
  const state = modelState("m1", PROVIDERS);
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(state), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  const store = createStore();

  await expect(store.getState().loadModelState("s1")).resolves.toEqual(state);
  expect(store.getState().modelStates.get("s1")).toEqual(state);
  expect(fetchMock).toHaveBeenCalledWith(
    "/api/sessions/s1/model-state",
    expect.objectContaining({ method: "GET" }),
  );
});
