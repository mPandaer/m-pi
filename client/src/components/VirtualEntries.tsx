import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect } from "react";
import type { RefObject } from "react";
import type { ChatEntry } from "@shared/session.js";
import { ChatEntryView } from "./ChatEntryView.js";

/** 超过该条数启用虚拟滚动。 */
export const VIRTUAL_THRESHOLD = 200;

const ESTIMATED_ROW_HEIGHT = 96;

export interface VirtualEntriesProps {
  entries: ChatEntry[];
  /** ChatView 的滚动容器，虚拟列表与自动贴底共用。 */
  scrollRef: RefObject<HTMLElement | null>;
  onOpenPath?: (path: string) => void;
  /** 实测行高改变总高度时通知调用方，贴底时重新钉住底部。 */
  onContentResize?: () => void;
}

export function VirtualEntries({
  entries,
  scrollRef,
  onOpenPath,
  onContentResize,
}: VirtualEntriesProps) {
  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    overscan: 8,
    getItemKey: (index) => entries[index]?.id ?? index,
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
        const entry = entries[item.index];
        if (entry === undefined) return null;
        return (
          <div
            key={item.key}
            data-index={item.index}
            ref={virtualizer.measureElement}
            className="absolute left-0 top-0 w-full pb-3"
            style={{ transform: `translateY(${item.start}px)` }}
          >
            <ChatEntryView entry={entry} onOpenPath={onOpenPath} />
          </div>
        );
      })}
    </div>
  );
}
