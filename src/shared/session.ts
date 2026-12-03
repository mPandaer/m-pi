export type SessionStatus = "running" | "completed-unread" | "completed-read";

/** 新会话默认模型；`null` 表示跟随 pi 默认。 */
export interface NewSessionDefaults {
  provider: string;
  modelId: string;
  thinkingLevel?: string;
}

export type ChatEntryType = "user" | "assistant" | "tool" | "system" | "compaction" | "turn";

/** 一轮运行的状态：停止请求、正常结束、用户中止、异常退出或提供方错误。 */
export type TurnState =
  | "running" | "stopping" | "completed" | "stopped" | "interrupted" | "error";

/** 助手消息如何结束：进入工具调用、最终答复、中止或提供方错误。 */
export type AssistantEnd = "tool" | "final" | "aborted" | "error";

/** 工具调用生命周期；`unknown` 表示无法确认结果。 */
export type ToolPhase = "declared" | "running" | "finished" | "unknown";

/** 输入区支持的图片类型白名单，服务端与浏览器压缩共用。 */
export type ImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

/** 随 `prompt` 上行的图片：base64 编码，不含 `data:` 前缀。 */
export interface ImageInput {
  mimeType: ImageMimeType;
  data: string;
}

/** 会话视图里的图片元数据：只带类型与解码后字节数，字节按需从 HTTP 路由取。 */
export interface ChatEntryImage {
  mimeType: ImageMimeType;
  bytes: number;
}

export interface ChatEntry {
  id: string;
  type: ChatEntryType;
  text: string;
  thinking?: string;
  toolCallId?: string;
  toolName?: string;
  details?: unknown;
  temporary?: boolean;
  contentIndex?: number;
  /** 正在生成的 assistant 消息。 */
  pending?: boolean;
  /** 中止或进程退出时保留的半截消息。 */
  interrupted?: boolean;
  /** 展示文本被截断（完整内容仍在服务端/pi 会话文件）。 */
  truncated?: boolean;
  /** 助手消息的终止方式；旧记录无法确认时省略。 */
  assistantEnd?: AssistantEnd;
  /** 工具调用当前所处阶段。 */
  toolPhase?: ToolPhase;
  /** 所属轮次；`turn` 条目的 `id` 就是本轮的 `turnId`。 */
  turnId?: string;
  /** 仅 `turn` 条目：本轮运行状态。 */
  turnState?: TurnState;
  /** 已排队、尚未发送；由服务端队列投影，不是 pi 会话文件内容。 */
  queued?: boolean;
  /** 乐观用户条目，仍在等待 pi 接受普通 prompt。 */
  promptPending?: true;
  /** 本条消息附带的图片元数据。 */
  images?: ChatEntryImage[];
  /** pi 会话文件里承载图片的条目 id；按需取图片字节时使用。 */
  imageRef?: string;
}

export interface ExtensionRequest {
  requestId: string;
  kind: "confirm" | "select" | "input" | "editor";
  title?: string;
  message?: string;
  options?: string[];
  /** input 的占位提示。 */
  placeholder?: string;
  /** editor 的预填内容。 */
  prefill?: string;
}

export type AppCommandAction =
  | "new" | "resume" | "name" | "model" | "thinking" | "compact"
  | "session" | "export" | "copy" | "reload" | "help";

export interface CommandInfo {
  name: string;
  description?: string;
  source: "app" | "extension" | "prompt" | "skill";
  aliases?: string[];
  action?: AppCommandAction;
  sourceTag?: string;
  argumentHint?: string;
  disabledReason?: string;
}

export interface ModelOption {
  provider: string;
  modelId: string;
  label?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: Array<"text" | "image">;
  reasoning?: boolean;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  thinkingLevelMap?: Record<string, string | null>;
}

/** 模型所属供应商的展示信息；`managed` 表示该供应商由 m-pi 接管管理。 */
export interface ModelProviderInfo {
  id: string;
  name?: string;
  managed: boolean;
}

export interface ModelState {
  models: ModelOption[];
  current: ModelOption | null;
  thinkingLevels: string[];
  currentThinkingLevel: string | null;
  /** 仅 model-state 接口补充；WebSocket 回执可能省略，客户端需保留旧值。 */
  providers?: ModelProviderInfo[];
}

/** 当前上下文占用；由 pi 的 `get_session_stats` 提供，服务端按会话缓存。 */
export interface ContextUsage {
  /** 已用 token；`null` 表示刚压缩完、下一轮才有新值。 */
  tokens: number | null;
  contextWindow: number;
  /** 百分比；缺失时服务端按 tokens/contextWindow 补齐。可能超过 100。 */
  percent: number | null;
}

/** 会话内正在运行的子代理；由 helper 扩展沿 FD 3 名单帧上报。 */
export interface SubagentInfo {
  id: string;
  agent: string;
  label?: string;
}

export interface SessionState {
  status: SessionStatus;
  title: string;
  lastActivityAt: string;
  lastCompletedAt: string | null;
  lastReadAt: string | null;
  error: string | null;
  needsAction: boolean;
  /** 可选：旧服务端不返回时不渲染上下文环。 */
  contextUsage?: ContextUsage | null;
  /** 可选：旧服务端不返回时不渲染子代理提示；空数组表示没有子代理。 */
  subagents?: SubagentInfo[];
}

export interface SessionSnapshot {
  sessionId: string;
  revision: number;
  state: SessionState;
  entries: ChatEntry[];
  pendingExtensions: ExtensionRequest[];
  commands: CommandInfo[];
}

export type PatchOp =
  | { op: "entry.begin"; entry: ChatEntry }
  | { op: "entry.append"; id: string; field: "text" | "thinking"; offset: number; text: string }
  | { op: "entry.replace"; entry: ChatEntry }
  | { op: "entry.finalize"; entry: ChatEntry }
  | { op: "entry.upsert"; entry: ChatEntry }
  | { op: "entry.remove"; id: string }
  | { op: "state.patch"; state: Partial<SessionState> }
  | { op: "commands.replace"; commands: CommandInfo[] }
  | { op: "extensions.replace"; pendingExtensions: ExtensionRequest[] };

export interface PiEntry {
  id: string;
  parentId: string | null;
  type: string;
  role?: string;
  message?: unknown;
  details?: unknown;
}

export function selectBranch(entries: PiEntry[], leafId: string | null): PiEntry[] {
  if (leafId === null) return [];

  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const branch: PiEntry[] = [];
  const visited = new Set<string>();
  let currentId: string | null = leafId;

  while (currentId !== null && !visited.has(currentId)) {
    const entry = byId.get(currentId);
    if (entry === undefined) break;
    visited.add(currentId);
    branch.push(entry);
    currentId = entry.parentId;
  }

  return branch.reverse();
}

export function mergeEntries(current: ChatEntry[], incoming: ChatEntry[]): ChatEntry[] {
  const merged = new Map<string, ChatEntry>();
  for (const entry of [...current, ...incoming]) {
    if (!merged.has(entry.id)) merged.set(entry.id, entry);
  }
  return [...merged.values()];
}

export function statusFromEvents(
  sawAgentStart: boolean,
  sawAgentSettled: boolean,
  isUnread: boolean,
): SessionStatus {
  if (sawAgentStart && !sawAgentSettled) return "running";
  return isUnread ? "completed-unread" : "completed-read";
}
