import { create } from "zustand";
import type { SessionSnapshot } from "@shared/session.js";
import type { ServerMessage } from "@shared/ws.js";
import {
  createSessionSocket,
  type ConnectionStatus,
  type SessionSocket,
} from "../lib/socket.js";
import { useAppStore } from "./app.js";

export interface SessionStore {
  snapshot: SessionSnapshot | null;
  connection: ConnectionStatus;
  activeSessionId: string | null;
  error: string | null;
  pendingPromptUnknown: boolean;
  connect(): void;
  handleMessage(msg: ServerMessage): void;
  subscribe(sessionId: string): void;
  sendMessage(text: string): void;
  abort(): void;
  reconnect(): void;
  clearError(): void;
}

function snapshotOf(message: Extract<ServerMessage, { type: "snapshot" }>): SessionSnapshot {
  const { type: _type, ...snapshot } = message;
  return snapshot;
}

let socket: SessionSocket | null = null;
let pendingPromptAt: number | null = null;

function applyConnectionStatus(status: ConnectionStatus): void {
  const pending = pendingPromptAt !== null;
  useSessionStore.setState((state) => ({
    connection: status,
    pendingPromptUnknown:
      status === "reconnecting" && pending ? true : state.pendingPromptUnknown,
  }));
}

function getSocket(): SessionSocket {
  if (socket !== null) return socket;
  socket = createSessionSocket({
    onMessage: (message) => useSessionStore.getState().handleMessage(message),
    onStatus: applyConnectionStatus,
  });
  return socket;
}

function clearPendingPrompt(): void {
  pendingPromptAt = null;
  if (useSessionStore.getState().pendingPromptUnknown) {
    useSessionStore.setState({ pendingPromptUnknown: false });
  }
}

export const useSessionStore = create<SessionStore>()((set, get) => ({
  snapshot: null,
  connection: "connecting",
  activeSessionId: null,
  error: null,
  pendingPromptUnknown: false,

  connect() {
    // 被其它页面接管后不再自动重连；需要用户显式调用 reconnect()。
    if (get().connection === "taken-over") return;
    getSocket().connect();
  },

  handleMessage(message) {
    switch (message.type) {
      case "snapshot": {
        const incoming = snapshotOf(message);
        const active = get().activeSessionId;
        if (active !== null && active !== incoming.sessionId) return;
        clearPendingPrompt();
        set({ snapshot: incoming, activeSessionId: incoming.sessionId });
        return;
      }

      case "event": {
        const incoming = message.event.snapshot;
        const active = get().activeSessionId;
        if (active !== null && active !== incoming.sessionId) return;
        const current = get().snapshot;
        if (current !== null && incoming.seq <= current.seq) return;
        clearPendingPrompt();
        set({ snapshot: incoming, activeSessionId: incoming.sessionId });
        return;
      }

      case "sessionUpdate": {
        useAppStore.getState().patchSession(message.sessionId, {
          title: message.title,
          running: message.status === "running",
          lastActivityAt: message.lastActivityAt,
          lastCompletedAt: message.lastCompletedAt,
          lastReadAt: message.lastReadAt,
          lastError: message.error,
        });
        return;
      }

      case "commandsUpdate": {
        const current = get().snapshot;
        if (current === null || current.sessionId !== message.sessionId) return;
        set({ snapshot: { ...current, commands: message.commands } });
        return;
      }

      case "extensionUpdate": {
        const current = get().snapshot;
        if (current === null || current.sessionId !== message.sessionId) return;
        set({ snapshot: { ...current, pendingExtensions: message.pendingExtensions } });
        return;
      }

      case "error": {
        // 接管已由 socket 层处理成独立连接状态，不再重复写普通错误提示。
        if (message.code === "taken-over") {
          set({ connection: "taken-over" });
          return;
        }
        set({ error: message.message });
        return;
      }

      case "sessionsChanged": {
        try {
          void Promise.resolve(useAppStore.getState().loadLists()).catch(() => {
            // 列表刷新失败保留现有数据，等服务端下一次 sessionsChanged。
          });
        } catch {
          // loadLists 同步抛错时忽略，避免影响 WebSocket 事件循环。
        }
        return;
      }

      case "commandResult":
        return;
    }
  },

  subscribe(sessionId) {
    const previous = get().activeSessionId;
    const client = getSocket();
    set({ activeSessionId: sessionId });
    if (get().connection !== "taken-over") client.connect();
    if (previous !== null && previous !== sessionId) client.unsubscribe();
    client.subscribe(sessionId);
  },

  sendMessage(text) {
    const sessionId = get().activeSessionId ?? get().snapshot?.sessionId ?? null;
    if (sessionId === null) return;
    pendingPromptAt = Date.now();
    set({ pendingPromptUnknown: get().connection !== "open" });
    getSocket().send({ type: "prompt", sessionId, text });
  },

  abort() {
    const sessionId = get().activeSessionId ?? get().snapshot?.sessionId ?? null;
    if (sessionId === null) return;
    getSocket().send({ type: "abort", sessionId });
  },

  reconnect() {
    const client = getSocket();
    client.close();
    pendingPromptAt = null;
    set({ connection: "connecting", error: null, pendingPromptUnknown: false });
    client.connect();
  },

  clearError() {
    set({ error: null });
  },
}));
