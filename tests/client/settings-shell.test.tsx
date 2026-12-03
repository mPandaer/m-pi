// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MagpieStatus } from "../../src/shared/magpie.js";
import { AppShell } from "../../client/src/components/AppShell.js";
import { useAppStore } from "../../client/src/store/app.js";
import { useSessionStore } from "../../client/src/store/session.js";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  binaryType = "";
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(): void {}

  close(): void {
    this.readyState = 3;
  }
}

beforeEach(() => {
  localStorage.clear();
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  useAppStore.setState({
    projects: [],
    sessions: [],
    selectedSessionId: null,
    selectedProjectPath: null,
    needsAction: {},
  });
  useSessionStore.getState().disconnect();
  useSessionStore.setState({
    views: new Map(),
    visibleId: null,
    hot: [],
    connection: "connecting",
    protocol: "connecting",
    error: null,
    pendingPromptUnknown: false,
    commandResult: null,
  });
});

afterEach(() => {
  useSessionStore.getState().disconnect();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("侧栏齿轮进入模型与供应商设置，打开 magpie，再返回会话", async () => {
  const status: MagpieStatus = {
    configured: true,
    pageReachable: true,
    gatewayReachable: true,
    proxyListening: true,
    foreignProviders: 0,
    embedUrl: "http://m-pi.example:8788/?theme=dark",
  };
  vi.stubGlobal("innerWidth", 1280);
  vi.spyOn(useAppStore.getState(), "loadLists").mockResolvedValue(undefined);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (input === "/api/magpie") return Response.json(status);
    throw new Error(`Unexpected request: ${input}`);
  });

  render(<AppShell />);

  fireEvent.click(screen.getByRole("button", { name: "设置" }));

  expect(await screen.findByTitle("magpie 供应商与模型")).toHaveAttribute("src", status.embedUrl);
  expect(screen.getByRole("heading", { name: "模型与供应商" })).toBeInTheDocument();
  const nav = screen.getByRole("navigation", { name: "设置" });
  expect(within(nav).getByRole("button", { name: "模型与供应商" })).toHaveAttribute("aria-current", "page");
  expect(screen.queryByTestId("sidebar")).toBeNull();

  fireEvent.click(within(nav).getByRole("button", { name: "← 返回会话" }));

  await waitFor(() => expect(screen.queryByTitle("magpie 供应商与模型")).toBeNull());
  expect(screen.getByTestId("sidebar")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "设置" })).toBeInTheDocument();
});
