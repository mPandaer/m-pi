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
import { deleteProject, getProject } from "../repositories/projects.js";
import { deleteSession, getSession, insertSession, listSessions, markSessionRead, updateSession } from "../repositories/sessions.js";
import { classifyRpcLine, type PiLine } from "../rpc/client.js";
import {
  assertPiVersion,
  closePi,
  helperExtensionPath,
  PiExitTimeoutError,
  spawnPi,
  type PiLauncher,
  type PiProcess,
} from "../rpc/process.js";
import { entriesToChat, readHistory, readState } from "./history.js";
import {
  compact as compactSession,
  fetchCommandTable,
  fetchModels,
  fetchThinkingLevels,
  getSessionStats as requestSessionStats,
  setModel as requestSetModel,
  setThinkingLevel as requestSetThinkingLevel,
} from "./commands.js";
import { createViewState, finalizePending, reducePiLine, settlePendingEntry, type SessionViewState } from "./events.js";
import { mergeCommands } from "../ws/app-commands.js";

export type { ModelOption, ModelState } from "../../shared/session.js";

/** 默认模型启动失败、回退到 pi 默认时写进会话状态与摘要的提示。 */
const DEFAULT_MODEL_FALLBACK = "默认模型不可用，已回退 pi 默认";

export type ManagerEvent =
  | { type: "ops"; sessionId: string; revision: number; ops: PatchOp[]; state: SessionState }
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
  closingProcess?: Promise<void>;
  closing: boolean;
  evictOnExit?: boolean;
  flushTimer?: ReturnType<typeof setInterval>;
  dirty: boolean;
  awaitingPromptResponse: boolean;
  promptRequestId?: number;
  promptResponse?: PiLine;
  hasReloadHelper: boolean;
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
      error: view.error,
      needsAction: view.pendingExtensions.length > 0,
    };
    return session.state;
  };

  const emitOps = (session: RpcSession, force = false): void => {
    if (!force && session.pendingOps.length === 0) return;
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
      entries: view.entries,
      pendingExtensions: view.pendingExtensions,
      commands: session.commands,
    });
  };

  const handleLine = (session: RpcSession, line: string): void => {
    const reportParseError = (raw: string): void => {
      const detail = raw.slice(0, 200);
      session.view.error = `pi 会话协议解析失败：${detail}`;
      emitOps(session, true);
    };
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      reportParseError(line);
      return;
    }
    const decoded = classifyRpcLine(value);
    if (decoded.kind === "response") {
      // 只接受 prompt 自己的请求 id，其他命令的响应不能占用系统行。
      if (
        session.awaitingPromptResponse
        && session.promptRequestId !== undefined
        && decoded.id === session.promptRequestId
      ) {
        session.promptResponse = decoded;
        session.promptRequestId = undefined;
      }
      return;
    }
    if (decoded.kind === "parse-error") {
      reportParseError(decoded.raw);
      return;
    }

    const { view } = session;
    const errorBefore = view.error;
    const ops = reducePiLine(view, decoded);
    if (ops.length > 0) session.pendingOps.push(...ops);
    // provider 错误在 message_end 上出现；立即持久化，避免随后被状态收束覆盖。
    if (view.error !== errorBefore && view.error !== null && getSession(db, session.id) !== null) {
      updateSession(db, session.id, { lastError: view.error });
    }
    let immediate = false;
    let sessionsChanged = false;

    if (decoded.kind === "event") {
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
        touch(session);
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
      if (sessionsChanged) emitSessionsChanged();
      return;
    }
    if (ops.length > 0) session.dirty = true;
  };

  const handleExit = (session: RpcSession, code: number | null, signal: NodeJS.Signals | null): void => {
    // 进程退出时保留正在生成的半截正文。
    session.pendingOps.push(...finalizePending(session.view, true));
    stopFlusher(session);
    if (getSession(db, session.id) !== null) {
      updateSession(db, session.id, { running: false });
    }
    // 异常退出看两类信号：非零/信号退出，或 agent_start 后缺少 agent_settled 的提前结束。
    // 后者即使退出码为 0 也要写成「已完成（未读）+ 错误」（spec 4.3 / 5.4）。
    if (!session.closing && (
      (code !== 0 || signal !== null) || (session.view.sawAgentStart && !session.view.sawAgentSettled)
    )) {
      session.view.sawAgentSettled = true;
      session.view.error = "pi 进程异常退出";
      if (getSession(db, session.id) !== null) {
        updateSession(db, session.id, {
          lastCompletedAt: timestamp(), running: false, lastError: "pi 进程异常退出",
        });
      }
      emitOps(session, true);
      // 后台会话异常退出同样要驱动列表状态刷新。
      emitSessionsChanged();
    }
    if (session.pendingOps.length > 0) emitOps(session, true);
  };

  const closeReasons = new WeakMap<PiProcess, CloseReason>();

  const requestClose = (
    sessionId: string,
    proc: PiProcess,
    request: CloseRequest,
    abortCommand?: () => Promise<void>,
  ): Promise<void> => {
    const pid = proc.child.pid;
    if (pid !== undefined && !proc.exited && !closeReasons.has(proc)) {
      closeReasons.set(proc, request.reason);
      console.info(JSON.stringify({ event: "pi.close_requested", sessionId, pid, ...request }));
    }
    return closePi(proc, abortCommand);
  };

  const startProcess = (session: RpcSession, sessionArgs: string[], { titleOnly = false } = {}): PiProcess => {
    mkdirSync(config.logDir, { recursive: true });
    if (!titleOnly) startFlusher(session);
    const proc = spawnPi({
      launcher,
      cwd: launcher.cwd ?? session.projectPath,
      sessionArgs,
      logPath: join(config.logDir, `${session.id}.log`),
      agentDir: config.piAgentDir,
      livenessClock: titleOnly || config.protectBackgroundWork ? undefined : now,
      onLine: (line) => {
        if (!titleOnly && session.proc === proc) handleLine(session, line);
      },
      onRequest: (id, type) => {
        if (!titleOnly) touch(session);
        if (type === "prompt") session.promptRequestId = id;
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
          void closePi(proc).catch(() => {});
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
    if (session.opening !== undefined) {
      await session.opening;
      return open(id);
    }
    if (session.proc !== undefined && !session.proc.exited) {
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
      try {
        await version();
        assertOpeningAvailable(session);
        proc = startProcess(session, [
          "--mode", "rpc", "--session", sessionFile,
          ...helperArgs(),
          ...trustArgs(session.projectPath),
        ]);
        const state = await readState(proc.client);
        session.sessionFile = state.sessionFile ?? sessionFile;
        const history = await readHistory(proc.client, undefined, state.leafId);
        session.view.entries = entriesToChat(history.entries);
        session.view.cursor = history.cursor;
        settlePendingEntry(session.view);
        session.view.pendingExtensions = [];
        session.view.sawAgentStart = false;
        session.view.sawAgentSettled = false;
        session.view.sawAssistantDelta = false;
        session.view.error = row?.lastError ?? null;
        await refreshCommands(id);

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
        emitOps(session, true);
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

  const refreshCommands = async (id: string): Promise<CommandInfo[]> => {
    const session = requireSession(id);
    const proc = session.proc;
    if (proc === undefined || proc.exited) return session.view.commands;
    try {
      const table = await fetchCommandTable(proc.client);
      const merged = mergeCommands(table.commands, {
        status: session.state.status,
        canReload: table.hasReloadHelper,
      });
      session.view.commands = table.commands;
      session.hasReloadHelper = table.hasReloadHelper;
      session.commands = merged;
      session.lastCommandsKey = JSON.stringify(merged);
      session.pendingOps.push({ op: "commands.replace", commands: merged });
      emitOps(session, true);
      return table.commands;
    } catch {
      const merged = mergeCommands([], { status: session.state.status, canReload: false });
      session.view.commands = [];
      session.hasReloadHelper = false;
      session.commands = merged;
      session.lastCommandsKey = JSON.stringify(merged);
      session.pendingOps.push({ op: "commands.replace", commands: merged });
      emitOps(session, true);
      return [];
    }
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

  const finishClose = (session: RpcSession, proc: PiProcess | undefined): void => {
    if (session.proc !== proc || (proc !== undefined && !proc.exited)) return;
    session.proc = undefined;
    session.closing = false;
    stopFlusher(session);
    if (proc !== undefined && closeReasons.get(proc) === "rename_finished") return;
    session.pendingOps.push(...finalizePending(session.view, true));
    if (getSession(db, session.id) !== null) updateSession(db, session.id, { running: false });
    if (session.evictOnExit && sessions.get(session.id) === session) {
      sessions.delete(session.id);
      emit({ type: "process-closed", sessionId: session.id });
    } else {
      emitOps(session, true);
    }
    session.evictOnExit = false;
  };

  const closeProcess = (session: RpcSession, request: CloseRequest): Promise<void> => {
    if (session.closingProcess !== undefined) return session.closingProcess;
    // 同步置位：并发的 open 必须等待这次关闭完成，不能看到「无进程」。
    session.closing = true;
    session.evictOnExit ||= request.reason === "idle_timeout" || request.reason === "process_limit";
    const proc = session.proc;
    const closing = Promise.resolve().then(async () => {
      // 主动关闭时不会等到 agent_settled，先收束运行态。
      if (session.view.sawAgentStart && !session.view.sawAgentSettled) {
        session.view.sawAgentSettled = true;
        session.pendingOps.push(...finalizePending(session.view, true));
        if (getSession(db, session.id) !== null) {
          updateSession(db, session.id, { running: false, lastCompletedAt: timestamp() });
        }
        emitOps(session, true);
      }
      if (proc !== undefined) {
        await requestClose(session.id, proc, request, request.reason === "user_stop"
          ? async () => { await proc.client.send("abort"); }
          : undefined);
      }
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

    async prompt(sessionId, text, clientMessageId) {
      // 同一会话串行发送并落库，避免两个并发 prompt 同时插入元数据。
      return withPromptLock(sessionId, async () => {
        const session = await ensureRunning(sessionId);
        const proc = session.proc;
        if (proc === undefined || proc.exited || session.closing) {
          throw new Error(`会话无法发送消息：${sessionId}`);
        }
        session.awaitingPromptResponse = true;
        session.promptResponse = undefined;
        session.view.sawAssistantDelta = false;
        // 用户消息必须在发送给 pi 之前进入视图：否则 assistant 事件先到会把回复排到用户消息前面。
        const userEntry: ChatEntry = {
          id: clientMessageId !== undefined ? `user-${clientMessageId}` : `user-${randomUUID()}`,
          type: "user",
          text,
        };
        session.view.entries = mergeEntries(session.view.entries, [userEntry]);
        session.pendingOps.push({ op: "entry.upsert", entry: { ...userEntry } });
        emitOps(session, true);
        try {
          await proc.client.send("prompt", { message: text });
        } catch (error) {
          session.awaitingPromptResponse = false;
          session.promptRequestId = undefined;
          session.promptResponse = undefined;
          // 主动 abort/关闭会关掉 RPC 客户端；这次拒绝不是 pi 返回的错误。
          if (session.closing && errorMessage(error) === "RPC 客户端已关闭") return;
          session.view.error = errorMessage(error);
          emitOps(session, true);
          throw error;
        }
        session.awaitingPromptResponse = false;
        const response = session.promptResponse;
        session.promptRequestId = undefined;
        session.promptResponse = undefined;
        // 会话删除或替换后，迟到的 prompt 回复不能重新写入元数据。
        if (sessions.get(sessionId) !== session || removingSessions.has(sessionId)
          || removingProjects.has(session.projectPath)) return;
        if (response !== undefined) {
          const responseOps = reducePiLine(session.view, response);
          if (responseOps.length > 0) session.pendingOps.push(...responseOps);
        }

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
