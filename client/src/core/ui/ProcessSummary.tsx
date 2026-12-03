import type { ChatEntry } from "@shared/session.js";
import { assistantTextInProcess } from "../chat-rows.js";
import type { ProcessRow } from "../chat-rows.js";
import { DisclosureIcon } from "./DisclosureIcon.js";
import { Markdown } from "./Markdown.js";
import { ToolCard } from "./ToolCard.js";

export interface ProcessSummaryProps {
  row: ProcessRow;
  onToggle(open: boolean): void;
}

/**
 * 一轮运行的执行过程摘要：默认收起，只占一行。
 * 展开后思考、进度文字与工具以子行形式跟在摘要后面。
 */
export function ProcessSummary({ row, onToggle }: ProcessSummaryProps) {
  const parts: Array<{ text: string; failed?: boolean }> = [];
  if (row.progress !== null) parts.push({ text: row.progress });
  if (row.toolCount > 0) parts.push({ text: `${row.toolCount} 次工具调用` });
  if (row.failedCount > 0) parts.push({ text: `${row.failedCount} 次失败`, failed: true });

  return (
    <div className="overflow-hidden rounded-lg border border-[var(--mpi-border)] bg-[var(--mpi-surface)]">
      <button
        type="button"
        aria-expanded={row.expanded}
        onClick={() => onToggle(!row.expanded)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-[var(--mpi-muted)] transition hover:bg-[var(--mpi-raised)] hover:text-[var(--mpi-strong)]"
      >
        <DisclosureIcon />
        <span className="shrink-0 font-medium text-[var(--mpi-strong)]">执行过程</span>
        {parts.map((part) => (
          <span
            key={part.text}
            className={`min-w-0 truncate ${part.failed === true ? "text-red-300" : ""}`}
          >
            · {part.text}
          </span>
        ))}
      </button>
    </div>
  );
}

export interface ProcessEntryDetailProps {
  entry: ChatEntry;
  /** 工具卡的展开选择由外层保存。 */
  expanded: boolean;
  onToggle(open: boolean): void;
  onOpenPath?: (path: string) => void;
  /**
   * 按提问合并的投影只把过渡正文放进卡内，此时子行正文都该显示；
   * 逐轮投影里最终答复留在主对话，只补思考。
   */
  showTransitionText?: boolean;
}

/** 执行过程里的子行：思考、调用工具前的进度文字，或一张可控的工具卡。 */
export function ProcessEntryDetail({
  entry,
  expanded,
  onToggle,
  onOpenPath,
  showTransitionText = false,
}: ProcessEntryDetailProps) {
  if (entry.type === "tool") {
    return (
      <ToolCard
        entry={entry}
        expanded={expanded}
        onExpandedChange={onToggle}
        {...(onOpenPath === undefined ? {} : { onOpenPath })}
      />
    );
  }
  return (
    <div className="space-y-1.5">
      {entry.thinking !== undefined && entry.thinking !== "" ? (
        <div>
          <p className="text-xs text-[var(--mpi-muted)]">思考</p>
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere] text-xs leading-relaxed text-neutral-400">
            {entry.thinking}
          </p>
        </div>
      ) : null}
      {entry.text !== "" && (showTransitionText || assistantTextInProcess(entry)) ? (
        <Markdown text={entry.text} onOpenPath={onOpenPath} />
      ) : null}
    </div>
  );
}
