import { useState } from "react";
import type { ChatEntry } from "@shared/session.js";
import { ChatEntryView } from "./ChatEntryView.js";
import { PathFloat } from "./PathFloat.js";

export interface ChatViewProps {
  entries: ChatEntry[];
  draft?: ChatEntry[];
  error?: string | null;
  onReconnect?: () => void;
  onOpenPath?: (path: string) => void;
}

export function ChatView({ entries, draft = [], error = null, onReconnect, onOpenPath }: ChatViewProps) {
  const [openPath, setOpenPath] = useState<string | null>(null);
  const all = [...entries, ...draft];

  function handleOpenPath(path: string): void {
    setOpenPath(path);
    onOpenPath?.(path);
  }

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
        {all.length === 0 ? (
          <p className="py-10 text-center text-sm text-neutral-500">开始新的对话</p>
        ) : (
          all.map((entry, index) => (
            <div key={`${entry.id}-${index}`} data-draft={draft.includes(entry) ? "true" : undefined}>
              <ChatEntryView entry={entry} onOpenPath={handleOpenPath} />
            </div>
          ))
        )}

        {error !== null && error !== "" ? (
          <div
            role="alert"
            className="flex items-start justify-between gap-3 rounded-md border border-red-900/70 bg-red-950/50 px-3 py-2 text-sm text-red-200"
          >
            <span className="min-w-0 whitespace-pre-wrap break-words">{error}</span>
            {onReconnect !== undefined ? (
              <button
                type="button"
                onClick={onReconnect}
                className="shrink-0 rounded border border-red-800 px-2 py-0.5 text-xs text-red-100 transition hover:bg-red-900"
              >
                重新连接
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {openPath !== null ? <PathFloat path={openPath} onClose={() => setOpenPath(null)} /> : null}
    </div>
  );
}
