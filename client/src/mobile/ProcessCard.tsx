import type { ReactNode } from "react";
import type { ChatEntry } from "@shared/session.js";
import { readToolResult } from "@shared/tool-result.js";
import type { EntryRow, ProcessRow } from "../core/chat-rows.js";
import { Check, ChevronRight, ICON_PROPS, LoaderCircle, X } from "../core/ui/icons.js";
import { ProcessEntryDetail } from "../core/ui/ProcessSummary.js";

export interface ProcessCardProps {
  row: ProcessRow;
  /** 展开后的卡内步骤；收起时为空。 */
  steps: readonly EntryRow[];
  /** 按会话保存的展开选择：卡本身与卡内工具卡共用。 */
  expanded: ReadonlySet<string>;
  onToggle(id: string, open: boolean): void;
  onOpenPath?: (path: string) => void;
}

function isActive(state: ProcessRow["state"]): boolean {
  return state === "running" || state === "stopping";
}

/** 卡头只回答「执行到哪一步」：运行中给状态与此刻活动，结束后收成结论。 */
function titleOf(row: ProcessRow): string {
  switch (row.state) {
    case "running":
    case "stopping":
      return "执行中";
    case "stopped":
      return "已停止";
    case "interrupted":
      return "已中断";
    case "error":
      return "执行出错";
    default:
      return "执行完成";
  }
}

const RUNNING_MARKER = <LoaderCircle {...ICON_PROPS} size={12} className="animate-spin" data-icon="running" />;
const DONE_MARKER = <Check {...ICON_PROPS} size={12} data-icon="done" />;
const FAILED_MARKER = <X {...ICON_PROPS} size={12} data-icon="failed" />;

function stepMarker(entry: ChatEntry): { marker: ReactNode; className: string } {
  if (entry.type === "tool") {
    if (entry.toolPhase === "running" || entry.toolPhase === "declared") {
      return { marker: RUNNING_MARKER, className: "text-[var(--mpi-focus)]" };
    }
    if (readToolResult(entry).failed) return { marker: FAILED_MARKER, className: "text-[var(--mpi-danger)]" };
    return { marker: DONE_MARKER, className: "text-emerald-400" };
  }
  if (entry.type === "assistant" && entry.pending === true) {
    return { marker: RUNNING_MARKER, className: "text-[var(--mpi-focus)]" };
  }
  return { marker: DONE_MARKER, className: "text-emerald-400" };
}

/**
 * 手机端的执行过程卡：一次提问一张，默认收起成一行。
 * 运行中随工具切换原地更新活动文案（高度不变），完成后原地变成淡色一行，
 * 展开是跨轮次按时间序合并的逐步清单。不显示步骤计数。
 */
export function ProcessCard({ row, steps, expanded, onToggle, onOpenPath }: ProcessCardProps) {
  const active = isActive(row.state);
  const title = titleOf(row);
  const activity = active ? row.progress : null;

  return (
    <div className="overflow-hidden rounded-xl border border-[var(--mpi-border)] bg-[var(--mpi-surface)]">
      <button
        type="button"
        aria-expanded={row.expanded}
        onClick={() => onToggle(row.id, !row.expanded)}
        className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left transition active:bg-[var(--mpi-raised)]"
      >
        <span
          aria-hidden="true"
          className={`flex shrink-0 items-center ${active ? "text-[var(--mpi-focus)]" : "text-[var(--mpi-muted)]"}`}
        >
          {active
            ? <LoaderCircle {...ICON_PROPS} size={13} className="animate-spin" data-icon="running" />
            : <Check {...ICON_PROPS} size={13} data-icon="done" />}
        </span>
        <span className={`shrink-0 text-sm ${active ? "text-[var(--mpi-strong)]" : "text-[var(--mpi-muted)]"}`}>
          {title}
        </span>
        {activity === null ? null : (
          <>
            <span aria-hidden="true" className="shrink-0 text-sm text-[var(--mpi-muted)]">·</span>
            <span className="min-w-0 flex-1 truncate whitespace-nowrap text-sm text-[var(--mpi-text)]">
              {activity}
            </span>
          </>
        )}
        <span aria-hidden="true" className={`ml-auto flex shrink-0 items-center text-[var(--mpi-muted)] transition-transform ${row.expanded ? "rotate-90" : ""}`}>
          <ChevronRight {...ICON_PROPS} size={14} data-icon="expand" />
        </span>
      </button>
      {row.expanded ? (
        <ol className="border-t border-[var(--mpi-border)] py-1">
          {steps.length === 0 ? (
            <li className="px-3 py-2 text-xs text-[var(--mpi-muted)]">没有可显示的步骤</li>
          ) : steps.map((step, index) => {
            const { entry } = step;
            const { marker, className } = stepMarker(entry);
            return (
              <li key={`${entry.id}:${index}`} className="flex gap-2 px-3 py-1.5">
                <span aria-hidden="true" className={`flex shrink-0 items-center pt-1 ${className}`}>{marker}</span>
                <div className="min-w-0 flex-1">
                  <ProcessEntryDetail
                    entry={entry}
                    expanded={expanded.has(entry.id)}
                    onToggle={(open) => onToggle(entry.id, open)}
                    showTransitionText={step.thinkingOnly !== true}
                    {...(onOpenPath === undefined ? {} : { onOpenPath })}
                  />
                </div>
              </li>
            );
          })}
        </ol>
      ) : null}
    </div>
  );
}
