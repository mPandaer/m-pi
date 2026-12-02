import { useEffect, useMemo, useRef, useState } from "react";
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { ModelOption, ModelProviderInfo, ModelState, NewSessionDefaults } from "@shared/session.js";
import {
  ApiError,
  fetchNewSessionDefault,
  setNewSessionDefault,
} from "../lib/api.js";
import { beginDefaultWrite } from "../lib/default-writes.js";
import { useSessionStore } from "../store/session.js";
import { ModelList, modelIdentity, modelKey } from "./model-picker/ModelList.js";
import { ThinkingSlider, type ThinkingSliderHandle } from "./model-picker/ThinkingSlider.js";

export interface ModelAnchor {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface ModelPickerProps {
  sessionId: string;
  /** 触发按钮的 `getBoundingClientRect()`；浮层据此锚定在按钮附近。 */
  anchor: ModelAnchor;
  onClose(): void;
}

const NARROW_BREAKPOINT = 768;
const POPOVER_GAP = 8;

function readViewport() {
  if (typeof window === "undefined") {
    return { width: NARROW_BREAKPOINT, height: 800, visualHeight: null, visualBottom: 0 };
  }
  const { innerWidth: width, innerHeight: height, visualViewport } = window;
  return {
    width,
    height,
    visualHeight: visualViewport?.height ?? null,
    visualBottom: visualViewport ? Math.max(0, height - visualViewport.height - visualViewport.offsetTop) : 0,
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "模型状态操作失败";
}

function sameModel(
  a: { provider: string; modelId: string } | null,
  b: { provider: string; modelId: string } | null,
): boolean {
  return a !== null && b !== null && a.provider === b.provider && a.modelId === b.modelId;
}

/** 容错：服务端异常响应不应让浮层崩溃。 */
function modelsOf(state: ModelState | null): ModelOption[] {
  return state !== null && Array.isArray(state.models) ? state.models : [];
}

function thinkingLevelsOf(state: ModelState): string[] {
  return Array.isArray(state.thinkingLevels) ? state.thinkingLevels : [];
}

function providersOf(state: ModelState): ModelProviderInfo[] {
  return Array.isArray(state.providers) ? state.providers : [];
}

function matchesQuery(state: ModelState, model: ModelOption, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  const providerName = providersOf(state).find(
    (provider) => provider.id === model.provider,
  )?.name;
  return [model.provider, providerName, model.modelId, model.label].some(
    (value) => value !== undefined && value.toLowerCase().includes(needle),
  );
}

function visibleModels(state: ModelState, query: string): ModelOption[] {
  const managedOrder = [
    ...providersOf(state).filter((provider) => provider.managed),
    ...providersOf(state).filter((provider) => !provider.managed).sort((a, b) => a.id.localeCompare(b.id)),
  ].map((provider) => provider.id);
  const order = new Map(managedOrder.map((id, index) => [id, index] as const));
  return modelsOf(state)
    .filter((model) => matchesQuery(state, model, query))
    .sort((a, b) => {
      const left = order.get(a.provider) ?? Number.MAX_SAFE_INTEGER;
      const right = order.get(b.provider) ?? Number.MAX_SAFE_INTEGER;
      if (left !== right) return left - right;
      return a.provider.localeCompare(b.provider);
    });
}

export function ModelPicker({ sessionId, anchor, onClose }: ModelPickerProps) {
  const state = useSessionStore((store) => store.modelStates.get(sessionId)) ?? null;
  const loadModelState = useSessionStore((store) => store.loadModelState);
  const setModel = useSessionStore((store) => store.setModel);
  const setThinkingLevel = useSessionStore((store) => store.setThinkingLevel);

  const [error, setError] = useState<string | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const pending = pendingCount > 0;
  const [newDefault, setNewDefault] = useState<NewSessionDefaults | null>(null);
  const [defaultPending, setDefaultPending] = useState(false);
  const [query, setQuery] = useState("");
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const [viewport, setViewport] = useState(readViewport);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const sliderRef = useRef<ThinkingSliderHandle>(null);
  const highlightedRef = useRef<string | null>(null);
  const switchChain = useRef<Promise<unknown>>(Promise.resolve());

  const narrow = viewport.width < NARROW_BREAKPOINT;

  function currentState(): ModelState | null {
    return useSessionStore.getState().modelStates.get(sessionId) ?? null;
  }

  function highlight(key: string | null): void {
    highlightedRef.current = key;
    setHighlightedKey(key);
  }

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    setPendingCount((count) => count + 1);
    const run = switchChain.current.then(work);
    switchChain.current = run.then(() => undefined, () => undefined);
    return run.finally(() => setPendingCount((count) => count - 1));
  }

  // 首次挂载时读取新会话默认模型；读取失败按「跟随 pi 默认」展示。
  useEffect(() => {
    let cancelled = false;
    fetchNewSessionDefault().then(
      (value) => {
        if (!cancelled) setNewDefault(value);
      },
      () => {
        if (!cancelled) setNewDefault(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  // 首次挂载时若共享 store 里还没有该会话的状态，拉取一次。
  useEffect(() => {
    if (useSessionStore.getState().modelStates.get(sessionId) !== undefined) return;
    let cancelled = false;
    loadModelState(sessionId).catch((err: unknown) => {
      if (!cancelled) setError(errorMessage(err));
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId, loadModelState]);

  useEffect(() => {
    const visualViewport = window.visualViewport;
    const updateViewport = (): void => setViewport(readViewport());
    window.addEventListener("resize", updateViewport);
    visualViewport?.addEventListener("resize", updateViewport);
    visualViewport?.addEventListener("scroll", updateViewport);
    return () => {
      window.removeEventListener("resize", updateViewport);
      visualViewport?.removeEventListener("resize", updateViewport);
      visualViewport?.removeEventListener("scroll", updateViewport);
    };
  }, []);

  // ModelList 首次挂载后补一次聚焦，加载态结束即可使用键盘导航。
  const hasState = state !== null;
  useEffect(() => {
    searchRef.current?.focus();
  }, [narrow, hasState]);

  // 窄屏用遮罩关闭，避免一次点击同时触发 mousedown 和 click。
  useEffect(() => {
    const onMouseDown = (event: MouseEvent): void => {
      if (rootRef.current !== null && !rootRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    if (!narrow) document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      if (!narrow) document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [narrow, onClose]);

  const models = useMemo(() => state === null ? [] : visibleModels(state, query), [state, query]);

  // 状态加载/回执变化后，保证高亮项仍存在。
  useEffect(() => {
    if (state === null) return;
    const keys = models.map((model) => modelIdentity(model));
    if (highlightedRef.current !== null && keys.includes(highlightedRef.current)) return;
    const current = state.current ?? null;
    const currentKey = current === null ? null : modelIdentity(current);
    const next = currentKey !== null && keys.includes(currentKey) ? currentKey : keys[0] ?? null;
    highlight(next);
  }, [state, models]);

  const highlightedModel: ModelOption | null = useMemo(() => {
    if (state === null || highlightedKey === null) return null;
    return modelsOf(state).find((model) => modelIdentity(model) === highlightedKey) ?? null;
  }, [state, highlightedKey]);

  const currentModel = state?.current ?? null;
  const currentLevel = state?.currentThinkingLevel ?? null;
  const currentLevels = state === null || currentModel === null || currentModel.reasoning === false
    ? []
    : thinkingLevelsOf(state);

  const unavailableLabel = currentModel !== null
    && !modelsOf(state).some((model) => sameModel(model, currentModel))
    ? `当前模型不可用（${modelKey(currentModel)}）`
    : null;

  function selectModel(model: ModelOption): void {
    setError(null);
    highlight(modelIdentity(model));

    if (!pending && sameModel(currentState()?.current ?? null, model)) return;

    void enqueue(async () => {
      if (sameModel(currentState()?.current ?? null, model)) return;
      await setModel(sessionId, model.provider, model.modelId);
    }).catch((err: unknown) => {
      setError(errorMessage(err));
      const after = currentState()?.current ?? null;
      highlight(after === null ? null : modelIdentity(after));
    });
  }

  function selectLevel(level: string): Promise<boolean> {
    setError(null);
    return enqueue(async () => {
      const latest = currentState();
      if (latest === null || !sameModel(latest.current, currentModel)) return false;
      if (latest.currentThinkingLevel !== level) await setThinkingLevel(sessionId, level);
      return true;
    }).catch((err: unknown) => {
      setError(errorMessage(err));
      return false;
    });
  }

  async function saveAsNewDefault(): Promise<void> {
    const token = beginDefaultWrite();
    setError(null);
    setDefaultPending(true);
    // 先把去抖中的键盘草稿排进同一条队列，再等模型和级别回包后读取状态。
    const levelCommit = sliderRef.current?.flushKeyboardDraft();
    try {
      const payload = await enqueue(async () => {
        if (await levelCommit === false) return null;
        if (!token.isLatest()) return null;
        const current = currentState();
        const model = current?.current ?? null;
        if (model === null) return null;
        const level = current?.currentThinkingLevel ?? null;
        return { provider: model.provider, modelId: model.modelId, ...(level === null ? {} : { thinkingLevel: level }) };
      });
      if (payload !== null && token.isLatest()) {
        const value = await setNewSessionDefault(payload);
        if (token.isLatest()) setNewDefault(value);
      }
    } catch (err: unknown) {
      setError(errorMessage(err));
    } finally {
      setDefaultPending(false);
    }
  }

  function followPiDefault(): void {
    const token = beginDefaultWrite();
    setError(null);
    setDefaultPending(true);
    setNewSessionDefault(null).then(
      (value) => {
        if (token.isLatest()) setNewDefault(value);
        setDefaultPending(false);
      },
      (err: unknown) => {
        setError(errorMessage(err));
        setDefaultPending(false);
      },
    );
  }

  function moveModel(delta: number): void {
    const keys = models.map((model) => modelIdentity(model));
    if (keys.length === 0) return;
    const index = highlightedRef.current === null ? -1 : keys.indexOf(highlightedRef.current);
    if (index < 0) {
      highlight(keys[0]!);
      return;
    }
    const next = Math.min(Math.max(index + delta, 0), keys.length - 1);
    highlight(keys[next]!);
  }

  function activateModel(): void {
    if (highlightedModel !== null) selectModel(highlightedModel);
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.nativeEvent.isComposing) return;
    const target = event.target;
    if (target !== searchRef.current && !(target instanceof HTMLElement && target.closest('[role="option"]'))) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      moveModel(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      activateModel();
    }
  }

  const popoverWidth = Math.min(430, viewport.width - 16);
  const left = Math.min(
    Math.max(8, anchor.left),
    Math.max(8, viewport.width - popoverWidth - 8),
  );
  const opensUp = anchor.top > viewport.height / 2;
  const edgeOffset = opensUp
    ? Math.max(POPOVER_GAP, viewport.height - anchor.top + POPOVER_GAP)
    : anchor.top + anchor.height + POPOVER_GAP;
  const style: CSSProperties = narrow
    ? {
        position: "fixed", left: 0, right: 0, bottom: viewport.visualBottom, zIndex: 50,
        maxHeight: viewport.visualHeight === null ? "85vh" : viewport.visualHeight * 0.85,
      }
    : {
        position: "fixed", left, width: popoverWidth, zIndex: 50,
        [opensUp ? "bottom" : "top"]: edgeOffset,
        maxHeight: Math.max(0, viewport.height - edgeOffset),
      };

  return (
    <>
      {narrow ? (
        <div
          data-testid="model-sheet-backdrop"
          onClick={onClose}
          className="fixed inset-0 z-40 bg-black/50"
          aria-hidden="true"
        />
      ) : null}
      <div
        ref={rootRef}
        role="dialog"
        data-testid="model-panel"
        aria-label="模型与思考级别"
        aria-busy={pending || undefined}
        style={style}
        onKeyDown={handleKeyDown}
        className={`flex flex-col overflow-x-hidden overflow-y-auto border border-[var(--mpi-border)] bg-[var(--mpi-surface)] text-[var(--mpi-strong)] shadow-2xl ${
          narrow ? "rounded-t-2xl rounded-b-none border-x-0 border-b-0 pb-[env(safe-area-inset-bottom)]" : "rounded-xl"
        }`}
      >
        {narrow ? (
          <div
            aria-hidden="true"
            data-testid="model-sheet-grabber"
            className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-[var(--mpi-muted)] opacity-40"
          />
        ) : null}
        <div data-testid="model-panel-header" className="flex shrink-0 items-start gap-2 border-b border-[var(--mpi-border)] px-3 py-2">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold tracking-tight">模型与思考级别</h2>
            <p className="truncate text-[11px] text-[var(--mpi-muted)]">
              {currentModel === null ? "未选择模型" : `${modelKey(currentModel)} · 下一轮生效`}
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭模型选择器"
            onClick={onClose}
            className="ml-auto shrink-0 rounded px-2 py-0.5 text-sm text-[var(--mpi-muted)] transition hover:bg-[var(--mpi-hover)] hover:text-[var(--mpi-strong)]"
          >
            ×
          </button>
        </div>

        {error === null ? null : (
          <p role="alert" className="border-b border-red-900/50 bg-red-950/40 px-3 py-1.5 text-sm text-red-300">
            {error}
          </p>
        )}

        {state === null ? (
          error === null ? <p className="px-3 py-6 text-sm text-[var(--mpi-muted)]">正在加载模型状态…</p> : null
        ) : (
          <>
            {/* 矮视口由面板外层滚动，给搜索框和至少一行模型保留空间。 */}
            <div className={`flex min-h-28 flex-1 flex-col ${narrow ? "" : "max-h-64"}`}>
              <ModelList
                models={models}
                query={query}
                unavailableLabel={unavailableLabel}
                currentKey={currentModel === null ? null : modelIdentity(currentModel)}
                defaultKey={newDefault === null ? null : modelIdentity(newDefault)}
                highlightedKey={highlightedKey}
                searchRef={searchRef}
                active
                onQueryChange={setQuery}
                onHighlight={highlight}
                onSelect={selectModel}
                onActivate={() => undefined}
              />
            </div>
            <div data-testid="model-panel-levels" className="shrink-0 border-t border-[var(--mpi-border)]">
              <ThinkingSlider
                ref={sliderRef}
                key={currentModel === null ? null : modelIdentity(currentModel)}
                levels={currentLevels}
                current={currentLevel}
                pending={pending}
                onCommit={selectLevel}
              />
            </div>
          </>
        )}

        <div data-testid="model-panel-footer" className="flex shrink-0 items-center gap-2 border-t border-[var(--mpi-border)] px-3 py-2">
          <button
            type="button"
            onClick={saveAsNewDefault}
            disabled={defaultPending || currentModel === null}
            className="rounded border border-[var(--mpi-border)] px-2 py-1 text-xs text-[var(--mpi-strong)] transition hover:bg-[var(--mpi-hover)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            设为新会话默认
          </button>
          <button
            type="button"
            onClick={followPiDefault}
            disabled={defaultPending}
            className="rounded px-2 py-1 text-xs text-[var(--mpi-muted)] transition hover:bg-[var(--mpi-hover)] hover:text-[var(--mpi-strong)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            跟随 pi 默认
          </button>
          <span className="ml-auto truncate text-[11px] text-[var(--mpi-muted)]">
            {newDefault === null
              ? "新会话：跟随 pi 默认"
              : `新会话：${modelKey(newDefault)}${newDefault.thinkingLevel === undefined ? "" : ` · ${newDefault.thinkingLevel}`}`}
          </span>
        </div>
      </div>
    </>
  );
}
