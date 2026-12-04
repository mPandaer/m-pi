import { useState } from "react";
import type { JSX } from "react";
import type { SubagentInfo } from "@shared/session.js";
import { chipTexts } from "../core/subagent-chips.js";
import { ICON_PROPS, LoaderCircle } from "../core/ui/icons.js";

export interface SubagentHintProps {
  subagents: readonly SubagentInfo[];
}

/**
 * 输入区上方的子代理提示行：转动的运行标记 + `N 个运行中 · 名字`。
 * 收起时单行截断、不折行；点一下换成换行展开全部名字。
 * 它只回答「会话里几个并行任务在跑」，与执行卡（本轮进度）职责分开。
 */
export function SubagentHint({ subagents }: SubagentHintProps): JSX.Element | null {
  const [expanded, setExpanded] = useState(false);
  if (subagents.length === 0) return null;
  const names = chipTexts(subagents);

  return (
    <button
      type="button"
      data-testid="subagent-hint"
      aria-expanded={expanded}
      aria-label={`${names.length} 个子代理运行中：${names.join("、")}`}
      onClick={() => setExpanded((value) => !value)}
      className="flex min-h-11 w-full min-w-0 items-center gap-1.5 rounded px-1 py-1 text-left text-[11.5px] leading-[18px] text-[var(--mpi-muted)] active:bg-[var(--mpi-hover)]"
    >
      <span aria-hidden="true" className="flex shrink-0 items-center text-[var(--mpi-focus)]">
        <LoaderCircle {...ICON_PROPS} size={13} className="animate-spin" data-icon="running" />
      </span>
      <span className="shrink-0 text-[var(--mpi-strong)]">{names.length} 个运行中</span>
      <span aria-hidden="true" className="shrink-0">·</span>
      <span
        className={`min-w-0 flex-1 text-[var(--mpi-text)] ${expanded ? "whitespace-normal [overflow-wrap:anywhere]" : "truncate"}`}
      >
        {names.join("、")}
      </span>
    </button>
  );
}
