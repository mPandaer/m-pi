import { useState } from "react";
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
}

export function ContextRing({ usage }: ContextRingProps): JSX.Element | null {
  const [open, setOpen] = useState(false);
  if (usage === undefined || usage === null) return null;
  const { tokens, contextWindow } = usage;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return null;

  const rawPercent = usage.percent ?? (tokens === null ? null : (tokens / contextWindow) * 100);
  const percent = rawPercent === null ? null : Math.max(0, rawPercent);
  const waiting = tokens === null || percent === null;
  const shown = percent === null ? 0 : Math.min(100, percent);
  const tone: Tone = waiting ? "normal" : toneOf(shown);
  const label = waiting
    ? "上下文用量待更新"
    : `上下文 ${formatTokens(tokens)} / ${formatTokens(contextWindow)} · ${Math.round(shown)}%`;

  const radius = 8;
  const circumference = 2 * Math.PI * radius;

  return (
    <div className="group relative">
      <button
        type="button"
        data-testid="context-ring"
        data-tone={tone}
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex size-[22px] items-center justify-center rounded-full text-[var(--mpi-muted)] transition hover:bg-[var(--mpi-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--mpi-focus)]"
      >
        <svg aria-hidden="true" viewBox="0 0 22 22" className={`size-[18px] ${waiting ? "opacity-40" : ""}`}>
          <circle cx="11" cy="11" r={radius} fill="none" stroke="var(--mpi-border)" strokeWidth="2" />
          {waiting ? null : (
            <circle
              cx="11" cy="11" r={radius} fill="none"
              stroke={TONE_STROKE[tone]} strokeWidth="2" strokeLinecap="round"
              strokeDasharray={`${(shown / 100) * circumference} ${circumference}`}
              transform="rotate(-90 11 11)"
              className="transition-[stroke-dasharray] duration-200 motion-reduce:transition-none"
            />
          )}
        </svg>
      </button>
      <div
        role="tooltip"
        className={`pointer-events-none absolute bottom-full right-0 z-30 mb-1 w-48 rounded-md border border-[var(--mpi-border)] bg-[var(--mpi-surface)] px-2 py-1.5 text-[11px] leading-snug text-[var(--mpi-strong)] shadow-xl ${
          open ? "block" : "hidden group-hover:block group-focus-within:block"
        }`}
        data-open={open ? "true" : undefined}
      >
        {waiting ? (
          <p className="text-[var(--mpi-muted)]">上下文将在下一轮更新</p>
        ) : (
          <>
            <p>上下文 {formatTokens(tokens)} / {formatTokens(contextWindow)} · {Math.round(shown)}%</p>
            <p className="text-[var(--mpi-muted)]">剩余 {formatTokens(Math.max(0, contextWindow - tokens))}</p>
          </>
        )}
      </div>
    </div>
  );
}
