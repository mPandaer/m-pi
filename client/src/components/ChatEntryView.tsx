import { DisclosureIcon } from "./DisclosureIcon.js";
import { memo, useCallback, useState } from "react";
import type { ChatEntry } from "@shared/session.js";
import type { ChatRow } from "../lib/chat-rows.js";
import { CopyButton, type CopyState } from "./CopyButton.js";
import { Markdown } from "./Markdown.js";
import { ProcessEntryDetail, ProcessSummary } from "./ProcessSummary.js";
import { ToolCard } from "./ToolCard.js";

export interface ChatEntryViewProps {
  entry: ChatEntry;
  onOpenPath?: (path: string) => void;
  /** 思考已归入执行过程时，正文里不再重复展示。 */
  showThinking?: boolean;
  /** 工具卡的展开选择；传入后由外部保存。 */
  toolExpanded?: boolean;
  onToolToggle?: (open: boolean) => void;
}

function UserBubble({ entry }: { entry: ChatEntry }) {
  const [failed, setFailed] = useState(false);
  const handleCopyStateChange = useCallback((state: CopyState) => setFailed(state === "failed"), []);

  return (
    <div className="flex flex-col items-end">
      <article className="group relative ml-auto w-fit max-w-[90%] rounded-xl border border-[var(--mpi-bubble-border)] bg-[var(--mpi-bubble)] px-3 py-2">
        <div className="whitespace-pre-wrap [overflow-wrap:anywhere] text-sm text-[var(--mpi-strong)]">{entry.text}</div>
        <div
          data-testid="user-copy"
          className="absolute top-1/2 -translate-y-1/2 whitespace-nowrap opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
          style={{ right: "calc(100% + 6px)" }}
        >
          <CopyButton text={entry.text} label="复制消息" onStateChange={handleCopyStateChange} />
        </div>
      </article>
      {failed ? (
        <span
          data-testid="copy-failure"
          className="pointer-events-none mt-1 whitespace-nowrap rounded border border-red-900/50 bg-red-950/80 px-1.5 py-0.5 text-xs text-red-300"
        >
          复制失败
        </span>
      ) : null}
    </div>
  );
}

export const ChatEntryView = memo(function ChatEntryView({
  entry,
  onOpenPath,
  showThinking = true,
  toolExpanded,
  onToolToggle,
}: ChatEntryViewProps) {
  switch (entry.type) {
    case "user":
      return <UserBubble entry={entry} />;

    case "assistant":
      return (
        <article className="group relative px-1 py-1">
          {showThinking && entry.thinking !== undefined && entry.thinking !== "" ? (
            <details className="mb-2 rounded-lg border border-[var(--mpi-border)] bg-[var(--mpi-surface)]">
              <summary className="mpi-disclosure-summary flex cursor-pointer items-center gap-2 px-3 py-1.5 text-xs text-[var(--mpi-muted)] hover:text-[var(--mpi-strong)]">
                <DisclosureIcon />
                思考过程
              </summary>
              <div className="whitespace-pre-wrap [overflow-wrap:anywhere] border-t border-[var(--mpi-border)] px-3 py-2 text-xs leading-relaxed text-neutral-400">
                {entry.thinking}
              </div>
            </details>
          ) : null}
          {entry.text !== "" ? <Markdown text={entry.text} onOpenPath={onOpenPath} /> : null}
          <div className="absolute right-1 top-1 opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
            <CopyButton text={entry.text} label="复制回复" />
          </div>
        </article>
      );

    case "tool":
      return (
        <ToolCard
          entry={entry}
          {...(onOpenPath === undefined ? {} : { onOpenPath })}
          {...(toolExpanded === undefined ? {} : { expanded: toolExpanded })}
          {...(onToolToggle === undefined ? {} : { onExpandedChange: onToolToggle })}
        />
      );

    case "system":
      return (
        <div
          role="status"
          className="rounded border-l-2 border-[var(--mpi-border)] bg-neutral-900/40 px-3 py-1.5 text-xs text-neutral-400"
        >
          <span className="mr-2 text-neutral-600">系统</span>
          <span className="whitespace-pre-wrap break-words">{entry.text}</span>
        </div>
      );

    case "compaction":
      return (
        <div role="separator" className="flex items-center gap-3 py-2 text-xs text-neutral-500">
          <span className="h-px flex-1 bg-neutral-800" />
          <span>上下文已压缩</span>
          <span className="h-px flex-1 bg-neutral-800" />
        </div>
      );

    default:
      return null;
  }
});

export interface ChatRowViewProps {
  row: ChatRow;
  expanded: ReadonlySet<string>;
  /** 保存展开选择：参数是要切换的行/条目 id 与目标状态。 */
  onToggle(id: string, open: boolean): void;
  onOpenPath?: (path: string) => void;
}

/** 渲染一行：执行过程摘要、过程子行、运行状态记录，或普通条目。 */
export function ChatRowView({ row, expanded, onToggle, onOpenPath }: ChatRowViewProps) {
  if (row.kind === "process") {
    return <ProcessSummary row={row} onToggle={(open) => onToggle(row.id, open)} />;
  }

  if (row.kind === "interruption") {
    return (
      <div
        role="status"
        className="rounded border-l-2 border-[var(--mpi-border)] bg-[var(--mpi-surface)] px-3 py-1.5 text-xs text-[var(--mpi-muted)]"
      >
        {row.state === "stopped" ? "已停止" : "已中断"}
      </div>
    );
  }

  if (row.processId !== undefined) {
    return (
      <div className="ml-2 border-l border-[var(--mpi-border)] pl-3">
        <ProcessEntryDetail
          entry={row.entry}
          expanded={expanded.has(row.entry.id)}
          onToggle={(open) => onToggle(row.entry.id, open)}
          {...(onOpenPath === undefined ? {} : { onOpenPath })}
        />
      </div>
    );
  }

  return (
    <ChatEntryView
      entry={row.entry}
      {...(onOpenPath === undefined ? {} : { onOpenPath })}
      showThinking={row.thinkingInProcess !== true}
      toolExpanded={expanded.has(row.entry.id)}
      onToolToggle={(open) => onToggle(row.entry.id, open)}
    />
  );
}
