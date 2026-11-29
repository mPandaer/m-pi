import { CopyButton } from "./CopyButton.js";

export interface DiffCardProps {
  diff: string;
  file?: string;
}

type LineKind = "add" | "del" | "hunk" | "meta" | "context";

const LINE_CLASS: Record<LineKind, string> = {
  add: "bg-emerald-950/40 text-emerald-300",
  del: "bg-red-950/40 text-red-300",
  hunk: "bg-sky-950/40 text-sky-300",
  meta: "text-neutral-400",
  context: "text-neutral-300",
};

function classify(line: string): LineKind {
  if (line.startsWith("+++") || line.startsWith("---")) return "meta";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  if (line.startsWith("@@") || line.startsWith("diff ") || line.startsWith("index ")) return "hunk";
  return "context";
}

/**
 * diff 卡片：逐行渲染，新增/删除行分别标绿/标红。
 * 直接显示 pi 工具结果里的 diff/patch 文本，不重新计算。
 */
export function DiffCard({ diff, file }: DiffCardProps) {
  const lines = diff.split("\n");
  const added = lines.filter((line) => line.startsWith("+") && !line.startsWith("+++")).length;
  const removed = lines.filter((line) => line.startsWith("-") && !line.startsWith("---")).length;

  return (
    <div className="my-1 overflow-hidden rounded-md border border-[var(--mpi-border)] bg-[var(--mpi-canvas)]">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--mpi-border)] bg-[var(--mpi-raised)] px-3 py-1">
        <div className="flex min-w-0 items-center gap-2">
          {file !== undefined ? (
            <span className="truncate font-mono text-xs text-neutral-300">{file}</span>
          ) : null}
          <span className="shrink-0 text-xs text-emerald-400">+{added}</span>
          <span className="shrink-0 text-xs text-red-400">−{removed}</span>
        </div>
        <CopyButton text={diff} label="复制 diff" />
      </div>
      <div role="region" aria-label="代码差异" tabIndex={0} className="mpi-scroll-x py-1 font-mono text-xs leading-5">
        {lines.map((line, index) => {
          const kind = classify(line);
          return (
            <div key={index} className={`whitespace-pre px-3 ${LINE_CLASS[kind]}`}>
              {line === "" ? " " : line}
            </div>
          );
        })}
      </div>
    </div>
  );
}
