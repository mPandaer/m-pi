import { DisclosureIcon } from "./DisclosureIcon.js";
import { memo } from "react";
import type { ChatEntry } from "@shared/session.js";
import { CopyButton } from "./CopyButton.js";
import { Markdown } from "./Markdown.js";
import { ToolCard } from "./ToolCard.js";

export interface ChatEntryViewProps {
  entry: ChatEntry;
  onOpenPath?: (path: string) => void;
}

export const ChatEntryView = memo(function ChatEntryView({ entry, onOpenPath }: ChatEntryViewProps) {
  switch (entry.type) {
    case "user":
      return (
        <article className="group ml-auto flex w-fit max-w-[90%] items-start gap-2 rounded-xl border border-[var(--mpi-border)] bg-[var(--mpi-bubble)] px-3 py-2">
          <div className="whitespace-pre-wrap [overflow-wrap:anywhere] text-sm text-[var(--mpi-strong)]">{entry.text}</div>
          <div className="shrink-0 opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
            <CopyButton text={entry.text} label="复制消息" />
          </div>
        </article>
      );

    case "assistant":
      return (
        <article className="group relative px-1 py-1">
          {entry.thinking !== undefined && entry.thinking !== "" ? (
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
          <div className="absolute right-1 top-1 opacity-0 transition group-hover:opacity-100">
            <CopyButton text={entry.text} label="复制消息" />
          </div>
        </article>
      );

    case "tool":
      return <ToolCard entry={entry} onOpenPath={onOpenPath} />;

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