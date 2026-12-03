import { useEffect, useState } from "react";
import type { Project, SessionSummary } from "@shared/types.js";

/**
 * 手机壳的顶层浮层：同一时刻只有一个。
 * 扩展请求（`ExtensionSheet`）优先级最高 —— 它到达时其它浮层收起，它在队列里时也拒绝打开新的浮层；
 * 否则两层同时挂在文档上，Tab 焦点被抢、同一次 Esc 被消费两遍。
 */
export type TopLayer =
  | { kind: "none" }
  | { kind: "session-actions"; session: SessionSummary }
  | { kind: "project-actions"; project: Project }
  | { kind: "project-picker" }
  | { kind: "model" }
  | { kind: "logout" };

export const NO_TOP_LAYER: TopLayer = { kind: "none" };

export interface TopLayerControl {
  /** 当前可渲染的浮层；扩展请求挡在前面时恒为 `none`。 */
  layer: TopLayer;
  /** 打开浮层；扩展请求挡在前面时忽略。收起走 `close`，这里不接受显式传 `none`。 */
  open(next: Exclude<TopLayer, { kind: "none" }>): void;
  close(): void;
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

  return {
    // 渲染处同样按 blocked 互斥，盖住上面这个 effect 执行前的那一帧。
    layer: blocked ? NO_TOP_LAYER : layer,
    open(next) {
      if (blocked) return;
      setLayer(next);
    },
    close() {
      setLayer(NO_TOP_LAYER);
    },
  };
}
