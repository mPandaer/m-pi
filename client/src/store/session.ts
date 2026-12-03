import { startTransition } from "react";
import { create } from "zustand";
import type {
  ChatEntry,
  CommandInfo,
  ExtensionRequest,
  ImageInput,
  ModelState,
  SessionSnapshot,
  SessionState,
} from "@shared/session.js";
import { validateImageInputs } from "@shared/images.js";
import type { PatchFrame, PromptSendMode, ServerMessage } from "@shared/ws.js";
import { fetchModelState } from "../lib/api.js";
import { migrateChatRebuild } from "../lib/chat-rebuild.js";
import { mergeDraft } from "../lib/draft.js";
import { forgetLocalImages, localImageBlobs, localImageUrls, releaseLocalImageUrls, rememberLocalImages } from "../lib/session-images.js";
import {
  createSessionSocket,
  type ConnectionStatus,
  type SessionSocket,
  type SocketHandlers,
} from "../lib/socket.js";
import { useAppStore } from "./app.js";

export interface SessionView {
  sessionId: string;
  revision: number;
  state: SessionState;
  entries: ChatEntry[];
  entriesById: Map<string, ChatEntry>;
  rebuiltRowIds?: ReadonlyMap<string, string>;
  commands: CommandInfo[];
  pendingExtensions: ExtensionRequest[];
  status: "synced" | "stale" | "loading";
  /** 清掉失效名单后，即使 revision 相同也需要权威快照。 */
  needsRosterSnapshot?: true;
  lastUsedAt: number;
}

export interface SessionStore {
  views: Map<string, SessionView>;
  visibleId: string | null;
  hot: string[];
  connection: ConnectionStatus;
  protocol: "connecting" | "ready" | "mismatch";
  error: string | null;
  pendingPromptUnknown: boolean;
  commandResult: CommandResultState | null;
  queueFeedback: Map<string, QueueFeedback[]>;
  takeQueueFeedback(sessionId: string): QueueFeedback[];
  /**
   * 当前可见会话待确认的停止；`null` 表示没有。它是 `stopRequests` 的投影。
   * 断线或视图未同步时为 `unknown`，同步后按同一轮的服务器状态清理。
   */
  stopRequest: StopRequestState | null;
  /** 按会话保存的待确认停止：切换会话不会丢掉另一边的请求。 */
  stopRequests: Map<string, SessionStopState>;
  /** 会话级模型状态；切换模型/思考级别后由服务端回执刷新。 */
  modelStates: Map<string, ModelState>;
  connect(): void;
  handleMessage(msg: ServerMessage): void;
  subscribe(sessionId: string): void;
  /** 把一个会话加入热集合（LRU，最多 5 个），并向服务端同步 watch。 */
  touchHot(sessionId: string): void;
  /** 排队提交等待条目同步或拒绝，直发保持现有语义。 */
  sendMessage(text: string, images?: ImageInput[], send?: PromptSendMode, blobs?: readonly Blob[]): PromptSubmission;
  /** 撤回后合并会话草稿，并将附件和提示交给该会话的输入区。 */
  withdrawQueued(entryId: string): void;
  /** 立即发送一条排队消息（运行中会先停止当前轮）。 */
  promoteQueued(entryId: string): void;
  /** 返回 false 表示没有发送：未连接、视图未同步或已有待确认的停止。 */
  abort(): boolean;
  /** 返回 false 表示连接未打开，回答没有发出。 */
  sendExtensionResponse(requestId: string, response: unknown): boolean;
  /** 拉取并共享模型状态；失败时 reject。 */
  loadModelState(sessionId: string): Promise<ModelState>;
  /** 切换模型；收到同一 requestId 的 modelState 回执后 resolve。 */
  setModel(sessionId: string, provider: string, modelId: string): Promise<ModelState>;
  /** 切换思考级别；收到同一 requestId 的 modelState 回执后 resolve。 */
  setThinkingLevel(sessionId: string, level: string): Promise<ModelState>;
  runCommand(name: string, args: string): void;
  reconnectSession(sessionId: string): void;
  closeSession(sessionId: string): boolean;
  reconnect(): void;
  disconnect(): void;
  clearError(): void;
  clearCommandResult(): void;
}

export interface CommandResultState {
  requestId: string;
  name: string | null;
  ok: boolean;
  data: unknown;
  error: string | null;
}

export type StopStatus = "requested" | "unknown";

/** 一次已发出、等待服务器确认的停止；`unknown` 表示断线后还没拿到权威视图。 */
export interface StopRequestState {
  sessionId: string;
  turnId: string;
  status: StopStatus;
}

/** 按会话保存的停止请求；`awaitingView` 表示结果要等该会话的权威视图。 */
export interface SessionStopState {
  turnId: string;
  status: StopStatus;
  awaitingView: boolean;
}

export interface SessionStoreOptions {
  createSocket?: (handlers: SocketHandlers) => SessionSocket;
}

export function viewFromSnapshot(snapshot: SessionSnapshot): SessionView {
  const entries = snapshot.entries.map((entry) => ({ ...entry }));
  return {
    sessionId: snapshot.sessionId,
    revision: snapshot.revision,
    state: snapshot.state,
    entries,
    entriesById: new Map(entries.map((entry) => [entry.id, entry])),
    commands: snapshot.commands,
    pendingExtensions: snapshot.pendingExtensions,
    status: "synced",
    lastUsedAt: Date.now(),
  };
}

function replaceEntry(view: SessionView, entry: ChatEntry): void {
  const index = view.entries.findIndex((item) => item.id === entry.id);
  if (index === -1) view.entries.push(entry);
  else view.entries[index] = entry;
  view.entriesById.set(entry.id, entry);
}

export type ApplyResult = "ok" | "resync" | "entry-sync";

/** 把一个 patch 原子应用到会话视图；返回 resync/entry-sync 时调用方负责重同步。 */
export function applyPatch(view: SessionView, frame: PatchFrame): ApplyResult {
  if (view.revision !== frame.baseRevision) return "resync";
  let entrySync = false;
  for (const op of frame.ops) {
    switch (op.op) {
      case "entry.begin": {
        replaceEntry(view, { ...op.entry });
        break;
      }
      case "entry.append": {
        const entry = view.entriesById.get(op.id);
        if (entry === undefined) {
          entrySync = true;
          break;
        }
        const current = op.field === "text" ? entry.text : (entry.thinking ?? "");
        if (current.length !== op.offset) {
          entrySync = true;
          break;
        }
        const next: ChatEntry = op.field === "text"
          ? { ...entry, text: entry.text + op.text }
          : { ...entry, thinking: (entry.thinking ?? "") + op.text };
        replaceEntry(view, next);
        break;
      }
      case "entry.replace":
      case "entry.finalize":
      case "entry.upsert": {
        replaceEntry(view, { ...op.entry });
        break;
      }
      case "entry.remove": {
        view.entries = view.entries.filter((entry) => entry.id !== op.id);
        view.entriesById.delete(op.id);
        break;
      }
      case "state.patch":
        view.state = { ...view.state, ...op.state };
        break;
      case "commands.replace":
        view.commands = op.commands;
        break;
      case "extensions.replace":
        view.pendingExtensions = op.pendingExtensions;
        break;
    }
  }
  view.revision = frame.revision;
  return entrySync ? "entry-sync" : "ok";
}

function snapshotOf(message: Extract<ServerMessage, { type: "snapshot" }>): SessionSnapshot {
  const { type: _type, protocolVersion: _version, ...snapshot } = message;
  return snapshot;
}

let commandRequestCounter = 0;

function nextCommandRequestId(): string {
  commandRequestCounter += 1;
  return `cmd-${Date.now()}-${commandRequestCounter}`;
}

let modelRequestCounter = 0;

function nextModelRequestId(): string {
  modelRequestCounter += 1;
  return `model-${Date.now()}-${modelRequestCounter}`;
}

/** 模型/思考级别切换的服务端回执超时。 */
export const MODEL_REQUEST_TIMEOUT_MS = 15_000;

interface PendingModelRequest {
  resolve(state: ModelState): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export const QUEUE_REQUEST_TIMEOUT_MS = 15_000;

export type PromptSubmission = string | false | Promise<string | null>;

export type QueueFeedback =
  | { notice: string }
  | { blobs: readonly Blob[]; imageCount: number; focus: boolean };

interface PendingQueueReceipt {
  sessionId: string;
  kind: "withdraw" | "promote";
  blobs: readonly Blob[];
  timer: ReturnType<typeof setTimeout>;
}

interface PendingQueuePrompt {
  sessionId: string;
  resolve(error: string | null): void;
  timer: ReturnType<typeof setTimeout>;
}

function newClientMessageId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // 非安全上下文没有 randomUUID，退回时间戳 + 随机数。
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** 视图里最后一个已发布的停止轮次；服务器把本轮标成 stopping 后的权威依据。 */
function stoppingTurnId(view: SessionView | null): string | null {
  if (view === null) return null;
  for (let index = view.entries.length - 1; index >= 0; index -= 1) {
    const entry = view.entries[index]!;
    if (entry.type === "turn" && entry.turnState === "stopping") return entry.id;
  }
  return null;
}

/** 视图里最后一个仍在运行的轮次：停止请求还没被服务器确认时的目标。 */
function runningTurnId(view: SessionView | null): string | null {
  if (view === null) return null;
  for (let index = view.entries.length - 1; index >= 0; index -= 1) {
    const entry = view.entries[index]!;
    if (entry.type === "turn" && entry.turnState === "running") return entry.id;
  }
  return null;
}

export function createSessionStore(options: SessionStoreOptions = {}) {
  const createSocket =
    options.createSocket ??
    ((handlers: SocketHandlers) => createSessionSocket(handlers));

  let socket: SessionSocket | null = null;
  let pendingPromptAt: number | null = null;
  const pendingCommands = new Map<string, { name: string; sessionId: string }>();
  const pendingModelRequests = new Map<string, PendingModelRequest>();
  const pendingQueueReceipts = new Map<string, PendingQueueReceipt>();
  const pendingQueuePrompts = new Map<string, PendingQueuePrompt>();
  const localImageEntries = new Map<string, string>();

  return create<SessionStore>()((set, get) => {
    function addQueueFeedback(sessionId: string, feedback: QueueFeedback): void {
      const queueFeedback = new Map(get().queueFeedback);
      queueFeedback.set(sessionId, [...(queueFeedback.get(sessionId) ?? []), feedback]);
      set({ queueFeedback });
    }

    function forgetPromptImages(entryId: string): void {
      localImageEntries.delete(entryId);
      forgetLocalImages(entryId);
    }

    function finishQueuePrompt(requestId: string, error: string | null): void {
      const pending = pendingQueuePrompts.get(requestId);
      if (pending === undefined) return;
      pendingQueuePrompts.delete(requestId);
      clearTimeout(pending.timer);
      if (error !== null) forgetPromptImages(`user-${requestId}`);
      pending.resolve(error);
    }

    function takeQueueReceipt(requestId: string): PendingQueueReceipt | undefined {
      const pending = pendingQueueReceipts.get(requestId);
      if (pending !== undefined) {
        pendingQueueReceipts.delete(requestId);
        clearTimeout(pending.timer);
      }
      return pending;
    }

    function retireQueueRequests(): void {
      for (const [requestId, pending] of pendingQueueReceipts) {
        takeQueueReceipt(requestId);
        addQueueFeedback(pending.sessionId, { notice: "连接已断开，排队操作结果未知" });
      }
      for (const requestId of pendingQueuePrompts.keys()) {
        finishQueuePrompt(requestId, "连接已断开，排队发送结果未知");
      }
    }

    function requestQueueAction(kind: PendingQueueReceipt["kind"], entryId: string): void {
      const { visibleId: sessionId, connection, views } = get();
      if (sessionId === null) return;
      if (connection !== "open" || views.get(sessionId)?.status !== "synced") {
        addQueueFeedback(sessionId, { notice: "连接不可用，排队操作未发送" });
        return;
      }
      const requestId = `queue-${newClientMessageId()}`;
      const timer = setTimeout(() => {
        takeQueueReceipt(requestId);
        addQueueFeedback(sessionId, { notice: "等待排队操作回执超时，结果未知" });
      }, QUEUE_REQUEST_TIMEOUT_MS);
      // 删除气泡的补丁可能先于回执到达，单独保留 Blob 直至本次撤回结束。
      const blobs = kind === "withdraw" ? localImageBlobs(entryId) ?? [] : [];
      pendingQueueReceipts.set(requestId, { sessionId, kind, blobs, timer });
      if (!getSocket().send({ type: `queue.${kind}`, sessionId, entryId, requestId })) {
        takeQueueReceipt(requestId);
        addQueueFeedback(sessionId, { notice: "连接不可用，排队操作未发送" });
      }
    }

    function confirmPromptEntry(sessionId: string, entry: ChatEntry): void {
      if (entry.type !== "user" || !entry.id.startsWith("user-")) return;
      const requestId = entry.id.slice(5);
      if (pendingQueuePrompts.get(requestId)?.sessionId === sessionId) finishQueuePrompt(requestId, null);
      // imageRef 由权威视图提供。队列中的图片仍需要本地副本来撤回。
      if (localImageEntries.get(entry.id) !== sessionId) return;
      if (!entry.queued && entry.imageRef !== undefined) {
        forgetPromptImages(entry.id);
      } else if (localImageUrls(entry.id) === undefined) {
        const blobs = localImageBlobs(entry.id);
        if (blobs !== undefined) rememberLocalImages(entry.id, blobs);
      }
    }

    function applyConnectionStatus(status: ConnectionStatus): void {
      const pending = pendingPromptAt !== null;
      const previous = get().connection;
      set((state) => ({
        connection: status,
        pendingPromptUnknown:
          status === "reconnecting" && pending ? true : state.pendingPromptUnknown,
      }));
      // 已建立的连接断开后缓存视图仍在，但在服务器再次确认之前不能操作，停止结果也未知。
      if (previous === "open" && status !== "open") {
        markViewsUnconfirmed();
        retireQueueRequests();
      }
      if (status !== "open" && get().stopRequests.size > 0) {
        setStopRequests((next) => {
          for (const [id, pendingStop] of next) {
            next.set(id, { ...pendingStop, awaitingView: true, status: "unknown" });
          }
        });
      }
      publishStopRequest();
    }

    /** 缓存视图继续展示，但在下一次权威同步之前标记为不可操作。 */
    function markViewsUnconfirmed(): void {
      const views = new Map(get().views);
      let changed = false;
      for (const [id, view] of views) {
        if (view.status !== "synced") continue;
        views.set(id, { ...view, status: "stale" });
        changed = true;
      }
      if (changed) set({ views });
    }

    /** 把按会话保存的停止记录投影成当前可见会话的 `stopRequest`。 */
    function publishStopRequest(): void {
      const { visibleId, stopRequests } = get();
      const pending = visibleId === null ? undefined : stopRequests.get(visibleId);
      const next: StopRequestState | null = visibleId === null || pending === undefined
        ? null
        : { sessionId: visibleId, turnId: pending.turnId, status: pending.status };
      const current = get().stopRequest;
      const same = next === null
        ? current === null
        : current !== null
          && current.sessionId === next.sessionId
          && current.turnId === next.turnId
          && current.status === next.status;
      if (!same) set({ stopRequest: next });
    }

    function setStopRequests(update: (next: Map<string, SessionStopState>) => void): void {
      const next = new Map(get().stopRequests);
      update(next);
      set({ stopRequests: next });
      publishStopRequest();
    }

    /** 视图已确认时停止状态才是「正在停止」，否则只是结果未知。 */
    function stopStatusIn(view: SessionView, awaitingView: boolean): StopStatus {
      const state = get();
      return !awaitingView && state.connection === "open" && view.status === "synced"
        ? "requested"
        : "unknown";
    }

    /**
     * 用一次视图同步核对该会话的停止请求：服务器发布的 stopping 轮次是权威依据；
     * 请求还没被确认时只跟随同一轮条目。恢复后的权威视图仍显示这一轮在运行，
     * 说明停止没有生效，请求清空后用户可以手动重试。
     */
    function reconcileStop(view: SessionView, authoritative = false): void {
      const current = get().stopRequests.get(view.sessionId);
      const stopping = stoppingTurnId(view);
      if (current === undefined) {
        if (stopping === null) return;
        const status = stopStatusIn(view, false);
        setStopRequests((next) => next.set(view.sessionId, {
          turnId: stopping, status, awaitingView: false,
        }));
        return;
      }
      const wasAwaiting = current.awaitingView;
      const base: SessionStopState = authoritative ? { ...current, awaitingView: false } : current;
      const status = stopStatusIn(view, base.awaitingView);
      if (stopping !== null) {
        if (base.turnId === stopping && base.status === status) return;
        setStopRequests((next) => next.set(view.sessionId, { ...base, turnId: stopping, status }));
        return;
      }
      const turn = view.entriesById.get(current.turnId);
      if (turn !== undefined && turn.turnState === "running") {
        if (authoritative && wasAwaiting) {
          setStopRequests((next) => next.delete(view.sessionId));
          return;
        }
        // 普通补丁还没带来 stopping：保留请求，直到同一轮给出证据。
        if (base.status === status) return;
        setStopRequests((next) => next.set(view.sessionId, { ...base, status }));
        return;
      }
      setStopRequests((next) => next.delete(view.sessionId));
    }

    function getSocket(): SessionSocket {
      if (socket !== null) return socket;
      socket = createSocket({
        onMessage: (message) => get().handleMessage(message),
        onStatus: applyConnectionStatus,
      });
      return socket;
    }

    async function refreshLists(): Promise<void> {
      try {
        await useAppStore.getState().loadLists();
      } catch {
        // 保留现有列表，等服务端下一次 sessionsChanged。
      }
    }

    function clearPendingPrompt(): void {
      pendingPromptAt = null;
      if (get().pendingPromptUnknown) set({ pendingPromptUnknown: false });
    }

    function requestModel(send: (requestId: string) => void): Promise<ModelState> {
      if (get().connection !== "open") {
        return Promise.reject(new Error("模型设置失败：连接未打开"));
      }
      const requestId = nextModelRequestId();
      return new Promise<ModelState>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingModelRequests.delete(requestId);
          reject(new Error("切换模型超时"));
        }, MODEL_REQUEST_TIMEOUT_MS) as ReturnType<typeof setTimeout> & { unref?: () => void };
        timer.unref?.();
        pendingModelRequests.set(requestId, { resolve, reject, timer });
        try {
          send(requestId);
        } catch (error) {
          pendingModelRequests.delete(requestId);
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    }

    function resolveModelRequest(requestId: string, state: ModelState): void {
      const pending = pendingModelRequests.get(requestId);
      if (pending === undefined) return;
      pendingModelRequests.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve(state);
    }

    /** 返回 true 表示确有同 requestId 的待处理项被拒绝。 */
    function rejectModelRequest(requestId: string, error: Error): boolean {
      const pending = pendingModelRequests.get(requestId);
      if (pending === undefined) return false;
      pendingModelRequests.delete(requestId);
      clearTimeout(pending.timer);
      pending.reject(error);
      return true;
    }

    /** 写入回执状态；回执省略 providers 时保留上一次的分组信息。 */
    function applyModelState(sessionId: string, state: ModelState): ModelState {
      const previous = get().modelStates.get(sessionId);
      const providers = state.providers ?? previous?.providers;
      const next = providers === undefined ? state : { ...state, providers };
      const modelStates = new Map(get().modelStates);
      modelStates.set(sessionId, next);
      set({ modelStates });
      return next;
    }

    function updateViews(view: SessionView): void {
      const views = new Map(get().views);
      views.set(view.sessionId, view);
      // 用 transition 标记视图更新，React 会合并同一帧内的多次补丁，避免逐帧阻塞输入。
      startTransition(() => set({ views }));
    }

    function markStale(sessionId: string, clearSubagents = false): SessionView | null {
      const view = get().views.get(sessionId);
      if (view === undefined) return null;
      const stale: SessionView = { ...view, status: "stale" };
      if (clearSubagents && (view.state.subagents?.length ?? 0) > 0) {
        stale.state = { ...view.state, subagents: [] };
        stale.needsRosterSnapshot = true;
      }
      updateViews(stale);
      return stale;
    }

    /**
     * 请求重同步。恢复型（失效、停止出错）带上本地 revision 与失效编号，服务器可以
     * 只回确认或识别重复回复；补丁链断掉时本地视图不可信，必须换一份完整快照。
     */
    function sendResync(
      sessionId: string,
      options: { recovery?: boolean; token?: number } = {},
    ): void {
      if (get().connection !== "open") return;
      const view = get().views.get(sessionId);
      const revision = options.recovery === true && !view?.needsRosterSnapshot ? view?.revision : undefined;
      getSocket().send({
        type: "resync",
        sessionId,
        ...(revision === undefined ? {} : { knownRevision: revision }),
        ...(options.token === undefined ? {} : { token: options.token }),
      });
    }

    function sendWatch(): void {
      if (get().connection !== "open") return;
      const { hot, visibleId, views } = get();
      const sessions = hot
        .filter((id) => id !== visibleId)
        .map((id) => {
          const view = views.get(id);
          return view === undefined || view.needsRosterSnapshot
            ? { sessionId: id } : { sessionId: id, revision: view.revision };
        });
      getSocket().send({ type: "watch", sessions });
    }

    return {
      views: new Map(),
      visibleId: null,
      hot: [],
      connection: "connecting",
      protocol: "connecting",
      error: null,
      pendingPromptUnknown: false,
      commandResult: null,
      queueFeedback: new Map(),
      stopRequest: null,
      stopRequests: new Map(),
      modelStates: new Map(),

      takeQueueFeedback(sessionId) {
        const feedback = get().queueFeedback.get(sessionId);
        if (feedback === undefined) return [];
        const queueFeedback = new Map(get().queueFeedback);
        queueFeedback.delete(sessionId);
        set({ queueFeedback });
        return feedback;
      },

      connect() {
        if (get().connection === "taken-over") return;
        getSocket().connect();
      },

      handleMessage(message) {
        switch (message.type) {
          case "hello": {
            set({ protocol: "ready" });
            if (get().hot.length > 0) sendWatch();
            return;
          }

          case "snapshot": {
            const view = viewFromSnapshot(snapshotOf(message));
            clearPendingPrompt();
            for (const entry of view.entries) confirmPromptEntry(view.sessionId, entry);
            for (const [entryId, sessionId] of localImageEntries) {
              if (sessionId === view.sessionId && !view.entriesById.has(entryId)
                && !pendingQueuePrompts.has(entryId.slice(5))) forgetPromptImages(entryId);
            }
            const views = new Map(get().views);
            const previous = views.get(view.sessionId);
            if (previous !== undefined) {
              view.rebuiltRowIds = migrateChatRebuild(view.sessionId, previous.entries, view.entries)
                ?? previous.rebuiltRowIds;
            }
            views.set(view.sessionId, view);
            startTransition(() => set({ views, visibleId: get().visibleId ?? view.sessionId }));
            useAppStore.getState().setNeedsAction(view.sessionId, view.state.needsAction);
            reconcileStop(view, true);
            publishStopRequest();
            return;
          }

          case "patch": {
            const existing = get().views.get(message.sessionId);
            if (existing === undefined) {
              if (message.sessionId === get().visibleId) sendResync(message.sessionId);
              return;
            }
            const result = applyPatch(existing, message);
            if (result !== "resync") {
              for (const op of message.ops) {
                if (op.op === "entry.upsert" || op.op === "entry.finalize" || op.op === "entry.replace") {
                  confirmPromptEntry(message.sessionId, op.entry);
                } else if (op.op === "entry.remove" && localImageEntries.get(op.id) === message.sessionId) {
                  forgetPromptImages(op.id);
                }
              }
            }
            updateViews({ ...existing, lastUsedAt: Date.now() });
            useAppStore.getState().setNeedsAction(existing.sessionId, existing.state.needsAction);
            reconcileStop(existing);
            if (result === "resync") {
              const stale = markStale(message.sessionId);
              if (stale !== null) reconcileStop(stale);
              sendResync(message.sessionId);
            } else if (result === "entry-sync") {
              const pending = existing.entries.find((entry) => entry.pending === true);
              if (pending !== undefined) {
                getSocket().send({ type: "entry.sync", sessionId: message.sessionId, id: pending.id });
              } else {
                sendResync(message.sessionId);
              }
            }
            return;
          }

          case "subscribed": {
            const view = get().views.get(message.sessionId);
            if (view !== undefined && view.revision === message.revision) {
              if (view.needsRosterSnapshot) {
                if (message.sessionId === get().visibleId) sendResync(message.sessionId);
                return;
              }
              const synced: SessionView = { ...view, status: "synced" };
              updateViews(synced);
              reconcileStop(synced, true);
            }
            return;
          }

          case "session.invalidate": {
            if (message.reason === "process-closed" && useAppStore.getState().forgetOptimistic(message.sessionId)) {
              void refreshLists();
            }
            const stale = markStale(message.sessionId, true);
            if (stale !== null) reconcileStop(stale);
            if (message.sessionId === get().visibleId) {
              sendResync(message.sessionId, {
                recovery: true,
                ...(message.token === undefined ? {} : { token: message.token }),
              });
            }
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

          case "error": {
            if (message.code === "taken-over") {
              applyConnectionStatus("taken-over");
              return;
            }
            if (message.code === "protocol-mismatch") {
              set({ protocol: "mismatch", error: message.message });
              return;
            }
            if (message.requestId !== undefined
              && rejectModelRequest(message.requestId, new Error(message.message))) {
              return;
            }
            if (message.requestId?.startsWith("queue-")) {
              const pending = pendingQueueReceipts.get(message.requestId);
              if (pending !== undefined && pending.sessionId === message.sessionId) {
                takeQueueReceipt(message.requestId);
                addQueueFeedback(pending.sessionId, { notice: message.message });
              }
              return;
            }
            if (message.requestId?.startsWith("prompt-queue-")) {
              const pending = pendingQueuePrompts.get(message.requestId);
              if (pending !== undefined && pending.sessionId === message.sessionId) {
                finishQueuePrompt(message.requestId, message.message);
              }
              return;
            }
            if (message.requestId?.startsWith("prompt-")) {
              const entryId = `user-${message.requestId}`;
              if (message.sessionId !== undefined && localImageEntries.get(entryId) === message.sessionId) {
                forgetPromptImages(entryId);
              }
            }
            if (message.code === "session-not-found" && message.sessionId !== undefined) {
              // hub 把所有 open 失败都转成这个 code；只有这两条表示草稿不能再打开。
              const id = message.sessionId;
              if ((message.message === `会话不存在：${id}` || message.message === `会话缺少 pi 会话文件：${id}`)
                && useAppStore.getState().forgetOptimistic(id)) {
                void refreshLists();
              }
            }
            // 停止请求出错时不能猜结果：标记为等权威视图，并重新同步同一会话。
            const stopSessionId = message.sessionId;
            const pendingStop = stopSessionId === undefined
              ? undefined
              : get().stopRequests.get(stopSessionId);
            if (stopSessionId !== undefined && pendingStop !== undefined) {
              setStopRequests((next) => next.set(stopSessionId, {
                ...pendingStop, awaitingView: true, status: "unknown",
              }));
              sendResync(stopSessionId, { recovery: true });
            }
            set({ error: message.message });
            return;
          }

          case "sessionsChanged": {
            void refreshLists();
            return;
          }

          case "commandResult": {
            if (message.requestId.startsWith("queue-")) {
              const receipt = pendingQueueReceipts.get(message.requestId);
              if (receipt === undefined || receipt.sessionId !== message.sessionId) return;
              takeQueueReceipt(message.requestId);
              if (!message.ok) {
                addQueueFeedback(receipt.sessionId, { notice: message.error ?? "排队操作失败" });
              } else if (receipt.kind === "withdraw") {
                const data = message.data as { text?: unknown; imageCount?: unknown } | null | undefined;
                mergeDraft(receipt.sessionId, typeof data?.text === "string" ? data.text : "");
                const imageCount = typeof data?.imageCount === "number" ? data.imageCount : 0;
                addQueueFeedback(receipt.sessionId, {
                  imageCount, blobs: receipt.blobs.slice(0, imageCount), focus: get().visibleId === receipt.sessionId,
                });
              }
              return;
            }
            const command = pendingCommands.get(message.requestId);
            if (command === undefined || command.sessionId !== message.sessionId) return;
            pendingCommands.delete(message.requestId);
            set({
              commandResult: {
                requestId: message.requestId,
                name: command.name,
                ok: message.ok,
                data: message.data,
                error: message.error ?? null,
              },
            });
            return;
          }

          case "modelState": {
            const next = applyModelState(message.sessionId, message.state);
            if (message.requestId !== undefined) {
              resolveModelRequest(message.requestId, next);
            }
            return;
          }
        }
      },

      subscribe(sessionId) {
        const view = get().views.get(sessionId);
        set({ visibleId: sessionId });
        get().touchHot(sessionId);
        if (get().connection !== "taken-over") getSocket().connect();
        // 缓存视图在服务器确认（subscribed 或新快照）之前不可操作。
        const stale = markStale(sessionId);
        if (stale !== null) reconcileStop(stale);
        // 可见会话换了：stopRequest 跟着换成该会话自己的请求。
        publishStopRequest();
        getSocket().subscribe(sessionId, view?.needsRosterSnapshot ? undefined : view?.revision);
      },

      touchHot(sessionId) {
        const hot = [...get().hot];
        const existing = hot.indexOf(sessionId);
        if (existing >= 0) hot.splice(existing, 1);
        hot.push(sessionId);
        const views = new Map(get().views);
        const visibleId = get().visibleId;
        while (hot.length > 5) {
          const candidates = hot.filter((id) => id !== visibleId);
          const pool = candidates.length > 0 ? candidates : hot;
          const idle = pool.filter((id) => views.get(id)?.state.status !== "running");
          const victim = (idle.length > 0 ? idle : pool)[0]!;
          hot.splice(hot.indexOf(victim), 1);
          const view = views.get(victim);
          for (const [entryId, owner] of localImageEntries) {
            if (owner !== victim || pendingQueuePrompts.has(entryId.slice(5))) continue;
            if (view?.entriesById.get(entryId)?.queued === true) releaseLocalImageUrls(entryId);
            else forgetPromptImages(entryId);
          }
          views.delete(victim);
        }
        startTransition(() => set({ hot, views }));
        sendWatch();
      },

      sendMessage(text, images, send, blobs) {
        const sessionId = get().visibleId;
        if (sessionId === null) return false;
        if (get().connection !== "open" || useAppStore.getState().creatingSession) return false;
        const view = get().views.get(sessionId);
        // 没有视图或视图还没同步时，新消息可能落在旧视图上：先等权威视图。
        if (view === undefined || view.status !== "synced") return false;
        // 只有本会话待确认的停止会拦住发送，其他会话的停止与它无关。
        if (get().stopRequests.has(sessionId)) return false;
        if (!validateImageInputs(images).ok) return false;
        const clientMessageId = `prompt-${send === "queue" ? "queue-" : ""}${newClientMessageId()}`;
        const entryId = `user-${clientMessageId}`;
        let confirmation: Promise<string | null> | undefined;
        if (send === "queue") {
          confirmation = new Promise((resolve) => {
            const timer = setTimeout(() => {
              finishQueuePrompt(clientMessageId, "等待排队发送确认超时，结果未知");
            }, QUEUE_REQUEST_TIMEOUT_MS);
            pendingQueuePrompts.set(clientMessageId, { sessionId, resolve, timer });
          });
        }
        if (blobs !== undefined && blobs.length > 0) {
          rememberLocalImages(entryId, blobs);
          localImageEntries.set(entryId, sessionId);
        }
        const sent = getSocket().send({
          type: "prompt",
          sessionId,
          text,
          clientMessageId,
          ...(images === undefined || images.length === 0 ? {} : { images }),
          ...(send === undefined ? {} : { send }),
        });
        if (!sent) {
          finishQueuePrompt(clientMessageId, "未连接，消息未发送");
          forgetPromptImages(entryId);
          return false;
        }
        if (confirmation !== undefined) return confirmation;
        pendingPromptAt = Date.now();
        set({ pendingPromptUnknown: false });
        return entryId;
      },

      withdrawQueued(entryId) {
        requestQueueAction("withdraw", entryId);
      },

      promoteQueued(entryId) {
        requestQueueAction("promote", entryId);
      },

      abort() {
        const sessionId = get().visibleId;
        if (sessionId === null) return false;
        if (get().connection !== "open") return false;
        const view = get().views.get(sessionId);
        if (view === undefined || view.status !== "synced") return false;
        // 本会话 stopping 或本地等待确认时禁用重复停止。
        if (get().stopRequests.has(sessionId)) return false;
        const turnId = runningTurnId(view);
        if (turnId === null) return false;
        setStopRequests((next) => next.set(sessionId, {
          turnId, status: "requested", awaitingView: false,
        }));
        getSocket().send({ type: "abort", sessionId });
        return true;
      },

      sendExtensionResponse(requestId, response) {
        const view = get().visibleId === null ? null : get().views.get(get().visibleId!);
        if (view === null || view === undefined) return false;
        if (get().connection !== "open") return false;
        getSocket().send({
          type: "extensionResponse",
          sessionId: view.sessionId,
          requestId,
          response,
        });
        return true;
      },

      async loadModelState(sessionId) {
        const state = await fetchModelState(sessionId);
        applyModelState(sessionId, state);
        return state;
      },

      setModel(sessionId, provider, modelId) {
        return requestModel((requestId) => {
          getSocket().send({ type: "setModel", sessionId, provider, modelId, requestId });
        });
      },

      setThinkingLevel(sessionId, level) {
        return requestModel((requestId) => {
          getSocket().send({ type: "setThinkingLevel", sessionId, level, requestId });
        });
      },

      runCommand(name, args) {
        const sessionId = get().visibleId ?? null;
        if (sessionId === null) return;
        const requestId = nextCommandRequestId();
        pendingCommands.set(requestId, { name, sessionId });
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
        if (!getSocket().send({ type: "closeSession", sessionId })) return false;
        const app = useAppStore.getState();
        // sessionsChanged 不带会话 id，不能确认这次关闭；保留标记，直到有确切证据。
        if (app.optimisticIds.includes(sessionId)) {
          app.invalidateListReads();
          void refreshLists();
        }
        return true;
      },

      reconnect() {
        const client = getSocket();
        client.close();
        retireQueueRequests();
        pendingPromptAt = null;
        set({ connection: "connecting", protocol: "connecting", error: null, pendingPromptUnknown: false });
        client.connect();
      },

      disconnect() {
        pendingPromptAt = null;
        pendingCommands.clear();
        retireQueueRequests();
        for (const entryId of localImageEntries.keys()) forgetPromptImages(entryId);
        for (const pending of pendingModelRequests.values()) {
          clearTimeout(pending.timer);
          pending.reject(new Error("连接已断开"));
        }
        pendingModelRequests.clear();
        const client = socket;
        socket = null;
        if (client !== null) {
          client.unsubscribe();
          client.close();
        }
        set({
          connection: "closed",
          protocol: "connecting",
          views: new Map(),
          visibleId: null,
          hot: [],
          error: null,
          pendingPromptUnknown: false,
          commandResult: null,
          queueFeedback: new Map(),
          stopRequest: null,
          stopRequests: new Map(),
          modelStates: new Map(),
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
