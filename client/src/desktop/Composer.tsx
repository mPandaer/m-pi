import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ClipboardEvent, DragEvent, JSX, KeyboardEvent } from "react";
import type { CommandInfo, ContextUsage, ImageInput, ModelState, SessionStatus } from "@shared/session.js";
import type { PromptSendMode } from "@shared/ws.js";
import { APP_COMMANDS, isTuiOnly } from "@shared/commands.js";
import { MAX_IMAGES_PER_MESSAGE } from "@shared/images.js";
import { commandQuery, recordRecentCommand, routeInput } from "../core/commands.js";
import { readDraft, writeDraft } from "../core/draft.js";
import { attachmentToInput, compressImage, makeAttachment, type Attachment } from "../core/image-attach.js";
import { useAppStore } from "../core/store/app.js";
import { useSessionStore, type PromptSubmission, type StopStatus } from "../core/store/session.js";
import { CommandPalette } from "./CommandPalette.js";
import { ContextRing } from "../core/ui/ContextRing.js";
import type { ModelAnchor } from "./ModelPicker.js";

const IMAGE_LIMIT_NOTICE = "一条消息最多 4 张图片";
const IMAGE_MODEL_NOTICE = "当前模型不支持图片，请移除图片或切换到支持图片的模型";

interface AttachmentSlot {
  attachment?: Attachment;
}

interface AttachmentScope {
  slots: AttachmentSlot[];
}

function supportsImages(modelState: ModelState | undefined): boolean {
  return modelState?.current?.input?.includes("image") === true;
}

function SendIcon(): JSX.Element {
  return (
    <svg data-icon="send" aria-hidden="true" focusable="false" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 13V3.5M4 7l4-4 4 4" />
    </svg>
  );
}

function StopIcon(): JSX.Element {
  return (
    <svg data-icon="stop" aria-hidden="true" focusable="false" viewBox="0 0 16 16" className="size-3.5" fill="currentColor">
      <rect x="3.5" y="3.5" width="9" height="9" rx="1.5" />
    </svg>
  );
}

function PaperclipIcon(): JSX.Element {
  return (
    <svg data-icon="paperclip" aria-hidden="true" focusable="false" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 7.5l-7 7a4 4 0 0 1-5.657-5.657l7-7a3 3 0 0 1 4.243 4.243l-7 7a2 2 0 0 1-2.829-2.829l6-6" />
    </svg>
  );
}
const MAX_TEXTAREA_HEIGHT = 208;

export interface ComposerProps {
  sessionId: string;
  status: SessionStatus;
  /** 返回提交条目 id 以等待权威确认；false 表示没有写入连接。 */
  onSend(text: string, images?: ImageInput[], send?: PromptSendMode, blobs?: readonly Blob[]): PromptSubmission | void;
  onStop(): void;
  /** 快照里合并后的命令；缺省只提供应用命令。 */
  commands?: CommandInfo[];
  /** 执行应用命令；未提供时只给出提示，不把命令当普通消息发送。 */
  onRunCommand?(name: string, args: string): void;
  /** 打开模型选择器；参数为触发按钮的视口位置。 */
  onOpenModel?(anchor?: ModelAnchor, section?: "models"): void;
  /** 打开思考级别选择器；参数为触发按钮的视口位置。 */
  onOpenThinking?(anchor?: ModelAnchor): void;
  /** 当前上下文占用；缺省时不渲染上下文环。 */
  contextUsage?: ContextUsage | null;
  /** 当前会话的停止状态；`null` 表示没有待确认的停止请求。 */
  stopStatus?: StopStatus | null;
  /** 连接是否可用；不可用时禁用发送与停止。 */
  connected?: boolean;
  /** 测试注入：读取模型状态；缺省使用共享 store 的 `loadModelState`。 */
  loadModelState?(sessionId: string): Promise<ModelState>;
}

function firstToken(value: string): string {
  const trimmed = value.replace(/^\s+/, "");
  let end = 0;
  while (end < trimmed.length && !/\s/.test(trimmed[end])) end += 1;
  return trimmed.slice(0, end);
}

export function Composer({
  sessionId,
  status,
  onSend,
  onStop,
  commands = APP_COMMANDS,
  onRunCommand,
  onOpenModel,
  onOpenThinking,
  contextUsage,
  stopStatus = null,
  connected = true,
  loadModelState,
}: ComposerProps) {
  const [text, setText] = useState(() => readDraft(sessionId));
  const draftRef = useRef({ text });
  const creatingSession = useAppStore((store) => store.creatingSession);
  const modelState = useSessionStore((store) => store.modelStates.get(sessionId));
  const loadModelStateFromStore = useSessionStore((store) => store.loadModelState);
  const submission = useSessionStore((store) => store.submissions.get(sessionId));
  const submittedRef = useRef<{ entryId: string; attachments: readonly Attachment[] } | null>(null);
  const queueFeedback = useSessionStore((store) => store.queueFeedback.get(sessionId));
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const attachmentsRef = useRef<Attachment[]>([]);
  const attachmentScope = useRef<AttachmentScope | null>(null);
  const sendingRef = useRef(false);
  const [sending, setSending] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const pendingCaretRef = useRef<number | null>(null);
  // Escape 关闭面板后，浏览器可能补发同一位置的 select 事件；记录被关闭的位置，
  // 值或光标不变时不再重新打开。
  const dismissedRef = useRef<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const chipRef = useRef<HTMLButtonElement | null>(null);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const running = status === "running";
  // 停止请求待确认时不能再发送或重复停止；断线后只能显示结果未知。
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
  const canSend = !stopping && connected && !creatingSession;
  const canSubmit = canSend && !awaitingSubmission;
  const inputToken = firstToken(text);
  const inputSource = findCommand(inputToken)?.source;
  const hasOverflow = attachments.length > MAX_IMAGES_PER_MESSAGE;
  const canActivateSend = canSend && ((canSubmit && (!hasOverflow || inputSource === "extension"))
    || inputSource === "app" || isTuiOnly(inputToken));
  const sendState = useRef({ canSubmit, onSend });
  useLayoutEffect(() => {
    sendState.current = { canSubmit, onSend };
  }, [canSubmit, onSend]);
  // 当前模型不在可用列表时 chip 保留原值并标警告色。
  const modelUnavailable = modelState !== undefined
    && modelState.current != null
    && Array.isArray(modelState.models)
    && !modelState.models.some(
      (model) => model.provider === modelState.current?.provider
        && model.modelId === modelState.current.modelId,
    );

  // 在提交阶段同步作废旧会话的发送和压缩，不能等到被动 effect 清理。
  useLayoutEffect(() => {
    attachmentScope.current = { slots: [] };
    submittedRef.current = null;
    composingRef.current = false;
    dismissedRef.current = null;
    pendingCaretRef.current = null;
    const draft = readDraft(sessionId);
    draftRef.current = { text: draft };
    setText(draft);
    setPaletteOpen(false);
    setNotice(null);
    setAttachments([]);
    sendingRef.current = false;
    setSending(false);
    return () => {
      attachmentScope.current = null;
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
        // store 的 loadModelState 会自行写入；测试注入的函数只返回结果，这里补写一次，
        // 保证 chip 与选择器读取同一份状态。
        if (cancelled || loadModelState === undefined) return;
        const modelStates = new Map(useSessionStore.getState().modelStates);
        modelStates.set(sessionId, state);
        useSessionStore.setState({ modelStates });
      })
      .catch(() => {
        // 模型状态读取失败只影响底部展示，不打断输入。
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, modelState, loadModelState, loadModelStateFromStore]);

  useLayoutEffect(() => {
    const scope = attachmentScope.current;
    if (submission === undefined || scope === null) return;
    const submitted = submittedRef.current;
    if (submission.outcome === "accepted") {
      if (submitted?.entryId === submission.entryId) removeAttachments(submitted.attachments);
      const draft = readDraft(sessionId);
      if (draft !== draftRef.current.text) {
        draftRef.current = { text: draft };
        setText(draft);
        setPaletteOpen(false);
      }
    } else {
      // 重挂时从原会话的提交恢复图片。同一个输入框保留用户在等待期间的附件修改。
      if (submitted?.entryId !== submission.entryId) {
        submittedRef.current = {
          entryId: submission.entryId,
          attachments: restoreAttachments(scope, submission.blobs),
        };
      }
    }
    const rejection = typeof submission.outcome === "object" && submission.outcome.status === "rejected"
      ? submission.outcome.notice : null;
    if (rejection !== null) setNotice(rejection);
    if (submission.outcome === "accepted" || rejection !== null) {
      submittedRef.current = null;
      useSessionStore.getState().takeSubmission(sessionId, submission.entryId);
    }
  }, [sessionId, submission]);

  useLayoutEffect(() => {
    const scope = attachmentScope.current;
    if (queueFeedback === undefined || scope === null) return;
    for (const feedback of useSessionStore.getState().takeQueueFeedback(sessionId)) {
      if ("notice" in feedback) {
        setNotice(feedback.notice);
        continue;
      }
      const draft = readDraft(sessionId);
      draftRef.current = { text: draft };
      setText(draft);
      const restored = restoreAttachments(scope, feedback.blobs, true);
      if (scope.slots.length > MAX_IMAGES_PER_MESSAGE) setNotice(IMAGE_LIMIT_NOTICE);
      const missing = feedback.imageCount - restored.length;
      if (missing > 0) setNotice(`${missing} 张图片已丢弃`);
      if (feedback.focus && useSessionStore.getState().visibleId === sessionId) {
        pendingCaretRef.current = draft.length;
      }
    }
  }, [queueFeedback, sessionId]);

  function anchorRect(): ModelAnchor | undefined {
    const element = chipRef.current ?? composerRef.current;
    if (element === null) return undefined;
    const rect = element.getBoundingClientRect();
    return {
      top: rect.top, left: rect.left, width: rect.width, height: rect.height,
      ...(chipRef.current === null ? {} : { trigger: chipRef.current }),
    };
  }

  // auto-grow：先归零再按内容高度撑开，超过上限后由 overflow-y 滚动。
  useLayoutEffect(() => {
    const element = textareaRef.current;
    if (element === null) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, MAX_TEXTAREA_HEIGHT)}px`;
  }, [text]);

  // 插入命令或撤回回填后，等 DOM 值更新再设置焦点和光标。
  useLayoutEffect(() => {
    const element = textareaRef.current;
    const caret = pendingCaretRef.current;
    if (element === null || caret === null || element.value !== draftRef.current.text) return;
    pendingCaretRef.current = null;
    element.focus();
    element.setSelectionRange(caret, caret);
  }, [text, queueFeedback]);

  function updateText(value: string): void {
    draftRef.current = { text: value };
    setText(value);
    writeDraft(sessionId, value);
    dismissedRef.current = null;
    setNotice(null);
  }

  function clearUnknownSubmission(): void {
    if (submission === undefined || !useSessionStore.getState().clearUnknownSubmission(sessionId, submission.entryId)) return;
    if (submittedRef.current?.entryId === submission.entryId) {
      removeAttachments(submittedRef.current.attachments);
      submittedRef.current = null;
    }
    setNotice("已放弃确认，消息可能已经发出");
    focusAtEnd();
  }

  function focusAtEnd(): void {
    const element = textareaRef.current;
    if (element === null) return;
    element.focus();
    element.setSelectionRange(element.value.length, element.value.length);
  }

  function caretSignature(value: string, caret: number): string {
    return `${value}\u0000${caret}`;
  }

  function closePalette(): void {
    const element = textareaRef.current;
    dismissedRef.current = element === null
      ? caretSignature(text, text.length)
      : caretSignature(element.value, element.selectionStart ?? element.value.length);
    setPaletteOpen(false);
  }

  function syncPalette(value: string, caret: number): void {
    const result = commandQuery(value, caret);
    if (result === null) {
      setPaletteOpen(false);
      return;
    }
    setPaletteQuery(result.query);
    setPaletteOpen(true);
  }

  function insertCommand(name: string): void {
    const value = name.endsWith(" ") ? name : `${name} `;
    updateText(value);
    pendingCaretRef.current = value.length;
    setPaletteOpen(false);
  }

  function finishSend(): void {
    updateText("");
    setPaletteOpen(false);
    focusAtEnd();
  }

  function findCommand(name: string): CommandInfo | undefined {
    return commands.find(
      (command) => command.name === name || (command.aliases ?? []).includes(name),
    );
  }

  function updateAttachments(scope: AttachmentScope): void {
    const ready = scope.slots.flatMap(({ attachment }) => attachment === undefined ? [] : [attachment]);
    attachmentsRef.current = ready;
    setAttachments(ready);
  }

  function renderAttachmentList(items: Attachment[], testId: string): JSX.Element | null {
    if (items.length === 0) return null;
    return (
      <ul data-testid={testId} aria-label={testId === "composer-recovered-images" ? "超出本条上限的撤回图片" : undefined}
        className="flex flex-wrap gap-2 px-2 pt-2">
        {items.map((attachment) => (
        <li key={attachment.id} className="relative">
          <img
            src={attachment.previewUrl}
            alt="已添加的图片"
            className="size-16 rounded object-cover"
          />
          <button
            type="button"
            aria-label="移除图片"
            title="移除图片"
            onClick={() => removeAttachments([attachment])}
            className="absolute right-0 top-0 inline-flex size-5 items-center justify-center rounded-full bg-black/70 text-xs leading-none text-white transition hover:bg-black/90"
          >
            ×
          </button>
        </li>
        ))}
      </ul>
    );
  }

  function restoreAttachments(scope: AttachmentScope, blobs: readonly Blob[], allowOverflow = false): Attachment[] {
    const restored = (allowOverflow ? blobs : blobs.slice(0, Math.max(0, MAX_IMAGES_PER_MESSAGE - scope.slots.length)))
      .map((blob) => makeAttachment(blob, blob.type as ImageInput["mimeType"]));
    if (restored.length > 0) {
      scope.slots.push(...restored.map((attachment) => ({ attachment })));
      updateAttachments(scope);
    }
    return restored;
  }

  function removeAttachments(removed: readonly Attachment[]): void {
    const scope = attachmentScope.current;
    if (scope === null) return;
    scope.slots = scope.slots.filter(({ attachment }) => {
      if (attachment === undefined || !removed.includes(attachment)) return true;
      URL.revokeObjectURL(attachment.previewUrl);
      return false;
    });
    updateAttachments(scope);
    setNotice((previous) => previous === IMAGE_MODEL_NOTICE
      || (previous === IMAGE_LIMIT_NOTICE && scope.slots.length <= MAX_IMAGES_PER_MESSAGE) ? null : previous);
  }

  function imageFilesFrom(list: FileList | File[]): File[] {
    return Array.from(list).filter((file) => file.type.startsWith("image/"));
  }

  function addFiles(files: File[]): void {
    const scope = attachmentScope.current;
    if (scope === null || files.length === 0) return;
    if (!supportsImages(useSessionStore.getState().modelStates.get(sessionId))) {
      setNotice(IMAGE_MODEL_NOTICE);
      return;
    }
    const remaining = Math.max(0, MAX_IMAGES_PER_MESSAGE - scope.slots.length);
    const accepted = files.slice(0, remaining);
    setNotice(files.length > remaining ? IMAGE_LIMIT_NOTICE : null);
    // 开始解码前按导入顺序同步预留整个批次。并行压缩只填回各自的位置。
    const slots = accepted.map((): AttachmentSlot => ({}));
    scope.slots.push(...slots);
    accepted.forEach((file, index) => { void addImage(file, scope, slots[index]); });
  }

  async function addImage(file: File, scope: AttachmentScope, slot: AttachmentSlot): Promise<void> {
    try {
      const attachment = await compressImage(file);
      if (attachmentScope.current !== scope) {
        URL.revokeObjectURL(attachment.previewUrl);
        return;
      }
      slot.attachment = attachment;
      updateAttachments(scope);
    } catch (error) {
      if (attachmentScope.current === scope) {
        scope.slots = scope.slots.filter((candidate) => candidate !== slot);
        setNotice(error instanceof Error ? error.message : "图片处理失败");
      }
    }
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>): void {
    const files = imageFilesFrom(event.clipboardData.files);
    if (files.length === 0) return;
    event.preventDefault();
    addFiles(files);
  }

  function onDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    addFiles(imageFilesFrom(event.dataTransfer.files));
  }

  function submitSend(
    fn: typeof onSend, text: string, images?: ImageInput[], send?: PromptSendMode, blobs?: readonly Blob[],
  ): PromptSubmission | void {
    if (blobs !== undefined) return fn(text, images, send, blobs);
    if (send !== undefined) return fn(text, images, send);
    return images === undefined ? fn(text) : fn(text, images);
  }

  function setSubmitting(value: boolean): void {
    sendingRef.current = value;
    setSending(value);
  }

  function send(): void {
    const scope = attachmentScope.current;
    if (scope === null || sendingRef.current || !canSend || useAppStore.getState().creatingSession) return;
    const { text } = draftRef.current;
    if (text.trim() === "" && attachmentsRef.current.length === 0) return;

    const token = firstToken(text);
    const tokenCommand = findCommand(token);
    if (tokenCommand?.disabledReason !== undefined) {
      setNotice(`命令 ${tokenCommand.name} 不可用：${tokenCommand.disabledReason}`);
      setPaletteOpen(false);
      return;
    }

    if (token === "/model" && onOpenModel !== undefined) {
      onOpenModel(anchorRect(), "models");
      finishSend();
      return;
    }
    if (token === "/thinking" && onOpenThinking !== undefined) {
      onOpenThinking(anchorRect());
      finishSend();
      return;
    }

    // 运行中普通文字与图片默认排队；/ 命令仍走现有路由，能执行的立即执行。
    const sendMode: PromptSendMode | undefined = running ? "queue" : undefined;

    let sent = false;
    routeInput(text, commands, {
      runApp: (name, args) => {
        recordRecentCommand(name);
        const command = findCommand(name);
        if (command?.disabledReason !== undefined) {
          setNotice(`命令 ${command.name} 不可用：${command.disabledReason}`);
          return;
        }
        if (onRunCommand === undefined) {
          setNotice(`命令 ${name} 尚未接入`);
          return;
        }
        onRunCommand(name, args);
        sent = true;
      },
      sendPrompt: (promptText) => {
        if (!canSubmit) return;
        // 扩展命令保留纯文本调用，技能和模板展开为提示词，可以随 prompt 带图。
        if (tokenCommand?.source !== "extension") {
          if (scope.slots.length > MAX_IMAGES_PER_MESSAGE) {
            setNotice(IMAGE_LIMIT_NOTICE);
            return;
          }
          if (scope.slots.some(({ attachment }) => attachment === undefined)) {
            setNotice("正在处理图片，请稍后发送");
            return;
          }
          if (attachmentsRef.current.length > 0) {
            void sendImages(promptText, scope, sendMode);
            return;
          }
        }
        const result = submitSend(onSend, promptText, undefined, tokenCommand?.source === "extension" ? undefined : sendMode);
        if (result === false) {
          setNotice("未连接，消息未发送");
        } else if (typeof result === "string") {
          submittedRef.current = { entryId: result, attachments: [] };
          setNotice(null);
        } else {
          sent = true;
        }
      },
      unsupported: (name) => {
        setNotice(`命令 ${name} 在 Web 端暂不支持`);
      },
    });

    if (sent) finishSend();
    else setPaletteOpen(false);
  }

  async function sendImages(text: string, scope: AttachmentScope, sendMode?: PromptSendMode): Promise<void> {
    if (!supportsImages(useSessionStore.getState().modelStates.get(sessionId))) {
      setNotice(IMAGE_MODEL_NOTICE);
      return;
    }
    const draft = draftRef.current;
    const submittedAttachments = attachmentsRef.current;
    setSubmitting(true);
    try {
      let images: ImageInput[];
      try {
        images = await Promise.all(submittedAttachments.map(attachmentToInput));
      } catch {
        if (attachmentScope.current === scope) setNotice("图片编码失败，请移除图片后重试");
        return;
      }
      if (attachmentScope.current !== scope) return;
      if (scope.slots.length > MAX_IMAGES_PER_MESSAGE) {
        setNotice(IMAGE_LIMIT_NOTICE);
        return;
      }
      if (draftRef.current !== draft || !submittedAttachments.every((image) => attachmentsRef.current.includes(image))) {
        setNotice("草稿或待发送图片已修改，请重新发送");
        return;
      }
      if (!supportsImages(useSessionStore.getState().modelStates.get(sessionId))) {
        setNotice(IMAGE_MODEL_NOTICE);
        return;
      }
      const latest = sendState.current;
      if (!latest.canSubmit || useAppStore.getState().creatingSession) {
        setNotice("未连接，消息未发送");
        return;
      }
      const result = submitSend(latest.onSend, text, images, sendMode, submittedAttachments.map(({ blob }) => blob));
      if (result === false) {
        setNotice("未连接，消息未发送");
      } else if (typeof result === "string") {
        submittedRef.current = { entryId: result, attachments: submittedAttachments };
        setNotice(null);
      } else {
        removeAttachments(submittedAttachments);
        finishSend();
      }
    } finally {
      if (attachmentScope.current === scope) setSubmitting(false);
    }
  }

  function handlePick(command: CommandInfo): void {
    if (command.disabledReason !== undefined || useAppStore.getState().creatingSession) return;

    if (command.action === "model" || command.action === "thinking") {
      const open = command.action === "model" ? onOpenModel : onOpenThinking;
      if (open === undefined) {
        insertCommand(command.name);
        return;
      }
      updateText("");
      setPaletteOpen(false);
      if (command.action === "model") open(anchorRect(), "models");
      else open(anchorRect());
      return;
    }

    // 扩展 / 模板 / 技能命令由 pi 内核执行：只把命令插入输入框，发送时走 prompt。
    if (command.source !== "app") {
      insertCommand(command.name);
      return;
    }

    if (command.argumentHint !== undefined) {
      insertCommand(command.name);
      return;
    }

    recordRecentCommand(command.name);
    setPaletteOpen(false);
    if (onRunCommand === undefined) {
      setNotice(`命令 ${command.name} 尚未接入`);
      return;
    }
    updateText("");
    onRunCommand(command.name, "");
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key !== "Enter" || event.shiftKey) return;
    if (composingRef.current || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (stopping) return;
    send();
  }

  const actionNotice = modelSupportsImages && notice === IMAGE_MODEL_NOTICE ? null : notice;
  const visibleNotice = actionNotice
    ?? (unknownNotice === null && !modelSupportsImages && attachments.length > 0 ? IMAGE_MODEL_NOTICE : null);

  return (
    <div ref={composerRef} data-testid="composer" className="flex min-h-0 flex-col py-3">
      <div
        className="relative flex min-h-0 flex-col rounded-lg border border-[var(--mpi-border)] bg-[var(--mpi-surface)] transition focus-within:border-[var(--mpi-focus)]"
        onDragOver={(event) => event.preventDefault()}
        onDrop={onDrop}
      >
        {paletteOpen && !creatingSession ? (
          <CommandPalette
            commands={commands}
            query={paletteQuery}
            keyScope={textareaRef}
            onPick={handlePick}
            onClose={closePalette}
          />
        ) : null}
        {renderAttachmentList(attachments.slice(0, MAX_IMAGES_PER_MESSAGE), "composer-attachments")}
        {hasOverflow ? renderAttachmentList(attachments.slice(MAX_IMAGES_PER_MESSAGE), "composer-recovered-images") : null}
        <textarea
          ref={textareaRef}
          value={text}
          rows={1}
          readOnly={stopping}
          aria-label="输入消息"
          placeholder="输入消息…（Enter 发送，Shift+Enter 换行）"
          onPaste={onPaste}
          onChange={(event) => {
            const value = event.target.value;
            updateText(value);
            if (composingRef.current) return;
            syncPalette(value, event.target.selectionStart ?? value.length);
          }}
          onSelect={(event) => {
            if (composingRef.current) return;
            const element = event.currentTarget;
            const caret = element.selectionStart ?? element.value.length;
            // 面板刚被 Escape 关闭时，浏览器会补发同位置的 select；不要立刻弹回。
            if (dismissedRef.current === caretSignature(element.value, caret)) return;
            syncPalette(element.value, caret);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
            // 组合期间收起面板，避免 Enter 被面板拦截。
            setPaletteOpen(false);
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            const element = event.currentTarget;
            syncPalette(element.value, element.selectionStart ?? element.value.length);
          }}
          onKeyDown={handleKeyDown}
          className="mpi-composer-input block min-h-0 max-h-52 w-full resize-none overflow-y-auto bg-transparent px-3 py-2 text-sm text-[var(--mpi-strong)] outline-none placeholder:text-[var(--mpi-muted)] read-only:text-[var(--mpi-muted)]"
        />
        {unknownNotice === null && visibleNotice === null ? null : (
          <div className="px-3 pb-1 text-xs">
            <div role="status" className="text-amber-400">
              {visibleNotice === null ? null : <div>{visibleNotice}</div>}
              {unknownNotice === null ? null : <div>{unknownNotice}</div>}
            </div>
            {unknownNotice === null ? null : (
              <button
                type="button"
                aria-label="清除未确认的发送"
                onClick={clearUnknownSubmission}
                className="min-h-6 rounded text-[var(--mpi-focus)] underline underline-offset-2 hover:text-[var(--mpi-strong)] focus-visible:outline-2 focus-visible:outline-[var(--mpi-focus)]"
              >
                清除未确认的发送
              </button>
            )}
          </div>
        )}
        {/* 上下文提示以整行定位，模型 chip 再宽也不会把提示推到屏幕左侧之外。 */}
        <div className="relative flex shrink-0 items-center justify-between gap-2 px-2 pb-2">
          <span className="truncate text-xs text-[var(--mpi-muted)]">Enter 发送 · Shift+Enter 换行</span>
          <div className="flex shrink-0 items-center gap-2">
            <ContextRing {...(contextUsage === undefined ? {} : { usage: contextUsage })} />
            <button
              type="button"
              aria-label="添加图片"
              title={modelSupportsImages ? "添加图片" : "当前模型不支持图片"}
              disabled={!modelSupportsImages}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex size-8 items-center justify-center rounded-md text-neutral-500 transition hover:text-neutral-200 disabled:cursor-not-allowed disabled:text-[var(--mpi-muted)]"
            >
              <PaperclipIcon />
            </button>
            {modelText === "" ? null : (
              <button
                ref={chipRef}
                type="button"
                data-testid="composer-model"
                aria-haspopup="dialog"
                data-unavailable={modelUnavailable ? "true" : undefined}
                onClick={() => onOpenModel?.(anchorRect())}
                disabled={onOpenModel === undefined}
                title={modelUnavailable ? "当前模型不可用" : "模型与思考级别"}
                className={`max-w-40 truncate rounded px-1 text-xs transition disabled:cursor-default disabled:hover:text-neutral-500 ${
                  modelUnavailable
                    ? "text-amber-400 hover:text-amber-300"
                    : "text-neutral-500 hover:text-neutral-200"
                }`}
              >
                {modelText}
              </button>
            )}
            {running || stopping ? (
              stopping ? (
                <button
                  type="button"
                  aria-label={stopLabel}
                  title={stopLabel}
                  onClick={onStop}
                  disabled
                  className="rounded-md border border-[var(--mpi-border)] bg-[var(--mpi-raised)] px-3 py-1.5 text-xs font-medium text-[var(--mpi-muted)] transition disabled:cursor-not-allowed"
                >
                  {stopLabel}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    aria-label="排队发送"
                    title="Enter 排队，本轮结束后发出"
                    onClick={send}
                    disabled={(text.trim() === "" && attachments.length === 0) || !canActivateSend || sending}
                    className="inline-flex size-8 items-center justify-center rounded-md border border-[var(--mpi-focus)] bg-[var(--mpi-focus)]/15 text-[var(--mpi-focus)] transition hover:bg-[var(--mpi-focus)]/25 disabled:cursor-not-allowed disabled:border-[var(--mpi-border)] disabled:bg-[var(--mpi-raised)] disabled:text-[var(--mpi-muted)]"
                  >
                    <SendIcon />
                  </button>
                  <button
                    type="button"
                    aria-label="停止"
                    title="停止"
                    onClick={onStop}
                    disabled={!connected}
                    className="inline-flex size-8 items-center justify-center rounded-md border border-red-800 bg-red-950/60 text-red-200 transition hover:bg-red-900 disabled:cursor-not-allowed disabled:border-[var(--mpi-border)] disabled:bg-[var(--mpi-raised)] disabled:text-[var(--mpi-muted)]"
                  >
                    <StopIcon />
                  </button>
                </>
              )
            ) : (
              <button
                type="button"
                aria-label="发送"
                title="发送"
                onClick={send}
                disabled={(text.trim() === "" && attachments.length === 0) || !canActivateSend || sending}
                className="inline-flex size-8 items-center justify-center rounded-md bg-[var(--mpi-action)] text-white transition hover:bg-[#3c68bf] disabled:cursor-not-allowed disabled:bg-[var(--mpi-raised)] disabled:text-[var(--mpi-muted)]"
              >
                <SendIcon />
              </button>
            )}
          </div>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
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
    </div>
  );
}
