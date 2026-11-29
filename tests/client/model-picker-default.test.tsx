// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  ModelOption,
  ModelProviderInfo,
  ModelState,
} from "../../src/shared/session.js";
import type { NewSessionDefaults } from "../../src/shared/session.js";
import { ModelPicker } from "../../client/src/components/ModelPicker.js";
import { useSessionStore } from "../../client/src/store/session.js";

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
  thinkingLevels: ["low"],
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

function seed(): void {
  useSessionStore.setState({ modelStates: new Map([["s1", STATE]]) });
}

function renderPicker(): void {
  render(
    <ModelPicker
      sessionId="s1"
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
});

afterEach(() => {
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

  await user.click(screen.getByRole("button", { name: "跟随 pi 默认" }));
  await waitFor(() => expect(putCalls(calls)).toHaveLength(1));
  expect(putCalls(calls)[0]!.body).toBe("null");
});
