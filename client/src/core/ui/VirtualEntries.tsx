import { elementScroll, useVirtualizer, type VirtualItem } from "@tanstack/react-virtual";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { ReactNode, RefObject } from "react";
import type { ChatRow } from "../chat-rows.js";
import { ChatRowView, type ChatRowViewProps } from "./ChatEntryView.js";

/** 超过该条数启用虚拟滚动；门槛按原始条目规模判断，不随折叠变化。 */
export const VIRTUAL_THRESHOLD = 200;

const ESTIMATED_ROW_HEIGHT = 96;

/** 让外层按稳定行 id 把未挂载的行滚进视口。 */
export interface VirtualEntriesController {
  revealIndex(index: number): void;
  cancelScroll(): void;
}

export interface VirtualEntriesProps {
  /** 与普通列表相同的投影行。 */
  rows: ChatRow[];
  sessionId: string;
  expanded: ReadonlySet<string>;
  onToggle(id: string, open: boolean): void;
  /** ChatView 的滚动容器，虚拟列表与自动贴底共用。 */
  scrollRef: RefObject<HTMLElement | null>;
  /** 普通列表切换时带入的行尺寸，保留实际滚动范围。 */
  initialMeasurements?: VirtualItem[];
  isTouchScrolling?: () => boolean;
  /** 外层按行 id 请求挂载时使用。 */
  controllerRef?: RefObject<VirtualEntriesController | null>;
  onOpenPath?: (path: string) => void;
  onOpenImage?: ChatRowViewProps["onOpenImage"];
  /** 实测行高、位置或行结构变化时通知调用方校正。 */
  onContentResize?: () => void;
  /** 仅窗口成员变化，用于完成待挂载锚点。 */
  onWindowChange?: () => void;
  /** 立即发送一条排队消息。 */
  onPromote?: (entryId: string) => void;
  /** 撤回一条排队消息。 */
  onWithdraw?: (entryId: string) => void;
  /** 自定义行渲染；缺省用桌面的 ChatRowView（手机端换成执行过程卡）。 */
  copyAlwaysVisible?: boolean;
  renderRow?: (row: ChatRow) => ReactNode;
}

export function VirtualEntries({
  rows,
  sessionId,
  expanded,
  onToggle,
  scrollRef,
  initialMeasurements,
  isTouchScrolling,
  controllerRef,
  onOpenPath,
  onOpenImage,
  onContentResize,
  onWindowChange,
  onPromote,
  onWithdraw,
  copyAlwaysVisible,
  renderRow,
}: VirtualEntriesProps) {
  const seeded = useRef(initialMeasurements !== undefined);
  const virtualizer = useVirtualizer({
    count: rows.length,
    ...(initialMeasurements === undefined ? {} : { initialMeasurementsCache: initialMeasurements }),
    getScrollElement: () => scrollRef.current,
    // 读取现有偏移以渲染初始窗口。所有虚拟化写入仍受触屏所有权约束。
    initialOffset: () => scrollRef.current?.scrollTop ?? 0,
    scrollToFn: (offset, options, instance) => {
      if (!isTouchScrolling?.()) elementScroll(offset, options, instance);
    },
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    overscan: 8,
    getItemKey: (index) => rows[index]?.id ?? index,
  });

  // 测高只更新布局。滚动位置统一由 useAutoScroll 校正。
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false;

  const totalSize = virtualizer.getTotalSize();
  const items = virtualizer.getVirtualItems();
  const previousLayout = useRef<{
    rows: ChatRow[];
    totalSize: number;
    itemsByKey: Map<VirtualItem["key"], { start: number; size: number }>;
  } | null>(null);

  const controller = useMemo<VirtualEntriesController>(() => ({
    revealIndex(index: number) {
      virtualizer.cancelScroll();
      const offset = virtualizer.getOffsetForIndex(index, "start")?.[0];
      const element = scrollRef.current;
      // 单次定位只是为了把行挂载。后续校正由 hook 依据真实行位置完成。
      if (element !== null && offset !== undefined) element.scrollTop = offset;
    },
    cancelScroll: virtualizer.cancelScroll,
  }), [scrollRef, virtualizer]);

  // 首次提交时父组件的布局校正就可能需要按 id 挂载锚点。
  useLayoutEffect(() => {
    if (controllerRef === undefined) return;
    controllerRef.current = controller;
    return () => {
      controller.cancelScroll();
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, [controller, controllerRef]);

  // 首帧挂载时滚动容器的 ref 还没挂上（React 先跑子组件的 layout effect），
  // 虚拟列表会按 0 高度算出空区间；主动测量一次触发重渲染，长会话直接打开也能出首批行。
  useEffect(() => {
    // 清除缓存会让刚交接的实测高度退回估算值。
    if (!seeded.current) virtualizer.measure();
  }, [virtualizer]);

  useEffect(() => {
    const previous = previousLayout.current;
    const itemsByKey = new Map(items.map(({ key, start, size }) => [key, { start, size }]));
    previousLayout.current = { rows, totalSize, itemsByKey };
    // 整段行模型只在输入变更时比较。滚动只比较当前和上一帧的挂载项。
    const structureChanged = previous === null || (rows !== previous.rows && (
      rows.length !== previous.rows.length || rows.some((row, index) => row.id !== previous.rows[index]?.id)
    ));
    // 等量增减时总高不变，比较仍挂载的同一行以检测位置和尺寸变化。
    const geometryChanged = previous !== null && items.some(({ key, start, size }) => {
      const before = previous.itemsByKey.get(key);
      return before !== undefined && (before.start !== start || before.size !== size);
    });
    if (structureChanged || totalSize !== previous?.totalSize || geometryChanged) {
      onContentResize?.();
    } else if (items.length !== previous.itemsByKey.size || items.some(({ key }) => !previous.itemsByKey.has(key))) {
      onWindowChange?.();
    }
  }, [items, totalSize, rows, onContentResize, onWindowChange]);

  return (
    <div
      data-testid="virtual-entries"
      className="relative w-full"
      style={{ height: `${totalSize}px` }}
    >
      {items.map((item) => {
        const row = rows[item.index];
        if (row === undefined) return null;
        return (
          <div
            key={item.key}
            data-index={item.index}
            data-chat-row-id={row.id}
            data-chat-parent-id={row.kind === "entry" ? row.processId : undefined}
            ref={virtualizer.measureElement}
            className="absolute left-0 top-0 w-full pb-3"
            style={{ transform: `translateY(${item.start}px)` }}
          >
            {renderRow === undefined ? (
              <ChatRowView
                row={row}
                sessionId={sessionId}
                expanded={expanded}
                onToggle={onToggle}
                {...(copyAlwaysVisible === undefined ? {} : { copyAlwaysVisible })}
                {...(onOpenPath === undefined ? {} : { onOpenPath })}
                {...(onOpenImage === undefined ? {} : { onOpenImage })}
                {...(onPromote === undefined ? {} : { onPromote })}
                {...(onWithdraw === undefined ? {} : { onWithdraw })}
              />
            ) : renderRow(row)}
          </div>
        );
      })}
    </div>
  );
}
