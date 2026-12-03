// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  ModelOption,
  ModelProviderInfo,
  ModelState,
} from "../../src/shared/session.js";
import type { NewSessionDefaults } from "../../src/shared/session.js";
import { ModelPicker } from "../../client/src/desktop/ModelPicker.js";
import { resetDefaultWritesForTest } from "../../client/src/core/default-writes.js";
import { useSessionStore } from "../../client/src/core/store/session.js";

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
const PROVIDERS: ModelProviderInfo[] = [
  { id: "relay", name: "Relay", managed: true },
];

const STATE: ModelState = {
  models: [M0, M1],
  current: M0,
  thinkingLevels: ["low", "high"],
  currentThinkingLevel: "low",
  providers: PROVIDERS,
};

interface FetchCall {
  method: string;
  url: string;
  body: string | undefined;
}

function stubFetch(getDefault: () => NewSessionDefaults | null): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({
      method,
      url: String(input),
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    const value = method === "GET"
      ? getDefault()
      : init?.body === undefined ? null : JSON.parse(init.body as string);
    return {
      ok: true,
      status: 200,
      json: async () => value,
    } as Response;
  }));
  return calls;
}

function stubFetchDeferredPut(gate: () => Promise<void>): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({
      method,
      url: String(input),
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    if (method === "PUT") {
      await gate();
      return { ok: true, status: 200, json: async () => null } as Response;
    }
    const value = method === "GET" && String(input).includes("new-session-default")
      ? null
      : null;
    return { ok: true, status: 200, json: async () => value } as Response;
  }));
  return calls;
}

function seed(): void {
  useSessionStore.setState({ modelStates: new Map([["s1", STATE]]) });
}

function renderPicker(): ReturnType<typeof render> {
  return render(
    <ModelPicker
      sessionId="s1"
      initialSection="models"
      anchor={{ top: 600, left: 320, width: 120, height: 20 }}
      onClose={vi.fn()}
    />,
  );
}

function putCalls(calls: FetchCall[]): FetchCall[] {
  return calls.filter((call) => call.method === "PUT");
}

beforeEach(() => {
  useSessionStore.setState({ modelStates: new Map(), error: null });
  resetDefaultWritesForTest();
});

afterEach(() => {
  useSessionStore.setState({
    modelStates: new Map(),
    setModel: ORIGINAL.setModel,
    setThinkingLevel: ORIGINAL.setThinkingLevel,
  });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("当前新会话默认模型显示星标", async () => {
  stubFetch(() => ({ provider: "relay", modelId: "m1", thinkingLevel: "low" }));
  seed();
  renderPicker();

  const option = screen.getByRole("option", { name: /relay\/m1/ });
  await waitFor(() => {
    expect(within(option).getByRole("img", { name: "新会话默认" })).toBeInTheDocument();
  });
  const current = screen.getByRole("option", { name: /relay\/m0/ });
  expect(within(current).queryByRole("img", { name: "新会话默认" })).toBeNull();
});

it("「设为新会话默认」提交当前模型与思考级别", async () => {
  const calls = stubFetch(() => null);
  seed();
  const user = userEvent.setup();
  renderPicker();

  await user.click(screen.getByText("新会话默认", { selector: "summary" }));
  await user.click(screen.getByRole("button", { name: "设为新会话默认" }));
  await waitFor(() => expect(putCalls(calls)).toHaveLength(1));
  expect(JSON.parse(putCalls(calls)[0]!.body as string)).toEqual({
    provider: "relay", modelId: "m0", thinkingLevel: "low",
  });
});

it("「跟随 pi 默认」提交 null 清除默认", async () => {
  const calls = stubFetch(() => ({ provider: "relay", modelId: "m1", thinkingLevel: "low" }));
  seed();
  const user = userEvent.setup();
  renderPicker();

  await user.click(screen.getByText("新会话默认", { selector: "summary" }));
  await user.click(screen.getByRole("button", { name: "跟随 pi 默认" }));
  await waitFor(() => expect(putCalls(calls)).toHaveLength(1));
  expect(putCalls(calls)[0]!.body).toBe("null");
});

it("关闭旧面板后，迟到的级别回包不会覆写新面板清空的默认值", async () => {
  const calls = stubFetch(() => ({ provider: "relay", modelId: "m0", thinkingLevel: "low" }));
  seed();
  let releaseLevel: () => void = () => undefined;
  const levelGate = new Promise<void>((resolve) => { releaseLevel = resolve; });
  useSessionStore.setState({
    setThinkingLevel: vi.fn(async (_id: string, level: string) => {
      await levelGate;
      const latest = useSessionStore.getState().modelStates.get("s1")!;
      const next = { ...latest, currentThinkingLevel: level };
      useSessionStore.setState({ modelStates: new Map([["s1", next]]) });
      return next;
    }),
  });
  const user = userEvent.setup();

  const first = renderPicker();
  await user.click(screen.getByRole("button", { name: "思考强度 low" }));
  await user.click(screen.getByRole("option", { name: "high" }));
  await user.click(screen.getByRole("button", { name: "模型 relay/m0" }));
  await user.click(screen.getByText("新会话默认", { selector: "summary" }));
  const save = screen.getByRole("button", { name: "设为新会话默认" });
  expect(save).toBeDisabled();
  await user.click(save);
  first.unmount();

  renderPicker();
  await user.click(screen.getByText("新会话默认", { selector: "summary" }));
  await user.click(screen.getByRole("button", { name: "跟随 pi 默认" }));
  await waitFor(() => expect(putCalls(calls).map((call) => call.body)).toEqual(["null"]));
  await act(async () => { releaseLevel(); });

  await waitFor(() => {
    const puts = putCalls(calls);
    expect(puts, `PUT bodies: ${puts.map((call) => call.body).join(", ")}`).toHaveLength(1);
  });
  expect(putCalls(calls)[0]!.body).toBe("null");
});

it("保存默认期间仍可切换模型", async () => {
  let releasePut: () => void = () => undefined;
  const putGate = new Promise<void>((resolve) => { releasePut = resolve; });
  const calls = stubFetchDeferredPut(() => putGate);
  seed();
  const setModel = vi.fn(async (_id: string, provider: string, modelId: string) => {
    const latest = useSessionStore.getState().modelStates.get("s1")!;
    const model = latest.models.find((item) => item.provider === provider && item.modelId === modelId) ?? null;
    const next = { ...latest, current: model };
    useSessionStore.setState({ modelStates: new Map([["s1", next]]) });
    return next;
  });
  useSessionStore.setState({ setModel });
  const user = userEvent.setup();
  renderPicker();

  await user.click(screen.getByText("新会话默认", { selector: "summary" }));
  await user.click(screen.getByRole("button", { name: "设为新会话默认" }));
  await waitFor(() => expect(calls.some((call) => call.method === "PUT")).toBe(true));

  await user.click(screen.getByRole("option", { name: /relay\/m1/ }));
  await waitFor(() => {
    expect(useSessionStore.getState().modelStates.get("s1")!.current!.modelId).toBe("m1");
  });
  releasePut();
});
