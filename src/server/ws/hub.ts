import type { FastifyInstance, FastifyRequest } from "fastify";
import type WebSocket from "ws";
import type { RawData } from "ws";
import type { AppCommandAction, CommandInfo, SessionSnapshot } from "../../shared/session.js";
import type { ServerMessage } from "../../shared/ws.js";
import type { AppDeps } from "../app.js";
import { SESSION_COOKIE, verifySessionToken } from "../auth.js";
import { HttpError } from "../http-errors.js";
import type { ManagerEvent } from "../sessions/manager.js";
import { APP_COMMANDS, isTuiOnly, mergeCommands } from "./app-commands.js";

export interface WsHub {
  connect(socket: WebSocket, request: FastifyRequest): void;
  close(): void;
}

interface ConnectionState {
  socket: WebSocket;
  subscribedId: string | null;
  // 连接建立即订阅 manager，随连接生命周期存续；退订会话只清 subscribedId。
  unsubscribeManager: (() => void) | null;
  lastExtensionsKey: string;
  lastCommandsKey: string;
  // 每次 subscribe/unsubscribe 自增，用来作废仍在 await open 的旧订阅请求。
  subscribeGeneration: number;
}

export function createWsHub(deps: AppDeps): WsHub {
  const manager = deps.manager;
  let active: ConnectionState | null = null;
  // 压缩期间 pi 会拒绝 reload；Hub 记录状态以便 /reload 提前返回明确错误。
  const compacting = new Set<string>();

  function send(state: ConnectionState, message: ServerMessage): void {
    if (state.socket.readyState !== state.socket.OPEN) return;
    try {
      state.socket.send(JSON.stringify(message));
    } catch {
      // 连接在写入前关闭：忽略，由 close 事件清理状态。
    }
  }

  function mergedCommands(sessionId: string, snapshot: SessionSnapshot): CommandInfo[] {
    return mergeCommands(snapshot.commands, {
      status: snapshot.state.status,
      canReload: manager.canReload(sessionId),
    });
  }

  function sendCommandsUpdate(state: ConnectionState, sessionId: string): void {
    const snapshot = manager.getSnapshot(sessionId);
    const commands = snapshot === null
      ? mergeCommands([], { canReload: manager.canReload(sessionId) })
      : mergedCommands(sessionId, snapshot);
    if (state.subscribedId === sessionId) state.lastCommandsKey = JSON.stringify(commands);
    send(state, { type: "commandsUpdate", sessionId, commands });
  }

  function cleanup(state: ConnectionState): void {
    state.subscribeGeneration += 1;
    state.subscribedId = null;
    state.lastExtensionsKey = "";
    state.lastCommandsKey = "";
  }

  function dispose(state: ConnectionState): void {
    cleanup(state);
    state.unsubscribeManager?.();
    state.unsubscribeManager = null;
  }

  function handleManagerEvent(state: ConnectionState, event: ManagerEvent): void {
    if (active !== state) return;
    if (event.type === "sessions-changed") {
      send(state, { type: "sessionsChanged" });
      return;
    }

    const { snapshot } = event;
    // 未订阅的会话也推送状态摘要：页面在看别的会话时，左栏“需要操作”标记与
    // “需要操作 / 已完成”通知都依赖它。正文事件、弹窗队列与命令表仍只给订阅会话。
    if (state.subscribedId !== event.sessionId) {
      send(state, { type: "sessionUpdate", sessionId: event.sessionId, ...snapshot.state });
      return;
    }

    // 事件帧携带的也是合并后的应用+pi 命令表，前端可直接替换本地快照。
    const commands = mergedCommands(event.sessionId, snapshot);
    send(state, {
      type: "event",
      sessionId: event.sessionId,
      seq: snapshot.revision,
      event: { type: "view", snapshot: { ...snapshot, commands } },
    });
    send(state, { type: "sessionUpdate", sessionId: event.sessionId, ...snapshot.state });

    const extensionsKey = JSON.stringify(snapshot.pendingExtensions);
    if (extensionsKey !== state.lastExtensionsKey) {
      state.lastExtensionsKey = extensionsKey;
      send(state, {
        type: "extensionUpdate",
        sessionId: event.sessionId,
        pendingExtensions: snapshot.pendingExtensions,
      });
    }

    const commandsKey = JSON.stringify(commands);
    if (commandsKey !== state.lastCommandsKey) {
      state.lastCommandsKey = commandsKey;
      send(state, { type: "commandsUpdate", sessionId: event.sessionId, commands });
    }
  }

  function sendInvalid(state: ConnectionState): void {
    send(state, { type: "error", code: "invalid-message", message: "无法识别的消息" });
  }

  async function handlePrompt(state: ConnectionState, sessionId: string, text: string): Promise<void> {
    // TUI 独有命令在 RPC 下没有实现，必须拦在 manager.prompt 之前，绝不发给模型。
    if (isTuiOnly(firstToken(text))) {
      send(state, {
        type: "error",
        sessionId,
        code: "unsupported-command",
        message: "Web 端暂不支持",
      });
      return;
    }
    try {
      await manager.prompt(sessionId, text);
    } catch (error) {
      if (active !== state) return;
      send(state, { type: "error", sessionId, code: "internal", message: errorMessage(error) });
    }
  }

  async function executeAppCommand(
    state: ConnectionState,
    sessionId: string,
    action: AppCommandAction,
    args: string | undefined,
  ): Promise<unknown> {
    switch (action) {
      case "new": {
        const projectPath = manager.getProjectPath(sessionId);
        if (projectPath === null) throw new Error("会话不存在");
        const session = await manager.create({ projectPath, title: args?.trim() || undefined });
        return { session };
      }
      case "resume":
        return { sessions: manager.listSummaries() };
      case "name": {
        const title = args?.trim() ?? "";
        if (title === "") throw new Error("请输入会话标题");
        const session = await manager.rename(sessionId, title);
        return { session };
      }
      case "compact":
        compacting.add(sessionId);
        try {
          await manager.compact(sessionId);
        } finally {
          compacting.delete(sessionId);
        }
        return undefined;
      case "session":
        return manager.getSessionStats(sessionId);
      case "reload": {
        if (compacting.has(sessionId)) throw new Error("压缩中无法重载");
        await manager.reload(sessionId);
        if (active === state) sendCommandsUpdate(state, sessionId);
        return undefined;
      }
      case "export":
        return { url: `/api/sessions/${encodeURIComponent(sessionId)}/export?format=html` };
      case "copy": {
        const entries = manager.getSnapshot(sessionId)?.entries ?? [];
        for (let index = entries.length - 1; index >= 0; index -= 1) {
          const entry = entries[index];
          if (entry !== undefined && entry.type === "assistant") return { text: entry.text };
        }
        return { text: "" };
      }
      case "help":
        return { commands: APP_COMMANDS };
      case "model":
      case "thinking":
        // 选择器由前端打开，服务端只回一个动作标记。
        return { action: "picker" };
      default:
        throw new Error("Web 端暂不支持");
    }
  }

  async function handleRunCommand(
    state: ConnectionState,
    sessionId: string,
    requestId: string,
    name: string,
    args: string | undefined,
  ): Promise<void> {
    if (active !== state) return;
    const action = APP_COMMANDS.find((command) => command.name === name)?.action;
    if (action === undefined || isTuiOnly(name)) {
      send(state, {
        type: "commandResult",
        sessionId,
        requestId,
        ok: false,
        error: "Web 端暂不支持",
      });
      return;
    }
    try {
      const data = await executeAppCommand(state, sessionId, action, args);
      if (active !== state) return;
      send(state, { type: "commandResult", sessionId, requestId, ok: true, data });
    } catch (error) {
      if (active !== state) return;
      send(state, { type: "commandResult", sessionId, requestId, ok: false, error: errorMessage(error) });
    }
  }

  async function handleRefreshCommands(state: ConnectionState, sessionId: string): Promise<void> {
    try {
      await manager.refreshCommands(sessionId);
    } catch (error) {
      if (active !== state) return;
      send(state, { type: "error", sessionId, code: "internal", message: errorMessage(error) });
      return;
    }
    if (active !== state) return;
    sendCommandsUpdate(state, sessionId);
  }

  async function handleAbort(state: ConnectionState, sessionId: string): Promise<void> {
    try {
      await manager.abort(sessionId);
    } catch (error) {
      if (active !== state) return;
      send(state, { type: "error", sessionId, code: "internal", message: errorMessage(error) });
    }
  }

  async function handleSetModel(
    state: ConnectionState,
    sessionId: string,
    provider: string,
    modelId: string,
  ): Promise<void> {
    try {
      await manager.setModel(sessionId, provider, modelId);
    } catch (error) {
      if (active !== state) return;
      send(state, { type: "error", sessionId, code: "internal", message: errorMessage(error) });
    }
  }

  async function handleSetThinkingLevel(
    state: ConnectionState,
    sessionId: string,
    level: string,
  ): Promise<void> {
    try {
      await manager.setThinkingLevel(sessionId, level);
    } catch (error) {
      if (active !== state) return;
      send(state, { type: "error", sessionId, code: "internal", message: errorMessage(error) });
    }
  }

  async function handleExtensionResponse(
    state: ConnectionState,
    sessionId: string,
    requestId: string,
    response: unknown,
  ): Promise<void> {
    // 只接受当前队列里的弹窗；未知 id（含会话未打开）一律按无效消息处理，
    // 避免把过期或伪造的回答转发给 pi。
    const snapshot = manager.getSnapshot(sessionId);
    const pending = snapshot?.pendingExtensions.some((item) => item.requestId === requestId) ?? false;
    if (!pending) {
      if (active !== state) return;
      send(state, { type: "error", sessionId, code: "invalid-message", message: "扩展请求不存在" });
      return;
    }
    try {
      await manager.respondToExtension(sessionId, requestId, response);
    } catch (error) {
      if (active !== state) return;
      send(state, { type: "error", sessionId, code: "invalid-message", message: errorMessage(error) });
    }
  }

  async function handleReconnect(state: ConnectionState, sessionId: string): Promise<void> {
    let snapshot: SessionSnapshot;
    try {
      snapshot = await manager.open(sessionId);
    } catch (error) {
      if (active !== state) return;
      send(state, { type: "error", sessionId, code: "session-not-found", message: errorMessage(error) });
      return;
    }
    if (active !== state) return;
    // 重连不改变订阅关系，只回一份最新快照；命令表与其他快照一样是合并后的应用+pi 表。
    send(state, { type: "snapshot", ...snapshot, commands: mergedCommands(sessionId, snapshot) });
  }

  async function handleCloseSession(state: ConnectionState, sessionId: string): Promise<void> {
    try {
      await manager.closeSession(sessionId);
    } catch (error) {
      if (active !== state) return;
      send(state, { type: "error", sessionId, code: "internal", message: errorMessage(error) });
      return;
    }
    if (active !== state) return;
    if (state.subscribedId === sessionId) cleanup(state);
    // 关闭会话会改变运行态；未订阅的连接也要收到列表刷新提示，
    // 因此由单连接 hub 统一广播，而不依赖 manager 的 remove 分支。
    send(state, { type: "sessionsChanged" });
  }

  async function handleSubscribe(state: ConnectionState, sessionId: string): Promise<void> {
    if (active !== state) return;
    // 切换会话时先退订旧会话，避免旧会话的事件继续下发。
    cleanup(state);
    const generation = state.subscribeGeneration;

    let opened: SessionSnapshot;
    try {
      opened = await manager.open(sessionId);
    } catch (error) {
      if (active === state && generation === state.subscribeGeneration) {
        send(state, {
          type: "error",
          sessionId,
          code: "session-not-found",
          message: errorMessage(error),
        });
      }
      return;
    }

    // 等待 open 期间连接可能被接管、关闭，或又收到新的 subscribe。
    if (active !== state || generation !== state.subscribeGeneration) return;

    state.subscribedId = sessionId;
    // 订阅登记后立刻在同一个同步续体里取最新快照并发送：
    // 期间不会有其他事件插入，快照与后续 event 帧之间不会丢帧。
    // manager 监听在连接建立时已注册，这里只需切换 subscribedId。
    const snapshot = manager.getSnapshot(sessionId) ?? opened;
    const commands = mergedCommands(sessionId, snapshot);
    state.lastExtensionsKey = JSON.stringify(snapshot.pendingExtensions);
    state.lastCommandsKey = JSON.stringify(commands);
    send(state, { type: "snapshot", ...snapshot, commands });
  }

  function connect(socket: WebSocket, _request: FastifyRequest): void {
    const state: ConnectionState = {
      socket,
      subscribedId: null,
      unsubscribeManager: null,
      lastExtensionsKey: "",
      lastCommandsKey: "",
      subscribeGeneration: 0,
    };

    if (active !== null && active.socket !== socket) {
      const previous = active;
      send(previous, { type: "error", code: "taken-over", message: "已在另一处打开" });
      dispose(previous);
      try {
        previous.socket.close(4001, "taken-over");
      } catch {
        // 旧连接已不可写，直接忽略。
      }
    }

    active = state;
    // 连接级订阅：即使未订阅任何会话，也要收到 sessionsChanged 以刷新列表。
    state.unsubscribeManager = manager.subscribe((event) => handleManagerEvent(state, event));
    socket.on("error", () => {
      if (active !== state) return;
      dispose(state);
      active = null;
    });
    socket.on("message", (raw) => {
      if (active !== state) return;
      let value: unknown;
      try {
        value = JSON.parse(rawToString(raw));
      } catch {
        sendInvalid(state);
        return;
      }
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        sendInvalid(state);
        return;
      }
      const message = value as Record<string, unknown>;
      if (typeof message.type !== "string") {
        sendInvalid(state);
        return;
      }
      // 未订阅时也按 sessionId 执行 prompt/abort：前端可能在切换会话的间隙发送。
      switch (message.type) {
        case "subscribe": {
          if (typeof message.sessionId !== "string") {
            sendInvalid(state);
            return;
          }
          void handleSubscribe(state, message.sessionId).catch((error: unknown) => {
            console.error("WebSocket 订阅处理失败", error);
          });
          return;
        }
        case "unsubscribe":
          cleanup(state);
          return;
        case "prompt": {
          if (typeof message.sessionId !== "string" || typeof message.text !== "string") {
            sendInvalid(state);
            return;
          }
          void handlePrompt(state, message.sessionId, message.text);
          return;
        }
        case "abort": {
          if (typeof message.sessionId !== "string") {
            sendInvalid(state);
            return;
          }
          void handleAbort(state, message.sessionId);
          return;
        }
        case "runCommand": {
          if (
            typeof message.sessionId !== "string"
            || typeof message.requestId !== "string"
            || typeof message.name !== "string"
          ) {
            sendInvalid(state);
            return;
          }
          const args = typeof message.args === "string" ? message.args : undefined;
          void handleRunCommand(state, message.sessionId, message.requestId, message.name, args);
          return;
        }
        case "refreshCommands": {
          if (typeof message.sessionId !== "string") {
            sendInvalid(state);
            return;
          }
          void handleRefreshCommands(state, message.sessionId);
          return;
        }
        case "setModel": {
          if (
            typeof message.sessionId !== "string"
            || typeof message.provider !== "string"
            || typeof message.modelId !== "string"
          ) {
            sendInvalid(state);
            return;
          }
          void handleSetModel(state, message.sessionId, message.provider, message.modelId);
          return;
        }
        case "setThinkingLevel": {
          if (typeof message.sessionId !== "string" || typeof message.level !== "string") {
            sendInvalid(state);
            return;
          }
          void handleSetThinkingLevel(state, message.sessionId, message.level);
          return;
        }
        case "extensionResponse": {
          if (typeof message.sessionId !== "string" || typeof message.requestId !== "string") {
            sendInvalid(state);
            return;
          }
          void handleExtensionResponse(
            state,
            message.sessionId,
            message.requestId,
            message.response,
          );
          return;
        }
        case "reconnectSession": {
          if (typeof message.sessionId !== "string") {
            sendInvalid(state);
            return;
          }
          void handleReconnect(state, message.sessionId);
          return;
        }
        case "closeSession": {
          if (typeof message.sessionId !== "string") {
            sendInvalid(state);
            return;
          }
          void handleCloseSession(state, message.sessionId);
          return;
        }
        default:
          sendInvalid(state);
      }
    });
    socket.on("close", () => {
      if (active !== state) return;
      dispose(state);
      active = null;
    });
    send(state, { type: "sessionsChanged" });
  }

  return {
    connect,
    close(): void {
      const current = active;
      active = null;
      if (current !== null) {
        dispose(current);
        current.socket.close(1000, "server-shutdown");
      }
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 按空白取第一个 token，用于识别手输的斜杠命令。 */
function firstToken(text: string): string {
  const match = /^\S+/.exec(text.trimStart());
  return match?.[0] ?? "";
}

function rawToString(raw: RawData): string {
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  return raw.toString("utf8");
}

function verifyUpgrade(deps: AppDeps, request: FastifyRequest): void {
  const token = request.cookies[SESSION_COOKIE];
  if (!verifySessionToken(deps.config.cookieSecret, token, deps.now())) {
    throw new HttpError(401, "unauthorized", "请先登录");
  }
  const source = request.headers.origin ?? request.headers.referer;
  if (!source) throw new HttpError(403, "origin-required", "缺少 Origin");
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw new HttpError(403, "forbidden-origin", "来源不匹配");
  }
  if (url.host !== request.headers.host) throw new HttpError(403, "forbidden-origin", "来源不匹配");
}

export function registerWsRoutes(app: FastifyInstance, deps: AppDeps): void {
  const hub = createWsHub(deps);
  app.addHook("onClose", () => {
    hub.close();
  });
  // 路由必须等 @fastify/websocket 插件加载完成后再注册，才能被插件的 onRoute 钩子识别。
  void app.register(async (instance) => {
    instance.get(
      "/ws",
      {
        websocket: true,
        preValidation: async (request) => {
          verifyUpgrade(deps, request);
        },
      },
      (socket, request) => {
        hub.connect(socket, request);
      },
    );
  });
}
