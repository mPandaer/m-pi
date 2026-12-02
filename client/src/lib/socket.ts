import { PROTOCOL_VERSION, type ClientMessage, type ServerMessage } from "@shared/ws.js";

export type ConnectionStatus =
  | "connecting"
  | "open"
  | "reconnecting"
  | "taken-over"
  | "closed";

export interface SocketHandlers {
  onMessage(msg: ServerMessage): void;
  onStatus(status: ConnectionStatus): void;
}

export interface SessionSocket {
  connect(): void;
  close(): void;
  send(msg: ClientMessage): boolean;
  subscribe(sessionId: string, knownRevision?: number): void;
  unsubscribe(): void;
}

export interface SessionSocketOptions {
  url?: string;
  createWebSocket?: (url: string) => WebSocket;
}

const INITIAL_RECONNECT_DELAY = 500;
const MAX_RECONNECT_DELAY = 5000;

/**
 * 单连接 WebSocket 客户端。
 *
 * - 普通关闭按 500ms、1000ms、… 退避重连，上限 5s；
 * - 收到 `taken-over` 后停止重连；
 * - 记住订阅的会话，重连成功后自动重新订阅。
 */
export function createSessionSocket(
  handlers: SocketHandlers,
  options: SessionSocketOptions = {},
): SessionSocket {
  const url = options.url ?? "/ws";
  const createWebSocket =
    options.createWebSocket ?? ((target: string) => new WebSocket(target));

  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let isOpen = false;
  let manuallyClosed = false;
  let takenOver = false;
  let subscription: { sessionId: string; knownRevision?: number } | null = null;

  function clearReconnect(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function sendMessage(message: ClientMessage): boolean {
    if (socket === null || !isOpen || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      // 发送失败交由 close 流程处理，这里不额外抛出。
      return false;
    }
  }

  function sendSubscription(): void {
    if (subscription !== null) {
      sendMessage({
        type: "subscribe",
        sessionId: subscription.sessionId,
        ...(subscription.knownRevision === undefined ? {} : { knownRevision: subscription.knownRevision }),
      });
    }
  }

  function scheduleReconnect(): void {
    if (reconnectTimer !== null) return;
    const delay = Math.min(INITIAL_RECONNECT_DELAY * 2 ** attempt, MAX_RECONNECT_DELAY);
    attempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      open();
    }, delay);
  }

  function open(): void {
    manuallyClosed = false;
    takenOver = false;
    clearReconnect();

    const ws = createWebSocket(url);
    socket = ws;
    ws.binaryType = "arraybuffer";
    handlers.onStatus(attempt === 0 ? "connecting" : "reconnecting");

    ws.onopen = () => {
      if (socket !== ws) return;
      isOpen = true;
      attempt = 0;
      handlers.onStatus("open");
      sendMessage({ type: "hello", protocolVersion: PROTOCOL_VERSION });
      sendSubscription();
    };

    ws.onmessage = (event: MessageEvent) => {
      if (socket !== ws) return;
      if (typeof event.data !== "string") return;

      let value: unknown;
      try {
        value = JSON.parse(event.data);
      } catch {
        // 非 JSON 帧忽略。
        return;
      }
      if (value === null || typeof value !== "object" || Array.isArray(value)) return;
      const message = value as ServerMessage;
      if (typeof message.type !== "string") return;

      if (message.type === "error" && message.code === "taken-over") {
        takenOver = true;
        isOpen = false;
        clearReconnect();
        handlers.onStatus("taken-over");
      }
      handlers.onMessage(message);
    };

    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      isOpen = false;

      if (takenOver) {
        handlers.onStatus("taken-over");
        return;
      }
      if (manuallyClosed) {
        handlers.onStatus("closed");
        return;
      }
      handlers.onStatus("reconnecting");
      scheduleReconnect();
    };

    ws.onerror = () => {
      // 浏览器随后会触发 close，由 onclose 统一处理重连。
    };
  }

  return {
    connect(): void {
      if (socket !== null) return;
      open();
    },

    close(): void {
      manuallyClosed = true;
      clearReconnect();
      const ws = socket;
      socket = null;
      isOpen = false;
      if (ws !== null) {
        try {
          ws.close();
        } catch {
          // 已关闭的连接忽略。
        }
      }
      handlers.onStatus("closed");
    },

    send: sendMessage,

    subscribe(sessionId: string, knownRevision?: number): void {
      subscription = { sessionId, ...(knownRevision === undefined ? {} : { knownRevision }) };
      sendMessage({
        type: "subscribe",
        sessionId,
        ...(knownRevision === undefined ? {} : { knownRevision }),
      });
    },

    unsubscribe(): void {
      subscription = null;
      sendMessage({ type: "unsubscribe" });
    },
  };
}
