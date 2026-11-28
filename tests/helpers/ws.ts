import WebSocket, { type RawData } from "ws";
import type { makeTestContext } from "./app.js";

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
  return new WebSocket(url, {
    headers: {
      Cookie: cookie,
      Origin: origin ?? url.replace("ws", "http"),
    },
  });
}

export function nextMessage(socket: WebSocket): Promise<any> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      socket.off("message", onMessage);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const onMessage = (data: RawData): void => {
      cleanup();
      try {
        resolve(JSON.parse(data.toString()));
      } catch (error) {
        reject(error);
      }
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onClose = (code: number, reason: Buffer): void => {
      cleanup();
      reject(new Error(`连接已关闭 (${code}) ${reason.toString()}`));
    };
    socket.on("message", onMessage);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

export async function nextOfType(socket: WebSocket, type: string): Promise<any> {
  for (;;) {
    const message = await nextMessage(socket);
    if (message?.type === type) return message;
  }
}
