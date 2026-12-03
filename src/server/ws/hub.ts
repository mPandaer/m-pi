import type { FastifyInstance, FastifyRequest } from "fastify";
import type WebSocket from "ws";
import type { RawData } from "ws";
import type {
  AppCommandAction,
  ImageInput,
  PatchOp,
  SessionSnapshot,
  SessionState,
} from "../../shared/session.js";
import { validateImageInputs } from "../../shared/images.js";
import { PROTOCOL_VERSION, type PromptSendMode, type ServerMessage } from "../../shared/ws.js";
import type { AppDeps } from "../app.js";
import { SESSION_COOKIE, verifySessionToken } from "../auth.js";
import { HttpError } from "../http-errors.js";
import type { ManagerEvent } from "../sessions/manager.js";
import { APP_COMMANDS, isTuiOnly } from "./app-commands.js";
import { OutboundQueue, stripImageBytes, type OutboundOptions } from "./outbound.js";

export interface WsHub {
  connect(socket: WebSocket, request: FastifyRequest): void;
  close(): void;
}

const MAX_HOT = 5;
const MAX_TRACKED_INVALIDATIONS = 64;
const MAX_WITHDRAW_RESULTS = 128;
const WITHDRAW_RESULT_TTL_MS = 5 * 60_000;
type WithdrawResult = { ok: true; data: { text: string; imageCount: number } } | { ok: false; error: string };

interface Invalidation {
  sessionId: string;
  /** 发失效时的会话 revision：之后发过的、不低于它的快照才算覆盖这次恢复。 */
  revision: number;
  served: boolean;
  /**
   * 失效之后是否已经发出覆盖它的整份快照。只认失效之后发出的快照：
   * 失效之前发的那份正是客户端已经判为过期的那一份。
   */
  covered: boolean;
}

interface ConnectionState {
  socket: WebSocket;
  subscribedId: string | null;
  hot: Set<string>;
  protocolReady: boolean;
  protocolMismatch: boolean;
  needsSnapshot: Set<string>;
  /** 待发送的视图同步：每次发送都用当时的权威视图，避免排队时拿旧快照。 */
  pendingSnapshots: Map<string, "conditional" | "recovery">;
  /** 已发出的重建失效：编号 → 会话、当时的 revision 与回复状态。 */
  invalidations: Map<number, Invalidation>;
  nextInvalidation: number;
  lastSummaryAt: Map<string, number>;
  latestSummary: Map<string, Omit<SessionState, "contextUsage" | "subagents">>;
  summaryTimer?: ReturnType<typeof setTimeout>;
  flushTimer?: ReturnType<typeof setInterval>;
  outbound: OutboundQueue;
  // 连接建立即订阅 manager，随连接生命周期存续；退订会话只清 subscribedId。
  unsubscribeManager: (() => void) | null;
  // 每次 subscribe/unsubscribe 自增，用来作废仍在 await open 的旧订阅请求。
  subscribeGeneration: number;
}

export function createWsHub(deps: AppDeps, options?: OutboundOptions): WsHub {
  const manager = deps.manager;
  let active: ConnectionState | null = null;
  const compacting = new Set<string>();
  const withdrawals = new Map<string, { result: Promise<WithdrawResult>; expiresAt: number }>();

  function send(state: ConnectionState, message: ServerMessage): void {
    if (state.socket.readyState !== state.socket.OPEN) return;
    try {
      state.socket.send(JSON.stringify(message, stripImageBytes));
    } catch {
      // 连接在写入前关闭：忽略，由 close 事件清理状态。
    }
  }

  function noteClientView(state: ConnectionState, sessionId: string, revision: number): boolean {
    // Revision 一致只能证明客户端处理到了该帧，不能证明它成功应用了条目。
    if (state.pendingSnapshots.get(sessionId) === "recovery") return false;
    state.outbound.noteSnapshot(sessionId, revision);
    state.pendingSnapshots.delete(sessionId);
    state.needsSnapshot.delete(sessionId);
    return true;
  }

  function sendSnapshot(state: ConnectionState, sessionId: string, snapshot: SessionSnapshot): void {
    send(state, {
      type: "snapshot",
      protocolVersion: PROTOCOL_VERSION,
      ...snapshot,
    });
    state.pendingSnapshots.delete(sessionId);
    noteClientView(state, sessionId, snapshot.revision);
    // 这次快照是在这些失效之后发出的：不低于失效 revision 的条目由此视为已覆盖。
    for (const invalidation of state.invalidations.values()) {
      if (!invalidation.covered
        && invalidation.sessionId === sessionId
        && snapshot.revision >= invalidation.revision) {
        invalidation.covered = true;
      }
    }
  }

  function sendInvalidate(
    state: ConnectionState,
    sessionId: string,
    reason: "queue-overflow" | "view-rebuilt" | "no-view" | "process-closed",
  ): void {
    send(state, { type: "session.invalidate", sessionId, reason });
  }

  /** 发送排队的视图同步：每次都取当时的权威视图；积压时留到链路排空。 */
  function flushPendingSnapshots(state: ConnectionState): void {
    for (const sessionId of state.pendingSnapshots.keys()) {
      if (state.outbound.isBackpressured()) return;
      const snapshot = manager.getSnapshot(sessionId);
      if (snapshot === null) {
        state.pendingSnapshots.delete(sessionId);
        state.needsSnapshot.add(sessionId);
        sendInvalidate(state, sessionId, "no-view");
        continue;
      }
      sendSnapshot(state, sessionId, snapshot);
    }
  }

  /**
   * 把一次视图同步排进队列：默认必须给出视图（积压时排队，发送时取当时的权威视图）。
   * `skipIfPatched` 用于重连这类动作——补丁已经把视图送到时不再重发。
   */
  function queueSnapshot(
    state: ConnectionState,
    sessionId: string,
    options: { skipIfPatched?: boolean; recovery?: boolean } = {},
  ): void {
    if (options.skipIfPatched === true && !state.needsSnapshot.has(sessionId)
      && state.outbound.lastSentRevision(sessionId) === manager.getRevision(sessionId)) {
      return;
    }
    // 发送时取的快照会覆盖这里已有的待发操作与排空前到达的新操作。
    state.needsSnapshot.add(sessionId);
    state.outbound.drop(sessionId);
    if (state.pendingSnapshots.get(sessionId) !== "recovery") {
      state.pendingSnapshots.set(sessionId, options.recovery === true ? "recovery" : "conditional");
    }
    flushPendingSnapshots(state);
  }

  /** 重建失效带上编号：客户端的 resync 带回它，重复或已被覆盖的恢复才能被识别。 */
  function sendRebuildInvalidate(state: ConnectionState, sessionId: string): void {
    state.nextInvalidation += 1;
    const token = state.nextInvalidation;
    state.invalidations.set(token, {
      sessionId,
      revision: manager.getRevision(sessionId) ?? 0,
      served: false,
      covered: false,
    });
    // 长连接只保留最近的一批失效记录。
    if (state.invalidations.size > MAX_TRACKED_INVALIDATIONS) {
      const oldest = state.invalidations.keys().next().value;
      if (oldest !== undefined) state.invalidations.delete(oldest);
    }
    send(state, { type: "session.invalidate", sessionId, reason: "view-rebuilt", token });
  }

  function dispose(state: ConnectionState): void {
    state.subscribeGeneration += 1;
    state.subscribedId = null;
    state.hot.clear();
    state.needsSnapshot.clear();
    state.pendingSnapshots.clear();
    state.invalidations.clear();
    state.latestSummary.clear();
    if (state.summaryTimer !== undefined) clearTimeout(state.summaryTimer);
    state.summaryTimer = undefined;
    if (state.flushTimer !== undefined) clearInterval(state.flushTimer);
    state.flushTimer = undefined;
    state.unsubscribeManager?.();
    state.unsubscribeManager = null;
  }

  /** 侧栏摘要最多 10Hz：首个事件立即发，余下的在一个 100ms 窗口里合并。 */
  function sendSummary(state: ConnectionState, sessionId: string, sessionState: SessionState): void {
    // 上下文占用与子代理名单只属于会话视图，不进侧栏摘要。
    const { contextUsage: _contextUsage, subagents: _subagents, ...summary } = sessionState;
    state.latestSummary.set(sessionId, summary);
    const now = Date.now();
    const last = state.lastSummaryAt.get(sessionId) ?? 0;
    if (now - last >= 100) {
      state.lastSummaryAt.set(sessionId, now);
      state.latestSummary.delete(sessionId);
      send(state, { type: "sessionUpdate", sessionId, ...summary });
      return;
    }
    if (state.summaryTimer !== undefined) return;
    state.summaryTimer = setTimeout(() => {
      state.summaryTimer = undefined;
      if (active !== state) return;
      const at = Date.now();
      for (const [id, latest] of state.latestSummary) {
        state.lastSummaryAt.set(id, at);
        send(state, { type: "sessionUpdate", sessionId: id, ...latest });
      }
      state.latestSummary.clear();
    }, 100);
    state.summaryTimer.unref?.();
  }

  /**
   * 服务端整体换了条目：旧队列里的操作属于被替换的视图，全部作废。
   * 可见会话用权威快照替换（积压时先排队）；后台会话只标记失效，等客户端按需重同步。
   */
  function handleViewRebuilt(state: ConnectionState, sessionId: string): void {
    state.outbound.drop(sessionId);
    state.needsSnapshot.add(sessionId);
    // 恢复只由客户端的 resync 触发：每次失效对应一次回复，服务端不抢先发快照，
    // 也就不会出现“排空后先发一份、迟到的 resync 再发一份”的重复。
    if (state.subscribedId === sessionId || state.hot.has(sessionId)) {
      sendRebuildInvalidate(state, sessionId);
    }
  }

  function invalidateClosedProcess(state: ConnectionState, sessionId: string, preserveVisible = false): void {
    state.hot.delete(sessionId);
    state.needsSnapshot.delete(sessionId);
    state.pendingSnapshots.delete(sessionId);
    state.outbound.drop(sessionId);
    if (!preserveVisible && state.subscribedId === sessionId) {
      state.subscribedId = null;
      state.outbound.setVisible(null);
    }
    // 关闭时会丢弃排队补丁；失效帧绕过补丁队列，客户端才能清掉旧名单。
    sendInvalidate(state, sessionId, "process-closed");
  }

  function handleManagerEvent(state: ConnectionState, event: ManagerEvent): void {
    if (active !== state) return;
    if (event.type === "sessions-changed") {
      send(state, { type: "sessionsChanged" });
      return;
    }
    if (event.type === "view-rebuilt") {
      handleViewRebuilt(state, event.sessionId);
      return;
    }
    if (event.type === "process-closed") {
      invalidateClosedProcess(state, event.sessionId);
      return;
    }

    const { sessionId, revision, ops, state: sessionState } = event;
    // 未订阅的会话也推送状态摘要：左栏“需要操作”标记与通知依赖它。
    sendSummary(state, sessionId, sessionState);

    enqueuePatch(state, sessionId, ops, revision);
  }

  function enqueuePatch(state: ConnectionState, sessionId: string, ops: PatchOp[], revision: number): void {
    if (state.subscribedId !== sessionId && !state.hot.has(sessionId)) return;
    if (state.needsSnapshot.has(sessionId) || ops.length === 0) return;
    state.outbound.push(sessionId, ops, revision);
    state.outbound.flush();
  }

  function sendInvalid(state: ConnectionState, message = "无法识别的消息"): void {
    send(state, { type: "error", code: "invalid-message", message });
  }

  async function handlePrompt(
    state: ConnectionState,
    sessionId: string,
    text: string,
    clientMessageId: string | undefined,
    images: ImageInput[],
    sendMode: PromptSendMode | undefined,
  ): Promise<void> {
    const request = clientMessageId === undefined ? {} : { requestId: clientMessageId };
    // TUI 独有命令在 RPC 下没有实现，必须拦在 manager.prompt 之前，绝不发给模型。
    if (isTuiOnly(firstToken(text))) {
      send(state, {
        type: "error",
        sessionId,
        ...request,
        code: "unsupported-command",
        message: "Web 端暂不支持",
      });
      return;
    }
    // 命令被当前会话状态禁用（运行中无法重载/压缩等）时直接提示，不排队也不发给模型。
    if (text.trimStart().startsWith("/")) {
      const commandName = firstToken(text);
      const command = manager.getSnapshot(sessionId)?.commands.find((item) => item.name === commandName || item.aliases?.includes(commandName));
      if (command?.disabledReason !== undefined) {
        send(state, {
          type: "error",
          sessionId,
          ...request,
          code: "unsupported-command",
          message: command.disabledReason,
        });
        return;
      }
    }
    let accepted = false;
    try {
      await manager.prompt(sessionId, text, clientMessageId, {
        ...(images.length > 0 ? { images } : {}),
        ...(sendMode === undefined ? {} : { send: sendMode }),
        onAccepted: () => {
          accepted = true;
          if (active === state && clientMessageId !== undefined) {
            send(state, { type: "commandResult", sessionId, requestId: clientMessageId, ok: true });
          }
        },
      });
    } catch (error) {
      if (active !== state) return;
      // 已接受的消息不能因后续落库或停止失败被当成发送拒绝。
      if (accepted && clientMessageId !== undefined) return;
      send(state, { type: "error", sessionId, ...request, code: "internal", message: errorMessage(error) });
    }
  }

  async function handleWithdrawQueued(
    state: ConnectionState,
    sessionId: string,
    entryId: string,
    requestId: string,
    recoverOnly: boolean,
  ): Promise<void> {
    const now = Date.now();
    for (const [key, receipt] of withdrawals) {
      if (receipt.expiresAt <= now) withdrawals.delete(key);
    }
    const key = JSON.stringify([sessionId, entryId, requestId]);
    let receipt = withdrawals.get(key);
    if (receipt === undefined) {
      if (recoverOnly) {
        send(state, { type: "commandResult", sessionId, requestId, ok: false, error: "撤回结果未知或已过期" });
        return;
      }
      if (withdrawals.size >= MAX_WITHDRAW_RESULTS) {
        const completed = [...withdrawals].find(([, value]) => Number.isFinite(value.expiresAt));
        if (completed === undefined) {
          send(state, { type: "commandResult", sessionId, requestId, ok: false, error: "待处理撤回请求过多" });
          return;
        }
        withdrawals.delete(completed[0]);
      }
      const pending = {
        expiresAt: Infinity,
        result: manager.withdrawQueued(sessionId, entryId).then<WithdrawResult, WithdrawResult>(
          (data) => ({ ok: true, data }),
          (error: unknown) => ({ ok: false, error: errorMessage(error) }),
        ).finally(() => { pending.expiresAt = Date.now() + WITHDRAW_RESULT_TTL_MS; }),
      };
      withdrawals.set(key, pending);
      receipt = pending;
    }
    const result = await receipt.result;
    if (active === state) send(state, { type: "commandResult", sessionId, requestId, ...result });
  }

  async function handlePromoteQueued(
    state: ConnectionState,
    sessionId: string,
    entryId: string,
    requestId: string,
  ): Promise<void> {
    try {
      await manager.promoteQueued(sessionId, entryId);
      if (active !== state) return;
      send(state, { type: "commandResult", sessionId, requestId, ok: true });
    } catch (error) {
      if (active !== state) return;
      send(state, { type: "commandResult", sessionId, requestId, ok: false, error: errorMessage(error) });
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
    }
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
    requestId?: string,
  ): Promise<void> {
    try {
      await manager.setModel(sessionId, provider, modelId);
      if (active !== state || requestId === undefined) return;
      const modelState = await manager.getModelState(sessionId);
      if (active !== state) return;
      send(state, { type: "modelState", sessionId, requestId, state: modelState });
    } catch (error) {
      if (active !== state) return;
      send(state, {
        type: "error",
        sessionId,
        ...(requestId === undefined ? {} : { requestId }),
        code: "internal",
        message: errorMessage(error),
      });
    }
  }

  async function handleSetThinkingLevel(
    state: ConnectionState,
    sessionId: string,
    level: string,
    requestId?: string,
  ): Promise<void> {
    try {
      await manager.setThinkingLevel(sessionId, level);
      if (active !== state || requestId === undefined) return;
      const modelState = await manager.getModelState(sessionId);
      if (active !== state) return;
      send(state, { type: "modelState", sessionId, requestId, state: modelState });
    } catch (error) {
      if (active !== state) return;
      send(state, {
        type: "error",
        sessionId,
        ...(requestId === undefined ? {} : { requestId }),
        code: "internal",
        message: errorMessage(error),
      });
    }
  }

  async function handleExtensionResponse(
    state: ConnectionState,
    sessionId: string,
    requestId: string,
    response: unknown,
  ): Promise<void> {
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
    try {
      await manager.open(sessionId);
    } catch (error) {
      if (active !== state) return;
      send(state, { type: "error", sessionId, code: "session-not-found", message: errorMessage(error) });
      return;
    }
    if (active !== state) return;
    // open() 可能已经重建过；补丁已经把视图送到时不再重发。
    queueSnapshot(state, sessionId, { skipIfPatched: true });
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
    // 显式关闭只结束进程。可见会话仍订阅自动重开后的视图和补丁。
    invalidateClosedProcess(state, sessionId, true);
    send(state, { type: "sessionsChanged" });
  }

  async function handleSubscribe(
    state: ConnectionState,
    sessionId: string,
    knownRevision: number | undefined,
  ): Promise<void> {
    if (active !== state) return;
    state.subscribeGeneration += 1;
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

    if (active !== state || generation !== state.subscribeGeneration) return;
    const previous = state.subscribedId;
    if (previous !== null && previous !== sessionId && !state.hot.has(previous)) {
      state.outbound.drop(previous);
    }
    state.subscribedId = sessionId;
    state.outbound.setVisible(sessionId);
    const serverRevision = manager.getRevision(sessionId) ?? opened.revision;
    // 只有客户端明确声明已知 revision 且一致时才走快路径；否则必须发完整快照。
    if (knownRevision !== undefined && knownRevision === serverRevision
      && noteClientView(state, sessionId, serverRevision)) {
      send(state, { type: "subscribed", sessionId, revision: serverRevision });
      return;
    }
    if (manager.getSnapshot(sessionId) === null) {
      sendSnapshot(state, sessionId, opened);
      return;
    }
    // 慢路径与恢复共用同一条快照路径：背压时排队，发送时取当时的权威视图。
    queueSnapshot(state, sessionId);
  }

  function handleWatch(
    state: ConnectionState,
    sessions: Array<{ sessionId: string; revision?: number }>,
  ): void {
    const next = new Set<string>();
    for (const item of sessions) {
      if (typeof item.sessionId !== "string" || item.sessionId === "") continue;
      if (next.size >= MAX_HOT && !next.has(item.sessionId)) continue;
      const revision = manager.getRevision(item.sessionId);
      if (revision === null) {
        state.needsSnapshot.add(item.sessionId);
        state.outbound.drop(item.sessionId);
        sendInvalidate(state, item.sessionId, "no-view");
        continue;
      }
      if (item.revision !== undefined && item.revision !== revision) {
        state.needsSnapshot.add(item.sessionId);
        state.outbound.drop(item.sessionId);
        sendRebuildInvalidate(state, item.sessionId);
        continue;
      }
      next.add(item.sessionId);
      if (item.revision === revision || !state.needsSnapshot.has(item.sessionId)) {
        noteClientView(state, item.sessionId, revision);
      }
    }
    state.hot = next;
    state.outbound.setHot([...next]);
  }

  async function handleResync(
    state: ConnectionState,
    sessionId: string,
    knownRevision: number | undefined,
    token: number | undefined,
  ): Promise<void> {
    if (manager.getSnapshot(sessionId) === null) {
      try {
        await manager.open(sessionId);
      } catch (error) {
        if (active !== state) return;
        send(state, { type: "error", sessionId, code: "session-not-found", message: errorMessage(error) });
        return;
      }
      if (active !== state) return;
    }
    const invalidation = token === undefined ? undefined : state.invalidations.get(token);
    if (invalidation === undefined || invalidation.sessionId !== sessionId) {
      // 普通 resync：客户端说本地视图不可信，必须无条件给一份完整快照。
      queueSnapshot(state, sessionId, { recovery: true });
      return;
    }
    // 已经回复过这条失效，或之后已有普通补丁推进：重复回复不再补快照。
    if (invalidation.served) return;
    invalidation.served = true;
    const revision = manager.getRevision(sessionId);
    // 客户端已经持有这一份视图：确认同步即可，不再重发整份快照。
    if (knownRevision !== undefined && revision !== null && knownRevision === revision
      && noteClientView(state, sessionId, revision)) {
      send(state, { type: "subscribed", sessionId, revision });
      return;
    }
    // 失效之后已经发过覆盖它的整份快照（哪怕之后又推进了 revision）：恢复已完成。
    // 只认失效之后发出的快照，失效之前那份正是客户端判为过期的那一份。
    if (invalidation.covered) return;
    queueSnapshot(state, sessionId);
  }

  function handleEntrySync(state: ConnectionState, sessionId: string, id: string): void {
    const snapshot = manager.getSnapshot(sessionId);
    if (snapshot === null) {
      sendInvalidate(state, sessionId, "no-view");
      return;
    }
    const entry = snapshot.entries.find((item) => item.id === id);
    if (entry === undefined) return;
    enqueuePatch(state, sessionId, [{ op: "entry.replace", entry }], snapshot.revision);
  }

  function connect(socket: WebSocket, _request: FastifyRequest): void {
    const state: ConnectionState = {
      socket,
      subscribedId: null,
      hot: new Set(),
      protocolReady: false,
      protocolMismatch: false,
      needsSnapshot: new Set(),
      pendingSnapshots: new Map(),
      invalidations: new Map(),
      nextInvalidation: 0,
      lastSummaryAt: new Map(),
      latestSummary: new Map(),
      summaryTimer: undefined,
      outbound: undefined as unknown as OutboundQueue,
      unsubscribeManager: null,
      subscribeGeneration: 0,
    };
    state.outbound = new OutboundQueue({
      send: (message) => send(state, message),
      bufferedAmount: options?.bufferedAmount ?? (() => socket.bufferedAmount),
      onInvalidate: (sessionId) => {
        state.needsSnapshot.add(sessionId);
        sendInvalidate(state, sessionId, "queue-overflow");
      },
    }, options);
    // 链路恢复后即使没有新事件也要把排队的补丁补发出去。
    state.flushTimer = setInterval(() => {
      if (active !== state) return;
      state.outbound.flush();
      flushPendingSnapshots(state);
    }, 16);
    state.flushTimer.unref?.();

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
      if (state.protocolMismatch && message.type !== "hello") {
        send(state, { type: "error", code: "protocol-mismatch", message: "前后端协议版本不一致" });
        return;
      }
      switch (message.type) {
        case "hello": {
          const version = message.protocolVersion;
          if (version !== PROTOCOL_VERSION) {
            state.protocolMismatch = true;
            send(state, { type: "error", code: "protocol-mismatch", message: "前后端协议版本不一致" });
            return;
          }
          state.protocolReady = true;
          send(state, { type: "hello", protocolVersion: PROTOCOL_VERSION });
          return;
        }
        case "subscribe": {
          if (typeof message.sessionId !== "string") {
            sendInvalid(state);
            return;
          }
          const knownRevision = typeof message.knownRevision === "number"
            ? message.knownRevision
            : undefined;
          void handleSubscribe(state, message.sessionId, knownRevision).catch((error: unknown) => {
            console.error("WebSocket 订阅处理失败", error);
          });
          return;
        }
        case "unsubscribe":
          state.subscribedId = null;
          state.outbound.setVisible(null);
          state.subscribeGeneration += 1;
          return;
        case "watch": {
          if (!Array.isArray(message.sessions)) {
            sendInvalid(state);
            return;
          }
          handleWatch(
            state,
            message.sessions.filter(
              (item): item is { sessionId: string; revision?: number } =>
                item !== null && typeof item === "object" && typeof (item as Record<string, unknown>).sessionId === "string",
            ),
          );
          return;
        }
        case "resync": {
          if (typeof message.sessionId !== "string") {
            sendInvalid(state);
            return;
          }
          const knownRevision = typeof message.knownRevision === "number"
            ? message.knownRevision
            : undefined;
          const token = typeof message.token === "number" ? message.token : undefined;
          void handleResync(state, message.sessionId, knownRevision, token).catch((error: unknown) => {
            console.error("WebSocket 重同步失败", error);
          });
          return;
        }
        case "entry.sync": {
          if (typeof message.sessionId !== "string" || typeof message.id !== "string") {
            sendInvalid(state);
            return;
          }
          handleEntrySync(state, message.sessionId, message.id);
          return;
        }
        case "prompt": {
          if (typeof message.sessionId !== "string" || typeof message.text !== "string") {
            sendInvalid(state);
            return;
          }
          const { sessionId } = message;
          const clientMessageId = typeof message.clientMessageId === "string" ? message.clientMessageId : undefined;
          const rejectPrompt = (reason: string) => send(state, {
            type: "error", code: "invalid-message", sessionId,
            ...(clientMessageId === undefined ? {} : { requestId: clientMessageId }), message: reason,
          });
          const sendMode = message.send;
          if (sendMode !== undefined && sendMode !== "auto" && sendMode !== "queue" && sendMode !== "direct") {
            rejectPrompt("发送方式不合法");
            return;
          }
          const validated = validateImageInputs(message.images);
          if (!validated.ok) {
            rejectPrompt(validated.reason);
            return;
          }
          if (message.text === "" && validated.images.length === 0) {
            rejectPrompt("消息为空");
            return;
          }
          void handlePrompt(state, sessionId, message.text, clientMessageId, validated.images, sendMode);
          return;
        }
        case "queue.withdraw": {
          if (
            typeof message.sessionId !== "string"
            || typeof message.entryId !== "string"
            || typeof message.requestId !== "string"
          ) {
            sendInvalid(state);
            return;
          }
          void handleWithdrawQueued(state, message.sessionId, message.entryId, message.requestId, message.recoverOnly === true);
          return;
        }
        case "queue.promote": {
          if (
            typeof message.sessionId !== "string"
            || typeof message.entryId !== "string"
            || typeof message.requestId !== "string"
          ) {
            sendInvalid(state);
            return;
          }
          void handlePromoteQueued(state, message.sessionId, message.entryId, message.requestId);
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
          void handleSetModel(
            state,
            message.sessionId,
            message.provider,
            message.modelId,
            typeof message.requestId === "string" ? message.requestId : undefined,
          );
          return;
        }
        case "setThinkingLevel": {
          if (typeof message.sessionId !== "string" || typeof message.level !== "string") {
            sendInvalid(state);
            return;
          }
          void handleSetThinkingLevel(
            state,
            message.sessionId,
            message.level,
            typeof message.requestId === "string" ? message.requestId : undefined,
          );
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
  const hub = createWsHub(deps, deps.outboundOptions);
  app.addHook("onClose", () => {
    hub.close();
  });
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
