import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeModelFields } from "../../shared/model.js";
import { imageBase64Bytes } from "../../shared/images.js";
import {
  mergeEntries,
  statusFromEvents,
  type ChatEntry,
  type CommandInfo,
  type ContextUsage,
  type ExtensionRequest,
  type ImageInput,
  type ModelOption,
  type ModelState,
  type PatchOp,
  type SessionSnapshot,
  type SessionState,
  type SubagentInfo,
} from "../../shared/session.js";
import type { PromptSendMode } from "../../shared/ws.js";
import { DEFAULT_SESSION_TITLE, isUnread, type SessionSummary } from "../../shared/types.js";
import type { Config, NewSessionDefaults } from "../config.js";
import type { Db } from "../db.js";
import { deleteProject, getProject } from "../repositories/projects.js";
import { deleteSession, getSession, insertSession, listSessions, markSessionRead, updateSession } from "../repositories/sessions.js";
import { classifyRpcLine, RpcClientClosedError, type PiLine } from "../rpc/client.js";
import {
  assertPiVersion,
  closePi,
  EXIT_GRACE_MS,
  helperExtensionPath,
  PiExitTimeoutError,
  spawnPi,
  type PiLauncher,
  type PiProcess,
} from "../rpc/process.js";
import { matchStartupMessages, readHistory, readState, rebuildHistory } from "./history.js";
import { readAssistantContent, readImageBlocks } from "./content.js";
import { findPersistedUserImages } from "./image-store.js";
import { PromptQueue, type QueuedPrompt } from "./queue.js";
import {
  compact as compactSession,
  fetchCommandTable,
  fetchModels,
  fetchThinkingLevels,
  getSessionStats as requestSessionStats,
  setModel as requestSetModel,
  setThinkingLevel as requestSetThinkingLevel,
} from "./commands.js";
import { parseContextUsage } from "./context-usage.js";
import {
  beginStopTurn,
  beginTurnCandidate,
  createViewState,
  dropTurnCandidate,
  finalizePending,
  reducePiLine,
  settleTurnAfterClose,
  type SessionViewState,
  type StartupMatch,
} from "./events.js";
import { mergeCommands } from "../ws/app-commands.js";

export type { ModelOption, ModelState } from "../../shared/session.js";

/** 默认模型启动失败、回退到 pi 默认时写进会话状态与摘要的提示。 */
const DEFAULT_MODEL_FALLBACK = "默认模型不可用，已回退 pi 默认";

export type ManagerEvent =
  | { type: "ops"; sessionId: string; revision: number; ops: PatchOp[]; state: SessionState }
  /** 条目整体按 pi 的历史重建：订阅者必须用新快照替换旧视图，不能沿用旧条目操作。 */
  | { type: "view-rebuilt"; sessionId: string }
  | { type: "process-closed"; sessionId: string }
  | { type: "sessions-changed" };

export interface ManagerOptions {
  config: Config;
  db: Db;
  now: () => number;
  launcher?: PiLauncher;
  onChange?: (sessionId: string) => void;
  /** 仅供测试注入：覆盖 helper 扩展路径，用于验证缺失时的降级。 */
  helperPath?: () => string;
  /** 同时保持打开的 pi 进程上限；默认 8。 */
  maxOpenProcesses?: number;
  /** 空闲多久后回收进程；默认 30 分钟。 */
  idleCloseMs?: number;
  /** 回收扫描间隔；默认 60 秒。 */
  sweepIntervalMs?: number;
  /** 停止请求等待 pi 确认（`agent_settled`）的窗口；默认复用进程关闭宽限期。 */
  stopSettleMs?: number;
  /** 关闭进程等待退出的宽限期；默认 `EXIT_GRACE_MS`（仅供测试调小）。 */
  exitGraceMs?: number;
}

export interface SessionManager {
  create(input: {
    projectPath: string;
    title?: string;
    /** 覆盖配置里的新会话默认模型；未传时沿用 `config.newSessionDefaults`。 */
    defaults?: NewSessionDefaults | null;
  }): Promise<SessionSummary>;
  open(sessionId: string): Promise<SessionSnapshot>;
  getSnapshot(sessionId: string): SessionSnapshot | null;
  getRevision(sessionId: string): number | null;
  markRead(sessionId: string): SessionSummary | null;
  /** 关闭超过上限或空闲太久的 pi 进程；测试可直接调用。 */
  sweepIdleSessions(): Promise<void>;
  prompt(
    sessionId: string,
    text: string,
    clientMessageId?: string,
    options?: { images?: ImageInput[]; send?: PromptSendMode; onAccepted?: () => void },
  ): Promise<void>;
  /** 撤回一条排队消息；条目不存在时抛错，成功返回文字与图片数。 */
  withdrawQueued(sessionId: string, entryId: string): Promise<{ text: string; imageCount: number }>;
  /** 立即发某条排队消息：运行中先停当前轮，空闲时直接发。 */
  promoteQueued(sessionId: string, entryId: string): Promise<void>;
  abort(sessionId: string): Promise<void>;
  rename(sessionId: string, title: string): Promise<SessionSummary>;
  respondToExtension(sessionId: string, requestId: string, response: unknown): Promise<void>;
  refreshCommands(sessionId: string): Promise<CommandInfo[]>;
  exportHtml(sessionId: string): Promise<string>;
  exportHtmlWithSource(sessionId: string): Promise<{ path: string; source: "pi" | "local" }>;
  closeSession(sessionId: string): Promise<void>;
  removeSession(sessionId: string): Promise<boolean>;
  removeProject(projectPath: string): Promise<boolean>;
  listSummaries(): SessionSummary[];
  markInterruptedOnStartup(): void;
  shutdown(): Promise<void>;
  subscribe(listener: (event: ManagerEvent) => void): () => void;
  getProjectPath(sessionId: string): string | null;
  canReload(sessionId: string): boolean;
  /** 本轮是否收到过嵌套的 assistant 文本/思考增量（真实流式诊断）。 */
  hasSeenAssistantDelta(sessionId: string): boolean;
  compact(sessionId: string): Promise<void>;
  reload(sessionId: string): Promise<CommandInfo[]>;
  getSessionStats(sessionId: string): Promise<Record<string, unknown>>;
  getModelState(sessionId: string): Promise<ModelState>;
  setModel(sessionId: string, provider: string, modelId: string): Promise<void>;
  setThinkingLevel(sessionId: string, level: string): Promise<void>;
}

interface RpcSession {
  id: string;
  projectPath: string;
  sessionFile: string | null;
  title: string;
  createdAt: string;
  revision: number;
  view: SessionViewState;
  state: SessionState;
  commands: CommandInfo[];
  lastCommandsKey: string;
  lastUsedAt: number;
  activityVersion: number;
  pendingOps: PatchOp[];
  proc?: PiProcess;
  opening?: Promise<unknown>;
  openingCancelled?: boolean;
  replayingStartup?: boolean;
  closingProcess?: Promise<void>;
  closing: boolean;
  evictOnExit?: boolean;
  flushTimer?: ReturnType<typeof setInterval>;
  dirty: boolean;
  awaitingPromptResponse: boolean;
  promptRequestId?: number;
  imagePrompt?: { entryId: string; text: string; mimeTypes: string[]; sentAt: number };
  hasReloadHelper: boolean;
  /** 会话运行中排队的消息；只做数据持有，视图里的排队条目是它的投影。 */
  queue: PromptQueue;
  /** 立即发指定条目的优先级；出队时优先取它。 */
  promoteId?: string;
  /** 等待或持有 prompt lock 的出队任务，同时只允许一个。 */
  draining?: boolean;
  /** 失败条目及其提示保留到用户恢复出队，跨 pi 进程重开。 */
  queuePause?: { entryId: string; error: string };
  /** 最近一次成功解析的上下文占用；从未取到时不设置。 */
  contextUsage?: ContextUsage | null;
  subagents?: SubagentInfo[];
  statsRequest?: { proc: PiProcess; promise: Promise<UnknownRecord> };
  statsInFlight?: boolean;
  statsDirty?: boolean;
  /** 停止请求等待 pi 的 `agent_settled`；收到确认或进程退出时解除。 */
  stopWait?: () => void;
  /** `abort` 发往 pi 的结果；清理完成后由关闭流程决定是否上报。 */
  stopAbort?: Promise<unknown>;
  /** 关闭尝试在进程仍存活时放弃；进程之后自行退出时要补收束。 */
  closeAbandoned?: boolean;
}

type CloseReason = "idle_timeout" | "process_limit" | "user_stop" | "session_close"
  | "project_close" | "service_shutdown" | "startup_failed" | "rename_finished";

type CloseRequest = {
  reason: CloseReason;
  idleMs?: number;
  idleCloseMs?: number;
  openProcessCount?: number;
  maxOpenProcesses?: number;
  idleExpired?: boolean;
  processLimitExceeded?: boolean;
};

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as UnknownRecord : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 发送 abort。pi 明确拒绝时把错误交给调用方，由关闭流程在清理完成后上报；
 * 客户端已关闭是关闭流程的预期结果，不算失败。
 */
async function sendAbort(proc: PiProcess): Promise<unknown> {
  try {
    await proc.client.send("abort");
  } catch (error) {
    // 只有本端关闭是可预期结果：pi 的 `success:false` 即使文案相同也要上报。
    if (error instanceof RpcClientClosedError) return undefined;
    return error;
  }
  return undefined;
}

/**
 * 把前端回答（`{confirmed}` / `{value}` / `null`）转换为真实 pi 的
 * `extension_ui_response`：confirm 用 `confirmed`，其余用 `value`，取消用 `cancelled:true`。
 */
function buildExtensionResponse(
  requestId: string,
  kind: ExtensionRequest["kind"] | undefined,
  response: unknown,
): Record<string, unknown> {
  if (response === null || response === undefined) {
    return { type: "extension_ui_response", id: requestId, cancelled: true };
  }
  const body = record(response);
  const confirmedShape = kind === "confirm"
    || (kind === undefined && (typeof response === "boolean" || body?.confirmed !== undefined));
  if (confirmedShape) {
    const confirmed = typeof response === "boolean" ? response : body?.confirmed === true;
    return { type: "extension_ui_response", id: requestId, confirmed };
  }
  const value = typeof response === "string"
    ? response
    : body !== null && typeof body.value === "string" ? body.value : "";
  return { type: "extension_ui_response", id: requestId, value };
}

/**
 * 把 pi 的模型条目归一化为 ModelOption。
 * 真实 pi 的 Model 使用 `id` 与 `name`；旧假 pi / 适配层使用 `modelId` 与 `label`，
 * 两者都接受；字段缺失时返回 null 由调用方降级。
 */
function toModelOption(model: UnknownRecord | null): ModelOption | null {
  if (model === null || typeof model.provider !== "string" || model.provider === "") return null;
  const modelId = typeof model.modelId === "string" && model.modelId !== ""
    ? model.modelId
    : typeof model.id === "string" && model.id !== "" ? model.id : null;
  if (modelId === null) return null;
  const option: ModelOption = {
    provider: model.provider,
    modelId,
    ...normalizeModelFields(model),
  };
  if (typeof model.label === "string" && model.label !== "") option.label = model.label;
  else if (typeof model.name === "string" && model.name !== "") option.label = model.name;
  return option;
}

/**
 * 归一化 model-state：缺失或非法字段降级为 null/[]，不因真实 pi 的字段差异崩溃。
 * 这是真实 pi 契约探测（scripts/pi-contract.ts）的回归基线。
 */
export function normalizeModelState(raw: unknown): ModelState {
  const source = record(raw) ?? {};
  const models: ModelOption[] = [];
  if (Array.isArray(source.models)) {
    for (const item of source.models) {
      const option = toModelOption(record(item));
      if (option !== null) models.push(option);
    }
  }
  const thinkingLevels = Array.isArray(source.thinkingLevels)
    ? source.thinkingLevels.filter((level): level is string => typeof level === "string")
    : [];
  return {
    models,
    current: toModelOption(record(source.current)),
    thinkingLevels,
    currentThinkingLevel: typeof source.currentThinkingLevel === "string"
      ? source.currentThinkingLevel
      : null,
  };
}

function truncateTitle(text: string): string {
  return Array.from(text).slice(0, 24).join("");
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      default: return "&#39;";
    }
  });
}

function renderHtml(session: RpcSession): string {
  const body = session.view.entries
    // 轮次条目只承载运行状态，没有正文可导出。
    .filter((entry) => entry.type !== "turn")
    .map((entry) => `<div class="entry entry-${escapeHtml(entry.type)}">${escapeHtml(entry.text)}</div>`)
    .join("\n");
  return `<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(session.title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:48rem;margin:2rem auto;line-height:1.6}.entry{margin:.6rem 0;white-space:pre-wrap}.entry-user{font-weight:600}</style>
</head><body><h1>${escapeHtml(session.title)}</h1>\n${body}\n</body></html>\n`;
}

export function createSessionManager(options: ManagerOptions): SessionManager {
  const { config, db, now } = options;
  const launcher: PiLauncher = options.launcher ?? { path: config.piPath, args: [] };
  const sessions = new Map<string, RpcSession>();
  const removingSessions = new Set<string>();
  const removingProjects = new Set<string>();
  let shuttingDown = false;
  const listeners = new Set<(event: ManagerEvent) => void>();
  let versionCheck: Promise<string> | undefined;

  // helper 缺失时省略 `-e`，仍允许打开会话。/reload 不可用，自动回收也无法确认空闲。
  const resolveHelperPath = options.helperPath ?? helperExtensionPath;
  let warnedMissingHelper = false;
  const helperArgs = (): string[] => {
    const path = resolveHelperPath();
    try {
      if (existsSync(path) && statSync(path).isFile()) return ["-e", path];
    } catch {
      // 读取失败按缺失处理。
    }
    if (!warnedMissingHelper) {
      warnedMissingHelper = true;
      console.warn(`[m-pi] 未找到 helper 扩展：${path}；/reload 将不可用，自动回收将保留这些进程`);
    }
    return [];
  };

  const promptTail = new Map<string, Promise<void>>();
  const withPromptLock = async <T>(id: string, work: () => Promise<T>): Promise<T> => {
    const previous = promptTail.get(id) ?? Promise.resolve();
    const current = previous.then(work, work);
    const settled = current.then(() => {}, () => {});
    promptTail.set(id, settled);
    try {
      return await current;
    } finally {
      if (promptTail.get(id) === settled) promptTail.delete(id);
    }
  };

  const timestamp = (): string => new Date(now()).toISOString();
  const emit = (event: ManagerEvent): void => {
    // 逐个隔离订阅者：一个抛错不能中断其余订阅者或 manager 自身。
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (error) {
        console.error("SessionManager 订阅者异常", error);
      }
    }
  };
  const emitSessionsChanged = (): void => {
    emit({ type: "sessions-changed" });
  };
  const canReload = (sessionId: string): boolean => sessions.get(sessionId)?.hasReloadHelper ?? false;

  const snapshotState = (session: RpcSession): SessionState => {
    const row = getSession(db, session.id);
    const { view } = session;
    session.state = {
      status: statusFromEvents(view.sawAgentStart, view.sawAgentSettled, row !== null && isUnread(row)),
      title: row?.title ?? session.title,
      lastActivityAt: row?.lastActivityAt ?? session.createdAt,
      lastCompletedAt: row?.lastCompletedAt ?? null,
      lastReadAt: row?.lastReadAt ?? null,
      error: session.queuePause?.error ?? view.error,
      needsAction: view.pendingExtensions.length > 0,
      contextUsage: session.contextUsage ?? null,
      subagents: session.subagents ?? [],
    };
    return session.state;
  };

  /** 后台刷新和 /session 共用当前进程在飞的统计请求。 */
  const requestStatsOnce = (session: RpcSession, proc: PiProcess): {
    promise: Promise<UnknownRecord>;
    reused: boolean;
  } => {
    const pending = session.statsRequest;
    if (pending?.proc === proc) return { promise: pending.promise, reused: true };

    const promise = requestSessionStats(proc.client).finally(() => {
      if (session.statsRequest?.promise === promise) session.statsRequest = undefined;
    });
    session.statsRequest = { proc, promise };
    return { promise, reused: false };
  };

  /**
   * 取一次上下文统计。同一会话只允许一个请求在飞；飞行中的重复触发只记脏标记，
   * 结束后补一次。回包前校验进程与会话仍有效，迟到的旧进程统计直接丢弃。
   */
  const refreshContextUsage = async (session: RpcSession): Promise<void> => {
    if (session.closing || session.replayingStartup) return;
    const proc = session.proc;
    if (proc === undefined || proc.exited) return;
    if (session.statsInFlight === true) {
      session.statsDirty = true;
      return;
    }
    session.statsInFlight = true;
    try {
      const { promise, reused } = requestStatsOnce(session, proc);
      // /session 的请求可能早于本次刷新触发点，结束后再补一份新统计。
      if (reused) session.statsDirty = true;
      const stats = await promise;
      if (session.closing || sessions.get(session.id) !== session || session.proc !== proc || proc.exited) return;
      const usage = parseContextUsage(stats.contextUsage);
      // 解析失败或字段缺失：保留上一次已知值，不产生错误 UI。
      if (usage === null) return;
      session.contextUsage = usage;
      emitOps(session, true);
    } catch {
      // 统计失败只影响环形展示，不能影响对话与模型切换。
    } finally {
      session.statsInFlight = false;
      if (session.statsDirty === true) {
        session.statsDirty = false;
        void refreshContextUsage(session);
      }
    }
  };

  const emitOps = (session: RpcSession, force = false): void => {
    if (session.replayingStartup || (!force && session.pendingOps.length === 0)) return;
    const state = snapshotState(session);
    const ops: PatchOp[] = [{ op: "state.patch", state }];
    const merged = mergeCommands(session.view.commands, {
      status: state.status,
      canReload: session.hasReloadHelper,
    });
    const commandsKey = JSON.stringify(merged);
    if (commandsKey !== session.lastCommandsKey) {
      session.lastCommandsKey = commandsKey;
      session.commands = merged;
      ops.push({ op: "commands.replace", commands: merged });
    }
    ops.push(...session.pendingOps);
    session.pendingOps = [];
    session.dirty = false;
    session.revision += 1;
    options.onChange?.(session.id);
    emit({
      type: "ops",
      sessionId: session.id,
      revision: session.revision,
      ops,
      state,
    });
  };

  const stopFlusher = (session: RpcSession): void => {
    if (session.flushTimer !== undefined) clearInterval(session.flushTimer);
    session.flushTimer = undefined;
    session.dirty = false;
  };

  const startFlusher = (session: RpcSession): void => {
    if (session.flushTimer !== undefined) return;
    session.flushTimer = setInterval(() => {
      if (!session.dirty) return;
      emitOps(session);
    }, 16);
    session.flushTimer.unref?.();
  };

  const fromRow = (row: SessionSummary): RpcSession => {
    const state: SessionState = {
      status: statusFromEvents(false, false, isUnread(row)),
      title: row.title,
      lastActivityAt: row.lastActivityAt,
      lastCompletedAt: row.lastCompletedAt,
      lastReadAt: row.lastReadAt,
      error: row.lastError,
      needsAction: false,
    };
    const commands = mergeCommands([], { status: state.status, canReload: false });
    const session: RpcSession = {
      id: row.id, projectPath: row.projectPath, sessionFile: row.sessionFile,
      title: row.title, createdAt: row.createdAt, revision: 0, view: createViewState(), closing: false,
      state, commands, lastCommandsKey: JSON.stringify(commands),
      lastUsedAt: now(), activityVersion: 0,
      dirty: false, pendingOps: [], awaitingPromptResponse: false, hasReloadHelper: false,
      queue: new PromptQueue(),
    };
    session.view.error = row.lastError;
    return session;
  };

  const touch = (session: RpcSession): void => {
    session.lastUsedAt = now();
    session.activityVersion++;
  };

  // 项目信任决定 pi 是否加载项目内 .pi 资源；每次启动进程（新建、恢复、改名）
  // 都必须带上同样的 --approve/--no-approve，否则重开会话后扩展与模板会消失。
  const trustArgs = (projectPath: string): string[] => {
    const project = getProject(db, projectPath);
    return [project?.trustProject === true ? "--approve" : "--no-approve"];
  };

  const assertAvailable = (id: string, projectPath?: string): void => {
    if (shuttingDown || removingSessions.has(id) || (projectPath !== undefined && removingProjects.has(projectPath))) {
      throw new Error("会话或项目正在关闭");
    }
  };

  const assertOpeningAvailable = (session: RpcSession): void => {
    assertAvailable(session.id, session.projectPath);
    if (session.openingCancelled) throw new Error("pi 会话启动已取消");
  };

  const requireSession = (id: string): RpcSession => {
    const existing = sessions.get(id);
    if (existing !== undefined) return existing;
    const row = getSession(db, id);
    if (row === null) throw new Error(`会话不存在：${id}`);
    assertAvailable(id, row.projectPath);
    const session = fromRow(row);
    sessions.set(id, session);
    return session;
  };

  const snapshot = (session: RpcSession): SessionSnapshot => {
    const { view } = session;
    return structuredClone({
      sessionId: session.id,
      revision: session.revision,
      state: snapshotState(session),
      entries: [...view.entries.filter((entry) => !entry.queued), ...view.entries.filter((entry) => entry.queued)],
      pendingExtensions: view.pendingExtensions,
      commands: session.commands,
    });
  };

  const decodeLine = (line: string): PiLine => {
    try {
      return classifyRpcLine(JSON.parse(line) as unknown);
    } catch {
      return { kind: "parse-error", raw: line };
    }
  };

  const reconcilePromptImages = (session: RpcSession, value: unknown): void => {
    const candidate = session.imagePrompt;
    const message = record(value);
    if (candidate === undefined || session.view.currentTurnId === null || message?.role !== "user"
      || typeof message.timestamp !== "number" || !Number.isFinite(message.timestamp) || message.timestamp < candidate.sentAt) return;
    const content = message.content;
    const metadata = readImageBlocks(content);
    if (readAssistantContent(content).text.trim() !== candidate.text.trim()
      || metadata.length !== candidate.mimeTypes.length
      || metadata.some((image, index) => image.mimeType !== candidate.mimeTypes[index])) return;
    session.imagePrompt = undefined;
    const observed = { timestamp: message.timestamp, content };
    const { view, proc } = session;
    void (async () => {
      // message_end precedes the append, and the first prompt may still be registering its file.
      let persisted: Awaited<ReturnType<typeof findPersistedUserImages>> = null;
      for (const delay of [0, 25, 100, 250]) {
        if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay).unref());
        if (sessions.get(session.id) !== session || session.view !== view || session.proc !== proc) return;
        const file = getSession(db, session.id)?.sessionFile;
        if (file === undefined || file === null) continue;
        persisted ??= await findPersistedUserImages(file, observed);
        if (persisted === null) continue;
        if (sessions.get(session.id) !== session || session.view !== view || session.proc !== proc
          || getSession(db, session.id)?.sessionFile !== file) return;
        const entry = view.entries.find(({ id }) => id === candidate.entryId);
        if (entry === undefined || entry.queued) return;
        Object.assign(entry, persisted);
        session.pendingOps.push({ op: "entry.upsert", entry: { ...entry } });
        emitOps(session, true);
        return;
      }
    })().catch(() => { /* 保留图片占位，历史重建仍可恢复。 */ });
  };

  const handleLine = (session: RpcSession, decoded: PiLine, startup?: StartupMatch): void => {
    if (decoded.kind === "response") {
      // 只接受 prompt 自己的请求 id，其他命令的响应不能占用系统行。
      if (
        !session.awaitingPromptResponse
        || session.promptRequestId === undefined
        || decoded.id !== session.promptRequestId
      ) {
        return;
      }
      session.promptRequestId = undefined;
      // prompt 结果按线上顺序当场应用：后续事件不能越过它改变轮次归属。
      const ops = reducePiLine(session.view, decoded);
      if (ops.length === 0) return;
      session.pendingOps.push(...ops);
      emitOps(session, true);
      return;
    }
    if (decoded.kind === "parse-error") {
      session.view.error = `pi 会话协议解析失败：${decoded.raw.slice(0, 200)}`;
      emitOps(session, true);
      return;
    }

    if (startup === undefined && decoded.kind === "event" && decoded.name === "message_end") {
      reconcilePromptImages(session, decoded.data.message);
    }
    const { view } = session;
    const errorBefore = view.error;
    const ops = reducePiLine(view, decoded, startup);
    if (ops.length > 0) session.pendingOps.push(...ops);
    // provider 错误在 message_end 上出现；立即持久化，避免随后被状态收束覆盖。
    if (view.error !== errorBefore && view.error !== null && getSession(db, session.id) !== null) {
      updateSession(db, session.id, { lastError: view.error });
    }
    let immediate = false;
    let sessionsChanged = false;

    if (decoded.kind === "event") {
      // 只有停止目标的确认能结束等待：其他运行的收尾不影响这次停止。
      const stopRequest = session.view.stopRequest;
      if (decoded.name === "agent_settled" && stopRequest !== null && stopRequest.aborted !== null) {
        session.stopWait?.();
        session.stopWait = undefined;
      }
      if (decoded.name === "agent_start") {
        touch(session);
        // 新一轮开始才清除上一轮错误。真实 pi 在失败 prompt 的 finally 里也会发
        // agent_settled，若在那里清错会把本轮 provider 错误立即抹掉。
        view.error = null;
        if (getSession(db, session.id) !== null) {
          updateSession(db, session.id, { running: true, lastActivityAt: timestamp(), lastError: null });
        }
        immediate = true;
      } else if (decoded.name === "agent_settled") {
        session.imagePrompt = undefined;
        if (view.turnCandidate?.started) dropTurnCandidate(view);
        touch(session);
        if (getSession(db, session.id) !== null) {
          updateSession(db, session.id, { running: false, lastCompletedAt: timestamp() });
        }
        immediate = true;
        // 完成发生在后台会话时也要通知列表刷新（未读/运行态）。
        sessionsChanged = true;
        void refreshContextUsage(session);
      } else if (decoded.name === "session_info_changed" && typeof decoded.data.name === "string") {
        session.title = decoded.data.name;
        updateSession(db, session.id, { title: session.title });
        immediate = true;
      }
      // 权威内容到达时不必等待批处理窗口。
      if (decoded.name === "message_end" || decoded.name === "tool_execution_end"
        || decoded.name === "compaction_end" || decoded.name === "extension_error"
        || decoded.name === "notify" || decoded.name === "entry_appended") {
        if (decoded.name === "compaction_end") void refreshContextUsage(session);
        immediate = true;
      }
    } else if (decoded.kind === "extension") {
      immediate = true;
    }

    if (immediate) {
      emitOps(session, true);
      // 先推 view 再推列表变更，保证订阅中的前端先拿到新状态。
      if (sessionsChanged && !session.replayingStartup) emitSessionsChanged();
      if (session.view.currentTurnId === null) scheduleQueueDrain(session);
      return;
    }
    if (ops.length > 0) session.dirty = true;
    if (session.view.currentTurnId === null) scheduleQueueDrain(session);
  };

  const handleExit = (session: RpcSession, code: number | null, signal: NodeJS.Signals | null): void => {
    // 进程已退出：停止请求不可能再收到 pi 的确认。
    session.stopWait?.();
    session.stopWait = undefined;
    session.subagents = [];
    if (session.view.turnCandidate?.started) dropTurnCandidate(session.view);
    // 进程退出时保留正在生成的半截正文。
    session.pendingOps.push(...finalizePending(session.view, true));
    stopFlusher(session);
    if (getSession(db, session.id) !== null) {
      updateSession(db, session.id, { running: false });
    }
    // 异常退出看两类信号：非零/信号退出，或 agent_start 后缺少 agent_settled 的提前结束。
    // 后者即使退出码为 0 也要写成「已完成（未读）+ 错误」（spec 4.3 / 5.4）。
    const abnormal = (code !== 0 || signal !== null)
      || (session.view.sawAgentStart && !session.view.sawAgentSettled);
    if ((!session.closing || session.closeAbandoned === true) && abnormal) {
      session.closeAbandoned = false;
      session.view.sawAgentSettled = true;
      session.view.error = "pi 进程异常退出";
      // 没有 pi 的收尾事件：轮次只能按已中断处理。
      session.pendingOps.push(...settleTurnAfterClose(session.view));
      if (getSession(db, session.id) !== null) {
        updateSession(db, session.id, {
          lastCompletedAt: timestamp(), running: false, lastError: "pi 进程异常退出",
        });
      }
      emitOps(session, true);
      // 后台会话异常退出同样要驱动列表状态刷新。
      emitSessionsChanged();
    } else if (session.closeAbandoned === true) {
      // 关闭尝试当时没有等到退出；进程现在自己正常退出了，确认过的停止仍要收束。
      // 完成时间不重写：这一轮在确认停止时就已结束，重写会把已读会话又标成未读。
      session.closeAbandoned = false;
      session.view.sawAgentSettled = true;
      session.pendingOps.push(...settleTurnAfterClose(session.view));
      emitOps(session, true);
      emitSessionsChanged();
    }
    if (session.pendingOps.length > 0) emitOps(session, true);
    scheduleQueueDrain(session);
  };

  const closeReasons = new WeakMap<PiProcess, CloseReason>();

  const requestClose = (
    sessionId: string,
    proc: PiProcess,
    request: CloseRequest,
    beforeClose?: () => Promise<void>,
  ): Promise<void> => {
    const pid = proc.child.pid;
    if (pid !== undefined && !proc.exited && !closeReasons.has(proc)) {
      closeReasons.set(proc, request.reason);
      console.info(JSON.stringify({ event: "pi.close_requested", sessionId, pid, ...request }));
    }
    return closePi(proc, beforeClose, { exitGraceMs });
  };

  const startProcess = (
    session: RpcSession,
    sessionArgs: string[],
    { titleOnly = false, stage }: { titleOnly?: boolean; stage?: (line: PiLine) => boolean } = {},
  ): PiProcess => {
    mkdirSync(config.logDir, { recursive: true });
    if (!titleOnly) startFlusher(session);
    const proc = spawnPi({
      launcher,
      cwd: launcher.cwd ?? session.projectPath,
      sessionArgs,
      logPath: join(config.logDir, `${session.id}.log`),
      agentDir: config.piAgentDir,
      livenessClock: titleOnly ? undefined : now,
      onLine: (line) => {
        if (titleOnly || session.proc !== proc) return;
        const decoded = decodeLine(line);
        if (stage?.(decoded) !== true) handleLine(session, decoded);
      },
      onRequest: (id, type) => {
        if (!titleOnly) touch(session);
        if (type === "prompt" && session.awaitingPromptResponse) session.promptRequestId = id;
      },
      onExit: (code, signal) => {
        if (session.proc !== proc) return;
        // 服务关闭超时后，迟到的 exit 仍释放所有权。此时数据库可能已经关闭。
        if (shuttingDown && session.closing && session.closingProcess === undefined) {
          session.proc = undefined;
          stopFlusher(session);
          return;
        }
        if (!titleOnly) handleExit(session, code, signal);
        if (session.closingProcess === undefined) {
          if (session.closing) finishClose(session, proc);
          else session.proc = undefined;
          void closePi(proc, undefined, { exitGraceMs }).catch(() => {});
        }
      },
    });
    const pid = proc.child.pid;
    if (pid !== undefined) {
      proc.child.once("exit", (code, signal) => {
        console.info(JSON.stringify({
          event: "pi.exited", sessionId: session.id, pid,
          reason: closeReasons.get(proc) ?? null, code, signal,
        }));
      });
    }
    if (proc.liveness !== undefined) {
      proc.liveness.onAgents = (agents) => {
        if (session.proc !== proc) return;
        if (JSON.stringify(session.subagents ?? []) === JSON.stringify(agents)) return;
        session.subagents = agents;
        emitOps(session, true);
      };
    }
    session.proc = proc;
    return proc;
  };

  const version = (): Promise<string> => {
    versionCheck ??= assertPiVersion(launcher).catch((error: unknown) => {
      versionCheck = undefined;
      throw error;
    });
    return versionCheck;
  };

  const open = async (id: string): Promise<SessionSnapshot> => {
    const session = requireSession(id);
    assertAvailable(id, session.projectPath);
    // 等待关闭后重新查表，回收可能已从管理器移除这个对象。
    if (session.closingProcess !== undefined) {
      await session.closingProcess;
      return open(id);
    }
    if (session.closing) throw new PiExitTimeoutError();
    // 重建进行中时进程已经起来但视图还没装上：并发 open 必须等它完成。
    if (session.opening !== undefined) {
      await session.opening;
      return open(id);
    }
    if (session.proc !== undefined && !session.proc.exited) {
      touch(session);
      void refreshContextUsage(session);
      return snapshot(session);
    }

    const opening = (async () => {
      const row = getSession(db, id);
      const sessionFile = row?.sessionFile ?? session.sessionFile;
      if (sessionFile === null || sessionFile === undefined) {
        throw new Error(`会话缺少 pi 会话文件：${id}`);
      }
      let proc: PiProcess | undefined;
      let startup: PiLine[] | undefined = [];
      let historyBoundary = 0;
      try {
        await version();
        assertOpeningAvailable(session);
        proc = startProcess(session, [
          "--mode", "rpc", "--session", sessionFile,
          ...helperArgs(),
          ...trustArgs(session.projectPath),
        ], {
          stage: (line) => {
            if (startup === undefined) return false;
            if (line.kind !== "response") startup.push(line);
            else if (line.command === "get_entries" && line.success) historyBoundary = startup.length;
            return true;
          },
        });
        const state = await readState(proc.client);
        assertOpeningAvailable(session);
        session.sessionFile = state.sessionFile ?? sessionFile;
        const history = await readHistory(proc.client, undefined, state.leafId);
        assertOpeningAvailable(session);
        // 重建的数据先暂存：装视图之前还有 async 步骤（命令表、标题写回），
        // 这期间视图仍是旧的，读它的补丁与并发 open 拿到的也是一致的旧视图。
        const rebuilt = rebuildHistory(history.entries);
        const commandTable = await readCommandTable(session);
        assertOpeningAvailable(session);

        // spec 4.8：上次未写回 pi 的标题，在下次打开时补写。
        const current = getSession(db, id);
        if (current?.titleSyncPending === true && current.sessionFile !== null) {
          try {
            await proc.client.send("set_session_name", { name: current.title });
            updateSession(db, id, { titleSyncPending: false });
            session.title = current.title;
          } catch {
            // 写回仍失败时保留 pending，下次打开再试。
          }
        }

        assertOpeningAvailable(session);
        if (session.proc !== proc || proc.exited || session.closing) throw new Error("pi 进程在重建期间关闭");
        // 从这里到 view-rebuilt 没有 await。按线上顺序合并启动事件，整个新视图只由快照发布。
        const staged = startup;
        startup = undefined;
        const { messages, turns } = matchStartupMessages(staged, historyBoundary, history.entries, rebuilt);

        session.pendingOps = [];
        session.view = createViewState();
        session.view.entries = rebuilt.entries;
        session.view.cursor = history.cursor;
        session.view.error = row?.lastError ?? null;
        session.replayingStartup = true;
        try {
          const persistedIds = new Set(history.entries.map((entry) => entry.id));
          for (const [index, line] of staged.entries()) {
            if (line.kind === "event" && line.name === "entry_appended") {
              const id = record(line.data.entry)?.id;
              if (typeof id === "string" && persistedIds.has(id)) continue;
            }
            const persistedMessage = messages.get(line);
            if (line.kind === "event" && line.name === "message_end" && persistedMessage === undefined) {
              const role = (record(line.data.message) ?? record(line.data.entry))?.role;
              if (role === "user" || (role === "assistant" &&
                (index < historyBoundary || session.view.currentTurnId === null))) {
                console.warn(`[m-pi] 启动 ${role} 消息无法与历史对齐，会话 ${id} 保留回放消息`);
              }
            }
            handleLine(session, line, { persistedMessage, persistedTurn: turns.get(line) });
          }
        } finally {
          session.replayingStartup = false;
        }
        applyCommandTable(session, commandTable);
        // 排队条目不在 pi 历史里：重建后把它们重新投影回视图，否则排队气泡会在重开进程后消失。
        for (const item of session.queue.list()) {
          upsertViewEntry(session, queuedViewEntry(item));
        }
        commitRebuild(session);
        emit({ type: "view-rebuilt", sessionId: id });
        if (staged.length > 0) emitSessionsChanged();
      } catch (error) {
        session.view.error = errorMessage(error);
        if (proc !== undefined) {
          try {
            await closeProcess(session, { reason: "startup_failed" });
          } catch {
            // 恢复失败优先报告原始错误。
          }
        }
        emitOps(session, true);
        throw error;
      }
    })();
    session.opening = opening;
    try {
      await opening;
      assertOpeningAvailable(session);
    } finally {
      session.opening = undefined;
      session.openingCancelled = undefined;
    }
    touch(session);
    void refreshContextUsage(session);
    return snapshot(session);
  };

  const ensureRunning = async (id: string): Promise<RpcSession> => {
    const session = requireSession(id);
    assertAvailable(id, session.projectPath);
    if (!session.closing && session.opening === undefined && session.proc !== undefined && !session.proc.exited) {
      touch(session);
      return session;
    }
    await open(id);
    const opened = requireSession(id);
    touch(opened);
    return opened;
  };

  /**
   * 重建后的提交：推进 revision 并刷新会话状态与命令表，但不发布普通补丁。
   * 重建的条目只能由快照发布：否则客户端会拿着旧条目收到新 revision，
   * 重连时按该 revision 命中 `subscribed` 快路径，拿不到重建后的条目。
   */
  const commitRebuild = (session: RpcSession): void => {
    session.pendingOps = [];
    session.dirty = false;
    const state = snapshotState(session);
    session.commands = mergeCommands(session.view.commands, {
      status: state.status,
      canReload: session.hasReloadHelper,
    });
    session.lastCommandsKey = JSON.stringify(session.commands);
    session.revision += 1;
    options.onChange?.(session.id);
  };

  /** 读取命令表但不改动视图：重建先取数据，装视图时不带 await。 */
  const readCommandTable = async (
    session: RpcSession,
  ): Promise<{ commands: CommandInfo[]; hasReloadHelper: boolean } | null> => {
    const proc = session.proc;
    if (proc === undefined || proc.exited) return null;
    try {
      return await fetchCommandTable(proc.client);
    } catch {
      // pi 不支持命令表时降级为只有应用命令。
      return null;
    }
  };

  const applyCommandTable = (
    session: RpcSession,
    table: { commands: CommandInfo[]; hasReloadHelper: boolean } | null,
  ): CommandInfo[] => {
    const commands = table?.commands ?? [];
    const merged = mergeCommands(commands, {
      status: session.state.status,
      canReload: table?.hasReloadHelper ?? false,
    });
    session.view.commands = commands;
    session.hasReloadHelper = table?.hasReloadHelper ?? false;
    session.commands = merged;
    session.lastCommandsKey = JSON.stringify(merged);
    return commands;
  };

  const refreshCommands = async (id: string): Promise<CommandInfo[]> => {
    const session = requireSession(id);
    const proc = session.proc;
    if (proc === undefined || proc.exited) return session.view.commands;
    const commands = applyCommandTable(session, await readCommandTable(session));
    session.pendingOps.push({ op: "commands.replace", commands: session.commands });
    emitOps(session, true);
    return commands;
  };

  const exportWithSource = async (
    sessionId: string,
  ): Promise<{ path: string; source: "pi" | "local" }> => {
    const session = await ensureRunning(sessionId);
    const proc = session.proc;
    const tempPath = join(tmpdir(), `m-pi-export-${sessionId}-${randomUUID()}.html`);
    if (proc !== undefined && !proc.exited) {
      try {
        // 真实 pi 用 outputPath 指定导出路径，响应为 { path }。
        const raw = await proc.client.send<unknown>("export_html", { outputPath: tempPath });
        const result = record(raw);
        if (result !== null) {
          if (typeof result.path === "string" && existsSync(result.path)) {
            return { path: result.path, source: "pi" };
          }
          // 若 pi 改为内联返回，直接落盘到临时文件。
          if (typeof result.content === "string") {
            writeFileSync(tempPath, result.content, { mode: 0o600 });
            return { path: tempPath, source: "pi" };
          }
        }
        // 兼容直接返回 HTML 字符串的响应。
        if (typeof raw === "string") {
          writeFileSync(tempPath, raw, { mode: 0o600 });
          return { path: tempPath, source: "pi" };
        }
      } catch {
        // pi 不支持导出时退回服务端本地渲染。
      }
    }
    writeFileSync(tempPath, renderHtml(session), { mode: 0o600 });
    return { path: tempPath, source: "local" };
  };

  /** 关闭前的兜底：仍未收到 `agent_settled` 时立即收束运行态，避免快照永远是 running。 */
  const settleRunningState = (session: RpcSession): void => {
    if (!session.view.sawAgentStart || session.view.sawAgentSettled) return;
    session.view.sawAgentSettled = true;
    session.pendingOps.push(...finalizePending(session.view, true));
    if (getSession(db, session.id) !== null) {
      updateSession(db, session.id, { running: false, lastCompletedAt: timestamp() });
    }
    emitOps(session, true);
  };

  /**
   * 停止本轮：先发 abort，再给同一运行的 `agent_settled` 留一个有界窗口（复用进程关闭宽限期）。
   * 没有运行中的轮次或超时都直接继续关闭进程，由关闭流程按实际证据发布轮次结果。
   */
  const requestStop = async (session: RpcSession, proc: PiProcess): Promise<void> => {
    const stopping = beginStopTurn(session.view);
    if (stopping.length === 0) {
      // 没有运行中的轮次：没有可等的确认，按原方式先拿到 abort 结果再关闭。
      session.stopAbort = sendAbort(proc);
      await session.stopAbort;
      return;
    }
    session.pendingOps.push(...stopping);
    emitOps(session, true);
    // 先挂上等待再发 abort：确认与响应落在哪个数据块都不影响收束；
    // abort 的响应不参与等待，真正的证据只有同轮的 `agent_settled`。
    const settled = new Promise<void>((resolve) => { session.stopWait = resolve; });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, stopSettleMs);
      timer.unref?.();
    });
    session.stopAbort = sendAbort(proc);
    try {
      await Promise.race([settled, timeout]);
    } finally {
      clearTimeout(timer);
      session.stopWait = undefined;
    }
  };

  const finishClose = (session: RpcSession, proc: PiProcess | undefined): void => {
    if (session.proc !== proc || (proc !== undefined && !proc.exited)) return;
    session.proc = undefined;
    session.imagePrompt = undefined;
    session.closing = false;
    session.closeAbandoned = false;
    session.subagents = [];
    stopFlusher(session);
    if (proc !== undefined && closeReasons.get(proc) === "rename_finished") return;
    // 关闭窗口里扩展仍可能启动一轮运行。只有实际退出后才发布轮次终态。
    dropTurnCandidate(session.view);
    settleRunningState(session);
    session.pendingOps.push(
      ...finalizePending(session.view, true),
      ...settleTurnAfterClose(session.view),
    );
    if (getSession(db, session.id) !== null) updateSession(db, session.id, { running: false });
    if (session.evictOnExit && sessions.get(session.id) === session) {
      sessions.delete(session.id);
      emit({ type: "process-closed", sessionId: session.id });
    } else {
      emitOps(session, true);
    }
    session.evictOnExit = false;
    // 退出事件可能在 closing 期间到达；清理完毕后重新检查出队条件。
    scheduleQueueDrain(session);
  };

  const closeProcess = (session: RpcSession, request: CloseRequest): Promise<void> => {
    if (session.closingProcess !== undefined) return session.closingProcess;
    // 同步置位：并发的 open 必须等待这次关闭完成，不能看到「无进程」。
    session.closing = true;
    session.evictOnExit ||= request.reason === "idle_timeout" || request.reason === "process_limit";
    const proc = session.proc;
    const closing = Promise.resolve().then(async () => {
      let failure: unknown;
      try {
        if (proc !== undefined) {
          await requestClose(session.id, proc, request, async () => {
            // 同一运行的停止请求合并到这一次关闭里，pi 只会收到一次 abort。
            if (request.reason === "user_stop" && !proc.exited) await requestStop(session, proc);
            settleRunningState(session);
          });
        }
      } catch (error) {
        failure = error;
      }
      // abort 的回执可能在 stdin EOF 之后到达，等 closePi 排空回执再报告结果。
      const abortFailure = session.stopAbort === undefined ? undefined : await session.stopAbort;
      session.stopAbort = undefined;
      if (proc !== undefined && !proc.exited) {
        // 退出超时保留登记与关闭标志，轮次停在 stopping，迟到的 exit 负责收束。
        session.closeAbandoned = true;
        emitOps(session, true);
        if (request.reason === "user_stop" && failure instanceof PiExitTimeoutError) {
          throw new PiExitTimeoutError(`pi 进程未能退出：${session.id}`);
        }
        throw failure ?? new PiExitTimeoutError();
      }
      if (failure !== undefined || abortFailure !== undefined) throw failure ?? abortFailure;
    }).finally(() => {
      try {
        finishClose(session, proc);
      } finally {
        session.closingProcess = undefined;
      }
    });
    session.closingProcess = closing;
    return closing;
  };

  const closeAfterOpening = async (session: RpcSession, request: CloseRequest): Promise<void> => {
    const opening = session.opening;
    if (opening !== undefined) {
      session.openingCancelled = true;
      if (session.proc !== undefined) {
        // 已启动的 Pi 可能正在等待首条 RPC。先发关闭，再等启动收尾。
        const [closed] = await Promise.allSettled([closeProcess(session, request), opening]);
        if (closed.status === "rejected") throw closed.reason;
        return;
      }
      await opening.catch(() => {});
    }
    if (session.proc !== undefined) await closeProcess(session, request);
  };

  /** 排队消息在视图里的投影：只带图片元数据，不带 base64 字节。 */
  const queuedViewEntry = (item: QueuedPrompt): ChatEntry => {
    const viewImages = item.images === undefined ? undefined
      : item.images.map(({ mimeType, data }) => ({ mimeType, bytes: imageBase64Bytes(data) }));
    return {
      id: item.entryId,
      type: "user",
      text: item.text,
      queued: true,
      ...(viewImages === undefined || viewImages.length === 0 ? {} : { images: viewImages }),
    };
  };

  const upsertViewEntry = (session: RpcSession, entry: ChatEntry): void => {
    const index = session.view.entries.findIndex((existing) => existing.id === entry.id);
    if (index === -1) session.view.entries.push(entry);
    else session.view.entries[index] = entry;
  };

  /** 把运行中收到的消息写进队列，并把带 `queued: true` 的条目投影进视图。 */
  const enqueuePrompt = (
    session: RpcSession,
    text: string,
    clientMessageId: string | undefined,
    images: ImageInput[] | undefined,
  ): string => {
    if (text.trim() === "" && (images === undefined || images.length === 0)) {
      throw new Error("消息为空");
    }
    const entryId = clientMessageId !== undefined ? `user-${clientMessageId}` : `user-${randomUUID()}`;
    const item: QueuedPrompt = { entryId, text, images };
    const result = session.queue.enqueue(item);
    if (!result.ok) {
      throw new Error(result.reason === "full" ? "本轮已排 5 条，等一条发完再加" : "这条消息已在队列里");
    }
    const entry = queuedViewEntry(item);
    upsertViewEntry(session, entry);
    session.pendingOps.push({ op: "entry.upsert", entry: { ...entry } });
    emitOps(session, true);
    return entryId;
  };

  const checkImageCapability = async (session: RpcSession, images: ImageInput[] | undefined): Promise<void> => {
    if (!images?.length) return;
    const proc = session.proc;
    if (proc === undefined || proc.exited || session.closing) throw new RpcClientClosedError();
    const state = record(await proc.client.send<unknown>("get_state"));
    if (session.proc !== proc || proc.exited || session.closing) throw new RpcClientClosedError();
    const input = record(state?.model)?.input;
    if (Array.isArray(input) && !input.includes("image")) throw new Error("当前模型不支持图片");
  };

  /** pi 的成功回执是出队提交点。标题和元数据单独更新。 */
  const dispatchPrompt = async (
    session: RpcSession,
    entryId: string,
    text: string,
    images: ImageInput[] | undefined,
  ): Promise<PiProcess> => {
    const proc = session.proc;
    if (proc === undefined || proc.exited || session.closing) {
      throw new RpcClientClosedError();
    }
    const entry = session.view.entries.find((item) => item.id === entryId);
    if (entry === undefined) throw new Error("排队消息不存在");
    session.awaitingPromptResponse = true;
    session.view.sawAssistantDelta = false;
    beginTurnCandidate(session.view, entry);
    try {
      emitOps(session, true);
      session.imagePrompt = images?.length ? {
        entryId, text, mimeTypes: images.map(({ mimeType }) => mimeType), sentAt: Date.now(),
      } : undefined;
      await proc.client.send("prompt", {
        message: text,
        ...(images === undefined ? {} : {
          images: images.map(({ mimeType, data }) => ({ type: "image", data, mimeType })),
        }),
      });
    } catch (error) {
      session.imagePrompt = undefined;
      dropTurnCandidate(session.view);
      throw error;
    } finally {
      session.awaitingPromptResponse = false;
      session.promptRequestId = undefined;
    }
    return proc;
  };

  const persistAcceptedPrompt = async (session: RpcSession, proc: PiProcess, text: string): Promise<void> => {
    // 会话删除或替换后，迟到的 prompt 回复不能重新写入元数据。
    if (sessions.get(session.id) !== session || removingSessions.has(session.id)
      || removingProjects.has(session.projectPath)) return;

    const title = truncateTitle(
      session.title === DEFAULT_SESSION_TITLE
        ? (text.trim() === "" ? "图片消息" : text)
        : session.title,
    );

    const at = timestamp();
    if (getSession(db, session.id) === null) {
      // create 时 get_state 可能还没有 sessionFile；接受首条消息后再取一次。
      let sessionFile = session.sessionFile;
      if (sessionFile === null) {
        sessionFile = (await readState(proc.client)).sessionFile;
        session.sessionFile = sessionFile;
      }
      if (sessionFile === null) throw new Error(`会话缺少 pi 会话文件：${session.id}`);
      insertSession(db, {
        id: session.id, sessionFile, projectPath: session.projectPath,
        title, createdAt: session.createdAt, lastActivityAt: at,
        running: session.view.sawAgentStart && !session.view.sawAgentSettled,
        // 首条 prompt 可能在落库前就失败；把 view 上的错误一并写入。
        lastError: session.view.error,
      });
      emitSessionsChanged();
      try {
        await proc.client.send("set_session_name", { name: title });
        updateSession(db, session.id, { titleSyncPending: false });
      } catch {
        updateSession(db, session.id, { titleSyncPending: true });
      }
    } else {
      updateSession(db, session.id, { lastActivityAt: at });
    }
    // 标题/落库变化需要同步到视图；下一轮对话的 state 以此为准。
    emitOps(session, true);
  };

  // `started` 先于 `agent_start` 到达时，候选条目仍在等待归属，视图上的轮次尚未建立。
  const hasActiveTurn = (session: RpcSession): boolean =>
    session.view.currentTurnId !== null || session.view.turnCandidate?.started === true;

  const canDrain = (session: RpcSession): boolean =>
    session.queue.size > 0 && session.queuePause === undefined && !hasActiveTurn(session)
    && !session.closing && !session.replayingStartup && !shuttingDown && sessions.get(session.id) === session
    && !removingSessions.has(session.id) && !removingProjects.has(session.projectPath);

  /** 本轮收尾后取队首（或定向条目）发出。 */
  const drainQueue = async (session: RpcSession): Promise<void> => {
    await withPromptLock(session.id, async () => {
      if (!canDrain(session)) return;
      const selected = (session.promoteId === undefined ? undefined : session.queue.get(session.promoteId))
        ?? session.queue.list()[0];
      if (selected === undefined) return;
      try {
        // 重开会重建视图，此时条目仍在队列里，会被重新投影回视图。
        await ensureRunning(session.id);
      } catch (error) {
        session.queuePause = { entryId: selected.entryId, error: errorMessage(error) };
        emitOps(session, true);
        return;
      }
      // 重建会回放启动事件。只有重开后仍空闲才允许发送。
      const checkedProc = session.proc;
      if (!canDrain(session) || checkedProc === undefined || checkedProc.exited) return;
      try {
        await checkImageCapability(session, selected.images);
      } catch (error) {
        // 尚未投递 prompt。进程关闭后可安全重试，保留原队列及优先级。
        if (error instanceof RpcClientClosedError || session.closing
          || session.proc !== checkedProc || checkedProc.exited) return;
        session.queuePause = { entryId: selected.entryId, error: errorMessage(error) };
        emitOps(session, true);
        return;
      }
      if (!canDrain(session) || session.proc !== checkedProc || checkedProc.exited) return;
      const item = session.queue.take(selected.entryId);
      if (item === undefined) return;
      session.promoteId = undefined;
      const entry = session.view.entries.find((candidate) => candidate.id === item.entryId);
      if (entry !== undefined) {
        session.view.entries = session.view.entries.filter(({ id }) => id !== entry.id);
        delete entry.queued;
        session.view.entries.push(entry);
        session.pendingOps.push({ op: "entry.upsert", entry: { ...entry } });
      }

      let proc: PiProcess;
      try {
        proc = await dispatchPrompt(session, item.entryId, item.text, item.images);
      } catch (error) {
        session.queuePause = {
          entryId: item.entryId,
          error: error instanceof RpcClientClosedError ? "排队消息发送状态未知" : errorMessage(error),
        };
        session.queue.requeueFront(item);
        const waiting = session.queue.list().map(queuedViewEntry);
        session.view.entries = session.view.entries.filter((entry) => entry.id !== item.entryId && !entry.queued);
        session.view.entries.push(...waiting);
        session.pendingOps.push({ op: "entry.upsert", entry: { ...waiting[0]! }, queueFront: true });
        emitOps(session, true);
        return;
      }
      try {
        await persistAcceptedPrompt(session, proc, item.text);
      } catch (error) {
        session.view.error = errorMessage(error);
        emitOps(session, true);
      }
    });
  };

  /** 出队必须排到下一拍：不能与正在收尾的事件流互相等待，也不能在 reducer 里同步调用。 */
  const scheduleQueueDrain = (session: RpcSession): void => {
    if (session.draining || !canDrain(session)) return;
    session.draining = true;
    setTimeout(() => {
      void drainQueue(session).catch((error: unknown) => {
        console.error("pi 会话排队出队失败", error);
      }).finally(() => {
        session.draining = false;
        // handled 或很快结束的轮次可能在持锁时已空闲，补一次检查。
        scheduleQueueDrain(session);
      });
    }, 0);
  };

  const withdrawQueued = async (sessionId: string, entryId: string): Promise<{ text: string; imageCount: number }> =>
    withPromptLock(sessionId, async () => {
      const session = requireSession(sessionId);
      const item = session.queue.remove(entryId);
      if (item === undefined) throw new Error("排队消息不存在");
      if (session.promoteId === entryId) session.promoteId = undefined;
      const resumesDrain = session.queuePause?.entryId === entryId;
      if (resumesDrain) session.queuePause = undefined;
      session.view.entries = session.view.entries.filter((entry) => entry.id !== entryId);
      session.pendingOps.push({ op: "entry.remove", id: entryId });
      emitOps(session, true);
      if (resumesDrain) scheduleQueueDrain(session);
      return { text: item.text, imageCount: item.images?.length ?? 0 };
    });

  const promoteQueued = async (sessionId: string, entryId: string): Promise<void> =>
    withPromptLock(sessionId, async () => {
      const session = requireSession(sessionId);
      if (session.queue.get(entryId) === undefined) throw new Error("排队消息不存在");
      session.promoteId = entryId;
      session.queuePause = undefined;
      if (hasActiveTurn(session)) {
        // 运行中：先停掉当前轮，收尾后优先发这一条。
        await closeAfterOpening(session, { reason: "user_stop" });
      } else {
        scheduleQueueDrain(session);
      }
    });

  const stopSettleMs = options.stopSettleMs ?? EXIT_GRACE_MS;
  const exitGraceMs = options.exitGraceMs ?? EXIT_GRACE_MS;
  const maxOpenProcesses = options.maxOpenProcesses ?? 8;
  const idleCloseMs = options.idleCloseMs ?? 30 * 60 * 1000;
  const sweepIntervalMs = options.sweepIntervalMs ?? 60 * 1000;

  const sweepOnce = async (): Promise<void> => {
    if (config.protectBackgroundWork) return;
    const canCheck = (session: RpcSession, proc: PiProcess): boolean =>
      sessions.get(session.id) === session && session.proc === proc && !proc.exited
      && !session.closing && !session.closingProcess && !session.opening
      && !(session.view.sawAgentStart && !session.view.sawAgentSettled)
      && !session.view.pendingExtensions.length && !promptTail.has(session.id) && !proc.client.hasPendingCommands
      && session.queue.size === 0
      && !removingSessions.has(session.id) && !removingProjects.has(session.projectPath) && !shuttingDown;
    const countOpen = () => [...sessions.values()].filter((session) => session.proc && !session.proc.exited).length;
    const idleStart = (session: RpcSession, proc: PiProcess) =>
      Math.max(session.lastUsedAt, proc.liveness?.idleSince ?? session.lastUsedAt);
    const candidates = [...sessions.values()].flatMap((session) => {
      const proc = session.proc;
      if (!proc?.liveness || !canCheck(session, proc)) return [];
      return [{ session, proc, liveness: proc.liveness, activityVersion: session.activityVersion, idleStart: idleStart(session, proc) }];
    }).sort((a, b) => a.idleStart - b.idleStart);

    for (const { session, proc, liveness, activityVersion } of candidates) {
      if (session.activityVersion !== activityVersion || !canCheck(session, proc)) continue;
      if (countOpen() <= maxOpenProcesses && now() - idleStart(session, proc) <= idleCloseMs) continue;
      const status = await liveness.probe();
      if (status !== "idle" || liveness.status !== "idle" || liveness.idleSince === undefined
        || session.activityVersion !== activityVersion || !canCheck(session, proc)) continue;
      const openProcessCount = countOpen();
      const idleMs = now() - idleStart(session, proc);
      const idleExpired = idleMs > idleCloseMs;
      const processLimitExceeded = openProcessCount > maxOpenProcesses;
      if (!processLimitExceeded && !idleExpired) continue;
      await closeProcess(session, {
        reason: idleExpired ? "idle_timeout" : "process_limit",
        idleMs, idleCloseMs, openProcessCount, maxOpenProcesses, idleExpired, processLimitExceeded,
      });
    }
  };

  let currentSweep: Promise<void> | undefined;
  const sweepIdleSessions = (): Promise<void> => {
    currentSweep ??= sweepOnce().finally(() => { currentSweep = undefined; });
    return currentSweep;
  };

  let sweeperTimer: ReturnType<typeof setInterval> | undefined;
  if (sweepIntervalMs > 0) {
    sweeperTimer = setInterval(() => {
      void sweepIdleSessions().catch((error: unknown) => {
        console.error("pi 进程回收失败", error);
      });
    }, sweepIntervalMs);
    sweeperTimer.unref?.();
  }

  return {
    async create(input) {
      const project = getProject(db, input.projectPath);
      if (project === null) throw new Error(`项目不存在：${input.projectPath}`);
      const id = randomUUID();
      const state: SessionState = {
        status: "completed-read",
        title: input.title ?? DEFAULT_SESSION_TITLE,
        lastActivityAt: timestamp(),
        lastCompletedAt: null,
        lastReadAt: null,
        error: null,
        needsAction: false,
      };
      const commands = mergeCommands([], { status: state.status, canReload: false });
      const session: RpcSession = {
        id, projectPath: input.projectPath, sessionFile: null,
        title: input.title ?? DEFAULT_SESSION_TITLE, createdAt: timestamp(),
        revision: 0, view: createViewState(), closing: false,
        state, commands, lastCommandsKey: JSON.stringify(commands),
        lastUsedAt: now(), activityVersion: 0,
        dirty: false, pendingOps: [], awaitingPromptResponse: false, hasReloadHelper: false,
        queue: new PromptQueue(),
      };
      assertAvailable(id, input.projectPath);
      sessions.set(id, session);
      const defaults = input.defaults ?? config.newSessionDefaults ?? null;
      const defaultArgs = defaults === null ? [] : [
        "--provider", defaults.provider,
        "--model", defaults.modelId,
        ...(defaults.thinkingLevel ? ["--thinking", defaults.thinkingLevel] : []),
      ];
      let fellBack = false;
      const opening = (async () => {
        await version();
        assertOpeningAvailable(session);
        const baseArgs = [
          "--mode", "rpc", "--session-id", id,
          ...helperArgs(),
          ...(input.title === undefined || input.title === "" ? [] : ["--name", input.title]),
          ...trustArgs(input.projectPath),
        ];
        try {
          const proc = startProcess(session, [...baseArgs, ...defaultArgs]);
          session.sessionFile = (await readState(proc.client)).sessionFile;
        } catch (error) {
          assertOpeningAvailable(session);
          if (defaults === null) throw error;
          // 保留 session 对象：默认模型被 pi 拒绝时，先关掉失败的进程，
          // 再不带默认参数重试一次；只有重试也失败才删除会话。
          await closeProcess(session, { reason: "startup_failed" });
          assertOpeningAvailable(session);
          const proc = startProcess(session, baseArgs);
          session.sessionFile = (await readState(proc.client)).sessionFile;
          fellBack = true;
        }
        // 新会话立即拿到命令表与 reload helper 能力标记。
        await refreshCommands(id);
      })();
      session.opening = opening;
      try {
        await opening;
        assertOpeningAvailable(session);
      } catch (error) {
        if (!session.closing) await closeProcess(session, { reason: "startup_failed" });
        if (session.proc === undefined) sessions.delete(id);
        throw error;
      } finally {
        session.opening = undefined;
        session.openingCancelled = undefined;
      }
      if (fellBack) session.view.error = DEFAULT_MODEL_FALLBACK;
      emitSessionsChanged();
      return {
        id, sessionFile: session.sessionFile, projectPath: input.projectPath,
        title: session.title, createdAt: session.createdAt, lastActivityAt: session.createdAt,
        lastCompletedAt: null, lastReadAt: null, running: true,
        lastError: fellBack ? DEFAULT_MODEL_FALLBACK : null,
        titleSyncPending: false,
      };
    },

    async open(sessionId) {
      return open(sessionId);
    },

    getSnapshot(sessionId) {
      const session = sessions.get(sessionId);
      return session === undefined ? null : snapshot(session);
    },

    getRevision(sessionId) {
      const session = sessions.get(sessionId);
      return session === undefined ? null : session.revision;
    },

    sweepIdleSessions,

    markRead(sessionId) {
      const updated = markSessionRead(db, sessionId, timestamp());
      if (updated === null) return null;
      const session = sessions.get(sessionId);
      if (session !== undefined) emitOps(session, true);
      return updated;
    },

    async prompt(sessionId, text, clientMessageId, options) {
      // 同一会话串行发送/入队并落库，避免并发操作交叉写元数据。
      return withPromptLock(sessionId, async () => {
        const session = await ensureRunning(sessionId);
        const trimmed = text.trimStart();
        const token = /^\S+/.exec(trimmed)?.[0];
        const command = token?.startsWith("/") ? session.commands.find((item) =>
          item.name === token || item.aliases?.includes(token)) : undefined;
        if (command?.disabledReason !== undefined) throw new Error(command.disabledReason);
        const extension = command?.source === "extension" ? command : undefined;
        const images = extension === undefined ? options?.images : undefined;
        const send = options?.send ?? "auto";
        await checkImageCapability(session, images);
        const running = hasActiveTurn(session);

        // 运行中默认排队；direct 才是「停掉当前轮立刻发这一条」。
        if (extension === undefined && (running || canDrain(session))) {
          const entryId = enqueuePrompt(session, text, clientMessageId, images);
          options?.onAccepted?.();
          if (send !== "direct") {
            scheduleQueueDrain(session);
            return;
          }
          session.promoteId = entryId;
          session.queuePause = undefined;
          if (!running) {
            scheduleQueueDrain(session);
            return;
          }
          try {
            await closeAfterOpening(session, { reason: "user_stop" });
          } catch (error) {
            // 消息已经入队。停止失败只写入会话视图，不撤销接受回执。
            session.view.error = errorMessage(error);
            emitOps(session, true);
            throw error;
          }
          return;
        }

        // 空闲路径：立即发（含 send === "direct"/"queue" 空闲时等价于立即发）。
        const proc = session.proc;
        if (proc === undefined || proc.exited || session.closing) {
          throw new Error(`会话无法发送消息：${sessionId}`);
        }
        const viewImages = images === undefined ? undefined
          : images.map(({ mimeType, data }) => ({ mimeType, bytes: imageBase64Bytes(data) }));
        // 用户消息必须在发送给 pi 之前进入视图：否则 assistant 事件先到会把回复排到用户消息前面。
        const entryId = clientMessageId !== undefined ? `user-${clientMessageId}` : `user-${randomUUID()}`;
        const userEntry: ChatEntry = {
          id: entryId,
          type: "user",
          text,
          ...(viewImages === undefined || viewImages.length === 0 ? {} : { images: viewImages }),
        };
        session.view.entries = mergeEntries(session.view.entries, [userEntry]);
        session.pendingOps.push({ op: "entry.upsert", entry: { ...userEntry } });
        let acceptedBy: PiProcess;
        try {
          if (extension === undefined) {
            acceptedBy = await dispatchPrompt(session, entryId, text, images);
          } else {
            // 此 RPC 的成功或失败都不参与普通 prompt 的轮次归属。
            emitOps(session, true);
            const result = await proc.client.send<{ disposition?: string }>("prompt", {
              message: `${extension.name}${trimmed.slice(token!.length)}`,
            });
            if (result?.disposition === "handled" && session.proc === proc) {
              const entry: ChatEntry = { id: `system-${randomUUID()}`, type: "system", text: "命令已处理" };
              upsertViewEntry(session, entry);
              session.pendingOps.push({ op: "entry.upsert", entry });
              emitOps(session, true);
            }
            acceptedBy = proc;
          }
        } catch (error) {
          // 主动关闭且 pi 未回执时，保留原调用语义，不确认发送。
          if (session.closing && error instanceof RpcClientClosedError) return;
          session.view.error = errorMessage(error);
          emitOps(session, true);
          throw error;
        }
        options?.onAccepted?.();
        try {
          await persistAcceptedPrompt(session, acceptedBy, text);
        } catch (error) {
          // pi 已接受，不撤销确认；元数据错误仍需在会话视图里可见。
          session.view.error = errorMessage(error);
          emitOps(session, true);
          throw error;
        }
      });
    },

    async withdrawQueued(sessionId, entryId) {
      return withdrawQueued(sessionId, entryId);
    },

    async promoteQueued(sessionId, entryId) {
      return promoteQueued(sessionId, entryId);
    },

    async abort(sessionId) {
      const session = sessions.get(sessionId);
      if (session === undefined) return;
      await closeAfterOpening(session, { reason: "user_stop" });
    },

    async rename(sessionId, title) {
      const row = getSession(db, sessionId);
      if (row === null) throw new Error(`会话不存在：${sessionId}`);
      let synced = false;
      const session = requireSession(sessionId);
      assertAvailable(sessionId, session.projectPath);
      if (session.closingProcess !== undefined || session.opening !== undefined) {
        await (session.closingProcess ?? session.opening);
        return this.rename(sessionId, title);
      }
      if (session.closing) throw new PiExitTimeoutError();
      if (session.proc !== undefined && !session.proc.exited) {
        try {
          await session.proc.client.send("set_session_name", { name: title });
          synced = true;
        } catch {
          synced = false;
        }
      } else if (row.sessionFile !== null) {
        // spec 4.8：未运行时短暂启动不带 prompt 的 RPC 进程，只写回标题。
        const sessionFile = row.sessionFile;
        const temporary = (async () => {
          try {
            await version();
            assertOpeningAvailable(session);
            const proc = startProcess(session, [
              "--mode", "rpc", "--session", sessionFile,
              ...helperArgs(),
              ...trustArgs(row.projectPath),
            ], { titleOnly: true });
            await proc.client.send("set_session_name", { name: title });
            synced = true;
          } catch {
            synced = false;
          } finally {
            if (session.proc !== undefined) await closeProcess(session, { reason: "rename_finished" });
          }
        })();
        session.opening = temporary;
        try {
          await temporary;
        } catch {
          synced = false;
        } finally {
          try {
            assertOpeningAvailable(session);
          } finally {
            session.opening = undefined;
            session.openingCancelled = undefined;
          }
        }
      }
      assertAvailable(sessionId, session.projectPath);
      const updated = updateSession(db, sessionId, {
        title, titleSyncPending: !synced, lastActivityAt: timestamp(),
      });
      if (updated === null) throw new Error(`会话不存在：${sessionId}`);
      if (session !== undefined) {
        session.title = title;
        emitOps(session, true);
      }
      emitSessionsChanged();
      return updated;
    },

    async respondToExtension(sessionId, requestId, response) {
      const session = requireSession(sessionId);
      touch(session);
      const proc = session.proc;
      if (proc === undefined || proc.exited) throw new Error(`会话未运行：${sessionId}`);
      const pending = session.view.pendingExtensions.find((item) => item.requestId === requestId);
      await proc.client.sendNoReply(buildExtensionResponse(requestId, pending?.kind, response));
      session.view.pendingExtensions = session.view.pendingExtensions.filter(
        (item) => item.requestId !== requestId,
      );
      session.pendingOps.push({
        op: "extensions.replace",
        pendingExtensions: [...session.view.pendingExtensions],
      });
      emitOps(session, true);
    },

    async refreshCommands(sessionId) {
      return refreshCommands(sessionId);
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getProjectPath(sessionId) {
      const session = sessions.get(sessionId);
      if (session !== undefined) return session.projectPath;
      return getSession(db, sessionId)?.projectPath ?? null;
    },

    canReload(sessionId) {
      return canReload(sessionId);
    },

    hasSeenAssistantDelta(sessionId) {
      return sessions.get(sessionId)?.view.sawAssistantDelta ?? false;
    },

    async compact(sessionId) {
      const session = await ensureRunning(sessionId);
      const proc = session.proc;
      if (proc === undefined || proc.exited) throw new Error(`会话未运行：${sessionId}`);
      await compactSession(proc.client);
    },

    async reload(sessionId) {
      if (!canReload(sessionId)) {
        throw new Error("helper 未加载，请关闭并重新打开会话");
      }
      const session = await ensureRunning(sessionId);
      if (snapshot(session).state.status === "running") {
        throw new Error("会话运行中，无法重载");
      }
      const proc = session.proc;
      if (proc === undefined || proc.exited) throw new Error(`会话未运行：${sessionId}`);
      await proc.client.send("prompt", { message: "/m-pi:reload" });
      void refreshContextUsage(session);
      return refreshCommands(sessionId);
    },

    async getSessionStats(sessionId) {
      const session = await ensureRunning(sessionId);
      const proc = session.proc;
      if (proc === undefined || proc.exited) throw new Error(`会话未运行：${sessionId}`);
      try {
        return await requestStatsOnce(session, proc).promise;
      } catch (error) {
        // 重试一次，复用后台补发或其他 /session 已发出的在途请求。
        if (session.proc !== proc || proc.exited) throw error;
        return requestStatsOnce(session, proc).promise;
      }
    },

    async getModelState(sessionId) {
      const session = await ensureRunning(sessionId);
      const proc = session.proc;
      if (proc === undefined || proc.exited) throw new Error(`会话未运行：${sessionId}`);
      const [models, thinkingLevels] = await Promise.all([
        fetchModels(proc.client),
        fetchThinkingLevels(proc.client),
      ]);
      // 当前选择来自 get_state；字段缺失或读取失败时由 normalizeModelState 降级为 null。
      let state: UnknownRecord | null = null;
      try {
        state = record(await proc.client.send<unknown>("get_state"));
      } catch {
        state = null;
      }
      return normalizeModelState({
        models,
        current: state?.model ?? null,
        thinkingLevels,
        currentThinkingLevel: state?.thinkingLevel ?? null,
      });
    },

    async setModel(sessionId, provider, modelId) {
      await withPromptLock(sessionId, async () => {
        const session = await ensureRunning(sessionId);
        const proc = session.proc;
        if (proc === undefined || proc.exited) throw new Error(`会话未运行：${sessionId}`);
        await requestSetModel(proc.client, provider, modelId);
        emitOps(session, true);
        void refreshContextUsage(session);
      });
    },

    async setThinkingLevel(sessionId, level) {
      const session = await ensureRunning(sessionId);
      const proc = session.proc;
      if (proc === undefined || proc.exited) throw new Error(`会话未运行：${sessionId}`);
      await requestSetThinkingLevel(proc.client, level);
      emitOps(session, true);
    },

    async exportHtml(sessionId) {
      return (await exportWithSource(sessionId)).path;
    },

    async exportHtmlWithSource(sessionId) {
      return exportWithSource(sessionId);
    },

    async closeSession(sessionId) {
      const session = sessions.get(sessionId);
      if (session !== undefined) await closeAfterOpening(session, { reason: "session_close" });
    },

    async removeSession(sessionId) {
      const session = sessions.get(sessionId);
      assertAvailable(sessionId, session?.projectPath ?? getSession(db, sessionId)?.projectPath);
      removingSessions.add(sessionId);
      try {
        if (session !== undefined) await closeAfterOpening(session, { reason: "session_close" });
        const removed = deleteSession(db, sessionId);
        sessions.delete(sessionId);
        emitSessionsChanged();
        return removed;
      } finally {
        removingSessions.delete(sessionId);
      }
    },

    async removeProject(projectPath) {
      assertAvailable("", projectPath);
      removingProjects.add(projectPath);
      try {
        const targets = [...sessions.values()].filter((session) => session.projectPath === projectPath);
        const results = await Promise.allSettled(targets.map((session) => closeAfterOpening(session, { reason: "project_close" })));
        const failure = results.find((result) => result.status === "rejected");
        if (failure) throw failure.reason;
        const removed = deleteProject(db, projectPath);
        for (const session of targets) sessions.delete(session.id);
        if (targets.length > 0 || removed) emitSessionsChanged();
        return removed;
      } finally {
        removingProjects.delete(projectPath);
      }
    },

    listSummaries() {
      return listSessions(db);
    },

    markInterruptedOnStartup() {
      const at = timestamp();
      for (const row of listSessions(db)) {
        if (row.running) {
          updateSession(db, row.id, {
            running: false, lastCompletedAt: at, lastError: "上次运行被中断",
          });
        }
      }
    },

    async shutdown() {
      shuttingDown = true;
      if (sweeperTimer !== undefined) clearInterval(sweeperTimer);
      sweeperTimer = undefined;
      // 优雅退出时 closeProcess 会把 running 落为 false；但 spec 4.8 要求服务重启后
      // 把当时仍在运行的会话标记「上次运行被中断」。因此先记下运行中的会话，关闭进程
      // 后再把 running 恢复为 true，交给下次启动的 markInterruptedOnStartup 处理。
      const interrupted = [...sessions.values()]
        .filter((session) => {
          const row = getSession(db, session.id);
          return row?.running === true
            || (session.view.sawAgentStart && !session.view.sawAgentSettled);
        })
        .map((session) => session.id);
      const results = await Promise.allSettled([...sessions.values()].map((session) =>
        closeAfterOpening(session, { reason: "service_shutdown" }),
      ));
      const failure = results.find((result) => result.status === "rejected");
      for (const id of interrupted) {
        if (getSession(db, id) !== null) updateSession(db, id, { running: true });
      }
      if (failure) throw failure.reason;
      sessions.clear();
    },
  };
}
