import type { MouseEvent, SyntheticEvent } from "react";
import { DisclosureIcon } from "./DisclosureIcon.js";
import type { ChatEntry } from "@shared/session.js";
import { readToolResult } from "@shared/tool-result.js";
import { CopyButton } from "./CopyButton.js";
import { DiffCard } from "./DiffCard.js";
import { PathLink } from "./PathFloat.js";

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as UnknownRecord;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function pickString(data: UnknownRecord, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = asString(data[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function pickNumber(data: UnknownRecord, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = asNumber(data[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function isAbsolutePath(value: string | undefined): value is string {
  return value !== undefined && value.startsWith("/") && !value.includes("\n");
}

function contentText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  let out = "";
  for (const part of value) {
    const item = asRecord(part);
    if (item !== null && typeof item.text === "string") out += item.text;
  }
  return out === "" ? undefined : out;
}

function resultText(data: UnknownRecord, entry: ChatEntry, toolName: string): string | undefined {
  for (const key of ["output", "stdout", "content", "text", "result"] as const) {
    const value = asString(data[key]);
    if (value !== undefined) return value;
  }
  const fromContent = contentText(data.content);
  if (fromContent !== undefined) return fromContent;
  if (entry.text !== "" && entry.text !== toolName) return entry.text;
  return undefined;
}

function durationLabel(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export interface ToolCardProps {
  entry: ChatEntry;
  onOpenPath?: (path: string) => void;
  /** 传入时展开选择由外层保存（虚拟列表重挂、同轮更新后仍保留）。 */
  expanded?: boolean;
  onExpandedChange?(open: boolean): void;
}

/**
 * 工具调用卡片：默认收起，展开后按工具类型显示参数与结果。
 * edit 优先展示 details.diff/patch，write 显示写入内容，bash 保留退出码与耗时。
 */
export function ToolCard({ entry, onOpenPath, expanded, onExpandedChange }: ToolCardProps) {
  // 受控时点击摘要就同步切换：details 的 toggle 事件是异步派发的，虚拟列表在这
  // 之间重渲染会把 open 覆盖回旧值，展开动作就丢了。状态改由外层驱动渲染。
  const onSummaryClick = expanded === undefined || onExpandedChange === undefined
    ? undefined
    : (event: MouseEvent<HTMLElement>) => {
        event.preventDefault();
        onExpandedChange(!expanded);
      };
  const toolName = entry.toolName ?? (entry.text !== "" ? entry.text : "工具");
  const { data, args, progress, exitCode, failed } = readToolResult(entry);
  const phase = entry.toolPhase;
  const phaseLabel = phase === "declared" ? "已声明" : phase === "running" ? "执行中"
    : phase === "unknown" ? "结果未知" : failed ? "失败" : undefined;
  const progressText = phase === "finished" || Object.keys(progress).length === 0 ? undefined
    : resultText(progress, { ...entry, text: "" }, toolName) ?? formatValue(progress);

  const path = pickString(data, ["path", "file", "filePath", "file_path"])
    ?? pickString(args, ["path", "file", "filePath", "file_path"]);
  const command = pickString(data, ["command", "cmd"]) ?? pickString(args, ["command", "cmd"]);

  let summary = "";
  if (toolName === "bash") summary = command ?? "";
  else if (toolName === "edit" || toolName === "write") summary = path ?? "";
  else summary = command ?? path ?? asString(data.summary) ?? asString(args.pattern) ?? "";

  const durationMs = pickNumber(data, ["durationMs", "duration_ms", "duration", "elapsedMs", "elapsed_ms"]);

  return (
    <details
      {...(expanded === undefined ? {} : { open: expanded })}
      {...(onExpandedChange === undefined
        ? {}
        : { onToggle: (event: SyntheticEvent<HTMLDetailsElement>) => onExpandedChange(event.currentTarget.open) })}
      className="group my-1 overflow-hidden rounded-lg border border-[var(--mpi-border)] bg-[var(--mpi-surface)]"
    >
      <summary
        onClick={onSummaryClick}
        className="mpi-disclosure-summary flex cursor-pointer items-center gap-2 px-3 py-2 text-sm hover:bg-[var(--mpi-raised)]"
      >
        <DisclosureIcon />
        <span className="font-mono text-xs font-medium text-[var(--mpi-strong)]">{toolName}</span>
        {summary !== "" ? (
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-[var(--mpi-muted)]">{summary}</span>
        ) : (
          <span className="flex-1" />
        )}
        {phaseLabel !== undefined ? (
          <span className="shrink-0 text-xs text-[var(--mpi-muted)]">{phaseLabel}</span>
        ) : null}
        {exitCode !== undefined ? (
          <span className={`shrink-0 text-xs ${exitCode === 0 ? "text-emerald-400" : "text-red-400"}`}>
            exit {exitCode}
          </span>
        ) : null}
        {durationMs !== undefined ? (
          <span className="shrink-0 text-xs text-neutral-500">{durationLabel(durationMs)}</span>
        ) : null}
      </summary>

      <div className="space-y-2 border-t border-[var(--mpi-border)] px-3 py-2">
        {isAbsolutePath(path) && onOpenPath !== undefined ? (
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 text-xs text-neutral-500">路径</span>
            <PathLink path={path} onOpen={onOpenPath} />
          </div>
        ) : null}

        {progressText !== undefined ? (
          <pre role="region" aria-label="工具进度" tabIndex={0} className="mpi-scroll-x rounded bg-[var(--mpi-canvas)] p-2 font-mono text-xs text-neutral-300">
            {progressText}
          </pre>
        ) : null}

        {toolName === "edit" ? (
          <EditBody entry={entry} data={data} path={path} />
        ) : toolName === "write" ? (
          <WriteBody entry={entry} data={data} path={path} />
        ) : toolName === "bash" ? (
          <BashBody entry={entry} data={data} command={command} exitCode={exitCode} />
        ) : (
          <GenericBody entry={entry} data={data} args={args} toolName={toolName} />
        )}
      </div>
    </details>
  );
}

function EditBody({ entry, data, path }: { entry: ChatEntry; data: UnknownRecord; path: string | undefined }) {
  const diff = asString(data.diff) ?? asString(data.patch);
  if (diff !== undefined) return <DiffCard diff={diff} file={path} />;
  const content = resultText(data, entry, "edit");
  return (
    <div className="space-y-1">
      <p className="text-xs text-neutral-500">没有 diff 内容，显示工具结果：</p>
      <pre role="region" aria-label="编辑结果" tabIndex={0} className="mpi-scroll-x rounded bg-[var(--mpi-canvas)] p-2 font-mono text-xs leading-5 text-neutral-300">
        {content ?? "（无内容）"}
      </pre>
    </div>
  );
}

function WriteBody({ entry, data, path }: { entry: ChatEntry; data: UnknownRecord; path: string | undefined }) {
  const content = pickString(data, ["content", "text", "fileContent", "file_content"])
    ?? resultText(data, entry, "write");
  return (
    <div className="overflow-hidden rounded-md border border-[var(--mpi-border)]">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--mpi-border)] bg-[var(--mpi-raised)] px-3 py-1">
        <span className="min-w-0 truncate text-xs text-neutral-400">
          写入内容{path !== undefined ? ` · ${path}` : ""}
        </span>
        {content !== undefined ? <CopyButton text={content} label="复制写入内容" /> : null}
      </div>
      {content === undefined ? (
        <p className="px-3 py-2 text-xs text-neutral-500">（无写入内容）</p>
      ) : (
        <div role="region" aria-label="写入内容" tabIndex={0} className="mpi-scroll-x py-1 font-mono text-xs leading-5">
          {content.split("\n").map((line, index) => (
            <div key={index} className="whitespace-pre bg-emerald-950/30 px-3 text-emerald-300">
              +{line}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function BashBody({ entry, data, command, exitCode }: {
  entry: ChatEntry; data: UnknownRecord; command: string | undefined; exitCode: number | undefined;
}) {
  const stdout = pickString(data, ["stdout", "output"]) ?? resultText(data, entry, "bash");
  const stderr = pickString(data, ["stderr", "stderrText", "error"]);
  const durationMs = pickNumber(data, ["durationMs", "duration_ms", "duration", "elapsedMs", "elapsed_ms"]);

  return (
    <div className="space-y-2">
      {command !== undefined ? (
        <div className="flex items-start justify-between gap-2 rounded bg-[var(--mpi-canvas)] px-3 py-2">
          <pre role="region" aria-label="命令" tabIndex={0} className="min-w-0 mpi-scroll-x whitespace-pre-wrap font-mono text-xs text-neutral-200">
            <span className="select-none text-neutral-600">$ </span>
            {command}
          </pre>
          <CopyButton text={command} label="复制命令" />
        </div>
      ) : null}

      {stdout !== undefined && stdout !== "" ? (
        <div>
          <div className="mb-1 flex items-center justify-between">
            <span className="text-xs text-neutral-500">输出</span>
            <CopyButton text={stdout} label="复制输出" />
          </div>
          <pre role="region" aria-label="命令输出" tabIndex={0} className="mpi-scroll-x rounded bg-[var(--mpi-canvas)] p-2 font-mono text-xs leading-5 text-neutral-300">
            {stdout}
          </pre>
        </div>
      ) : null}

      {stderr !== undefined && stderr !== "" ? (
        <div>
          <div className="mb-1 flex items-center justify-between">
            <span className="text-xs text-red-400">stderr</span>
            <CopyButton text={stderr} label="复制 stderr" />
          </div>
          <pre role="region" aria-label="错误输出" tabIndex={0} className="mpi-scroll-x rounded border border-red-900/60 bg-red-950/30 p-2 font-mono text-xs leading-5 text-red-300">
            {stderr}
          </pre>
        </div>
      ) : null}

      <div className="flex items-center gap-3 text-xs text-neutral-500">
        {exitCode !== undefined ? (
          <span className={exitCode === 0 ? "text-emerald-400" : "text-red-400"}>退出码 {exitCode}</span>
        ) : null}
        {durationMs !== undefined ? <span>耗时 {durationLabel(durationMs)}</span> : null}
      </div>
    </div>
  );
}

function GenericBody({
  entry,
  data,
  args,
  toolName,
}: {
  entry: ChatEntry;
  data: UnknownRecord;
  args: UnknownRecord;
  toolName: string;
}) {
  const result = resultText(data, entry, toolName);
  const hasArgs = Object.keys(args).length > 0;
  const hasData = Object.keys(data).length > 0;

  return (
    <div className="space-y-2">
      {hasArgs ? (
        <section>
          <h4 className="mb-1 text-xs text-neutral-500">参数</h4>
          <pre role="region" aria-label="工具参数" tabIndex={0} className="mpi-scroll-x rounded bg-[var(--mpi-canvas)] p-2 font-mono text-xs leading-5 text-neutral-300">
            {formatValue(args)}
          </pre>
        </section>
      ) : null}
      {result !== undefined ? (
        <section>
          <div className="mb-1 flex items-center justify-between">
            <h4 className="text-xs text-neutral-500">结果</h4>
            <CopyButton text={result} label="复制结果" />
          </div>
          <pre role="region" aria-label="工具结果" tabIndex={0} className="mpi-scroll-x rounded bg-[var(--mpi-canvas)] p-2 font-mono text-xs leading-5 text-neutral-300">
            {result}
          </pre>
        </section>
      ) : hasArgs ? null : (
        <section>
          <h4 className="mb-1 text-xs text-neutral-500">{hasData ? "结果" : "参数与结果"}</h4>
          <pre role="region" aria-label="工具详情" tabIndex={0} className="mpi-scroll-x rounded bg-[var(--mpi-canvas)] p-2 font-mono text-xs leading-5 text-neutral-300">
            {hasData ? formatValue(data) : "（无内容）"}
          </pre>
        </section>
      )}
    </div>
  );
}
