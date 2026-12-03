// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppShell } from "../../client/src/desktop/AppShell.js";
import { signOut } from "../../client/src/core/store/auth.js";
import { useAppStore } from "../../client/src/core/store/app.js";
import { useSessionStore } from "../../client/src/core/store/session.js";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  binaryType = "";
  readyState = 0;
  closed = false;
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
    this.closed = true;
    this.readyState = 3;
  }
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  useAppStore.setState({
    projects: [],
    sessions: [],
    selectedSessionId: null,
    selectedProjectPath: null,
  });
  useSessionStore.getState().disconnect();
  vi.spyOn(useAppStore.getState(), "loadLists").mockResolvedValue(undefined);
});

afterEach(() => {
  useSessionStore.getState().disconnect();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("卸载 AppShell 时关闭 WebSocket 并停止重连", () => {
  const { unmount } = render(<AppShell />);
  expect(FakeWebSocket.instances).toHaveLength(1);
  const socket = FakeWebSocket.instances[0]!;

  unmount();

  expect(socket.closed).toBe(true);
  expect(useSessionStore.getState().connection).toBe("closed");

  // 旧连接迟到的 close 事件不应再触发重连。
  socket.onclose?.();
  expect(FakeWebSocket.instances).toHaveLength(1);
});

it("signOut 关闭 WebSocket 并停止重连", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
  useSessionStore.getState().connect();
  expect(FakeWebSocket.instances).toHaveLength(1);
  const socket = FakeWebSocket.instances[0]!;

  await signOut();

  expect(socket.closed).toBe(true);
  expect(useSessionStore.getState().connection).toBe("closed");

  socket.onclose?.();
  expect(FakeWebSocket.instances).toHaveLength(1);
});
