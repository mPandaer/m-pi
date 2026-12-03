import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ChatEntry } from "@shared/session.js";
import type { VirtualItem } from "@tanstack/react-virtual";
import {
  chatDisclosureFor,
  setChatDisclosure,
  subscribeChatDisclosure,
} from "../core/chat-disclosure.js";
import { projectPromptRows } from "../core/chat-rows.js";
import type { ChatRow, EntryRow } from "../core/chat-rows.js";
import { useAutoScroll } from "../core/hooks/useAutoScroll.js";
import { useScrollActivity } from "../core/hooks/useScrollActivity.js";
import { localImageBlobs } from "../core/session-images.js";
import { ChatRowView } from "../core/ui/ChatEntryView.js";
import { VirtualEntries, VIRTUAL_THRESHOLD } from "../core/ui/VirtualEntries.js";
import type { VirtualEntriesController } from "../core/ui/VirtualEntries.js";
import { ProcessCard } from "./ProcessCard.js";
import type { ImagePreview } from "./useTopLayer.js";

export interface ChatFeedProps {
  sessionId: string;
  entries: ChatEntry[];
  /**
   * 展开选择。与 `onToggle` 成对传入时由调用方持有（测试、未来的本地状态）；
   * 缺省时读取按会话保存在内存里的展开状态。
   */
  expanded?: ReadonlySet<string>;
  onToggle?(id: string, open: boolean): void;
  /** 立即发送一条排队消息。 */
  onPromote?: (entryId: string) => void;
  /** 撤回一条排队消息。 */
  onWithdraw?: (entryId: string) => void;
  /** 会话错误详情显示在对话流末尾。 */
  error?: string | null;
  onReconnect?(): void;
  /** 对话里的绝对路径：由壳层渲染路径 sheet。 */
  onOpenPath?(path: string): void;
  /** 点缩略图：由壳层把它作为顶层浮层里的图片预览打开。 */
  onOpenImage?(image: ImagePreview): void;
}

/**
 * 手机端对话流：一次提问一张执行过程卡（`projectPromptRows`），贴底跟随新内容，
 * 上滚阅读时保持锚点，回到底部由胶囊按钮触发。超过门槛换虚拟列表。
 * 大图预览不归这里管：点击交给壳层的顶层浮层，与其它浮层互斥。
 */
export function ChatFeed({
  sessionId,
  entries,
  expanded,
  onToggle,
  onPromote,
  onWithdraw,
  error = null,
  onReconnect,
  onOpenPath,
  onOpenImage,
}: ChatFeedProps) {
  const storedExpanded = useSyncExternalStore(
    subscribeChatDisclosure,
    () => chatDisclosureFor(sessionId),
  );
  const open = expanded ?? storedExpanded;
  const toggle = useCallback((id: string, next: boolean): void => {
    if (onToggle !== undefined) onToggle(id, next);
    else setChatDisclosure(sessionId, id, next);
  }, [onToggle, sessionId]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const onScroll = useScrollActivity(scrollRef, sessionId);
  const virtualRef = useRef<VirtualEntriesController | null>(null);

  const rows = projectPromptRows(entries, open);
  // 卡内步骤内联在执行卡里，不占主对话行；展开时才由投影产出。
  const displayRows: ChatRow[] = [];
  const stepsByCard = new Map<string, EntryRow[]>();
  for (const row of rows) {
    if (row.kind === "entry" && row.processId !== undefined) {
      const steps = stepsByCard.get(row.processId);
      if (steps === undefined) stepsByCard.set(row.processId, [row]);
      else steps.push(row);
      continue;
    }
    displayRows.push(row);
  }

  const revealRow = useCallback((id: string): boolean => {
    const index = displayRows.findIndex((row) => row.id === id);
    if (index < 0) return false;
    virtualRef.current?.revealIndex(index);
    return virtualRef.current !== null;
  }, [displayRows]);
  const last = entries[entries.length - 1];
  const { atBottom, scrollToBottom, contentResized, windowChanged, touchScrolling, isTouchScrolling } = useAutoScroll(
    scrollRef,
    [sessionId, entries.length, last?.id, last?.text, last?.thinking],
    {
      revealRow,
      hasRow: (id) => displayRows.some((row) => row.id === id),
      cancelReveal: () => virtualRef.current?.cancelScroll(),
    },
  );

  // 触屏持有滚动时保留旧布局；越过门槛那一下先量普通列表，再按实测行高交接虚拟列表。
  const committedList = useRef<{ sessionId: string; virtual: boolean } | null>(null);
  const ordinaryRef = useRef<HTMLDivElement | null>(null);
  const [virtualSeed, setVirtualSeed] = useState<{ sessionId: string; measurements: VirtualItem[] } | null>(null);
  const previousList = committedList.current?.sessionId === sessionId ? committedList.current : null;
  const wantsVirtual = touchScrolling && previousList !== null
    ? previousList.virtual
    : entries.length > VIRTUAL_THRESHOLD;
  const seed = virtualSeed?.sessionId === sessionId ? virtualSeed.measurements : undefined;
  const needsSeed = wantsVirtual && !atBottom && previousList?.virtual === false
    && ordinaryRef.current !== null && seed === undefined;
  const useVirtual = wantsVirtual && !needsSeed;
  useLayoutEffect(() => {
    committedList.current = { sessionId, virtual: useVirtual };
    if (needsSeed && ordinaryRef.current !== null) {
      const list = ordinaryRef.current;
      const { top, bottom } = list.getBoundingClientRect();
      const starts = Array.from(list.children, (row) => row.getBoundingClientRect().top - top);
      const measurements = displayRows.map(({ id }, index) => {
        const start = starts[index]!;
        const end = starts[index + 1] ?? bottom - top;
        return { key: id, index, start, end, size: end - start, lane: 0 };
      });
      setVirtualSeed({ sessionId, measurements });
    } else if (virtualSeed !== null) {
      setVirtualSeed(null);
    }
  }, [needsSeed, displayRows, sessionId, useVirtual, virtualSeed]);

  // 切换会话无论此前是否上滚，都回到新会话底部。
  const previousSession = useRef(sessionId);
  useEffect(() => {
    if (previousSession.current === sessionId) return;
    previousSession.current = sessionId;
    scrollToBottom();
  }, [sessionId, scrollToBottom]);

  // 大图预览属于壳层：这里只把缩略图、条目与触发元素交出去，切会话由壳层收尾。
  const handleOpenImage = useCallback(
    (entryId: string, index: number, src: string, trigger: HTMLButtonElement) => {
      if (onOpenImage === undefined) return;
      const source = src.startsWith("blob:") ? localImageBlobs(entryId)?.[index] ?? src : src;
      onOpenImage({ sessionId, source, alt: `图片 ${index + 1}`, entryId, index, trigger });
    },
    [onOpenImage, sessionId],
  );

  const renderRow = (row: ChatRow) => {
    if (row.kind === "process") {
      return (
        <ProcessCard
          row={row}
          steps={stepsByCard.get(row.id) ?? []}
          expanded={open}
          onToggle={toggle}
          {...(onOpenPath === undefined ? {} : { onOpenPath })}
        />
      );
    }
    return (
      <ChatRowView
        row={row}
        sessionId={sessionId}
        expanded={open}
        onToggle={toggle}
        copyAlwaysVisible
        largeTargets
        onOpenImage={handleOpenImage}
        {...(onOpenPath === undefined ? {} : { onOpenPath })}
        {...(onPromote === undefined ? {} : { onPromote })}
        {...(onWithdraw === undefined ? {} : { onWithdraw })}
      />
    );
  };

  const empty = entries.length === 0;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onScroll={onScroll}
        data-testid="mobile-chat-feed"
        role="region"
        aria-label="对话记录"
        tabIndex={0}
        className="mpi-scroll-y mpi-chat-feed min-h-0 flex-1 px-3.5 py-3"
      >
        <div className="w-full">
          {empty ? (
            <p className="py-10 text-center text-sm text-neutral-500">开始新的对话</p>
          ) : useVirtual ? (
            <VirtualEntries
              rows={displayRows}
              sessionId={sessionId}
              expanded={open}
              onToggle={toggle}
              scrollRef={scrollRef}
              {...(seed === undefined ? {} : { initialMeasurements: seed })}
              isTouchScrolling={isTouchScrolling}
              controllerRef={virtualRef}
              renderRow={renderRow}
              onContentResize={contentResized}
              onWindowChange={windowChanged}
            />
          ) : (
            <div ref={ordinaryRef} data-testid="chat-entries" className="space-y-3">
              {displayRows.map((row) => (
                <div
                  key={row.id}
                  data-chat-row-id={row.id}
                  data-chat-parent-id={row.kind === "entry" ? row.processId : undefined}
                >
                  {renderRow(row)}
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
              {onReconnect === undefined ? null : (
                <button
                  type="button"
                  onClick={onReconnect}
                  className="min-h-11 min-w-11 shrink-0 rounded border border-red-800 px-2 py-1 text-xs text-red-100 transition active:bg-red-900"
                >
                  重新连接
                </button>
              )}
            </div>
          ) : null}
        </div>
      </div>

      {atBottom ? null : (
        <button
          type="button"
          onClick={scrollToBottom}
          className="absolute bottom-3 left-1/2 flex min-h-11 -translate-x-1/2 items-center rounded-full border border-neutral-700 bg-neutral-800/95 px-4 text-xs text-neutral-200 shadow-lg transition active:bg-neutral-700"
        >
          回到底部
        </button>
      )}
    </div>
  );
}
