import { useCallback, useEffect, useState } from "react";
import type { Project, SessionSummary } from "@shared/types.js";

/** 对话流交给壳层打开的大图：图片层需要的全部信息（含关闭后要还原焦点的缩略图）。 */
export interface ImagePreview {
  /** 打开预览的会话；换走会话时预览跟着收起。 */
  sessionId: string;
  source: string | Blob;
  alt: string;
  entryId: string;
  index: number;
  trigger: HTMLButtonElement;
}

/**
 * 手机壳的顶层浮层：同一时刻只有一个。
 * 扩展请求（`ExtensionSheet`）优先级最高 —— 它到达时其它浮层收起，它在队列里时也拒绝打开新的浮层；
 * 否则两层同时挂在文档上，Tab 焦点被抢、同一次 Esc 被消费两遍。
 * 路径 sheet 与图片预览同样独占这一层：它们打开时其它浮层不接手，先关掉再开下一层。
 */
export type TopLayer =
  | { kind: "none" }
  | { kind: "session-actions"; session: SessionSummary }
  | { kind: "project-actions"; project: Project }
  | { kind: "project-picker" }
  | { kind: "model" }
  | { kind: "palette"; sessionId: string }
  | { kind: "add-project" }
  | { kind: "path"; path: string }
  | ({ kind: "image" } & ImagePreview)
  | { kind: "logout" };

export const NO_TOP_LAYER: TopLayer = { kind: "none" };

export interface TopLayerControl {
  /** 当前可渲染的浮层；扩展请求挡在前面时恒为 `none`。 */
  layer: TopLayer;
  /**
   * 打开浮层；扩展请求挡在前面时忽略，路径 sheet 或图片预览打开时也忽略（先关掉再开下一层）。
   * 收起走 `close`，这里不接受显式传 `none`。
   */
  open(next: Exclude<TopLayer, { kind: "none" }>): void;
  close(): void;
  closePalette(): void;
}

/**
 * `blocked` 为真（有待回答的扩展请求）时，打开浮层的请求被拒绝，已打开的浮层由 effect 清掉，
 * 所以回答完、队列变空之后它不会自己冒回来。
 */
export function useTopLayer(blocked: boolean): TopLayerControl {
  const [layer, setLayer] = useState<TopLayer>(NO_TOP_LAYER);

  useEffect(() => {
    if (blocked) setLayer(NO_TOP_LAYER);
  }, [blocked]);

  const open = useCallback<TopLayerControl["open"]>((next) => {
    if (blocked) return;
    // 路径 sheet 与图片预览自带遮罩，只读内容不该被下一层直接顶掉；关掉它才能继续操作。
    setLayer((current) => {
      if (current.kind === "path" || current.kind === "image") return current;
      // 移动文本光标只触发非模态面板，不能抢走其他浮层。
      if (next.kind === "palette" && current.kind !== "none") return current;
      return next;
    });
  }, [blocked]);

  // 关闭函数保持引用稳定：浮层的卸载逻辑把它放进 effect 依赖，变引用会反复重挂。
  const close = useCallback(() => setLayer(NO_TOP_LAYER), []);
  const closePalette = useCallback(() => {
    setLayer((current) => current.kind === "palette" ? NO_TOP_LAYER : current);
  }, []);

  return {
    // 渲染处同样按 blocked 互斥，盖住上面这个 effect 执行前的那一帧。
    layer: blocked ? NO_TOP_LAYER : layer,
    open,
    close,
    closePalette,
  };
}
