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
import { useSessionStore } from "../store/session.js";
import { ModelList, modelKey, type ModelGroup } from "./model-picker/ModelList.js";
import { ThinkingLevelList } from "./model-picker/ThinkingLevelList.js";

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

/** pi 默认在 `off`–`high` 之间可用的级别；`xhigh`/`max`/`ultra` 只在映射为字符串时出现。 */
const DEFAULT_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"];
const MAPPED_ONLY_THINKING_LEVELS = ["xhigh", "max", "ultra"];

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

export function deriveThinkingLevels(model: ModelOption): string[] {
  const map = model.thinkingLevelMap ?? {};
  const levels: string[] = [];
  for (const level of DEFAULT_THINKING_LEVELS) {
    if (Object.prototype.hasOwnProperty.call(map, level) && map[level] === null) continue;
    levels.push(level);
  }
  for (const level of MAPPED_ONLY_THINKING_LEVELS) {
    if (typeof map[level] === "string") levels.push(level);
  }
  return levels;
}

interface LevelInfo {
  levels: string[];
  supported: boolean;
}

/** 当前模型以服务端可用级别为准；其他模型按 thinkingLevelMap 推导。 */
function levelInfoFor(model: ModelOption | null, state: ModelState | null): LevelInfo {
  if (model === null || state === null) return { levels: [], supported: false };
  if (sameModel(model, state.current)) {
    const levels = thinkingLevelsOf(state);
    return {
      levels,
      supported: levels.length > 0 || model.reasoning !== false,
    };
  }
  if (model.reasoning === false) return { levels: [], supported: false };
  return { levels: deriveThinkingLevels(model), supported: true };
}

function buildModelGroups(state: ModelState): ModelGroup[] {
  const byProvider = new Map<string, ModelOption[]>();
  for (const model of modelsOf(state)) {
    const list = byProvider.get(model.provider);
    if (list === undefined) byProvider.set(model.provider, [model]);
    else list.push(model);
  }

  const infos = new Map<string, ModelProviderInfo>(
    providersOf(state).map((provider) => [provider.id, provider]),
  );
  const managed = providersOf(state).filter((provider) => provider.managed);
  const external = providersOf(state)
    .filter((provider) => !provider.managed)
    .sort((a, b) => a.id.localeCompare(b.id));
  const ordered = [...managed, ...external].map((provider) => provider.id);
  const ids = [
    ...ordered.filter((id) => byProvider.has(id)),
    ...[...byProvider.keys()]
      .filter((id) => !ordered.includes(id))
      .sort((a, b) => a.localeCompare(b)),
  ];

  return ids.map((id) => ({
    provider: infos.get(id) ?? { id, managed: false },
    models: byProvider.get(id)!,
  }));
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
  return buildModelGroups(state)
    .flatMap((group) => group.models)
    .filter((model) => matchesQuery(state, model, query));
}

export function ModelPicker({ sessionId, anchor, onClose }: ModelPickerProps) {
  const state = useSessionStore((store) => store.modelStates.get(sessionId)) ?? null;
  const loadModelState = useSessionStore((store) => store.loadModelState);
  const setModel = useSessionStore((store) => store.setModel);
  const setThinkingLevel = useSessionStore((store) => store.setThinkingLevel);

  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [newDefault, setNewDefault] = useState<NewSessionDefaults | null>(null);
  const [defaultPending, setDefaultPending] = useState(false);
  const [query, setQuery] = useState("");
  const [activeColumn, setActiveColumn] = useState<"models" | "levels">("models");
  const [narrowView, setNarrowView] = useState<"models" | "levels">("models");
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const [levelIndex, setLevelIndex] = useState(0);
  const [viewport, setViewport] = useState(() => ({
    width: typeof window === "undefined" ? NARROW_BREAKPOINT : window.innerWidth,
    height: typeof window === "undefined" ? 800 : window.innerHeight,
  }));

  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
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
    const run = switchChain.current.then(work, work);
    switchChain.current = run.then(() => undefined, () => undefined);
    return run;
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
    const onResize = (): void => {
      setViewport({ width: window.innerWidth, height: window.innerHeight });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 搜索框自动聚焦；回到模型列表时重新聚焦。`hasState` 让浮层自己加载完、
  // ModelList 首次挂载后也补一次聚焦（否则键盘导航在首次加载后无法开始）。
  const hasState = state !== null;
  useEffect(() => {
    searchRef.current?.focus();
  }, [narrow, narrowView, hasState]);

  // 点击浮层外部或按 Esc 关闭。
  useEffect(() => {
    const onMouseDown = (event: MouseEvent): void => {
      if (rootRef.current !== null && !rootRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  // 状态加载/回执变化后，保证高亮项仍存在。
  useEffect(() => {
    if (state === null) return;
    const models = visibleModels(state, query);
    const keys = models.map((model) => modelKey(model));
    if (highlightedRef.current !== null && keys.includes(highlightedRef.current)) return;
    const current = state.current ?? null;
    const currentKey = current === null ? null : modelKey(current);
    const next = currentKey !== null && keys.includes(currentKey) ? currentKey : keys[0] ?? null;
    highlight(next);
  }, [state, query]);

  const groups: ModelGroup[] = useMemo(() => {
    if (state === null) return [];
    return buildModelGroups(state)
      .map((group) => ({
        provider: group.provider,
        models: group.models.filter((model) => matchesQuery(state, model, query)),
      }))
      .filter((group) => group.models.length > 0);
  }, [state, query]);

  const highlightedModel: ModelOption | null = useMemo(() => {
    if (state === null || highlightedKey === null) return null;
    return modelsOf(state).find((model) => modelKey(model) === highlightedKey) ?? null;
  }, [state, highlightedKey]);

  const currentModel = state?.current ?? null;
  const levelInfo = levelInfoFor(highlightedModel, state);
  const currentLevel = state?.currentThinkingLevel ?? null;
  const highlightedIsCurrent = sameModel(highlightedModel, currentModel);
  const levelsSignature = levelInfo.levels.join("|");

  useEffect(() => {
    const index = currentLevel === null ? -1 : levelInfo.levels.indexOf(currentLevel);
    setLevelIndex(highlightedIsCurrent && index >= 0 ? index : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlightedKey, levelsSignature, highlightedIsCurrent, currentLevel]);

  const unavailableLabel = currentModel !== null
    && !modelsOf(state).some((model) => sameModel(model, currentModel))
    ? `当前模型不可用（${modelKey(currentModel)}）`
    : null;

  function selectModel(model: ModelOption): void {
    setError(null);
    highlight(modelKey(model));
    if (narrow) setNarrowView("levels");

    const current = currentState();
    if (sameModel(current?.current ?? null, model)) return;

    setPending(true);
    void enqueue(async () => {
      await setModel(sessionId, model.provider, model.modelId);
    }).then(
      () => setPending(false),
      (err: unknown) => {
        setError(errorMessage(err));
        setPending(false);
        const after = currentState()?.current ?? null;
        highlight(after === null ? null : modelKey(after));
      },
    );
  }

  function selectLevel(level: string): void {
    setError(null);
    setPending(true);
    void enqueue(async () => {
      let latest = currentState();
      if (latest === null) return;

      const targetKey = highlightedRef.current;
      const target = targetKey === null
        ? null
        : modelsOf(latest).find((model) => modelKey(model) === targetKey) ?? null;
      if (target !== null && !sameModel(latest.current, target)) {
        await setModel(sessionId, target.provider, target.modelId);
        latest = currentState() ?? latest;
      }
      if (latest.currentThinkingLevel === level) return;
      await setThinkingLevel(sessionId, level);
    }).then(
      () => setPending(false),
      (err: unknown) => {
        setError(errorMessage(err));
        setPending(false);
      },
    );
  }

  function saveAsNewDefault(): void {
    const current = currentState();
    const model = current?.current ?? null;
    if (model === null) return;
    const level = current?.currentThinkingLevel ?? null;
    const payload: NewSessionDefaults = {
      provider: model.provider,
      modelId: model.modelId,
      ...(level === null ? {} : { thinkingLevel: level }),
    };
    setError(null);
    setDefaultPending(true);
    setNewSessionDefault(payload).then(
      (value) => {
        setNewDefault(value);
        setDefaultPending(false);
      },
      (err: unknown) => {
        setError(errorMessage(err));
        setDefaultPending(false);
      },
    );
  }

  function followPiDefault(): void {
    setError(null);
    setDefaultPending(true);
    setNewSessionDefault(null).then(
      (value) => {
        setNewDefault(value);
        setDefaultPending(false);
      },
      (err: unknown) => {
        setError(errorMessage(err));
        setDefaultPending(false);
      },
    );
  }

  function moveModel(delta: number): void {
    if (state === null) return;
    const keys = visibleModels(state, query).map((model) => modelKey(model));
    if (keys.length === 0) return;
    const index = highlightedRef.current === null ? -1 : keys.indexOf(highlightedRef.current);
    if (index < 0) {
      highlight(keys[0]!);
      return;
    }
    const next = Math.min(Math.max(index + delta, 0), keys.length - 1);
    highlight(keys[next]!);
  }

  function moveLevel(delta: number): void {
    const total = levelInfo.levels.length;
    if (total === 0) return;
    setLevelIndex((index) => Math.min(Math.max(index + delta, 0), total - 1));
  }

  function activateModel(): void {
    if (highlightedModel !== null) selectModel(highlightedModel);
  }

  function activateLevel(): void {
    const level = levelInfo.levels[levelIndex];
    if (level !== undefined) selectLevel(level);
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape") return; // 交给 document 监听统一关闭。
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const inLevels = narrow ? narrowView === "levels" : activeColumn === "levels";
      if (inLevels) moveLevel(delta);
      else moveModel(delta);
      return;
    }
    if (event.key === "ArrowRight") {
      event.preventDefault();
      if (narrow) {
        if (narrowView === "models") setNarrowView("levels");
      } else if (levelInfo.supported) {
        setActiveColumn("levels");
      }
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (narrow) setNarrowView("models");
      else setActiveColumn("models");
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const inLevels = narrow ? narrowView === "levels" : activeColumn === "levels";
      if (inLevels) activateLevel();
      else activateModel();
    }
  }

  const popoverWidth = narrow
    ? Math.min(viewport.width - 16, 420)
    : Math.min(560, viewport.width - 16);
  const left = Math.min(
    Math.max(8, anchor.left),
    Math.max(8, viewport.width - popoverWidth - 8),
  );
  const vertical = anchor.top > viewport.height / 2
    ? { bottom: Math.max(8, viewport.height - anchor.top + 8) }
    : { top: anchor.top + anchor.height + 8 };
  const style: CSSProperties = {
    position: "fixed",
    left,
    width: popoverWidth,
    maxHeight: Math.max(200, viewport.height - 24),
    zIndex: 50,
    ...vertical,
  };

  const modelList = (
    <ModelList
      groups={groups}
      query={query}
      unavailableLabel={unavailableLabel}
      currentKey={currentModel === null ? null : modelKey(currentModel)}
      defaultKey={newDefault === null ? null : modelKey(newDefault)}
      highlightedKey={highlightedKey}
      searchRef={searchRef}
      active={narrow ? narrowView === "models" : activeColumn === "models"}
      onQueryChange={setQuery}
      onHighlight={highlight}
      onSelect={selectModel}
      onActivate={() => setActiveColumn("models")}
    />
  );

  const levelList = (
    <ThinkingLevelList
      model={highlightedModel}
      levels={levelInfo.levels}
      supported={levelInfo.supported}
      // 只有高亮模型就是当前模型时，✓ 才表示当前生效级别。
      current={highlightedIsCurrent ? currentLevel : null}
      highlightedIndex={levelIndex}
      active={narrow ? narrowView === "levels" : activeColumn === "levels"}
      onHighlight={setLevelIndex}
      onSelect={selectLevel}
    />
  );

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-label="模型与思考级别"
      aria-busy={pending || undefined}
      style={style}
      onKeyDown={handleKeyDown}
      className="flex flex-col overflow-hidden rounded-xl border border-neutral-800 bg-neutral-900 text-neutral-100 shadow-2xl"
    >
      <div className="flex items-start justify-between gap-3 border-b border-neutral-800 px-3 py-2">
        <div>
          <h2 className="text-sm font-semibold tracking-tight">模型与思考级别</h2>
          <p className="text-[11px] text-neutral-500">切换后下一轮对话生效。</p>
        </div>
        <button
          type="button"
          aria-label="关闭模型选择器"
          onClick={onClose}
          className="rounded px-2 py-0.5 text-sm text-neutral-400 transition hover:bg-neutral-800 hover:text-neutral-100"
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
        error === null ? (
          <p className="px-3 py-6 text-sm text-neutral-500">正在加载模型状态…</p>
        ) : null
      ) : narrow ? (
        <div className="flex h-80 min-h-0 flex-col">
          {narrowView === "models" ? (
            modelList
          ) : (
            <div className="flex min-h-0 flex-1 flex-col">
              <button
                type="button"
                aria-label="返回模型列表"
                onClick={() => setNarrowView("models")}
                className="border-b border-neutral-800 px-2 py-1.5 text-left text-xs text-neutral-400 transition hover:bg-neutral-800 hover:text-neutral-100"
              >
                ‹ 模型
              </button>
              {levelList}
            </div>
          )}
        </div>
      ) : (
        <div className="flex h-72 min-h-0">
          <div className="flex min-w-0 flex-1 flex-col">{modelList}</div>
          <div className="flex w-48 shrink-0 flex-col">{levelList}</div>
        </div>
      )}

      <div className="flex items-center gap-2 border-t border-neutral-800 px-3 py-2">
        <button
          type="button"
          onClick={saveAsNewDefault}
          disabled={defaultPending || currentModel === null}
          className="rounded border border-neutral-700 px-2 py-1 text-xs text-neutral-200 transition hover:bg-neutral-800 disabled:cursor-not-allowed disabled:opacity-40"
        >
          设为新会话默认
        </button>
        <button
          type="button"
          onClick={followPiDefault}
          disabled={defaultPending}
          className="rounded px-2 py-1 text-xs text-neutral-400 transition hover:bg-neutral-800 hover:text-neutral-100 disabled:cursor-not-allowed disabled:opacity-40"
        >
          跟随 pi 默认
        </button>
        <span className="ml-auto truncate text-[11px] text-neutral-500">
          {newDefault === null
            ? "新会话：跟随 pi 默认"
            : `新会话：${modelKey(newDefault)}${newDefault.thinkingLevel === undefined ? "" : ` · ${newDefault.thinkingLevel}`}`}
        </span>
      </div>
    </div>
  );
}
