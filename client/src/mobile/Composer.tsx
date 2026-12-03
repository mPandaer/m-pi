import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, JSX } from "react";
import type { CommandInfo, ContextUsage, ImageInput, ModelState, SessionStatus, SubagentInfo } from "@shared/session.js";
import type { PromptSendMode } from "@shared/ws.js";
import { MAX_IMAGES_PER_MESSAGE } from "@shared/images.js";
import { commandQuery, recordRecentCommand, routeInput } from "../core/commands.js";
import { readDraft, writeDraft } from "../core/draft.js";
import { attachmentToInput, compressImage, type Attachment } from "../core/image-attach.js";
import { useSessionStore, type PromptSubmission, type StopStatus } from "../core/store/session.js";
import { ContextRing } from "../core/ui/ContextRing.js";
import { MobileCommandPalette } from "./CommandPalette.js";
import { SubagentHint } from "./SubagentHint.js";
import { useTopLayer, type TopLayerControl } from "./useTopLayer.js";

/** 输入框自增高上限；超出后内部滚动。 */
const MAX_TEXTAREA_HEIGHT = 160;
/** 附件预览行限高：一行缩略图（64px）+ 上方间距，超出横向滚动。 */
const ATTACHMENT_ROW_HEIGHT = 68;
const IMAGE_LIMIT_NOTICE = "一条消息最多 4 张图片";
const IMAGE_MODEL_NOTICE = "当前模型不支持图片";
const SYNC_NOTICE = "会话尚未同步，发送、排队与停止暂不可用";
/** 会话视图尚未到达时的命令来源；保持常量引用，避免每次渲染都换新数组。 */
const NO_COMMANDS: CommandInfo[] = [];
/** 命令面板底边与输入区上沿的间距。 */
const PALETTE_GAP = 6;
/** 命令面板顶边至少离可视区顶部这么远，避免贴边。 */
const PALETTE_MARGIN = 8;
/** 命令面板最多占可视高度的比例。 */
const PALETTE_MAX_RATIO = 0.45;

interface SendState {
  canSend: boolean;
  onSend: ComposerProps["onSend"];
}

export interface ComposerProps {
  sessionId: string;
  status: SessionStatus;
  /** 返回提交条目 id 以等待权威确认；false 表示没有写入连接。 */
  onSend(text: string, images?: ImageInput[], send?: PromptSendMode, blobs?: readonly Blob[]): PromptSubmission | void;
  onStop(): void;
  /** 当前会话的停止状态；`null` 表示没有待确认的停止请求。 */
  stopStatus?: StopStatus | null;
  /** 连接是否可用；不可用时禁用发送与停止。 */
  connected?: boolean;
  connectionNoticeId?: string | undefined;
  topLayer?: TopLayerControl;
  /** 当前会话视图是否已同步；未同步时 store 会拒绝发送、排队与停止。 */
  synced?: boolean;
  /** 执行应用命令；缺省时只提示未接入，不把命令当普通消息发送。 */
  onRunCommand?(name: string, args: string): void;
  /** 打开模型/思考级别 sheet；缺省时模型 chip 不可点，`/model`、`/thinking` 只提示未接入。 */
  onOpenModel?(): void;
  /** 壳层命令结果提示（/new、/copy、/help 等）；用户继续输入时清掉。 */
  commandNotice?: string | null;
  onDismissCommandNotice?(): void;
  /** 当前上下文占用；缺省时不渲染上下文环。 */
  contextUsage?: ContextUsage | null;
  /** 会话内正在运行的子代理；空名单时输入区上方不占位。 */
  subagents?: readonly SubagentInfo[];
  /** 测试注入：读取模型状态；缺省使用共享 store 的 `loadModelState`。 */
  loadModelState?(sessionId: string): Promise<ModelState>;
}

function supportsImages(modelState: ModelState | undefined): boolean {
  return modelState?.current?.input?.includes("image") === true;
}

/** 去掉行首空白后的第一个 token。 */
function firstToken(value: string): string {
  const trimmed = value.replace(/^\s+/, "");
  let end = 0;
  while (end < trimmed.length && !/\s/.test(trimmed[end])) end += 1;
  return trimmed.slice(0, end);
}

interface ComposerMetrics {
  /** 输入区上沿到可视区顶部的可用距离。 */
  availableAbove: number;
  /** 面板贴输入区上方时的 `position: fixed` bottom 值。 */
  paletteBottom: number;
  /** 可视区高度；面板按它取 45% 上限。 */
  viewportHeight: number;
}

/** 读根部写入可视区尺寸的 CSS 变量（软键盘弹起时它比 `window.innerHeight` 准）。 */
function appVar(element: HTMLElement, name: string, fallback: number): number {
  const parsed = Number.parseFloat(getComputedStyle(element).getPropertyValue(name));
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** 量一次输入区的可用上方空间；面板不在内容区里，所以按视口定位。 */
function readComposerMetrics(element: HTMLElement): ComposerMetrics {
  const rect = element.getBoundingClientRect();
  const viewportTop = appVar(element, "--mpi-app-top", 0);
  const viewportHeight = appVar(element, "--mpi-app-height", window.innerHeight);
  const frame = element.closest(".mpi-mobile-safe-area");
  const safeTop = frame === null ? 0 : Number.parseFloat(getComputedStyle(frame).paddingTop) || 0;
  return {
    availableAbove: Math.max(0, rect.top - viewportTop - safeTop),
    paletteBottom: window.innerHeight - rect.top + PALETTE_GAP,
    viewportHeight,
  };
}

/** 面板最大高度：45% 可视高度与输入区上方剩余空间取小，至少给顶边留 8px。 */
function paletteMaxHeight({ availableAbove, viewportHeight }: ComposerMetrics): number {
  return Math.max(0, Math.min(viewportHeight * PALETTE_MAX_RATIO, availableAbove - PALETTE_MARGIN));
}

function PaperclipIcon(): JSX.Element {
  return (
    <svg data-icon="paperclip" aria-hidden="true" focusable="false" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 7.5l-7 7a4 4 0 0 1-5.657-5.657l7-7a3 3 0 0 1 4.243 4.243l-7 7a2 2 0 0 1-2.829-2.829l6-6" />
    </svg>
  );
}

/**
 * 手机端输入区：Enter 换行，点发送才发出；运行中同时给出「排队 ↑」与「停止 ■」。
 * 模型 chip、上下文环与 📎 在输入框下方的工具行，发送键独立在输入框外。
 */
export function Composer({
  sessionId,
  status,
  onSend,
  onStop,
  stopStatus = null,
  connected = true,
  connectionNoticeId,
  topLayer,
  synced = true,
  onRunCommand,
  onOpenModel,
  commandNotice = null,
  onDismissCommandNotice,
  contextUsage,
  subagents,
  loadModelState,
}: ComposerProps) {
  const [text, setText] = useState(() => readDraft(sessionId));
  const localLayer = useTopLayer(false);
  const { layer, open: openLayer, closePalette } = topLayer ?? localLayer;
  const paletteOpen = layer.kind === "palette" && layer.sessionId === sessionId;
  // 查询与浮层开合分开：面板可能被其它浮层取代。
  const [commandSearch, setCommandSearch] = useState<string | null>(null);
  const draftRef = useRef({ text });
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const attachmentsRef = useRef<Attachment[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  // 提示区实测高度：文案会换行、「清除未确认的发送」按钮会多占一行。
  const [noticeHeight, setNoticeHeight] = useState(0);
  const noticeRef = useRef<HTMLDivElement | null>(null);
  // 子代理提示行实测高度：展开展成多行时也要从输入框上限里扣掉。
  const [hintHeight, setHintHeight] = useState(0);
  const hintRef = useRef<HTMLDivElement | null>(null);
  // 命令面板按输入区上沿到可视区顶部的可用距离定位与限高。
  const [metrics, setMetrics] = useState<ComposerMetrics>({
    availableAbove: 0,
    paletteBottom: 0,
    viewportHeight: 0,
  });
  const composerRef = useRef<HTMLDivElement | null>(null);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const submittedRef = useRef<{ entryId: string; attachments: readonly Attachment[] } | null>(null);
  const pendingCaretRef = useRef<number | null>(null);
  // 会话身份令牌：异步压缩和编码完成时用它判断还是不是同一个输入框。
  const sessionRef = useRef<object>({});
  const composingRef = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const commands = useSessionStore((store) => store.views.get(sessionId)?.commands) ?? NO_COMMANDS;
  const modelState = useSessionStore((store) => store.modelStates.get(sessionId));
  const loadModelStateFromStore = useSessionStore((store) => store.loadModelState);
  const submission = useSessionStore((store) => store.submissions.get(sessionId));
  const queueFeedback = useSessionStore((store) => store.queueFeedback.get(sessionId));

  const running = status === "running";
  const stopping = stopStatus !== null;
  const stopLabel = stopStatus === "unknown"
    ? "停止状态未知"
    : stopStatus === "requested" ? "正在停止" : "停止";
  const modelText = modelState?.current == null
    ? ""
    : (modelState.current.label ?? modelState.current.modelId);
  const modelSupportsImages = supportsImages(modelState);
  const outcome = submission?.outcome;
  const unknownNotice = typeof outcome === "object" && outcome.status === "unknown" ? outcome.notice : null;
  const awaitingSubmission = outcome === "pending" || unknownNotice !== null;
  const canSend = connected && synced && !stopping && !awaitingSubmission;
  const canStop = connected && synced && !stopping;
  const canActivateSend = canSend && !sending && (text.trim() !== "" || attachments.length > 0);
  // 没听说过图片能力（尚未加载或旧服务端）时按不支持处理，避免把图片送给纯文本模型。
  const modelHint = modelState?.current != null && !modelSupportsImages ? IMAGE_MODEL_NOTICE : null;
  // 视图未同步时 store 会拒绝操作，先禁用并说明原因。
  const syncHint = connected && !synced ? SYNC_NOTICE : null;
  const disconnectedHint = !connected && connectionNoticeId === undefined ? "未连接，发送、排队与停止暂不可用" : null;
  const visibleNotice = notice ?? commandNotice ?? disconnectedHint ?? syncHint ?? modelHint;
  const unavailableDescription = !connected ? connectionNoticeId ?? "mobile-composer-notice"
    : !synced && visibleNotice === syncHint ? "mobile-composer-notice" : undefined;

  useLayoutEffect(() => {
    if (paletteOpen && stopping) closePalette();
  }, [paletteOpen, stopping, closePalette]);

  const sendState = useRef<SendState>({ canSend, onSend });
  useLayoutEffect(() => {
    sendState.current = { canSend, onSend };
  }, [canSend, onSend]);

  // 切换会话时同步换成该会话的草稿，并丢弃上一个会话的附件与待确认引用。
  useLayoutEffect(() => {
    sessionRef.current = {};
    submittedRef.current = null;
    pendingCaretRef.current = null;
    sendingRef.current = false;
    setSending(false);
    setNotice(null);
    setCommandSearch(null);
    const draft = readDraft(sessionId);
    draftRef.current = { text: draft };
    setText(draft);
    attachmentsRef.current = [];
    setAttachments([]);
    return () => {
      for (const attachment of attachmentsRef.current) URL.revokeObjectURL(attachment.previewUrl);
      attachmentsRef.current = [];
    };
  }, [sessionId]);

  // 模型状态由共享 store 持有；进入会话时若尚未加载，补拉一次。
  useEffect(() => {
    if (modelState !== undefined) return;
    let cancelled = false;
    const load = loadModelState ?? loadModelStateFromStore;
    void Promise.resolve()
      .then(() => load(sessionId))
      .then((state) => {
        // store 的 loadModelState 会自行写入；测试注入的函数只返回结果，这里补写一次。
        if (cancelled || loadModelState === undefined) return;
        const modelStates = new Map(useSessionStore.getState().modelStates);
        modelStates.set(sessionId, state);
        useSessionStore.setState({ modelStates });
      })
      .catch(() => {
        // 模型状态读取失败只影响工具行展示，不打断输入。
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, modelState, loadModelState, loadModelStateFromStore]);

  // 发送被接受后再清空；等待期间用户新输入的文字保持不动。
  useLayoutEffect(() => {
    if (submission === undefined) return;
    const submitted = submittedRef.current;
    const { outcome: current } = submission;
    if (current === "accepted") {
      if (submitted?.entryId === submission.entryId) removeAttachments(submitted.attachments);
      const draft = readDraft(sessionId);
      if (draft !== draftRef.current.text) {
        draftRef.current = { text: draft };
        setText(draft);
      }
    } else if (typeof current === "object" && current.status === "rejected") {
      setNotice(current.notice);
    }
    // 超时（unknown）保留提交：迟到的接受回执仍要清掉已提交的附件，直到用户放弃确认。
    if (current === "accepted" || (typeof current === "object" && current.status === "rejected")) {
      submittedRef.current = null;
      useSessionStore.getState().takeSubmission(sessionId, submission.entryId);
    }
  }, [sessionId, submission]);

  // 撤回排队消息：文字由 store 合并进草稿，这里读回并把焦点放到末尾。
  useLayoutEffect(() => {
    if (queueFeedback === undefined) return;
    for (const feedback of useSessionStore.getState().takeQueueFeedback(sessionId)) {
      if ("notice" in feedback) {
        setNotice(feedback.notice);
        continue;
      }
      const draft = readDraft(sessionId);
      draftRef.current = { text: draft };
      setText(draft);
      restoreImages(feedback.blobs, feedback.imageCount);
      if (feedback.focus && useSessionStore.getState().visibleId === sessionId) {
        pendingCaretRef.current = draft.length;
      }
    }
  }, [queueFeedback, sessionId]);

  // auto-grow：先归零量内容高度，再按上限撑开；更矮的可视高度由 CSS 兜底限制。
  useLayoutEffect(() => {
    const element = inputRef.current;
    if (element === null) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, MAX_TEXTAREA_HEIGHT)}px`;
  }, [text, sessionId]);

  // 提示区与子代理行不吃输入框的收缩预算：每次渲染后各量一次，供 CSS 从输入框上限里扣掉。
  // 它们的高度与输入框高度无关，量到后一次渲染即收敛。
  useLayoutEffect(() => {
    const next = noticeRef.current?.offsetHeight ?? 0;
    setNoticeHeight((current) => (current === next ? current : next));
    const nextHint = hintRef.current?.offsetHeight ?? 0;
    setHintHeight((current) => (current === nextHint ? current : nextHint));
  });

  // 输入区高度与位置只受输入框、子代理行、提示区与附件行影响；面板是 fixed，不会反过来拉高它。
  useLayoutEffect(() => {
    syncComposerMetrics();
  });

  // 软键盘弹起、旋转或窗口缩放会改变可视区与输入区位置，重算一次。
  useEffect(() => {
    const viewport = window.visualViewport;
    window.addEventListener("resize", syncComposerMetrics);
    viewport?.addEventListener("resize", syncComposerMetrics);
    viewport?.addEventListener("scroll", syncComposerMetrics);
    return () => {
      window.removeEventListener("resize", syncComposerMetrics);
      viewport?.removeEventListener("resize", syncComposerMetrics);
      viewport?.removeEventListener("scroll", syncComposerMetrics);
    };
  }, []);

  useLayoutEffect(() => {
    const element = inputRef.current;
    const caret = pendingCaretRef.current;
    if (element === null || caret === null || element.value !== draftRef.current.text) return;
    pendingCaretRef.current = null;
    element.focus();
    element.setSelectionRange(caret, caret);
  }, [text, queueFeedback]);

  /** 量一次输入区的可用上方空间；值不变时不触发重新渲染。 */
  function syncComposerMetrics(): void {
    const element = composerRef.current;
    if (element === null) return;
    const next = readComposerMetrics(element);
    setMetrics((current) => current.availableAbove === next.availableAbove
      && current.paletteBottom === next.paletteBottom
      && current.viewportHeight === next.viewportHeight
      ? current
      : next);
  }

  /** 只有光标处在行首 `/` token 内时才浮出命令面板。 */
  function syncCommandSearch(value: string, caret: number): void {
    const query = composingRef.current ? null : commandQuery(value, caret)?.query ?? null;
    setCommandSearch(query);
    if (query === null) {
      if (paletteOpen) closePalette();
    } else if (!stopping && layer.kind === "none") {
      openLayer({ kind: "palette", sessionId });
    }
  }

  function updateText(value: string, caret: number = value.length): void {
    draftRef.current = { text: value };
    setText(value);
    writeDraft(sessionId, value);
    setNotice(null);
    onDismissCommandNotice?.();
    syncCommandSearch(value, caret);
  }

  /** 点选命令：把「命令名 + 空格」填进输入框，光标回到末尾，面板随之收起。 */
  function pickCommand(command: CommandInfo): void {
    const value = `${command.name} `;
    pendingCaretRef.current = value.length;
    updateText(value);
  }

  /** 放弃核对结果未知的提交：释放它持有的图片与发送锁，之后迟到的回执不再处理。 */
  function clearUnknownSubmission(): void {
    if (submission === undefined
      || !useSessionStore.getState().clearUnknownSubmission(sessionId, submission.entryId)) return;
    if (submittedRef.current?.entryId === submission.entryId) {
      removeAttachments(submittedRef.current.attachments);
      submittedRef.current = null;
    }
    setNotice("已放弃确认，消息可能已经发出");
  }

  function removeAttachments(items: readonly Attachment[]): void {
    for (const item of items) URL.revokeObjectURL(item.previewUrl);
    attachmentsRef.current = attachmentsRef.current.filter((attachment) => !items.includes(attachment));
    setAttachments(attachmentsRef.current);
  }

  function removeAttachment(attachment: Attachment): void {
    removeAttachments([attachment]);
    setNotice((previous) => previous === IMAGE_LIMIT_NOTICE && attachmentsRef.current.length <= MAX_IMAGES_PER_MESSAGE
      ? null : previous);
  }

  /** 撤回回执带来的图片只在本标签页有原图；放不下或没有本地副本时说明情况。 */
  function restoreImages(blobs: readonly Blob[], imageCount: number): void {
    const restored = attachmentsRef.current.length === 0
      ? blobs.slice(0, MAX_IMAGES_PER_MESSAGE).map((blob) => ({
        id: `withdraw-${Math.random().toString(36).slice(2)}`,
        blob,
        mimeType: blob.type as ImageInput["mimeType"],
        bytes: blob.size,
        previewUrl: URL.createObjectURL(blob),
      }))
      : [];
    if (restored.length > 0) {
      attachmentsRef.current = restored;
      setAttachments(restored);
    }
    const missing = imageCount - restored.length;
    if (missing > 0) setNotice(`${missing} 张图片未回填，请重新添加`);
  }

  function imageFilesFrom(list: FileList | File[]): File[] {
    return Array.from(list).filter((file) => file.type.startsWith("image/"));
  }

  function addFiles(files: File[]): void {
    if (files.length === 0) return;
    if (!supportsImages(modelState)) {
      setNotice(IMAGE_MODEL_NOTICE);
      return;
    }
    const remaining = Math.max(0, MAX_IMAGES_PER_MESSAGE - attachmentsRef.current.length);
    if (remaining === 0) {
      setNotice(IMAGE_LIMIT_NOTICE);
      return;
    }
    const accepted = files.slice(0, remaining);
    if (files.length > remaining) setNotice(IMAGE_LIMIT_NOTICE);
    for (const file of accepted) void addImage(file, sessionRef.current);
  }

  async function addImage(file: File, scope: object): Promise<void> {
    try {
      const attachment = await compressImage(file);
      if (sessionRef.current !== scope) {
        URL.revokeObjectURL(attachment.previewUrl);
        return;
      }
      if (attachmentsRef.current.length >= MAX_IMAGES_PER_MESSAGE) {
        URL.revokeObjectURL(attachment.previewUrl);
        setNotice(IMAGE_LIMIT_NOTICE);
        return;
      }
      attachmentsRef.current = [...attachmentsRef.current, attachment];
      setAttachments(attachmentsRef.current);
    } catch (error) {
      if (sessionRef.current === scope) {
        setNotice(error instanceof Error ? error.message : "图片处理失败");
      }
    }
  }

  function applySendResult(result: PromptSubmission | void, sent: readonly Attachment[]): void {
    if (result === false) {
      setNotice("未连接，消息未发送");
      return;
    }
    if (typeof result === "string") {
      submittedRef.current = { entryId: result, attachments: sent };
      setNotice(null);
      return;
    }
    removeAttachments(sent);
    updateText("");
  }

  /** 应用命令在本地执行；pi 命令、未知 `/` 文本与普通文本沿原路径发给 pi。 */
  function send(): void {
    if (!canSend || sendingRef.current) return;
    const value = draftRef.current.text;
    const sentAttachments = attachmentsRef.current;
    if (value.trim() === "" && sentAttachments.length === 0) return;

    const token = firstToken(value);
    const tokenCommand = commands.find(
      (command) => command.name === token || (command.aliases ?? []).includes(token),
    );
    if (tokenCommand?.disabledReason !== undefined) {
      setNotice(`命令 ${tokenCommand.name} 不可用：${tokenCommand.disabledReason}`);
      return;
    }
    if (token === "/model" || token === "/thinking") {
      if (onOpenModel === undefined) {
        setNotice("模型选择器尚未接入");
        return;
      }
      onOpenModel();
      updateText("");
      return;
    }

    routeInput(value, commands, {
      runApp: (name, args) => {
        if (onRunCommand === undefined) {
          setNotice(`命令 ${name} 尚未接入`);
          return;
        }
        recordRecentCommand(name);
        onRunCommand(name, args);
        updateText("");
      },
      sendPrompt: () => sendPrompt(value, sentAttachments),
      unsupported: (name) => {
        setNotice(`命令 ${name} 在 Web 端暂不支持`);
      },
    });
  }

  /** 普通文本与 pi 命令的发送路径：图片先编码，运行中默认排队。 */
  function sendPrompt(value: string, sentAttachments: readonly Attachment[]): void {
    if (sentAttachments.length > 0 && !supportsImages(modelState)) {
      setNotice(IMAGE_MODEL_NOTICE);
      return;
    }
    const sendMode: PromptSendMode | undefined = running ? "queue" : undefined;
    if (sentAttachments.length === 0) {
      applySendResult(onSend(value, undefined, sendMode), []);
      return;
    }
    void sendImages(value, sentAttachments, sendMode);
  }

  async function sendImages(
    value: string,
    sentAttachments: readonly Attachment[],
    sendMode: PromptSendMode | undefined,
  ): Promise<void> {
    const scope = sessionRef.current;
    sendingRef.current = true;
    setSending(true);
    try {
      let images: ImageInput[];
      try {
        images = await Promise.all(sentAttachments.map(attachmentToInput));
      } catch {
        if (sessionRef.current === scope) setNotice("图片编码失败，请移除图片后重试");
        return;
      }
      if (sessionRef.current !== scope) return;
      const unchanged = draftRef.current.text === value
        && sentAttachments.length === attachmentsRef.current.length
        && sentAttachments.every((attachment) => attachmentsRef.current.includes(attachment));
      if (!unchanged) {
        setNotice("草稿或图片已修改，请重新发送");
        return;
      }
      const latest = sendState.current;
      if (!latest.canSend) {
        setNotice("未连接，消息未发送");
        return;
      }
      applySendResult(
        latest.onSend(value, images, sendMode, sentAttachments.map(({ blob }) => blob)),
        sentAttachments,
      );
    } finally {
      if (sessionRef.current === scope) {
        sendingRef.current = false;
        setSending(false);
      }
    }
  }

  return (
    <div
      ref={composerRef}
      data-testid="composer"
      // 命令面板贴在这个容器上方，按实测的视口位置定位；容器本身不吃高度预算。
      className="relative flex max-h-full shrink-0 flex-col border-t border-[var(--mpi-border)] px-3 pb-2 pt-2"
      // 可视高度不足时输入框按提示区与附件行的高度收缩，保证工具行与发送键留在可视区内。
      style={{
        "--mpi-composer-attachments": `${attachments.length === 0 ? 0 : ATTACHMENT_ROW_HEIGHT}px`,
        "--mpi-composer-notice": `${noticeHeight}px`,
        "--mpi-composer-hint": `${hintHeight}px`,
        "--mpi-palette-bottom": `${metrics.paletteBottom}px`,
        "--mpi-palette-max-height": `${paletteMaxHeight(metrics)}px`,
      } as CSSProperties}
    >
      {paletteOpen && commandSearch !== null && !stopping ? (
        <MobileCommandPalette
          commands={commands}
          query={commandSearch}
          onPick={pickCommand}
          onClose={() => {
            closePalette();
            inputRef.current?.focus({ preventScroll: true });
          }}
        />
      ) : null}
      <div className="min-h-0 overflow-y-auto overscroll-contain">
        {subagents === undefined || subagents.length === 0 ? null : (
          <div ref={hintRef}>
            {/* 展开态是行的本地状态；换会话必须重挂，不沿用上一个会话的展开选择。 */}
            <SubagentHint key={`subagents:${sessionId}`} subagents={subagents} />
          </div>
        )}
        {visibleNotice === null && unknownNotice === null ? null : (
          <div ref={noticeRef} id="mobile-composer-notice" data-testid="composer-notice" className="flex flex-wrap items-center justify-between gap-x-2 px-1 pb-1 text-xs">
            <div role="status" className="text-amber-400">
              {visibleNotice === null ? null : (
                <div className={notice === null && commandNotice === null ? "text-[var(--mpi-muted)]" : undefined}>
                  {visibleNotice}
                </div>
              )}
              {unknownNotice === null ? null : <div>{unknownNotice}</div>}
            </div>
            {unknownNotice === null ? null : (
              <button
                type="button"
                aria-label="清除未确认的发送"
                onClick={clearUnknownSubmission}
                className="inline-flex min-h-11 min-w-11 items-center rounded text-[var(--mpi-focus)] underline underline-offset-2 active:text-[var(--mpi-strong)]"
              >
                清除未确认的发送
              </button>
            )}
          </div>
        )}
        {attachments.length === 0 ? null : (
          <ul
            data-testid="composer-attachments"
            style={{ height: ATTACHMENT_ROW_HEIGHT }}
            className="flex items-start gap-2 overflow-x-auto overflow-y-hidden px-2 pt-1"
          >
            {attachments.map((attachment) => (
              <li key={attachment.id} className="relative shrink-0">
                <img src={attachment.previewUrl} alt="已添加的图片" className="size-16 rounded object-cover" />
                <button
                  type="button"
                  aria-label="移除图片"
                  title="移除图片"
                  onClick={() => removeAttachment(attachment)}
                  className="absolute right-0 top-0 inline-flex size-11 items-start justify-end rounded"
                >
                  <span aria-hidden="true" className="grid size-5 place-items-center rounded-full bg-black/70 text-xs text-white">×</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="shrink-0 rounded-xl border border-[var(--mpi-border)] bg-[var(--mpi-surface)] transition focus-within:border-[var(--mpi-focus)]">
        <textarea
          ref={inputRef}
          value={text}
          rows={1}
          readOnly={stopping}
          aria-label="输入消息"
          placeholder="输入消息…（Enter 换行，点发送才发出）"
          onCompositionStart={() => {
            composingRef.current = true;
            closePalette();
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            const { value, selectionStart } = event.currentTarget;
            syncCommandSearch(value, selectionStart ?? value.length);
          }}
          onChange={(event) => {
            const { value, selectionStart } = event.target;
            updateText(value, selectionStart ?? value.length);
          }}
          onSelect={(event) => {
            const { value, selectionStart } = event.currentTarget;
            syncCommandSearch(value, selectionStart ?? value.length);
          }}
          className="mpi-composer-input mpi-mobile-composer-input block w-full resize-none overflow-y-auto bg-transparent px-3 py-2 text-[15px] leading-relaxed text-[var(--mpi-strong)] outline-none placeholder:text-[var(--mpi-muted)] read-only:text-[var(--mpi-muted)]"
        />
      </div>
      <div className="relative mt-1.5 flex shrink-0 items-center gap-1">
        {modelText === "" ? null : (
          <button
            type="button"
            data-testid="composer-model"
            aria-label={`模型 ${modelText}`}
            aria-haspopup="dialog"
            title="模型与思考强度"
            onClick={onOpenModel}
            disabled={onOpenModel === undefined}
            className="inline-flex h-11 max-w-40 min-w-11 items-center rounded px-1 text-xs text-[var(--mpi-muted)] active:bg-[var(--mpi-hover)] disabled:cursor-default"
          >
            <span className="truncate">{modelText}</span>
          </button>
        )}
        <ContextRing targetClassName="size-11 shrink-0" {...(contextUsage === undefined ? {} : { usage: contextUsage })} />
        <button
          type="button"
          aria-label="添加图片"
          title={modelSupportsImages ? "添加图片" : "当前模型不支持图片"}
          disabled={!modelSupportsImages || stopping}
          onClick={() => fileInputRef.current?.click()}
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-[var(--mpi-muted)] transition active:bg-[var(--mpi-hover)] disabled:cursor-not-allowed disabled:text-[var(--mpi-muted)] disabled:opacity-50"
        >
          <PaperclipIcon />
        </button>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {running ? (
            <>
              <button
                type="button"
                aria-label="排队发送"
                title="排队，本轮结束后发出"
                aria-describedby={unavailableDescription}
                onClick={send}
                disabled={!canActivateSend}
                className="inline-flex h-11 min-w-11 items-center justify-center gap-1 rounded-lg border border-dashed border-[var(--mpi-focus)] bg-[var(--mpi-focus)]/15 px-3 text-sm font-semibold text-[var(--mpi-focus)] transition active:bg-[var(--mpi-focus)]/25 disabled:border-[var(--mpi-border)] disabled:bg-[var(--mpi-raised)] disabled:text-[var(--mpi-muted)]"
              >
                排队 <span aria-hidden="true">↑</span>
              </button>
              <button
                type="button"
                aria-label={stopLabel}
                title={stopLabel}
                aria-describedby={unavailableDescription}
                onClick={onStop}
                disabled={!canStop}
                className="inline-flex h-11 min-w-11 items-center justify-center gap-1 rounded-lg bg-[var(--mpi-danger)] px-3 text-sm font-semibold text-white transition active:bg-[#c85a50] disabled:bg-[var(--mpi-raised)] disabled:text-[var(--mpi-muted)]"
              >
                {stopLabel} <span aria-hidden="true">■</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              aria-label="发送"
              title="发送"
              aria-describedby={unavailableDescription}
              onClick={send}
              disabled={!canActivateSend}
              className="inline-flex h-11 min-w-11 items-center justify-center gap-1 rounded-lg bg-[var(--mpi-action)] px-4 text-sm font-semibold text-white transition active:bg-[#3c68bf] disabled:bg-[var(--mpi-raised)] disabled:text-[var(--mpi-muted)]"
            >
              发送 <span aria-hidden="true">↑</span>
            </button>
          )}
        </div>
      </div>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        aria-hidden="true"
        tabIndex={-1}
        onChange={(event) => {
          addFiles(imageFilesFrom(event.target.files ?? []));
          event.target.value = "";
        }}
      />
    </div>
  );
}
