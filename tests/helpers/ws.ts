import WebSocket, { type RawData } from "ws";
import type { makeTestContext } from "./app.js";

interface SocketBuffer {
  messages: unknown[];
  waiters: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }>;
  closed: Error | null;
}

// 在 WebSocket 创建时就挂上唯一的读取器并把帧缓存起来：
// 测试常常在 await 之后才调用 nextMessage，若期间已有帧到达，缓存能避免丢帧。
const buffers = new WeakMap<WebSocket, SocketBuffer>();

function ensureBuffer(socket: WebSocket): SocketBuffer {
  const existing = buffers.get(socket);
  if (existing !== undefined) return existing;

  const buffer: SocketBuffer = { messages: [], waiters: [], closed: null };
  buffers.set(socket, buffer);
  socket.on("message", (data: RawData) => {
    const value: unknown = JSON.parse(data.toString());
    const waiter = buffer.waiters.shift();
    if (waiter !== undefined) waiter.resolve(value);
    else buffer.messages.push(value);
  });
  socket.on("error", (error: Error) => {
    buffer.closed = error;
    for (const waiter of buffer.waiters.splice(0)) waiter.reject(error);
  });
  socket.on("close", (code: number, reason: Buffer) => {
    const error = new Error(`连接已关闭 (${code}) ${reason.toString()}`);
    buffer.closed = error;
    for (const waiter of buffer.waiters.splice(0)) waiter.reject(error);
  });
  return buffer;
}

export async function listenForWs(
  ctx: ReturnType<typeof makeTestContext>,
): Promise<{ url: string; close(): Promise<void> }> {
  await ctx.app.listen({ host: "127.0.0.1", port: 0 });
  const address = ctx.app.server.address();
  if (!address || typeof address === "string") throw new Error("无法获取监听地址");
  return {
    url: `http://127.0.0.1:${address.port}`,
    async close(): Promise<void> {
      await ctx.app.close();
    },
  };
}

export function openWs(url: string, cookie: string, origin?: string): WebSocket {
  const socket = new WebSocket(url, {
    headers: {
      Cookie: cookie,
      Origin: origin ?? url.replace("ws", "http"),
    },
  });
  ensureBuffer(socket);
  return socket;
}

/** 等一帧最多 `ms` 毫秒；超时返回 null，并从等待队列里撤回这次等待。 */
export function nextMessageWithin(socket: WebSocket, ms: number): Promise<any | null> {
  const buffer = ensureBuffer(socket);
  if (buffer.messages.length > 0) return Promise.resolve(buffer.messages.shift());
  if (buffer.closed !== null) return Promise.reject(buffer.closed);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const index = buffer.waiters.indexOf(waiter);
      if (index >= 0) buffer.waiters.splice(index, 1);
      resolve(null);
    }, ms);
    const waiter = {
      resolve: (value: unknown) => { clearTimeout(timer); resolve(value); },
      reject: (error: Error) => { clearTimeout(timer); reject(error); },
    };
    buffer.waiters.push(waiter);
  });
}

/** 断言一段时间内没有该类型的帧（其它帧照常读走）。 */
export async function expectNoMessageOfType(
  socket: WebSocket,
  type: string,
  ms: number,
): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    const message = await nextMessageWithin(socket, remaining);
    if (message === null) return;
    if (message.type === type) throw new Error(`不应收到 ${type} 帧：${JSON.stringify(message).slice(0, 200)}`);
  }
}

export function nextMessage(socket: WebSocket): Promise<any> {
  const buffer = ensureBuffer(socket);
  if (buffer.messages.length > 0) return Promise.resolve(buffer.messages.shift());
  if (buffer.closed !== null) return Promise.reject(buffer.closed);
  return new Promise((resolve, reject) => {
    buffer.waiters.push({ resolve, reject });
  });
}

export async function nextOfType(socket: WebSocket, type: string): Promise<any> {
  for (;;) {
    const message = await nextMessage(socket);
    if (message?.type === type) return message;
  }
}
