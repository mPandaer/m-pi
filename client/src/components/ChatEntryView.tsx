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
        <article className="group relative rounded-lg bg-neutral-800/60 px-3 py-2">
          <div className="whitespace-pre-wrap break-words text-sm text-neutral-100">{entry.text}</div>
          <div className="absolute right-1 top-1 opacity-0 transition group-hover:opacity-100">
            <CopyButton text={entry.text} label="复制消息" />
          </div>
        </article>
      );

    case "assistant":
      return (
        <article className="group relative px-1 py-1">
          {entry.thinking !== undefined && entry.thinking !== "" ? (
            <details className="mb-2 rounded-md border border-neutral-800 bg-neutral-900/50">
              <summary className="cursor-pointer px-3 py-1 text-xs text-neutral-500 hover:text-neutral-300">
                思考过程
              </summary>
              <div className="whitespace-pre-wrap border-t border-neutral-800 px-3 py-2 text-xs leading-relaxed text-neutral-400">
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
          className="rounded border-l-2 border-neutral-700 bg-neutral-900/40 px-3 py-1.5 text-xs text-neutral-400"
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