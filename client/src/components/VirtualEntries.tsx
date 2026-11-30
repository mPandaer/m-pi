import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect } from "react";
import type { RefObject } from "react";
import type { ChatRow } from "../lib/chat-rows.js";
import { ChatRowView } from "./ChatEntryView.js";

/** 超过该条数启用虚拟滚动；门槛按原始条目规模判断，不随折叠变化。 */
export const VIRTUAL_THRESHOLD = 200;

const ESTIMATED_ROW_HEIGHT = 96;

export interface VirtualEntriesProps {
  /** 与普通列表相同的投影行。 */
  rows: ChatRow[];
  expanded: ReadonlySet<string>;
  onToggle(id: string, open: boolean): void;
  /** ChatView 的滚动容器，虚拟列表与自动贴底共用。 */
  scrollRef: RefObject<HTMLElement | null>;
  onOpenPath?: (path: string) => void;
  /** 实测行高改变总高度时通知调用方，贴底时重新钉住底部。 */
  onContentResize?: () => void;
}

export function VirtualEntries({
  rows,
  expanded,
  onToggle,
  scrollRef,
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

  useEffect(() => {
    onContentResize?.();
  }, [totalSize, onContentResize]);

  return (
    <div
      data-testid="virtual-entries"
      className="relative w-full"
      style={{ height: `${totalSize}px` }}
    >
      {virtualizer.getVirtualItems().map((item) => {
        const row = rows[item.index];
        if (row === undefined) return null;
        return (
          <div
            key={item.key}
            data-index={item.index}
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
