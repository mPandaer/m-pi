import { create } from "zustand";
import type { SessionSnapshot } from "@shared/session.js";
import type { ServerMessage } from "@shared/ws.js";
import {
  createSessionSocket,
  type ConnectionStatus,
  type SessionSocket,
  type SocketHandlers,
} from "../lib/socket.js";
import { useAppStore } from "./app.js";

export interface SessionStore {
  snapshot: SessionSnapshot | null;
  connection: ConnectionStatus;
  activeSessionId: string | null;
  error: string | null;
  pendingPromptUnknown: boolean;
  /** 最近一次 runCommand 的结果；由 AppShell 消费后调用 clearCommandResult。 */
  commandResult: CommandResultState | null;
  connect(): void;
  handleMessage(msg: ServerMessage): void;
  subscribe(sessionId: string): void;
  /** 返回 false 表示连接未打开或会话运行中，消息没有发出。 */
  sendMessage(text: string): boolean;
  abort(): void;
  /** 返回 false 表示连接未打开，回答没有发出。 */
  sendExtensionResponse(requestId: string, response: unknown): boolean;
  setModel(sessionId: string, provider: string, modelId: string): void;
  setThinkingLevel(sessionId: string, level: string): void;
  runCommand(name: string, args: string): void;
  reconnectSession(sessionId: string): void;
  closeSession(sessionId: string): void;
  reconnect(): void;
  disconnect(): void;
  clearError(): void;
  clearCommandResult(): void;
}

export interface CommandResultState {
  requestId: string;
  /** 发起该请求时的命令名；找不到对应请求时为 null。 */
  name: string | null;
  ok: boolean;
  data: unknown;
  error: string | null;
}

export interface SessionStoreOptions {
  /** 测试用：替换底层 WebSocket 实现。 */
  createSocket?: (handlers: SocketHandlers) => SessionSocket;
}

function snapshotOf(message: Extract<ServerMessage, { type: "snapshot" }>): SessionSnapshot {
  const { type: _type, ...snapshot } = message;
  return snapshot;
}

let commandRequestCounter = 0;

function nextCommandRequestId(): string {
  commandRequestCounter += 1;
  return `cmd-${Date.now()}-${commandRequestCounter}`;
}

export function createSessionStore(options: SessionStoreOptions = {}) {
  const createSocket =
    options.createSocket ??
    ((handlers: SocketHandlers) => createSessionSocket(handlers));

  let socket: SessionSocket | null = null;
  let pendingPromptAt: number | null = null;
  // requestId -> 命令名；commandResult 只带回 requestId，需要在这里还原用途。
  const pendingCommands = new Map<string, string>();

  return create<SessionStore>()((set, get) => {
    function applyConnectionStatus(status: ConnectionStatus): void {
      const pending = pendingPromptAt !== null;
      set((state) => ({
        connection: status,
        pendingPromptUnknown:
          status === "reconnecting" && pending ? true : state.pendingPromptUnknown,
      }));
    }

    function getSocket(): SessionSocket {
      if (socket !== null) return socket;
      socket = createSocket({
        onMessage: (message) => get().handleMessage(message),
        onStatus: applyConnectionStatus,
      });
      return socket;
    }

    function clearPendingPrompt(): void {
      pendingPromptAt = null;
      if (get().pendingPromptUnknown) set({ pendingPromptUnknown: false });
    }

    return {
      snapshot: null,
      connection: "connecting",
      activeSessionId: null,
      error: null,
      pendingPromptUnknown: false,
      commandResult: null,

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
            useAppStore.getState().setNeedsAction(incoming.sessionId, incoming.state.needsAction);
            return;
          }

          case "event": {
            const incoming = message.event.snapshot;
            const active = get().activeSessionId;
            if (active !== null && active !== incoming.sessionId) return;
            const current = get().snapshot;
            // 只对同一会话的帧做 revision 比较，绝不跨会话比较。
            if (
              current !== null &&
              current.sessionId === incoming.sessionId &&
              incoming.revision <= current.revision
            ) {
              return;
            }
            clearPendingPrompt();
            set({ snapshot: incoming, activeSessionId: incoming.sessionId });
            useAppStore.getState().setNeedsAction(incoming.sessionId, incoming.state.needsAction);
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
            useAppStore.getState().setNeedsAction(message.sessionId, message.needsAction);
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

          case "commandResult": {
            const name = pendingCommands.get(message.requestId) ?? null;
            pendingCommands.delete(message.requestId);
            set({
              commandResult: {
                requestId: message.requestId,
                name,
                ok: message.ok,
                data: message.data,
                error: message.error ?? null,
              },
            });
            return;
          }
        }
      },

      subscribe(sessionId) {
        const previous = get().activeSessionId;
        const client = getSocket();
        // 切换会话时立即丢弃旧快照，避免新快照到达前（或订阅失败时）
        // 把旧会话内容显示在新会话下。单次 set 保证不会出现瞬时错配。
        set(
          previous === sessionId
            ? { activeSessionId: sessionId }
            : { activeSessionId: sessionId, snapshot: null },
        );
        if (get().connection !== "taken-over") client.connect();
        if (previous !== null && previous !== sessionId) client.unsubscribe();
        client.subscribe(sessionId);
      },

      sendMessage(text) {
        // 运行中不排队、不 steer：输入区已禁用，这里再兜底一次。
        if (get().snapshot?.state.status === "running") return false;
        const sessionId = get().activeSessionId ?? get().snapshot?.sessionId ?? null;
        if (sessionId === null) return false;
        // 连接未打开时不能静默丢弃：由调用方保留草稿并提示未发送。
        if (get().connection !== "open") return false;
        pendingPromptAt = Date.now();
        set({ pendingPromptUnknown: false });
        getSocket().send({ type: "prompt", sessionId, text });
        return true;
      },

      abort() {
        const sessionId = get().activeSessionId ?? get().snapshot?.sessionId ?? null;
        if (sessionId === null) return;
        getSocket().send({ type: "abort", sessionId });
      },

      sendExtensionResponse(requestId, response) {
        // 只回答当前渲染中的快照弹窗，避免把过期回答发给别的会话。
        const snapshot = get().snapshot;
        if (snapshot === null) return false;
        if (get().connection !== "open") return false;
        getSocket().send({
          type: "extensionResponse",
          sessionId: snapshot.sessionId,
          requestId,
          response,
        });
        return true;
      },

      setModel(sessionId, provider, modelId) {
        getSocket().send({ type: "setModel", sessionId, provider, modelId });
      },

      setThinkingLevel(sessionId, level) {
        getSocket().send({ type: "setThinkingLevel", sessionId, level });
      },

      runCommand(name, args) {
        const sessionId = get().activeSessionId ?? get().snapshot?.sessionId ?? null;
        if (sessionId === null) return;
        const requestId = nextCommandRequestId();
        pendingCommands.set(requestId, name);
        getSocket().send({
          type: "runCommand",
          sessionId,
          requestId,
          name,
          args,
        });
      },

      reconnectSession(sessionId) {
        getSocket().send({ type: "reconnectSession", sessionId });
      },

      closeSession(sessionId) {
        getSocket().send({ type: "closeSession", sessionId });
      },

      reconnect() {
        const client = getSocket();
        client.close();
        pendingPromptAt = null;
        set({ connection: "connecting", error: null, pendingPromptUnknown: false });
        client.connect();
      },

      disconnect() {
        pendingPromptAt = null;
        pendingCommands.clear();
        const client = socket;
        socket = null;
        if (client !== null) {
          // 先清掉记住的订阅，再关闭；避免下次登录自动重订阅已退出会话。
          client.unsubscribe();
          client.close();
        }
        set({
          connection: "closed",
          snapshot: null,
          activeSessionId: null,
          error: null,
          pendingPromptUnknown: false,
          commandResult: null,
        });
      },

      clearError() {
        set({ error: null });
      },

      clearCommandResult() {
        set({ commandResult: null });
      },
    };
  });
}

export const useSessionStore = createSessionStore();
