import { DisclosureIcon } from "./DisclosureIcon.js";
import { memo, useState } from "react";
import type { ChatEntry } from "@shared/session.js";
import type { ChatRow } from "../chat-rows.js";
import { imageSrcs } from "../session-images.js";
import { CopyButton } from "./CopyButton.js";
import { ICON_PROPS, X } from "./icons.js";

import { Markdown } from "./Markdown.js";
import { ProcessEntryDetail, ProcessSummary } from "./ProcessSummary.js";
import { ToolCard } from "./ToolCard.js";

const LARGE_COPY_TARGET = "inline-flex size-11 items-center justify-center rounded text-[var(--mpi-muted)] active:bg-[var(--mpi-hover)]";

export interface ChatEntryViewProps {
  entry: ChatEntry;
  sessionId: string;
  onOpenPath?: (path: string) => void;
  onOpenImage?: (entryId: string, index: number, src: string, trigger: HTMLButtonElement) => void;
  /** 思考已归入执行过程时，正文里不再重复展示。 */
  showThinking?: boolean;
  /** 工具卡的展开选择；传入后由外部保存。 */
  toolExpanded?: boolean;
  onToolToggle?: (open: boolean) => void;
  /** 立即发送一条排队消息。 */
  onPromote?: (entryId: string) => void;
  /** 撤回一条排队消息。 */
  onWithdraw?: (entryId: string) => void;
  /** 无 hover 的外壳（手机）传入 true：复制按钮移到气泡内常显。 */
  copyAlwaysVisible?: boolean;
  largeTargets?: boolean;
}

function UserBubble({ sessionId, entry, onPromote, onWithdraw, onOpenImage, copyAlwaysVisible = false, largeTargets = false }: {
  sessionId: string;
  entry: ChatEntry;
  onPromote?: (entryId: string) => void;
  onWithdraw?: (entryId: string) => void;
  onOpenImage?: ChatEntryViewProps["onOpenImage"];
  copyAlwaysVisible?: boolean;
  largeTargets?: boolean;
}) {
  const [failedSources, setFailedSources] = useState<ReadonlySet<string>>(() => new Set());
  const queued = entry.queued === true;
  const srcs = imageSrcs(sessionId, entry);
  const imageCount = entry.images?.length ?? 0;
  const hasImages = srcs.some((src) => !failedSources.has(src));
  // 排队气泡顶部已有操作行，气泡内再常显复制会与撤回按钮重叠；桌面仍保留气泡外复制。
  const showCopy = !(queued && copyAlwaysVisible);
  return (
    <article
      className={
        queued
          ? `group relative ml-auto w-fit max-w-[90%] rounded-xl border border-dashed border-[var(--mpi-focus)] bg-[var(--mpi-bubble)] px-3 py-2${copyAlwaysVisible && showCopy ? " pr-12" : ""}`
          : `group relative ml-auto w-fit max-w-[90%] rounded-xl border border-[var(--mpi-bubble-border)] bg-[var(--mpi-bubble)] px-3 py-2${copyAlwaysVisible ? " pr-12" : ""}`
      }
    >
      {queued ? (
        <div className="mb-1 flex items-center justify-between gap-2">
          <span className="shrink-0 rounded border border-dashed border-[var(--mpi-focus)] px-1.5 py-0.5 text-xs text-[var(--mpi-focus)]">
            排队中
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              aria-label="立即发"
              title="停掉当前轮并立即发送"
              onClick={() => onPromote?.(entry.id)}
              className={`rounded border border-[var(--mpi-focus)] px-1.5 py-0.5 text-xs text-[var(--mpi-focus)] transition hover:bg-[var(--mpi-focus)]/15 ${largeTargets ? "min-h-11 min-w-11" : ""}`}
            >
              立即发
            </button>
            <button
              type="button"
              aria-label="撤回排队消息"
              title="撤回排队消息"
              onClick={() => onWithdraw?.(entry.id)}
              className={`inline-flex ${largeTargets ? "size-11" : "size-6"} items-center justify-center rounded text-neutral-400 transition hover:bg-[var(--mpi-hover)] hover:text-[var(--mpi-strong)]`}
            >
              <X {...ICON_PROPS} data-icon="withdraw" />
            </button>
          </div>
        </div>
      ) : null}
      {imageCount === 0 ? null : !hasImages ? (
        <div className="text-xs text-[var(--mpi-muted)]">含 {imageCount} 张图片</div>
      ) : (
        <div className={`mb-1 flex gap-1 ${srcs.length > 1 ? "flex-wrap" : ""}`}>
          {srcs.map((src, index) => failedSources.has(src) ? (
            <span key={index} className="text-xs text-[var(--mpi-muted)]">图片 {index + 1} 不可用</span>
          ) : (
            <button
              key={index}
              type="button"
              onClick={(event) => onOpenImage?.(entry.id, index, src, event.currentTarget)}
              className="rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--mpi-focus)]"
            >
              <img
                src={src}
                onError={() => setFailedSources((failed) => new Set([...failed, src]))}
                alt={`图片 ${index + 1}`}
                className="max-w-[180px] rounded object-contain"
              />
            </button>
          ))}
        </div>
      )}
      {entry.text === "" ? null : (
        <div className="whitespace-pre-wrap [overflow-wrap:anywhere] text-sm text-[var(--mpi-strong)]">{entry.text}</div>
      )}
      {showCopy ? (
        <div
          data-testid="user-copy"
          className={copyAlwaysVisible
            // 气泡内的 44px 点击区垂直居中：贴顶（top-1）会让图标低于文字，还溢出气泡底边。
            ? "absolute right-1 top-1/2 -translate-y-1/2 whitespace-nowrap"
            : "absolute top-1/2 -translate-y-1/2 whitespace-nowrap opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100"}
          {...(copyAlwaysVisible ? {} : { style: { right: "calc(100% + 6px)" } })}
        >
          <CopyButton text={entry.text} label="复制消息" {...(largeTargets ? { className: LARGE_COPY_TARGET } : {})} />
        </div>
      ) : null}
    </article>
  );
}

export const ChatEntryView = memo(function ChatEntryView({
  entry,
  sessionId,
  onOpenPath,
  onOpenImage,
  showThinking = true,
  toolExpanded,
  onToolToggle,
  onPromote,
  onWithdraw,
  copyAlwaysVisible = false,
  largeTargets = false,
}: ChatEntryViewProps) {
  switch (entry.type) {
    case "user":
      return (
        <UserBubble
          sessionId={sessionId}
          entry={entry}
          onOpenImage={onOpenImage}
          onPromote={onPromote}
          onWithdraw={onWithdraw}
          copyAlwaysVisible={copyAlwaysVisible}
          largeTargets={largeTargets}
        />
      );

    case "assistant":
      return (
        <article className={`group relative px-1 py-1${copyAlwaysVisible ? " pr-12" : ""}`}>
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
          <div className={copyAlwaysVisible
            ? "absolute right-1 top-1"
            : "absolute right-1 top-1 opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100"}>
            <CopyButton text={entry.text} label="复制回复" {...(largeTargets ? { className: LARGE_COPY_TARGET } : {})} />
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
  sessionId: string;
  expanded: ReadonlySet<string>;
  /** 保存展开选择：参数是要切换的行/条目 id 与目标状态。 */
  onToggle(id: string, open: boolean): void;
  onOpenPath?: (path: string) => void;
  onOpenImage?: (entryId: string, index: number, src: string, trigger: HTMLButtonElement) => void;
  /** 立即发送一条排队消息。 */
  onPromote?: (entryId: string) => void;
  /** 撤回一条排队消息。 */
  onWithdraw?: (entryId: string) => void;
  /** 无 hover 的外壳（手机）传入 true：复制按钮移到气泡内常显。 */
  copyAlwaysVisible?: boolean;
  largeTargets?: boolean;
}

/** 渲染一行：执行过程摘要、过程子行、运行状态记录，或普通条目。 */
export function ChatRowView({ row, sessionId, expanded, onToggle, onOpenPath, onOpenImage, onPromote, onWithdraw, copyAlwaysVisible, largeTargets }: ChatRowViewProps) {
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
      sessionId={sessionId}
      {...(onOpenPath === undefined ? {} : { onOpenPath })}
      {...(onOpenImage === undefined ? {} : { onOpenImage })}
      showThinking={row.thinkingInProcess !== true}
      toolExpanded={expanded.has(row.entry.id)}
      onToolToggle={(open) => onToggle(row.entry.id, open)}
      {...(onPromote === undefined ? {} : { onPromote })}
      {...(onWithdraw === undefined ? {} : { onWithdraw })}
      {...(copyAlwaysVisible === undefined ? {} : { copyAlwaysVisible })}
      {...(largeTargets === undefined ? {} : { largeTargets })}
    />
  );
}
