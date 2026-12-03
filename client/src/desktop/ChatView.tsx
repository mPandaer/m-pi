import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ChatEntry, CommandInfo, ContextUsage, ImageInput, SessionStatus, SubagentInfo } from "@shared/session.js";
import type { PromptSendMode } from "@shared/ws.js";
import type { VirtualItem } from "@tanstack/react-virtual";
import { useScrollActivity } from "../core/hooks/useScrollActivity.js";
import { useAutoScroll } from "../core/hooks/useAutoScroll.js";
import {
  chatDisclosureFor,
  setChatDisclosure,
  subscribeChatDisclosure,
} from "../core/chat-disclosure.js";
import { localImageBlobs } from "../core/session-images.js";
import { ImageLightbox } from "../core/ui/ImageLightbox.js";
import { projectChatRows } from "../core/chat-rows.js";
import type { PromptSubmission, StopStatus } from "../core/store/session.js";
import { ChatRowView } from "../core/ui/ChatEntryView.js";
import { Composer } from "./Composer.js";
import { PathFloat } from "../core/ui/PathFloat.js";
import { SubagentActivity } from "../core/ui/SubagentActivity.js";
import type { ModelAnchor } from "./ModelPicker.js";
import { VirtualEntries, VIRTUAL_THRESHOLD } from "../core/ui/VirtualEntries.js";
import type { VirtualEntriesController } from "../core/ui/VirtualEntries.js";

export interface ChatViewProps {
  /** 当前 entries/draft 所属的会话 id。 */
  sessionId: string;
  /** 期望显示的会话 id（通常来自选中会话）；不一致时拒绝渲染旧快照。 */
  expectedSessionId: string | null;
  entries: ChatEntry[];
  rebuiltRowIds?: ReadonlyMap<string, string>;
  error?: string | null;
  onReconnect?: () => void;
  onOpenPath?: (path: string) => void;
  /** 会话状态；未传入时按空闲处理。 */
  status?: SessionStatus;
  /** 传入时渲染底部输入区，排队提交等待权威确认。 */
  onSend?: (text: string, images?: ImageInput[], send?: PromptSendMode, blobs?: readonly Blob[]) => PromptSubmission | void;
  onStop?: () => void;
  /** 立即发送一条排队消息。 */
  onPromote?: (entryId: string) => void;
  /** 撤回一条排队消息。 */
  onWithdraw?: (entryId: string) => void;
  /** 快照里合并后的命令，传给底部输入区的命令面板。 */
  commands?: CommandInfo[];
  onRunCommand?: (name: string, args: string) => void;
  onOpenModel?: (anchor?: ModelAnchor, section?: "models") => void;
  onOpenThinking?: (anchor?: ModelAnchor) => void;
  contextUsage?: ContextUsage | null;
  /** 会话内正在运行的子代理；缺省或空名单时输入区上方不占位。 */
  subagents?: readonly SubagentInfo[];
  /** 当前会话的停止状态；`null` 表示没有待确认的停止请求。 */
  stopStatus?: StopStatus | null;
  /** 连接是否可用；不可用时禁用发送与停止。 */
  connected?: boolean;
}

export function ChatView({
  sessionId,
  expectedSessionId,
  entries,
  rebuiltRowIds,
  error = null,
  onReconnect,
  onOpenPath,
  status = "completed-read",
  onSend,
  onStop,
  commands,
  onRunCommand,
  onOpenModel,
  onOpenThinking,
  contextUsage,
  subagents,
  stopStatus = null,
  connected = true,
  onPromote,
  onWithdraw,
}: ChatViewProps) {
  const [openPath, setOpenPath] = useState<string | null>(null);
  const [openImage, setOpenImage] = useState<{ sessionId: string; source: string | Blob; alt: string; trigger: HTMLButtonElement } | null>(null);
  const closeImage = useCallback(() => setOpenImage(null), []);
  const handleOpenImage = useCallback((entryId: string, index: number, src: string, trigger: HTMLButtonElement) => {
    const source = src.startsWith("blob:") ? localImageBlobs(entryId)?.[index] ?? src : src;
    setOpenImage({ sessionId, source, alt: `图片 ${index + 1}`, trigger });
  }, [sessionId]);
  useLayoutEffect(closeImage, [sessionId, expectedSessionId, closeImage]);
  // 展开选择按会话与稳定条目 id 存在内存里：流式更新、虚拟行重挂、切换会话
  // 再返回（AppShell 会把 ChatView 移出树）都不丢。
  const expanded = useSyncExternalStore(
    subscribeChatDisclosure,
    () => chatDisclosureFor(sessionId),
  );
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const layoutRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const feed = scrollRef.current;
    const layout = layoutRef.current;
    if (feed === null || layout === null) return;
    const measure = () => {
      layout.style.setProperty("--mpi-chat-gutter", `${(feed.offsetWidth - feed.clientWidth) / 2}px`);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(feed);
    return () => observer.disconnect();
  }, [sessionId, expectedSessionId]);
  const virtualRef = useRef<VirtualEntriesController | null>(null);
  const onScroll = useScrollActivity(scrollRef, sessionId);

  const all = entries;
  const toggleRow = useCallback((id: string, open: boolean): void => {
    setChatDisclosure(sessionId, id, open);
  }, [sessionId]);
  // 实时补丁就地追加 entries，不能按数组引用缓存投影；每个轮次的投影在
  // projectChatRows 内按轮次与成员条目复用。
  const rows = projectChatRows(all, expanded);
  // 行模型里有、但滚出虚拟窗口没挂载的行：按 id 请求挂载，下一轮再对齐锚点。
  const revealRow = useCallback((id: string): boolean => {
    const index = rows.findIndex((row) => row.id === id);
    if (index < 0) return false;
    virtualRef.current?.revealIndex(index);
    return virtualRef.current !== null;
  }, [rows]);
  const last = all[all.length - 1];
  const { atBottom, scrollToBottom, contentResized, windowChanged, touchScrolling, isTouchScrolling } = useAutoScroll(
    scrollRef,
    [sessionId, all.length, last?.id, last?.text, last?.thinking],
    {
      revealRow,
      rebuiltRowIds,
      hasRow: (id) => rows.some((row) => row.id === id),
      cancelReveal: () => virtualRef.current?.cancelScroll(),
    },
  );

  const committedList = useRef<{ sessionId: string; virtual: boolean } | null>(null);
  const ordinaryRef = useRef<HTMLDivElement | null>(null);
  const [virtualSeed, setVirtualSeed] = useState<{ sessionId: string; measurements: VirtualItem[] } | null>(null);
  const snapshotMatches = expectedSessionId === null || sessionId === expectedSessionId;
  // 触屏结束前保留旧布局。阅读态下切换前最后提交一次普通列表，用实测行高初始化
  // 虚拟列表，避免初次对齐被估算出的底部夹住，丢掉阅读锚点。
  const previousList = committedList.current?.sessionId === sessionId ? committedList.current : null;
  const wantsVirtual = touchScrolling && previousList !== null ? previousList.virtual : all.length > VIRTUAL_THRESHOLD;
  const seed = virtualSeed?.sessionId === sessionId ? virtualSeed.measurements : undefined;
  const needsSeed = wantsVirtual && !atBottom && previousList?.virtual === false
    && ordinaryRef.current !== null && seed === undefined;
  const useVirtual = wantsVirtual && !needsSeed;
  useLayoutEffect(() => {
    committedList.current = snapshotMatches ? { sessionId, virtual: useVirtual } : null;
    if (needsSeed && ordinaryRef.current !== null) {
      const list = ordinaryRef.current;
      const { top, bottom } = list.getBoundingClientRect();
      const starts = Array.from(list.children, (row) => row.getBoundingClientRect().top - top);
      // 相邻行顶的距离包含普通行间距，对应虚拟行包裹元素内的底部留白。
      const measurements = rows.map(({ id }, index) => {
        const start = starts[index]!;
        const end = starts[index + 1] ?? bottom - top;
        return { key: id, index, start, end, size: end - start, lane: 0 };
      });
      setVirtualSeed({ sessionId, measurements });
    } else if (virtualSeed !== null) {
      setVirtualSeed(null);
    }
  }, [needsSeed, rows, sessionId, snapshotMatches, useVirtual, virtualSeed]);

  // 切换会话时无论之前是否上滚，都回到新会话的底部。
  const previousSession = useRef(sessionId);
  useEffect(() => {
    if (previousSession.current === sessionId) return;
    previousSession.current = sessionId;
    scrollToBottom();
  }, [sessionId, scrollToBottom]);

  const handleOpenPath = useCallback((path: string): void => {
    setOpenPath(path);
    onOpenPath?.(path);
  }, [onOpenPath]);

  // 切换会话的提交与快照更新之间可能有一帧错配：宁可先不渲染，
  // 也不要把旧快照挂到新会话头下面。hooks 必须始终调用，故在声明后返回。
  if (!snapshotMatches) return null;

  function handleSend(text: string, images?: ImageInput[], send?: PromptSendMode, blobs?: readonly Blob[]): PromptSubmission | void {
    // 发送新消息后恢复贴底（即使此前用户上滚）。
    scrollToBottom();
    return onSend?.(text, images, send, blobs);
  }

  const empty = all.length === 0;

  return (
    <div ref={layoutRef} className="relative flex h-full min-h-0 flex-col">
      <div className="relative min-h-0 flex-1">
        <div ref={scrollRef} onScroll={onScroll} data-testid="chat-scroll" role="region" aria-label="对话记录" tabIndex={0} className="mpi-scroll-y mpi-chat-feed h-full px-4 py-4">
          <div data-testid="chat-column" className="mx-auto w-full max-w-[var(--mpi-content-width)]">
            {empty ? (
              <p className="py-10 text-center text-sm text-neutral-500">开始新的对话</p>
            ) : useVirtual ? (
              <VirtualEntries
                rows={rows}
                sessionId={sessionId}
                {...(seed === undefined ? {} : { initialMeasurements: seed })}
                expanded={expanded}
                onToggle={toggleRow}
                copyAlwaysVisible={false}
                scrollRef={scrollRef}
                isTouchScrolling={isTouchScrolling}
                controllerRef={virtualRef}
                onOpenPath={handleOpenPath}
                onOpenImage={handleOpenImage}
                onContentResize={contentResized}
                onWindowChange={windowChanged}
                {...(onPromote === undefined ? {} : { onPromote })}
                {...(onWithdraw === undefined ? {} : { onWithdraw })}
              />
            ) : (
              <div ref={ordinaryRef} data-testid="chat-entries" className="space-y-3">
                {rows.map((row) => (
                  <div
                    key={row.id}
                    data-chat-row-id={row.id}
                    data-chat-parent-id={row.kind === "entry" ? row.processId : undefined}
                  >
                    <ChatRowView
                      row={row}
                      sessionId={sessionId}
                      expanded={expanded}
                      onToggle={toggleRow}
                      copyAlwaysVisible={false}
                      onOpenPath={handleOpenPath}
                      onOpenImage={handleOpenImage}
                      {...(onPromote === undefined ? {} : { onPromote })}
                      {...(onWithdraw === undefined ? {} : { onWithdraw })}
                    />
                  </div>
                ))}
              </div>
            )}

            {error !== null && error !== "" ? (
              <div
                role="alert"
                className="mt-3 flex items-start justify-between gap-3 rounded-md border border-red-900/70 bg-red-950/50 px-3 py-2 text-sm text-red-200"
              >
                <span className="min-w-0 whitespace-pre-wrap break-words">{error}</span>
                {onReconnect !== undefined ? (
                  <button
                    type="button"
                    onClick={onReconnect}
                    className="shrink-0 rounded border border-red-800 px-2 py-0.5 text-xs text-red-100 transition hover:bg-red-900"
                  >
                    重新连接
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        {atBottom ? null : (
          <button
            type="button"
            onClick={scrollToBottom}
            className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-neutral-700 bg-neutral-800/95 px-3 py-1 text-xs text-neutral-200 shadow-lg transition hover:bg-neutral-700"
          >
            回到底部
          </button>
        )}
      </div>

      {onSend === undefined ? null : (
        <div className="mpi-composer-dock flex min-h-0 flex-col border-t border-[var(--mpi-border)] bg-[var(--mpi-canvas)] px-[calc(1rem+var(--mpi-chat-gutter,0px))]">
          <div data-testid="composer-column" className="mx-auto flex min-h-0 w-full max-w-[var(--mpi-content-width)] flex-col">
            {subagents === undefined || subagents.length === 0 ? null : (
              <div className="pt-[11px] pb-[10px]">
                {/* 展开态是行的本地状态；换会话必须重挂，不能沿用上一个会话的展开选择。
                    key 与同级的 Composer 区分，避免同一父级下重复 key。 */}
                <SubagentActivity key={`subagents:${sessionId}`} subagents={subagents} />
              </div>
            )}
            <Composer
              key={sessionId}
              sessionId={sessionId}
              status={status}
              {...(contextUsage === undefined ? {} : { contextUsage })}
              {...(commands === undefined ? {} : { commands })}
              onSend={handleSend}
              onStop={onStop ?? (() => undefined)}
              stopStatus={stopStatus}
              connected={connected}
              {...(onRunCommand === undefined ? {} : { onRunCommand })}
              {...(onOpenModel === undefined ? {} : { onOpenModel })}
              {...(onOpenThinking === undefined ? {} : { onOpenThinking })}
            />
          </div>
        </div>
      )}

      {openImage?.sessionId === sessionId ? (
        <ImageLightbox source={openImage.source} alt={openImage.alt} trigger={openImage.trigger} fallbackFocus={scrollRef} onClose={closeImage} />
      ) : null}
      {openPath !== null ? <PathFloat path={openPath} onClose={() => setOpenPath(null)} /> : null}
    </div>
  );
}
