import { useLayoutEffect, useRef, useState } from "react";
import type { JSX } from "react";
import type { SubagentInfo } from "@shared/session.js";
import { chipTexts, visibleChipCount } from "../lib/subagent-chips.js";

interface SubagentActivityProps {
  subagents: readonly SubagentInfo[];
  /** 测试注入：替代测量行中各名字 chip 的宽度。 */
  measureWidths?: () => number[];
}

const chipClass = "shrink-0 whitespace-nowrap rounded-full border border-[var(--mpi-border)] bg-[var(--mpi-raised)] px-2 py-0.5 text-[11.5px] leading-[18px]";
const countClass = `${chipClass} inline-flex items-center gap-1.5 text-[var(--mpi-strong)]`;
const countDotClass = "size-1.5 shrink-0 rounded-full bg-[var(--mpi-focus)]";
const nameClass = `${chipClass} max-w-[min(10rem,100%)] truncate text-[var(--mpi-text)]`;
const toggleClass = `${chipClass} text-[var(--mpi-strong)]`;
const rowClass = "flex min-w-0 items-center gap-1.5 overflow-hidden";
// 测量文字不进入 DOM 文本树，避免与可见 chip 重复。
const measureTextClass = "before:content-[attr(data-text)]";

export function SubagentActivity(props: SubagentActivityProps): JSX.Element | null {
  return props.subagents.length === 0 ? null : <SubagentActivityRow {...props} />;
}

function SubagentActivityRow({ subagents, measureWidths }: SubagentActivityProps): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const [visibleCount, setVisibleCount] = useState(subagents.length);
  const rowRef = useRef<HTMLDivElement>(null);
  const measureRowRef = useRef<HTMLDivElement>(null);
  const names = chipTexts(subagents);
  const countText = `${names.length} 个运行中`;
  const hiddenCount = Math.max(0, names.length - visibleCount);

  useLayoutEffect(() => {
    const row = rowRef.current;
    const measureRow = measureRowRef.current;
    if (row === null || measureRow === null) return;

    const measure = () => {
      const width = row.getBoundingClientRect().width;
      const [countWidth, ...chipWidths] = Array.from(
        measureRow.children, (chip) => chip.getBoundingClientRect().width,
      );
      const total = subagents.length;
      const nameWidths = measureWidths?.() ?? chipWidths.slice(0, total);
      const overflowWidths = chipWidths.slice(total);
      if (width <= 0 || nameWidths.every((chipWidth) => chipWidth === 0)) {
        setVisibleCount(total);
        return;
      }

      const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
      const widthsWithGap = nameWidths.map((chipWidth) => chipWidth + gap);
      const available = width - countWidth;
      // 有布局时，扣掉固定 chip 后的 0px 是没有空间，而非 jsdom 兜底。
      const fitNames = (space: number) => space <= 0 ? 0 : visibleChipCount(widthsWithGap, space);
      let visible = fitNames(available);
      // 收起态必须给实际的 +N 留空间；每剔除一个名字，N 都会变化。
      while (visible > 0 && visible < total) {
        const overflowWidth = overflowWidths[total - visible - 1];
        if (visible <= fitNames(available - overflowWidth - gap)) break;
        visible -= 1;
      }
      setVisibleCount(visible);
    };

    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [subagents, measureWidths]);

  return (
    <div
      ref={rowRef}
      data-testid="subagent-activity"
      className={`${rowClass} relative ${expanded ? "flex-wrap" : "flex-nowrap"}`}
    >
      <span className={countClass} role="status" aria-label={`${names.length} 个子代理运行中：${names.join("、")}`}>
        <span aria-hidden="true" className={countDotClass} />
        {countText}
      </span>
      {names.slice(0, expanded ? names.length : visibleCount).map((name, index) => (
        <span key={`agent:${subagents[index].id}`} className={nameClass} title={name}>{name}</span>
      ))}
      {expanded || hiddenCount > 0 ? (
        <button
          key="toggle"
          type="button"
          className={`${toggleClass} hover:bg-[var(--mpi-hover)]`}
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "收起" : `+${hiddenCount}`}
        </button>
      ) : null}
      <div ref={measureRowRef} aria-hidden="true" className={`${rowClass} pointer-events-none invisible absolute inset-x-0 top-0`}>
        <span className={`${countClass} after:content-[attr(data-text)]`} data-text={countText}>
          <span className={countDotClass} />
        </span>
        {names.map((name, index) => (
          <span key={subagents[index].id} className={`${nameClass} ${measureTextClass}`} data-text={name} />
        ))}
        {names.map((_, index) => (
          <span key={index + 1} className={`${toggleClass} ${measureTextClass}`} data-text={`+${index + 1}`} />
        ))}
      </div>
    </div>
  );
}
