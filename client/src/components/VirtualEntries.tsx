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
  revealIndex(index: number): void;
  cancelScroll(): void;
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
  /** 实测行高、位置或渲染区间变化时通知调用方做贴底/锚点校正。 */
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

  // 测高只更新布局。滚动位置统一由 useAutoScroll 校正。
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false;

  const totalSize = virtualizer.getTotalSize();
  const items = virtualizer.getVirtualItems();
  // 等量增减也会改变中间行的位置，即使总高度和挂载区间都没变。
  const geometry = JSON.stringify(items.map(({ key, start, size }) => [key, start, size]));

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

  useEffect(() => {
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
    virtualizer.measure();
  }, [virtualizer]);

  useEffect(() => {
    onContentResize?.();
  }, [totalSize, geometry, onContentResize]);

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
