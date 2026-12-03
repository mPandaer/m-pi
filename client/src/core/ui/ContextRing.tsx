import { useEffect, useId, useState } from "react";
import type { JSX } from "react";
import type { ContextUsage } from "@shared/session.js";

/** `>= 1000` 用 K，保留一位小数；整千不留 `.0`。 */
export function formatTokens(value: number): string {
  if (value < 1000) return String(Math.round(value));
  const scaled = Math.round((value / 1000) * 10) / 10;
  return `${Number.isInteger(scaled) ? scaled.toFixed(0) : scaled.toFixed(1)}K`;
}

type Tone = "normal" | "warning" | "danger";

function toneOf(percent: number): Tone {
  if (percent >= 90) return "danger";
  if (percent >= 75) return "warning";
  return "normal";
}

const TONE_STROKE: Record<Tone, string> = {
  normal: "var(--mpi-focus)",
  warning: "#d9a441",
  danger: "#e05252",
};

export interface ContextRingProps {
  usage?: ContextUsage | null;
  targetClassName?: string;
}

function nonNegativeFinite(value: number | null): number | null {
  return value !== null && Number.isFinite(value) && value >= 0 ? value : null;
}

export function ContextRing({ usage, targetClassName = "size-[22px]" }: ContextRingProps): JSX.Element | null {
  const tooltipId = useId();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [explicit, setExplicit] = useState<boolean | null>(null);
  const expanded = explicit ?? (hovered || focused);

  useEffect(() => {
    function handleNavigationKey(event: KeyboardEvent) {
      switch (event.key) {
        case "Escape":
          setExplicit(false);
          break;
        case "Tab":
        case "ArrowUp":
        case "ArrowDown":
        case "ArrowLeft":
        case "ArrowRight":
          setExplicit(null);
          break;
      }
    }
    document.addEventListener("keydown", handleNavigationKey, true);
    return () => document.removeEventListener("keydown", handleNavigationKey, true);
  }, []);

  if (usage === undefined || usage === null) return null;
  const { contextWindow } = usage;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return null;

  const tokens = nonNegativeFinite(usage.tokens);
  const percent = nonNegativeFinite(usage.percent) ?? (
    tokens === null ? null : nonNegativeFinite((tokens / contextWindow) * 100)
  );
  const waiting = tokens === null || percent === null;
  const arcPercent = percent === null ? 0 : Math.min(100, percent);
  const tone: Tone = waiting ? "normal" : toneOf(percent);
  const label = waiting
    ? "上下文用量待更新"
    : `上下文 ${formatTokens(tokens)} / ${formatTokens(contextWindow)} · ${Math.round(percent)}%`;

  const radius = 8;
  const circumference = 2 * Math.PI * radius;

  return (
    <>
      <button
        type="button"
        data-testid="context-ring"
        data-tone={tone}
        aria-label={label}
        aria-expanded={expanded}
        aria-describedby={expanded ? tooltipId : undefined}
        onPointerEnter={(event) => {
          if (event.pointerType !== "mouse") return;
          setHovered(true);
          setExplicit(null);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType !== "mouse") return;
          setHovered(false);
          setExplicit((value) => value === true ? null : value);
        }}
        onPointerDown={(event) => {
          if (event.pointerType !== "mouse") {
            setHovered(false);
            setFocused(false);
          }
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          setExplicit(null);
        }}
        onClick={() => setExplicit((value) => value === true ? false : true)}
        className={`inline-flex ${targetClassName} items-center justify-center rounded-full text-[var(--mpi-muted)] transition hover:bg-[var(--mpi-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--mpi-focus)]`}
      >
        <svg aria-hidden="true" viewBox="0 0 22 22" className={`size-[18px] ${waiting ? "opacity-40" : ""}`}>
          <circle cx="11" cy="11" r={radius} fill="none" stroke="var(--mpi-border)" strokeWidth="2" />
          {waiting ? null : (
            <circle
              cx="11" cy="11" r={radius} fill="none"
              stroke={TONE_STROKE[tone]} strokeWidth="2" strokeLinecap="round"
              data-arc-percent={arcPercent}
              strokeDasharray={`${(arcPercent / 100) * circumference} ${circumference}`}
              transform="rotate(-90 11 11)"
              className="transition-[stroke-dasharray] duration-200 motion-reduce:transition-none"
            />
          )}
        </svg>
      </button>
      {expanded ? (
        <div
          id={tooltipId}
          role="tooltip"
          className="pointer-events-none absolute right-2 bottom-full z-30 mb-1 w-48 max-w-[calc(100%-1rem)] rounded-md border border-[var(--mpi-border)] bg-[var(--mpi-surface)] px-2 py-1.5 text-[11px] wrap-anywhere leading-snug text-[var(--mpi-strong)] shadow-xl"
        >
          {waiting ? (
            <p className="text-[var(--mpi-muted)]">上下文将在下一轮更新</p>
          ) : (
            <>
              <p>{label}</p>
              <p className="text-[var(--mpi-muted)]">剩余 {formatTokens(Math.max(0, contextWindow - tokens))}</p>
            </>
          )}
        </div>
      ) : null}
    </>
  );
}
