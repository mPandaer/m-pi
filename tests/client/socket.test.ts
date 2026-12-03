import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ServerMessage } from "@shared/ws.js";
import {
  createSessionSocket,
  type ConnectionStatus,
} from "../../client/src/core/socket.js";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  binaryType = "";
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: string[] = [];

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  emitMessage(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) });
  }

  emitRaw(data: string): void {
    this.onmessage?.({ data });
  }

  emitClose(): void {
    this.readyState = 3;
    this.onclose?.();
  }
}

function createFakeSocket(createWebSocket = (url: string) => new FakeWebSocket(url) as unknown as WebSocket) {
  const statuses: ConnectionStatus[] = [];
  const messages: ServerMessage[] = [];
  const socket = createSessionSocket(
    {
      onMessage: (message) => messages.push(message),
      onStatus: (status) => statuses.push(status),
    },
    { createWebSocket },
  );
  return { socket, statuses, messages };
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it("connect() 打开后状态为 open，并设置 binaryType", () => {
  const { socket, statuses } = createFakeSocket();

  socket.connect();
  expect(FakeWebSocket.instances).toHaveLength(1);
  expect(FakeWebSocket.instances[0]?.url).toBe("/ws");
  expect(FakeWebSocket.instances[0]?.binaryType).toBe("arraybuffer");

  FakeWebSocket.instances[0]?.emitOpen();
  expect(statuses.at(-1)).toBe("open");
});

it("send 只在连接打开且发送成功时返回 true", () => {
  const { socket } = createFakeSocket();
  const message = { type: "closeSession", sessionId: "s1" } as const;
  expect(socket.send(message)).toBe(false);

  socket.connect();
  const ws = FakeWebSocket.instances[0]!;
  expect(socket.send(message)).toBe(false);
  ws.emitOpen();
  expect(socket.send(message)).toBe(true);
  expect(ws.sent.at(-1)).toBe(JSON.stringify(message));

  const send = vi.spyOn(ws, "send").mockImplementationOnce(() => { throw new Error("发送失败"); });
  expect(socket.send(message)).toBe(false);

  // readyState 已进入 CLOSING，onclose 尚未触发，此时浏览器可能静默丢弃。
  send.mockClear();
  ws.readyState = 2;
  expect(socket.send(message)).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it("异常关闭后按 500ms→1000ms 退避重连", () => {
  const { socket, statuses } = createFakeSocket();

  socket.connect();
  FakeWebSocket.instances[0]?.emitOpen();
  FakeWebSocket.instances[0]?.emitClose();
  expect(statuses.at(-1)).toBe("reconnecting");
  expect(FakeWebSocket.instances).toHaveLength(1);

  vi.advanceTimersByTime(499);
  expect(FakeWebSocket.instances).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(FakeWebSocket.instances).toHaveLength(2);

  // 第二次异常关闭发生在未 open 前，退避翻倍到 1000ms。
  FakeWebSocket.instances[1]?.emitClose();
  vi.advanceTimersByTime(999);
  expect(FakeWebSocket.instances).toHaveLength(2);
  vi.advanceTimersByTime(1);
  expect(FakeWebSocket.instances).toHaveLength(3);
});

it("收到 taken-over 后状态为 taken-over 且不再重连", () => {
  const { socket, statuses, messages } = createFakeSocket();

  socket.connect();
  FakeWebSocket.instances[0]?.emitOpen();
  FakeWebSocket.instances[0]?.emitMessage({ type: "error", code: "taken-over", message: "已在另一处打开" });
  expect(statuses.at(-1)).toBe("taken-over");
  expect(messages.at(-1)).toMatchObject({ type: "error", code: "taken-over" });

  FakeWebSocket.instances[0]?.emitClose();
  vi.advanceTimersByTime(60_000);
  expect(FakeWebSocket.instances).toHaveLength(1);
  expect(statuses.at(-1)).toBe("taken-over");
});

it("subscribe 立即发送，重连成功后自动重发 hello 与订阅", () => {
  const { socket } = createFakeSocket();
  const hello = JSON.stringify({ type: "hello", protocolVersion: 3 });
  const subscribe = JSON.stringify({ type: "subscribe", sessionId: "s1" });

  socket.connect();
  FakeWebSocket.instances[0]?.emitOpen();
  socket.subscribe("s1");
  expect(FakeWebSocket.instances[0]?.sent).toEqual([hello, subscribe]);

  FakeWebSocket.instances[0]?.emitClose();
  vi.advanceTimersByTime(500);
  FakeWebSocket.instances[1]?.emitOpen();
  expect(FakeWebSocket.instances[1]?.sent).toEqual([hello, subscribe]);
});

it("订阅在连接建立前设置，open 后补发 hello 与订阅；非 JSON 帧被忽略", () => {
  const { socket, messages } = createFakeSocket();
  const hello = JSON.stringify({ type: "hello", protocolVersion: 3 });
  const subscribe = JSON.stringify({ type: "subscribe", sessionId: "s1" });

  socket.connect();
  socket.subscribe("s1");
  expect(FakeWebSocket.instances[0]?.sent).toEqual([]);

  FakeWebSocket.instances[0]?.emitOpen();
  expect(FakeWebSocket.instances[0]?.sent).toEqual([hello, subscribe]);

  FakeWebSocket.instances[0]?.emitRaw("not json");
  expect(messages).toEqual([]);
});

it("close() 后状态为 closed 且停止重连", () => {
  const { socket, statuses } = createFakeSocket();

  socket.connect();
  FakeWebSocket.instances[0]?.emitOpen();
  socket.close();
  expect(statuses.at(-1)).toBe("closed");

  // 关闭旧连接触发的 close 事件不应再安排重连。
  FakeWebSocket.instances[0]?.emitClose();
  vi.advanceTimersByTime(60_000);
  expect(FakeWebSocket.instances).toHaveLength(1);
});
