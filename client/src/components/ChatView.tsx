import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ChatEntry, CommandInfo, SessionStatus } from "@shared/session.js";
import { useScrollActivity } from "../hooks/useScrollActivity.js";
import { useAutoScroll } from "../hooks/useAutoScroll.js";
import {
  chatDisclosureFor,
  setChatDisclosure,
  subscribeChatDisclosure,
} from "../lib/chat-disclosure.js";
import { projectChatRows } from "../lib/chat-rows.js";
import type { StopStatus } from "../store/session.js";
import { ChatRowView } from "./ChatEntryView.js";
import { Composer } from "./Composer.js";
import { PathFloat } from "./PathFloat.js";
import type { ModelAnchor } from "./ModelPicker.js";
import { VirtualEntries, VIRTUAL_THRESHOLD } from "./VirtualEntries.js";
import type { VirtualEntriesController } from "./VirtualEntries.js";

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
  /** 传入时在底部渲染输入区；返回 false 表示消息未真正发出。 */
  onSend?: (text: string) => boolean | void;
  onStop?: () => void;
  /** 快照里合并后的命令，传给底部输入区的命令面板。 */
  commands?: CommandInfo[];
  onRunCommand?: (name: string, args: string) => void;
  onOpenModel?: (anchor?: ModelAnchor) => void;
  onOpenThinking?: (anchor?: ModelAnchor) => void;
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
  stopStatus = null,
  connected = true,
}: ChatViewProps) {
  const [openPath, setOpenPath] = useState<string | null>(null);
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
  const snapshotMatches = expectedSessionId === null || sessionId === expectedSessionId;
  // 普通列表和虚拟列表的相同像素偏移可能对应不同行。保留当前布局，
  // 直到 hook 在旧布局上确定阅读锚点或贴底状态，再由新列表完成对齐。
  const useVirtual = touchScrolling && committedList.current?.sessionId === sessionId
    ? committedList.current.virtual
    : all.length > VIRTUAL_THRESHOLD;
  useLayoutEffect(() => {
    committedList.current = snapshotMatches ? { sessionId, virtual: useVirtual } : null;
  }, [sessionId, snapshotMatches, useVirtual]);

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

  function handleSend(text: string): boolean | void {
    // 发送新消息后恢复贴底（即使此前用户上滚）。
    scrollToBottom();
    return onSend?.(text);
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
                expanded={expanded}
                onToggle={toggleRow}
                scrollRef={scrollRef}
                isTouchScrolling={isTouchScrolling}
                controllerRef={virtualRef}
                onOpenPath={handleOpenPath}
                onContentResize={contentResized}
                onWindowChange={windowChanged}
              />
            ) : (
              <div data-testid="chat-entries" className="space-y-3">
                {rows.map((row) => (
                  <div
                    key={row.id}
                    data-chat-row-id={row.id}
                    data-chat-parent-id={row.kind === "entry" ? row.processId : undefined}
                  >
                    <ChatRowView
                      row={row}
                      expanded={expanded}
                      onToggle={toggleRow}
                      onOpenPath={handleOpenPath}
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
        <div className="border-t border-[var(--mpi-border)] bg-[var(--mpi-canvas)] px-[calc(1rem+var(--mpi-chat-gutter,0px))]">
          <div data-testid="composer-column" className="mx-auto w-full max-w-[var(--mpi-content-width)]">
            <Composer
              key={sessionId}
              sessionId={sessionId}
              status={status}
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

      {openPath !== null ? <PathFloat path={openPath} onClose={() => setOpenPath(null)} /> : null}
    </div>
  );
}
