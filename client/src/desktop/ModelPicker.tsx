import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from "react";
import type { ModelOption, ModelProviderInfo, ModelState, NewSessionDefaults } from "@shared/session.js";
import { ApiError, fetchNewSessionDefault, setNewSessionDefault } from "../core/api.js";
import { beginDefaultWrite } from "../core/default-writes.js";
import { useSessionStore } from "../core/store/session.js";
import { ModelList, modelIdentity, modelKey } from "../core/ui/ModelList.js";

export interface ModelAnchor {
  top: number;
  left: number;
  width: number;
  height: number;
  trigger?: HTMLButtonElement;
}

export type ModelPickerSection = "models" | "thinking";

export interface ModelPickerProps {
  sessionId: string;
  anchor: ModelAnchor;
  initialSection?: ModelPickerSection;
  onClose(): void;
}

const NARROW_BREAKPOINT = 768;
const POPOVER_GAP = 8;
const MENU_WIDTH = 288;
const MODEL_LIST_WIDTH = 352;
const THINKING_LIST_WIDTH = 192;
const surface = "rounded-lg border border-[var(--mpi-border)] bg-[var(--mpi-surface)] shadow-2xl";
const rowClass = "flex w-full min-w-0 items-center gap-2 rounded px-2 py-2 text-left text-sm hover:bg-[var(--mpi-hover)] focus-visible:bg-[var(--mpi-hover)] aria-expanded:bg-[var(--mpi-hover)] disabled:opacity-60";

function readViewport() {
  const { innerWidth: width, innerHeight: height, visualViewport } = window;
  return {
    width,
    height,
    visualHeight: visualViewport?.height ?? null,
    visualBottom: visualViewport ? Math.max(0, height - visualViewport.height - visualViewport.offsetTop) : 0,
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError || error instanceof Error) return error.message;
  return "模型状态操作失败";
}

function sameModel(
  a: { provider: string; modelId: string } | null,
  b: { provider: string; modelId: string } | null,
): boolean {
  return a !== null && b !== null && a.provider === b.provider && a.modelId === b.modelId;
}

function modelsOf(state: ModelState | null): ModelOption[] {
  return state !== null && Array.isArray(state.models) ? state.models : [];
}

function providersOf(state: ModelState): ModelProviderInfo[] {
  return Array.isArray(state.providers) ? state.providers : [];
}

function visibleModels(state: ModelState, query: string): ModelOption[] {
  const providers = providersOf(state);
  const names = new Map<string, string | undefined>();
  for (const { id, name } of providers) {
    if (!names.has(id)) names.set(id, name);
  }
  const managedOrder = [
    ...providers.filter((provider) => provider.managed),
    ...providers.filter((provider) => !provider.managed).sort((a, b) => a.id.localeCompare(b.id)),
  ];
  const order = new Map(managedOrder.map(({ id }, index) => [id, index]));
  const needle = query.trim().toLowerCase();
  return modelsOf(state)
    .filter(({ provider, modelId, label }) => [provider, names.get(provider), modelId, label].some(
      (value) => value?.toLowerCase().includes(needle),
    ))
    .sort((a, b) => {
      const left = order.get(a.provider) ?? Number.MAX_SAFE_INTEGER;
      const right = order.get(b.provider) ?? Number.MAX_SAFE_INTEGER;
      return left - right || a.provider.localeCompare(b.provider);
    });
}

export function ModelPicker({ sessionId, anchor, initialSection, onClose }: ModelPickerProps) {
  const state = useSessionStore((store) => store.modelStates.get(sessionId)) ?? null;
  const loadModelState = useSessionStore((store) => store.loadModelState);
  const setModel = useSessionStore((store) => store.setModel);
  const setThinkingLevel = useSessionStore((store) => store.setThinkingLevel);
  const [section, setSection] = useState<ModelPickerSection | undefined>(initialSection);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [newDefault, setNewDefault] = useState<NewSessionDefaults | null>(null);
  const [defaultPending, setDefaultPending] = useState(false);
  const [query, setQuery] = useState("");
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const [viewport, setViewport] = useState(readViewport);

  const rootRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const modelRowRef = useRef<HTMLButtonElement>(null);
  const thinkingRowRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const thinkingListRef = useRef<HTMLDivElement>(null);
  const lastSection = useRef(initialSection);
  const switching = useRef(false);
  const submenuId = useId();
  const narrow = viewport.width < NARROW_BREAKPOINT;
  const hasState = state !== null;

  useEffect(() => {
    let cancelled = false;
    fetchNewSessionDefault().then(
      (value) => { if (!cancelled) setNewDefault(value); },
      () => { if (!cancelled) setNewDefault(null); },
    );
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (useSessionStore.getState().modelStates.has(sessionId)) return;
    let cancelled = false;
    loadModelState(sessionId).catch((err: unknown) => {
      if (!cancelled) setError(errorMessage(err));
    });
    return () => { cancelled = true; };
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

  function changeSection(next: ModelPickerSection | undefined): void {
    if (next !== undefined) lastSection.current = next;
    setSection(next);
    setQuery("");
    setHighlightedKey(null);
  }

  useEffect(() => {
    function outside(event: PointerEvent): void {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !anchor.trigger?.contains(target)) onClose();
    }
    function escape(event: KeyboardEvent): void {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      if (section !== undefined) changeSection(undefined);
      else {
        anchor.trigger?.focus({ preventScroll: true });
        onClose();
      }
    }
    if (!narrow) document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [anchor.trigger, narrow, onClose, section]);

  const currentModel = state?.current ?? null;
  const currentLevel = state?.currentThinkingLevel ?? null;
  const currentLevels = currentModel !== null && currentModel.reasoning !== false && Array.isArray(state?.thinkingLevels)
    ? state.thinkingLevels : [];
  const selectedLevel = currentLevels.includes(currentLevel ?? "") ? currentLevel : currentLevels[0];
  const canChooseLevel = currentLevels.length > 0;
  const currentKey = currentModel === null ? null : modelIdentity(currentModel);
  const unavailableLabel = currentModel !== null && !modelsOf(state).some((model) => sameModel(model, currentModel))
    ? `当前模型不可用（${modelKey(currentModel)}）` : null;
  const modelValue = currentModel === null ? (hasState || error ? "未选择" : "加载中…") : modelKey(currentModel);
  const levelValue = !hasState ? (error ? "不可用" : "加载中…") : !canChooseLevel
    ? (currentModel === null ? "未选择模型" : "不支持思考") : (currentLevel ?? "未设置");

  const models = useMemo(() => state === null ? [] : visibleModels(state, query), [state, query]);
  const highlightedModel = models.find((model) => modelIdentity(model) === highlightedKey)
    ?? models.find((model) => modelIdentity(model) === currentKey) ?? models[0];
  const activeKey = highlightedModel === undefined ? null : modelIdentity(highlightedModel);

  useLayoutEffect(() => {
    if (sheetRef.current !== null) sheetRef.current.scrollTop = 0;
    const row = lastSection.current === "thinking" && canChooseLevel ? thinkingRowRef : modelRowRef;
    const focusTarget = section === undefined ? row.current
      : section === "models" && hasState && !narrow ? searchRef.current
      : section === "thinking" && canChooseLevel
        ? thinkingListRef.current?.querySelector<HTMLButtonElement>('[tabindex="0"]')
        : backRef.current ?? row.current;
    focusTarget?.focus({ preventScroll: true });
    focusTarget?.scrollIntoView?.({ block: "nearest" });
  }, [canChooseLevel, hasState, narrow, section]);

  async function applySelection(from: ModelPickerSection, work: () => Promise<unknown>): Promise<void> {
    if (switching.current) return;
    switching.current = true;
    setError(null);
    setPending(true);
    try {
      await work();
      // Keep any other list the user opened while waiting for this reply.
      setSection((open) => open === from ? undefined : open);
    } catch (err: unknown) {
      setError(errorMessage(err));
    } finally {
      switching.current = false;
      setPending(false);
    }
  }

  function selectModel(model: ModelOption): void {
    void applySelection("models", async () => {
      const current = useSessionStore.getState().modelStates.get(sessionId)?.current ?? null;
      if (!sameModel(current, model)) await setModel(sessionId, model.provider, model.modelId);
    });
  }

  function selectLevel(level: string): void {
    void applySelection("thinking", async () => {
      const current = useSessionStore.getState().modelStates.get(sessionId);
      if (current === undefined || !sameModel(current.current, currentModel) || !current.thinkingLevels.includes(level)) return;
      if (current.currentThinkingLevel !== level) await setThinkingLevel(sessionId, level);
    });
  }

  async function writeDefault(followPi: boolean): Promise<void> {
    if (switching.current || defaultPending) return;
    const current = useSessionStore.getState().modelStates.get(sessionId);
    const model = current?.current;
    if (!followPi && model == null) return;
    const token = beginDefaultWrite();
    setError(null);
    setDefaultPending(true);
    const level = current?.currentThinkingLevel;
    try {
      const value = await setNewSessionDefault(followPi || model == null ? null : {
        provider: model.provider, modelId: model.modelId,
        ...(level == null ? {} : { thinkingLevel: level }),
      });
      if (token.isLatest()) setNewDefault(value);
    } catch (err: unknown) {
      if (token.isLatest()) setError(errorMessage(err));
    } finally {
      setDefaultPending(false);
    }
  }

  function handleModelKeys(event: ReactKeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const index = highlightedModel === undefined ? -1 : models.indexOf(highlightedModel);
      const next = Math.max(0, Math.min(models.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
      const model = models[next];
      if (model !== undefined) {
        setHighlightedKey(modelIdentity(model));
        listRef.current?.querySelectorAll('[role="option"]')[next]?.scrollIntoView?.({ block: "nearest" });
      }
    } else if (event.key === "Enter" && highlightedModel !== undefined) {
      event.preventDefault();
      selectModel(highlightedModel);
    }
  }

  function handleThinkingKeys(event: ReactKeyboardEvent<HTMLDivElement>): void {
    const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
    if (!keys.includes(event.key)) return;
    const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    const index = options.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1
      : Math.max(0, Math.min(options.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
    options[next]?.focus();
  }

  const left = Math.min(Math.max(8, anchor.left + anchor.width - MENU_WIDTH), viewport.width - MENU_WIDTH - 8);
  const opensUp = anchor.top > viewport.height / 2;
  const edge = opensUp ? "bottom" : "top";
  const edgeOffset = opensUp
    ? Math.max(POPOVER_GAP, viewport.height - anchor.top + POPOVER_GAP)
    : anchor.top + anchor.height + POPOVER_GAP;
  const maxHeight = Math.max(0, viewport.height - edgeOffset - POPOVER_GAP);
  const style: CSSProperties = narrow
    ? { position: "fixed", left: 0, right: 0, bottom: viewport.visualBottom, maxHeight: viewport.visualHeight === null ? "85vh" : viewport.visualHeight * 0.85 }
    : { position: "fixed", left, width: MENU_WIDTH, [edge]: edgeOffset };
  const submenuWidth = section === "models" ? MODEL_LIST_WIDTH : THINKING_LIST_WIDTH;
  const roomLeft = left - 2 * POPOVER_GAP;
  const roomRight = viewport.width - left - MENU_WIDTH - 2 * POPOVER_GAP;
  const opensRight = (width: number) => narrow || roomRight >= width || roomRight >= roomLeft;
  const submenuStyle: CSSProperties = narrow ? {} : {
    position: "absolute",
    [opensRight(submenuWidth) ? "left" : "right"]: MENU_WIDTH + POPOVER_GAP,
    [edge]: 0,
    width: Math.min(submenuWidth, Math.max(roomLeft, roomRight)),
    maxHeight: Math.min(maxHeight, 400),
  };

  return (
    <>
      {narrow ? (
        <div data-testid="model-sheet-backdrop" onClick={onClose} className="fixed inset-0 z-40 bg-black/50" aria-hidden="true" />
      ) : null}
      <div ref={rootRef} role="dialog" data-testid="model-panel" aria-label="模型与思考级别"
        aria-busy={pending || undefined} style={style} className="z-50 text-[var(--mpi-strong)]">
        <div ref={sheetRef} style={{ maxHeight: narrow ? style.maxHeight : maxHeight }} className={narrow
          ? `${surface} overflow-y-auto rounded-b-none rounded-t-xl border-x-0 border-b-0 pb-[env(safe-area-inset-bottom)]`
          : "contents"}>
          {narrow ? (
            <div aria-hidden="true" data-testid="model-sheet-grabber" className="mx-auto mt-2 h-1 w-9 rounded-full bg-[var(--mpi-muted)] opacity-40" />
          ) : null}
          {!narrow || section === undefined ? (
            <div className={`${narrow ? "" : `${surface} overflow-y-auto`} p-1`} style={{ maxHeight: narrow ? undefined : maxHeight }}>
              <button ref={modelRowRef} type="button" className={`${rowClass} ${narrow ? "min-h-11" : ""}`}
                aria-label={`模型 ${modelValue}`} aria-expanded={section === "models"} aria-controls={section === "models" ? submenuId : undefined}
                onClick={() => changeSection(section === "models" ? undefined : "models")}>
                <span className="shrink-0 text-[var(--mpi-muted)]">模型</span>
                <span title={unavailableLabel ?? modelValue} className={`ml-auto min-w-0 truncate ${unavailableLabel ? "text-amber-400" : ""}`}>{modelValue}</span>
                <span aria-hidden="true" className="shrink-0 text-[var(--mpi-muted)]">{opensRight(MODEL_LIST_WIDTH) ? "›" : "‹"}</span>
              </button>
              <button ref={thinkingRowRef} type="button" disabled={!canChooseLevel} className={`${rowClass} ${narrow ? "min-h-11" : ""}`}
                aria-label={`思考强度 ${levelValue}`} aria-expanded={section === "thinking"} aria-controls={section === "thinking" ? submenuId : undefined}
                onClick={() => changeSection(section === "thinking" ? undefined : "thinking")}>
                <span className="shrink-0 text-[var(--mpi-muted)]">思考强度</span>
                <span className="ml-auto min-w-0 truncate">{levelValue}</span>
                <span aria-hidden="true" className={`shrink-0 text-[var(--mpi-muted)] ${canChooseLevel ? "" : "invisible"}`}>{opensRight(THINKING_LIST_WIDTH) ? "›" : "‹"}</span>
              </button>
              {section === undefined && error !== null ? <ErrorNotice error={error} /> : null}
            </div>
          ) : null}

          {section === undefined ? null : (
            <div id={submenuId} style={submenuStyle} className={narrow ? "" : `${surface} overflow-y-auto overscroll-contain`}>
              {narrow ? (
                <button ref={backRef} type="button" onClick={() => changeSection(undefined)} aria-label="返回模型与思考级别"
                  className="flex min-h-10 w-full items-center gap-2 border-b border-[var(--mpi-border)] px-3 text-left text-sm hover:bg-[var(--mpi-hover)]">
                  <span aria-hidden="true">‹</span>{section === "models" ? "模型" : "思考强度"}
                </button>
              ) : null}
              {error !== null ? <ErrorNotice error={error} /> : null}
              {!hasState ? (
                error === null ? <p className="p-3 text-sm text-[var(--mpi-muted)]">正在加载模型状态…</p> : null
              ) : section === "models" ? (
                <>
                  <ModelList models={models} query={query} unavailableLabel={unavailableLabel}
                    currentKey={currentKey} defaultKey={newDefault === null ? null : modelIdentity(newDefault)}
                    highlightedKey={activeKey} searchRef={searchRef} listRef={listRef} pending={pending}
                    onQueryChange={(value) => { setQuery(value); setHighlightedKey(null); }}
                    onSearchKeyDown={handleModelKeys} onHighlight={setHighlightedKey} onSelect={selectModel} />
                  <details className="border-t border-[var(--mpi-border)] px-3 py-2 text-xs text-[var(--mpi-muted)]">
                    <summary className="cursor-pointer rounded hover:text-[var(--mpi-strong)]">新会话默认</summary>
                    <p className="mt-2 break-all">{newDefault === null ? "跟随 pi 默认" : `${modelKey(newDefault)}${newDefault.thinkingLevel === undefined ? "" : ` · ${newDefault.thinkingLevel}`}`}</p>
                    <div className="mt-1 flex flex-wrap gap-1">
                      <button type="button" onClick={() => void writeDefault(false)} disabled={pending || defaultPending || currentModel === null}
                        className="rounded px-2 py-2 text-[var(--mpi-strong)] hover:bg-[var(--mpi-hover)] disabled:opacity-50">设为新会话默认</button>
                      <button type="button" onClick={() => void writeDefault(true)} disabled={pending || defaultPending}
                        className="rounded px-2 py-2 hover:bg-[var(--mpi-hover)] disabled:opacity-50">跟随 pi 默认</button>
                    </div>
                  </details>
                </>
              ) : canChooseLevel ? (
                <div ref={thinkingListRef} role="listbox" aria-label="思考强度" onKeyDown={handleThinkingKeys} className="p-1">
                  {currentLevels.map((level) => (
                    <button key={level} type="button" role="option" aria-selected={level === currentLevel}
                      aria-disabled={pending || undefined} tabIndex={level === selectedLevel ? 0 : -1}
                      onClick={() => selectLevel(level)} className={`${rowClass} ${narrow ? "min-h-11" : ""}`}>
                      <span aria-hidden="true" className="w-4 shrink-0 text-center text-[var(--mpi-focus)]">{level === currentLevel ? "✓" : ""}</span>
                      <span>{level}</span>
                    </button>
                  ))}
                </div>
              ) : <p className="p-3 text-sm text-[var(--mpi-muted)]">{levelValue}</p>}
            </div>
          )}
        </div>
      </div>
    </>
  );
}

function ErrorNotice({ error }: { error: string }) {
  return <p role="alert" className="px-3 py-2 text-sm text-red-300">{error}</p>;
}
