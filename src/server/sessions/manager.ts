import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeModelFields } from "../../shared/model.js";
import {
  mergeEntries,
  statusFromEvents,
  type ChatEntry,
  type CommandInfo,
  type ExtensionRequest,
  type ModelOption,
  type ModelState,
  type PatchOp,
  type SessionSnapshot,
  type SessionState,
} from "../../shared/session.js";
import { DEFAULT_SESSION_TITLE, isUnread, type SessionSummary } from "../../shared/types.js";
import type { Config, NewSessionDefaults } from "../config.js";
import type { Db } from "../db.js";
import { getProject } from "../repositories/projects.js";
import { getSession, insertSession, listSessions, markSessionRead, updateSession } from "../repositories/sessions.js";
import { classifyRpcLine, RpcClientClosedError, type PiLine } from "../rpc/client.js";
import {
  assertPiVersion,
  closePi,
  EXIT_GRACE_MS,
  helperExtensionPath,
  spawnPi,
  type PiLauncher,
  type PiProcess,
} from "../rpc/process.js";
import { entriesToChat, matchStartupMessages, readHistory, readState } from "./history.js";
import {
  compact as compactSession,
  fetchCommandTable,
  fetchModels,
  fetchThinkingLevels,
  getSessionStats as requestSessionStats,
  setModel as requestSetModel,
  setThinkingLevel as requestSetThinkingLevel,
} from "./commands.js";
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
  prompt(sessionId: string, text: string, clientMessageId?: string): Promise<void>;
  abort(sessionId: string): Promise<void>;
  rename(sessionId: string, title: string): Promise<SessionSummary>;
  respondToExtension(sessionId: string, requestId: string, response: unknown): Promise<void>;
  refreshCommands(sessionId: string): Promise<CommandInfo[]>;
  exportHtml(sessionId: string): Promise<string>;
  exportHtmlWithSource(sessionId: string): Promise<{ path: string; source: "pi" | "local" }>;
  closeSession(sessionId: string, options?: { remove?: boolean }): Promise<void>;
  closeProjectSessions(projectPath: string): Promise<void>;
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
  pendingOps: PatchOp[];
  proc?: PiProcess;
  opening?: Promise<unknown>;
  replayingStartup?: boolean;
  closingProcess?: Promise<void>;
  closing: boolean;
  flushTimer?: ReturnType<typeof setInterval>;
  dirty: boolean;
  awaitingPromptResponse: boolean;
  promptRequestId?: number;
  hasReloadHelper: boolean;
  /** 停止请求等待 pi 的 `agent_settled`；收到确认或进程退出时解除。 */
  stopWait?: () => void;
  /** `abort` 发往 pi 的结果；清理完成后由关闭流程决定是否上报。 */
  stopAbort?: Promise<unknown>;
  /** 关闭尝试在进程仍存活时放弃；进程之后自行退出时要补收束。 */
  closeAbandoned?: boolean;
}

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
  const listeners = new Set<(event: ManagerEvent) => void>();
  let versionCheck: Promise<string> | undefined;

  // helper 扩展可能被删除或安装不完整。启动前校验存在且是文件；缺失时省略 `-e`
  // 继续启动 pi（聊天与其他功能正常），只让 /reload 保持置灰，而不是让会话无法打开。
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
      console.warn(`[m-pi] 未找到 helper 扩展：${path}；/reload 将不可用，其他功能不受影响`);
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
      error: view.error,
      needsAction: view.pendingExtensions.length > 0,
    };
    return session.state;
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
      lastUsedAt: now(),
      dirty: false, pendingOps: [], awaitingPromptResponse: false, hasReloadHelper: false,
    };
    session.view.error = row.lastError;
    return session;
  };

  const touch = (session: RpcSession): void => {
    session.lastUsedAt = now();
  };

  // 项目信任决定 pi 是否加载项目内 .pi 资源；每次启动进程（新建、恢复、改名）
  // 都必须带上同样的 --approve/--no-approve，否则重开会话后扩展与模板会消失。
  const trustArgs = (projectPath: string): string[] => {
    const project = getProject(db, projectPath);
    return [project?.trustProject === true ? "--approve" : "--no-approve"];
  };

  const requireSession = (id: string): RpcSession => {
    const existing = sessions.get(id);
    if (existing !== undefined) return existing;
    const row = getSession(db, id);
    if (row === null) throw new Error(`会话不存在：${id}`);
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
      entries: view.entries,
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
        // 新一轮开始才清除上一轮错误。真实 pi 在失败 prompt 的 finally 里也会发
        // agent_settled，若在那里清错会把本轮 provider 错误立即抹掉。
        view.error = null;
        if (getSession(db, session.id) !== null) {
          updateSession(db, session.id, { running: true, lastActivityAt: timestamp(), lastError: null });
        }
        immediate = true;
      } else if (decoded.name === "agent_settled") {
        if (getSession(db, session.id) !== null) {
          updateSession(db, session.id, { running: false, lastCompletedAt: timestamp() });
        }
        immediate = true;
        // 完成发生在后台会话时也要通知列表刷新（未读/运行态）。
        sessionsChanged = true;
      } else if (decoded.name === "session_info_changed" && typeof decoded.data.name === "string") {
        session.title = decoded.data.name;
        updateSession(db, session.id, { title: session.title });
        immediate = true;
      }
      // 权威内容到达时不必等待批处理窗口。
      if (decoded.name === "message_end" || decoded.name === "tool_execution_end"
        || decoded.name === "compaction_end" || decoded.name === "extension_error"
        || decoded.name === "notify" || decoded.name === "entry_appended") {
        immediate = true;
      }
    } else if (decoded.kind === "extension") {
      immediate = true;
    }

    if (immediate) {
      emitOps(session, true);
      // 先推 view 再推列表变更，保证订阅中的前端先拿到新状态。
      if (sessionsChanged && !session.replayingStartup) emitSessionsChanged();
      return;
    }
    if (ops.length > 0) session.dirty = true;
  };

  const handleExit = (session: RpcSession, code: number | null, signal: NodeJS.Signals | null): void => {
    // 进程已退出：停止请求不可能再收到 pi 的确认。
    session.stopWait?.();
    session.stopWait = undefined;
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
    if (!session.closing && abnormal) {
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
    } else if (!session.closing && session.closeAbandoned === true) {
      // 关闭尝试当时没有等到退出；进程现在自己正常退出了，确认过的停止仍要收束。
      // 完成时间不重写：这一轮在确认停止时就已结束，重写会把已读会话又标成未读。
      session.closeAbandoned = false;
      session.view.sawAgentSettled = true;
      session.pendingOps.push(...settleTurnAfterClose(session.view));
      emitOps(session, true);
      emitSessionsChanged();
    }
    if (session.pendingOps.length > 0) emitOps(session, true);
  };

  const startProcess = (
    session: RpcSession, sessionArgs: string[], stage?: (line: PiLine) => boolean,
  ): PiProcess => {
    mkdirSync(config.logDir, { recursive: true });
    startFlusher(session);
    const proc = spawnPi({
      launcher,
      cwd: launcher.cwd ?? session.projectPath,
      sessionArgs,
      logPath: join(config.logDir, `${session.id}.log`),
      agentDir: config.piAgentDir,
      onLine: (line) => {
        if (session.proc !== proc) return;
        const decoded = decodeLine(line);
        if (stage?.(decoded) !== true) handleLine(session, decoded);
      },
      onRequest: (id, type) => {
        if (type === "prompt") session.promptRequestId = id;
      },
      onExit: (code, signal) => {
        if (session.proc === proc) handleExit(session, code, signal);
        if (!session.closing && session.proc === proc) session.proc = undefined;
        void closePi(proc).catch(() => {});
      },
    });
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
    // 关闭尚未完成时不能另起进程，否则同一会话文件会有两个写入者。
    if (session.closingProcess !== undefined) await session.closingProcess.catch(() => {});
    // 重建进行中时进程已经起来但视图还没装上：并发 open 必须等它完成。
    if (session.opening !== undefined) {
      await session.opening;
      return snapshot(session);
    }
    if (!session.closing && session.proc !== undefined && !session.proc.exited) {
      touch(session);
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
        proc = startProcess(session, [
          "--mode", "rpc", "--session", sessionFile,
          ...helperArgs(),
          ...trustArgs(session.projectPath),
        ], (line) => {
          if (startup === undefined) return false;
          if (line.kind !== "response") startup.push(line);
          else if (line.command === "get_entries" && line.success) historyBoundary = startup.length;
          return true;
        });
        const state = await readState(proc.client);
        session.sessionFile = state.sessionFile ?? sessionFile;
        const history = await readHistory(proc.client, undefined, state.leafId);
        // 重建的数据先暂存：装视图之前还有 async 步骤（命令表、标题写回），
        // 这期间视图仍是旧的，读它的补丁与并发 open 拿到的也是一致的旧视图。
        const rebuilt = entriesToChat(history.entries);
        const commandTable = await readCommandTable(session);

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

        if (proc.exited || session.closing) throw new Error("pi 进程在重建期间关闭");
        // 从这里到 view-rebuilt 没有 await。按线上顺序合并启动事件，整个新视图只由快照发布。
        const staged = startup;
        startup = undefined;
        const messages = matchStartupMessages(staged.slice(0, historyBoundary), history.entries, rebuilt);
        const turns = new Map<PiLine, ChatEntry>();
        const turnById = new Map(rebuilt.filter((entry) => entry.type === "turn").map((turn) => [turn.id, turn]));
        let start: PiLine | undefined;
        let matchingTurn: ChatEntry | undefined;
        let ambiguous = false;
        for (const line of staged) {
          if (line.kind !== "event") continue;
          if (line.name === "agent_start" || line.name === "agent_settled") {
            if (start !== undefined && matchingTurn !== undefined && !ambiguous) turns.set(start, matchingTurn);
            start = line.name === "agent_start" ? line : undefined;
            matchingTurn = undefined;
            ambiguous = false;
          }
          const turn = turnById.get(messages.get(line)?.turnId ?? "");
          if (start !== undefined && turn !== undefined) {
            if (matchingTurn !== undefined && turn !== matchingTurn && !ambiguous) {
              ambiguous = true;
              console.warn(`[m-pi] 启动事件跨多个历史轮次，会话 ${id} 保留独立运行状态`);
            }
            matchingTurn = turn;
          }
        }
        if (start !== undefined && matchingTurn !== undefined && !ambiguous) turns.set(start, matchingTurn);

        session.pendingOps = [];
        session.view = createViewState();
        session.view.entries = rebuilt;
        session.view.cursor = history.cursor;
        session.view.error = row?.lastError ?? null;
        session.replayingStartup = true;
        try {
          const persistedIds = new Set(history.entries.map((entry) => entry.id));
          for (const line of staged) {
            if (line.kind === "event" && line.name === "entry_appended") {
              const id = record(line.data.entry)?.id;
              if (typeof id === "string" && persistedIds.has(id)) continue;
            }
            handleLine(session, line, { persistedMessage: messages.get(line), persistedTurn: turns.get(line) });
          }
        } finally {
          session.replayingStartup = false;
        }
        applyCommandTable(session, commandTable);
        commitRebuild(session);
        emit({ type: "view-rebuilt", sessionId: id });
        if (staged.length > 0) emitSessionsChanged();
      } catch (error) {
        session.view.error = errorMessage(error);
        if (proc !== undefined) {
          try {
            await closePi(proc);
          } catch {
            // 恢复失败优先报告原始错误。
          }
          if (session.proc === proc) session.proc = undefined;
        }
        emitOps(session, true);
        throw error;
      }
    })();
    session.opening = opening;
    try {
      await opening;
    } finally {
      session.opening = undefined;
    }
    touch(session);
    return snapshot(session);
  };

  const ensureRunning = async (id: string): Promise<RpcSession> => {
    const session = requireSession(id);
    if (session.opening === undefined && !session.closing && session.proc !== undefined && !session.proc.exited) {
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

  const closeProcess = (session: RpcSession, abortFirst: boolean): Promise<void> => {
    if (session.closingProcess !== undefined) return session.closingProcess;
    // 同步置位：并发的 open 必须等待这次关闭完成，不能看到「无进程」。
    session.closing = true;
    const proc = session.proc;
    const closing = (async () => {
      let failure: unknown;
      try {
        if (proc !== undefined) {
          // 同一运行的停止请求合并到这一次关闭里，pi 只会收到一次 abort。
          if (abortFirst && !proc.exited) await requestStop(session, proc);
          settleRunningState(session);
          await closePi(proc, undefined, { exitGraceMs });
        }
      } catch (error) {
        // closePi 自己出错也要照常收束视图，错误留到清理之后上报。
        failure = error;
      }
      // abort 的回复在关闭后才 await：客户端已关闭会被 sendAbort 视为预期结果。
      const abortFailure = session.stopAbort === undefined ? undefined : await session.stopAbort;
      session.stopAbort = undefined;
      failure ??= abortFailure;
      try {
        if (proc !== undefined && !proc.exited) {
          // 没有观察到退出：保留进程引用（不能另起写入者），轮次停在 stopping。
          // 进程之后若自行退出，由 handleExit 补收束。
          session.closeAbandoned = true;
          emitOps(session, true);
          throw failure ?? new Error(`pi 进程未能退出：${session.id}`);
        }
        session.closeAbandoned = false;
        session.proc = undefined;
        stopFlusher(session);
        // 关闭窗口里仍可能收到事件（例如扩展独立启动的运行）：收束运行态再发布轮次结果。
        settleRunningState(session);
        session.pendingOps.push(
          ...finalizePending(session.view, true),
          ...settleTurnAfterClose(session.view),
        );
        if (getSession(db, session.id) !== null) {
          updateSession(db, session.id, { running: false });
        }
        emitOps(session, true);
        if (failure !== undefined) throw failure;
      } finally {
        session.closing = false;
      }
    })();
    session.closingProcess = closing;
    const clear = (): void => {
      if (session.closingProcess === closing) session.closingProcess = undefined;
    };
    closing.then(clear, clear);
    return closing;
  };

  const stopSettleMs = options.stopSettleMs ?? EXIT_GRACE_MS;
  const exitGraceMs = options.exitGraceMs ?? EXIT_GRACE_MS;
  const maxOpenProcesses = options.maxOpenProcesses ?? 8;
  const idleCloseMs = options.idleCloseMs ?? 30 * 60 * 1000;
  const sweepIntervalMs = options.sweepIntervalMs ?? 60 * 1000;

  const sweepIdleSessions = async (): Promise<void> => {
    const candidates = [...sessions.values()].filter((session) =>
      session.proc !== undefined
      && !session.proc.exited
      && !session.closing
      && session.closingProcess === undefined,
    );
    const isRunning = (session: RpcSession): boolean =>
      session.view.sawAgentStart && !session.view.sawAgentSettled;
    const idle = candidates
      .filter((session) => !isRunning(session))
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    let excess = Math.max(0, candidates.length - maxOpenProcesses);
    const nowMs = now();
    for (const session of idle) {
      const expired = nowMs - session.lastUsedAt > idleCloseMs;
      if (excess <= 0 && !expired) break;
      if (excess > 0) excess -= 1;
      await closeProcess(session, false);
      if (sessions.get(session.id) === session) sessions.delete(session.id);
      emit({ type: "process-closed", sessionId: session.id });
    }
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
        lastUsedAt: now(),
        dirty: false, pendingOps: [], awaitingPromptResponse: false, hasReloadHelper: false,
      };
      sessions.set(id, session);
      const defaults = input.defaults ?? config.newSessionDefaults ?? null;
      const defaultArgs = defaults === null ? [] : [
        "--provider", defaults.provider,
        "--model", defaults.modelId,
        ...(defaults.thinkingLevel ? ["--thinking", defaults.thinkingLevel] : []),
      ];
      let fellBack = false;
      try {
        await version();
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
          if (defaults === null) throw error;
          // 保留 session 对象：默认模型被 pi 拒绝时，先关掉失败的进程，
          // 再不带默认参数重试一次；只有重试也失败才删除会话。
          if (session.proc !== undefined) {
            await closePi(session.proc);
            session.proc = undefined;
          }
          try {
            const proc = startProcess(session, baseArgs);
            session.sessionFile = (await readState(proc.client)).sessionFile;
            fellBack = true;
          } catch (retryError) {
            if (session.proc !== undefined) {
              await closePi(session.proc);
              session.proc = undefined;
            }
            throw retryError;
          }
        }
        // 新会话立即拿到命令表与 reload helper 能力标记。
        await refreshCommands(id);
      } catch (error) {
        if (session.proc !== undefined) await closePi(session.proc);
        sessions.delete(id);
        throw error;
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

    async prompt(sessionId, text, clientMessageId) {
      // 同一会话串行发送并落库，避免两个并发 prompt 同时插入元数据。
      return withPromptLock(sessionId, async () => {
        const session = await ensureRunning(sessionId);
        const proc = session.proc;
        if (proc === undefined || proc.exited || session.closing) {
          throw new Error(`会话无法发送消息：${sessionId}`);
        }
        session.awaitingPromptResponse = true;
        session.view.sawAssistantDelta = false;
        // 用户消息必须在发送给 pi 之前进入视图：否则 assistant 事件先到会把回复排到用户消息前面。
        const userEntry: ChatEntry = {
          id: clientMessageId !== undefined ? `user-${clientMessageId}` : `user-${randomUUID()}`,
          type: "user",
          text,
        };
        session.view.entries = mergeEntries(session.view.entries, [userEntry]);
        session.pendingOps.push({ op: "entry.upsert", entry: { ...userEntry } });
        beginTurnCandidate(session.view, userEntry);
        emitOps(session, true);
        try {
          await proc.client.send("prompt", { message: text });
        } catch (error) {
          session.awaitingPromptResponse = false;
          session.promptRequestId = undefined;
          // 这次 prompt 没有启动运行：乐观气泡不归属任何轮次。
          dropTurnCandidate(session.view);
          // 主动 abort/关闭会关掉 RPC 客户端；这次拒绝不是 pi 返回的错误。
          if (session.closing && error instanceof RpcClientClosedError) return;
          session.view.error = errorMessage(error);
          emitOps(session, true);
          throw error;
        }
        session.awaitingPromptResponse = false;
        session.promptRequestId = undefined;

        const title = truncateTitle(session.title === DEFAULT_SESSION_TITLE ? text : session.title);

        const at = timestamp();
        if (getSession(db, sessionId) === null) {
          // create 时 get_state 可能还没有 sessionFile；接受首条消息后再取一次。
          let sessionFile = session.sessionFile;
          if (sessionFile === null) {
            sessionFile = (await readState(proc.client)).sessionFile;
            session.sessionFile = sessionFile;
          }
          if (sessionFile === null) throw new Error(`会话缺少 pi 会话文件：${sessionId}`);
          insertSession(db, {
            id: sessionId, sessionFile, projectPath: session.projectPath,
            title, createdAt: session.createdAt, lastActivityAt: at,
            running: session.view.sawAgentStart && !session.view.sawAgentSettled,
            // 首条 prompt 可能在落库前就失败；把 view 上的错误一并写入。
            lastError: session.view.error,
          });
          emitSessionsChanged();
          try {
            await proc.client.send("set_session_name", { name: title });
            updateSession(db, sessionId, { titleSyncPending: false });
          } catch {
            updateSession(db, sessionId, { titleSyncPending: true });
          }
        } else {
          updateSession(db, sessionId, { lastActivityAt: at });
        }
        // 标题/落库变化需要同步到视图；下一轮对话的 state 以此为准。
        emitOps(session, true);
      });
    },

    async abort(sessionId) {
      const session = sessions.get(sessionId);
      if (session === undefined || session.proc === undefined) return;
      await closeProcess(session, true);
    },

    async rename(sessionId, title) {
      const row = getSession(db, sessionId);
      if (row === null) throw new Error(`会话不存在：${sessionId}`);
      let synced = false;
      const session = sessions.get(sessionId);
      if (session !== undefined && session.proc !== undefined && !session.proc.exited) {
        try {
          await session.proc.client.send("set_session_name", { name: title });
          synced = true;
        } catch {
          synced = false;
        }
      } else if (row.sessionFile !== null) {
        // spec 4.8：未运行时短暂启动不带 prompt 的 RPC 进程，只写回标题。
        const temporary = fromRow(row);
        let proc: PiProcess | undefined;
        try {
          await version();
          proc = startProcess(temporary, [
            "--mode", "rpc", "--session", row.sessionFile,
            ...helperArgs(),
            ...trustArgs(row.projectPath),
          ]);
          await proc.client.send("set_session_name", { name: title });
          synced = true;
        } catch {
          synced = false;
        } finally {
          if (proc !== undefined) {
            try {
              await closePi(proc);
            } catch {
              synced = false;
            }
          }
        }
      }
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
      return refreshCommands(sessionId);
    },

    async getSessionStats(sessionId) {
      const session = await ensureRunning(sessionId);
      const proc = session.proc;
      if (proc === undefined || proc.exited) throw new Error(`会话未运行：${sessionId}`);
      return requestSessionStats(proc.client);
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
      const session = await ensureRunning(sessionId);
      const proc = session.proc;
      if (proc === undefined || proc.exited) throw new Error(`会话未运行：${sessionId}`);
      await requestSetModel(proc.client, provider, modelId);
      emitOps(session, true);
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

    async closeSession(sessionId, options) {
      const session = sessions.get(sessionId);
      if (session !== undefined) {
        await closeProcess(session, false);
        // 元数据已从列表移除后不再保留订阅视图：后续 subscribe 应拿到不存在。
        if (options?.remove === true) {
          sessions.delete(sessionId);
          emitSessionsChanged();
        }
      }
    },

    async closeProjectSessions(projectPath) {
      const targets = [...sessions.values()].filter((session) => session.projectPath === projectPath);
      await Promise.all(targets.map((session) => closeProcess(session, false)));
      for (const session of targets) {
        if (sessions.get(session.id) === session) sessions.delete(session.id);
      }
      if (targets.length > 0) emitSessionsChanged();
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
      await Promise.all([...sessions.values()].map((session) => closeProcess(session, false)));
      for (const id of interrupted) {
        if (getSession(db, id) !== null) updateSession(db, id, { running: true });
      }
      sessions.clear();
    },
  };
}
