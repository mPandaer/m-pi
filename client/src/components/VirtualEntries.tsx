import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo } from "react";
import type { RefObject } from "react";
import type { ChatRow } from "../lib/chat-rows.js";
import { ChatRowView } from "./ChatEntryView.js";

/** 超过该条数启用虚拟滚动；门槛按原始条目规模判断，不随折叠变化。 */
export const VIRTUAL_THRESHOLD = 200;

const ESTIMATED_ROW_HEIGHT = 96;

/** 让外层按稳定行 id 把未挂载的行滚进视口。 */
export interface VirtualEntriesController {
  scrollToIndex(index: number): void;
}

export interface VirtualEntriesProps {
  /** 与普通列表相同的投影行。 */
  rows: ChatRow[];
  expanded: ReadonlySet<string>;
  onToggle(id: string, open: boolean): void;
  /** ChatView 的滚动容器，虚拟列表与自动贴底共用。 */
  scrollRef: RefObject<HTMLElement | null>;
  /** 外层按行 id 请求挂载时使用。 */
  controllerRef?: RefObject<VirtualEntriesController | null>;
  onOpenPath?: (path: string) => void;
  /** 实测行高改变总高度、或渲染区间变化时通知调用方做贴底/锚点校正。 */
  onContentResize?: () => void;
}

export function VirtualEntries({
  rows,
  expanded,
  onToggle,
  scrollRef,
  controllerRef,
  onOpenPath,
  onContentResize,
}: VirtualEntriesProps) {
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    overscan: 8,
    getItemKey: (index) => rows[index]?.id ?? index,
  });

  const totalSize = virtualizer.getTotalSize();
  const items = virtualizer.getVirtualItems();
  // 渲染区间（而不是整个 items 数组）变化才需要重新校正：滚动或测高都会改变它。
  const range = `${items[0]?.key ?? ""}~${items[items.length - 1]?.key ?? ""}#${items.length}`;

  const controller = useMemo<VirtualEntriesController>(() => ({
    scrollToIndex: (index: number) => virtualizer.scrollToIndex(index, { align: "start" }),
  }), [virtualizer]);

  useEffect(() => {
    if (controllerRef === undefined) return;
    controllerRef.current = controller;
    return () => {
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, [controller, controllerRef]);

  // 首帧挂载时滚动容器的 ref 还没挂上（React 先跑子组件的 layout effect），
  // 虚拟列表会按 0 高度算出空区间；主动测量一次触发重渲染，长会话直接打开也能出首批行。
  useEffect(() => {
    virtualizer.measure();
  }, [virtualizer]);

  useEffect(() => {
    onContentResize?.();
  }, [totalSize, range, onContentResize]);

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
            <ChatRowView
              row={row}
              expanded={expanded}
              onToggle={onToggle}
              {...(onOpenPath === undefined ? {} : { onOpenPath })}
            />
          </div>
        );
      })}
    </div>
  );
}
