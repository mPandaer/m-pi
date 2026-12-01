import { useEffect, useId, useImperativeHandle, useRef, useState, type Ref } from "react";

const COMMIT_DEBOUNCE_MS = 150;

export interface ThinkingSliderHandle {
  flushKeyboardDraft(): Promise<boolean>;
}

export interface ThinkingSliderProps {
  ref?: Ref<ThinkingSliderHandle>;
  levels: string[];
  current: string | null;
  pending: boolean;
  onCommit(level: string): Promise<boolean>;
}

export function ThinkingSlider({ ref, levels, current, pending, onCommit }: ThinkingSliderProps) {
  const id = useId();
  const [draftIndex, setDraftIndex] = useState<number | null>(null);
  const pointerId = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightCommit = useRef<Promise<boolean> | null>(null);
  const currentIndex = current === null ? -1 : levels.indexOf(current);
  const index = draftIndex ?? Math.max(0, currentIndex);
  const levelsSignature = levels.join("|");

  function cancelTimer(): void {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }

  // 服务端状态改变或模型切换开始时，取消尚未提交的输入。
  useEffect(() => {
    setDraftIndex(null);
    pointerId.current = null;
    return cancelTimer;
  }, [current, levelsSignature, pending]);

  useImperativeHandle(ref, () => ({
    flushKeyboardDraft() {
      if (inFlightCommit.current !== null) return inFlightCommit.current;
      if (timer.current !== null && draftIndex !== null) return commit(draftIndex);
      return Promise.resolve(true);
    },
  }));

  function commit(position: number): Promise<boolean> {
    cancelTimer();
    if (inFlightCommit.current !== null) return inFlightCommit.current;
    const level = levels[position];
    if (pending || level === undefined || level === current) return Promise.resolve(true);
    const result = onCommit(level).finally(() => {
      inFlightCommit.current = null;
      // 立即失败时，pending 的两次更新可能被合并，仍须恢复最新的服务端值。
      setDraftIndex(null);
    });
    inFlightCommit.current = result;
    return result;
  }

  if (levels.length === 0) {
    return <p data-testid="thinking-unsupported" className="px-3 py-2 text-xs text-[var(--mpi-muted)]">该模型不支持思考</p>;
  }

  function moveTo(position: number): void {
    setDraftIndex(position);
    if (pointerId.current !== null) return;
    cancelTimer();
    timer.current = setTimeout(() => void commit(position), COMMIT_DEBOUNCE_MS);
  }

  return (
    <div className="flex flex-col gap-1 px-3 py-2">
      <div className="flex items-baseline justify-between">
        <label htmlFor={id} className="text-xs font-medium tracking-wide text-[var(--mpi-muted)]">
          思考强度
        </label>
        <span className="text-xs text-[var(--mpi-strong)]">{levels[index]}</span>
      </div>
      <input
        id={id}
        type="range"
        min={0}
        max={levels.length - 1}
        step={1}
        value={index}
        aria-valuetext={levels[index] ?? ""}
        aria-disabled={pending || undefined}
        onKeyDown={(event) => {
          if (pending && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(event.key)) {
            event.preventDefault();
          }
        }}
        onChange={(event) => {
          if (!pending) moveTo(event.currentTarget.valueAsNumber);
        }}
        onPointerDown={(event) => {
          if (pending) {
            event.preventDefault();
            return;
          }
          if (event.button !== 0 || pointerId.current !== null) return;
          cancelTimer();
          pointerId.current = event.pointerId;
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }}
        onPointerUp={(event) => {
          if (pointerId.current !== event.pointerId) return;
          pointerId.current = null;
          void commit(event.currentTarget.valueAsNumber);
        }}
        onLostPointerCapture={(event) => {
          if (pointerId.current !== event.pointerId) return;
          pointerId.current = null;
          setDraftIndex(null);
        }}
        className="h-6 w-full cursor-pointer accent-[var(--mpi-focus)] focus-visible:outline-2 focus-visible:outline-[var(--mpi-focus)] aria-disabled:cursor-not-allowed aria-disabled:opacity-40 [touch-action:pan-y]"
      />
      <div className="flex flex-wrap items-center justify-between">
        {levels.map((level, position) => (
          <button
            key={level}
            type="button"
            aria-label={level}
            aria-pressed={position === index}
            aria-disabled={pending || undefined}
            onClick={() => {
              if (pending) return;
              setDraftIndex(position);
              void commit(position);
            }}
            className={`rounded px-1 text-[11px] transition aria-disabled:cursor-not-allowed ${
              position === index ? "text-[var(--mpi-strong)]" : "text-[var(--mpi-muted)] hover:text-[var(--mpi-strong)]"
            }`}
          >
            {level}
          </button>
        ))}
      </div>
    </div>
  );
}
