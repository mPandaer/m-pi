import { useEffect, useMemo, useRef, useState } from "react";
import type { ModelOption, ModelProviderInfo, ModelState, NewSessionDefaults } from "@shared/session.js";
import { ApiError, fetchNewSessionDefault, setNewSessionDefault } from "../core/api.js";
import { beginDefaultWrite } from "../core/default-writes.js";
import { useSessionStore } from "../core/store/session.js";
import { modelIdentity, modelKey } from "../core/ui/ModelList.js";
import { Check, ICON_PROPS } from "../core/ui/icons.js";

export interface ModelSheetProps {
  sessionId: string;
  onClose(): void;
}

interface ModelGroup {
  provider: string;
  label: string;
  models: ModelOption[];
}

const CHIP_BASE = "inline-flex min-h-9 items-center rounded-full border px-3 text-sm transition active:bg-[var(--mpi-hover)]";
const CHIP_ON = "border-[var(--mpi-focus)] bg-[var(--mpi-focus)]/15 text-[var(--mpi-strong)]";
const CHIP_OFF = "border-[var(--mpi-border)] text-[var(--mpi-muted)]";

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

function providersOf(state: ModelState): ModelProviderInfo[] {
  return Array.isArray(state.providers) ? state.providers : [];
}

/** 供应商排序：接管的在前（保持返回顺序），外部供应商按 id 排序；组内保持原有模型顺序。 */
function groupModels(state: ModelState, query: string): ModelGroup[] {
  const providers = providersOf(state);
  const names = new Map<string, string | undefined>();
  const order: string[] = [];
  for (const provider of [
    ...providers.filter((item) => item.managed),
    ...providers.filter((item) => !item.managed).sort((a, b) => a.id.localeCompare(b.id)),
  ]) {
    if (order.includes(provider.id)) continue;
    order.push(provider.id);
    if (!names.has(provider.id)) names.set(provider.id, provider.name);
  }

  const needle = query.trim().toLowerCase();
  const matched = state.models.filter(({ provider, modelId, label }) => [
    provider,
    names.get(provider),
    modelId,
    label,
  ].some((value) => value?.toLowerCase().includes(needle)));

  const groups = new Map<string, ModelGroup>(
    order.map((id) => [id, { provider: id, label: names.get(id) ?? id, models: [] }]),
  );
  for (const model of matched) {
    let group = groups.get(model.provider);
    if (group === undefined) {
      group = { provider: model.provider, label: names.get(model.provider) ?? model.provider, models: [] };
      groups.set(model.provider, group);
    }
    group.models.push(model);
  }
  return [...groups.values()].filter((group) => group.models.length > 0);
}

function formatContext(value: number): string {
  return value >= 1000 ? `${Math.round(value / 1000)}K` : String(value);
}

/**
 * 手机端模型选择器：单页滚动的底部 sheet。
 * 思考强度 chips（当前模型不支持时整行隐藏）→ 搜索框（点击才聚焦）→ 分组模型列表 → 新会话默认。
 * 点 chip 立即生效并留在 sheet 里；点模型立即生效并收起。
 */
export function ModelSheet({ sessionId, onClose }: ModelSheetProps) {
  const state = useSessionStore((store) => store.modelStates.get(sessionId)) ?? null;
  const loadModelState = useSessionStore((store) => store.loadModelState);
  const setModel = useSessionStore((store) => store.setModel);
  const setThinkingLevel = useSessionStore((store) => store.setThinkingLevel);

  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [newDefault, setNewDefault] = useState<NewSessionDefaults | null>(null);
  const [defaultPending, setDefaultPending] = useState(false);
  const [query, setQuery] = useState("");

  const dialogRef = useRef<HTMLDivElement | null>(null);
  // 写请求未回来前挡住第二次点选，避免连点把两次切换排进同一条连接。
  const switching = useRef(false);

  useEffect(() => {
    // 初始读取与写共用同一代际：读取若晚于「设为默认」的写回，不能拿旧值盖掉新显示。
    const token = beginDefaultWrite();
    let cancelled = false;
    const applyRead = (value: NewSessionDefaults | null): void => {
      if (!cancelled && token.isLatest()) setNewDefault(value);
    };
    fetchNewSessionDefault().then(applyRead, () => applyRead(null));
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

  // 焦点落在 sheet 上：Esc 直接可用，又不替用户弹起软键盘。
  useEffect(() => {
    const trigger = document.activeElement;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      // 中文输入法组合期间的 Esc 属于输入法。
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const currentModel = state?.current ?? null;
  const currentKey = currentModel === null ? null : modelIdentity(currentModel);
  const currentLevel = state?.currentThinkingLevel ?? null;
  const levels = currentModel !== null
    && currentModel.reasoning !== false
    && Array.isArray(state?.thinkingLevels) ? state.thinkingLevels : [];
  const models = state === null ? [] : state.models;
  const unavailable = currentModel !== null && !models.some((model) => sameModel(model, currentModel))
    ? `当前模型不可用（${modelKey(currentModel)}）` : null;
  const groups = useMemo(() => state === null ? [] : groupModels(state, query), [state, query]);
  const defaultLabel = newDefault === null
    ? "跟随 pi 默认"
    : `${modelKey(newDefault)}${newDefault.thinkingLevel === undefined ? "" : ` · ${newDefault.thinkingLevel}`}`;

  async function applySelection(work: () => Promise<unknown>): Promise<boolean> {
    if (switching.current) return false;
    switching.current = true;
    setError(null);
    setPending(true);
    try {
      await work();
      return true;
    } catch (err: unknown) {
      setError(errorMessage(err));
      return false;
    } finally {
      switching.current = false;
      setPending(false);
    }
  }

  function selectModel(model: ModelOption): void {
    void applySelection(async () => {
      if (sameModel(currentModel, model)) return;
      await setModel(sessionId, model.provider, model.modelId);
    }).then((applied) => {
      if (applied) onClose();
    });
  }

  function selectLevel(level: string): void {
    void applySelection(async () => {
      // 列表可能在等待期间被模型切换改写；按 store 里的最新状态判断档位是否仍属于当前模型。
      const latest = useSessionStore.getState().modelStates.get(sessionId);
      if (latest === undefined || !sameModel(latest.current, currentModel)) return;
      if (!latest.thinkingLevels.includes(level)) return;
      if (latest.currentThinkingLevel !== level) await setThinkingLevel(sessionId, level);
    });
  }

  async function writeDefault(followPi: boolean): Promise<void> {
    if (switching.current || defaultPending) return;
    const latest = useSessionStore.getState().modelStates.get(sessionId);
    const model = latest?.current ?? null;
    if (!followPi && model === null) return;
    const token = beginDefaultWrite();
    setError(null);
    setDefaultPending(true);
    const level = latest?.currentThinkingLevel ?? null;
    try {
      const value = await setNewSessionDefault(followPi || model === null ? null : {
        provider: model.provider,
        modelId: model.modelId,
        ...(level === null ? {} : { thinkingLevel: level }),
      });
      if (token.isLatest()) setNewDefault(value);
    } catch (err: unknown) {
      if (token.isLatest()) setError(errorMessage(err));
    } finally {
      setDefaultPending(false);
    }
  }

  return (
    <>
      <div
        data-testid="model-sheet-backdrop"
        aria-hidden="true"
        onClick={onClose}
        className="absolute inset-0 z-40 bg-black/60"
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="模型与思考强度"
        aria-busy={pending || undefined}
        tabIndex={-1}
        data-testid="model-sheet"
        className="absolute inset-x-0 bottom-0 z-50 max-h-[85%] overflow-y-auto overscroll-contain rounded-t-2xl border-t border-[var(--mpi-border)] bg-[var(--mpi-surface)] pb-[env(safe-area-inset-bottom)] outline-none"
      >
        <div aria-hidden="true" data-testid="model-sheet-grabber" className="mx-auto my-2 h-1 w-9 rounded-full bg-[#55585e]" />
        <h2 className="px-4 pb-1 text-sm font-semibold text-[var(--mpi-strong)]">模型与思考强度</h2>

        {levels.length === 0 ? null : (
          <div role="group" aria-label="思考强度" className="flex flex-wrap items-center gap-1.5 px-4 py-2">
            {levels.map((level) => (
              <button
                key={level}
                type="button"
                aria-pressed={level === currentLevel}
                aria-disabled={pending || undefined}
                onClick={() => selectLevel(level)}
                className={`${CHIP_BASE} ${level === currentLevel ? CHIP_ON : CHIP_OFF}`}
              >
                {level}
              </button>
            ))}
          </div>
        )}

        <div className="px-4 pb-2">
          <input
            value={query}
            type="text"
            aria-label="搜索模型"
            placeholder="搜索模型"
            onChange={(event) => setQuery(event.target.value)}
            className="w-full rounded-lg border border-[var(--mpi-border)] bg-[var(--mpi-raised)] px-3 py-2 text-base text-[var(--mpi-strong)] outline-none placeholder:text-[var(--mpi-muted)] focus:border-[var(--mpi-focus)]"
          />
        </div>

        {error === null ? null : (
          <p role="alert" className="px-4 pb-2 text-sm text-red-300">{error}</p>
        )}
        {state !== null && unavailable !== null ? (
          <p data-testid="model-unavailable" className="mx-4 mb-1 rounded bg-amber-950/50 px-2 py-1.5 text-xs text-amber-300">
            {unavailable}
          </p>
        ) : null}

        {state === null ? (
          error === null ? <p className="px-4 pb-2 text-sm text-[var(--mpi-muted)]">正在加载模型状态…</p> : null
        ) : groups.length === 0 ? (
          <p role="status" className="px-4 pb-2 text-sm text-[var(--mpi-muted)]">没有匹配的模型</p>
        ) : (
          <div role="listbox" aria-label="模型" className="px-1 pb-2">
            {groups.map((group) => (
              <div key={group.provider} role="group" aria-label={group.label} data-provider={group.provider}>
                <h3 className="px-3 pb-0.5 pt-2 text-[11px] font-normal text-[var(--mpi-muted)]">{group.label}</h3>
                {group.models.map((model) => {
                  const identity = modelIdentity(model);
                  const current = identity === currentKey;
                  return (
                    <button
                      key={identity}
                      type="button"
                      role="option"
                      aria-selected={current}
                      aria-disabled={pending || undefined}
                      aria-label={model.label === undefined
                        ? modelKey(model)
                        : `${modelKey(model)} ${model.label}`}
                      data-model-key={modelKey(model)}
                      data-current={current ? "true" : undefined}
                      onClick={() => selectModel(model)}
                      className="flex min-h-12 w-full items-center gap-2 rounded px-2 py-1.5 text-left active:bg-[var(--mpi-hover)]"
                    >
                      <span aria-hidden="true" className="flex w-4 shrink-0 justify-center text-[var(--mpi-focus)]">
                        {current ? <Check {...ICON_PROPS} data-icon="current" /> : null}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[15px] text-[var(--mpi-strong)]">{model.modelId}</span>
                        {model.label === undefined ? null : (
                          <span className="block truncate text-xs text-[var(--mpi-muted)]">{model.label}</span>
                        )}
                      </span>
                      <span className="flex shrink-0 items-center gap-2 text-[11px] text-[var(--mpi-muted)]">
                        {model.reasoning === true ? <span>推理</span> : null}
                        {model.contextWindow === undefined ? null : <span>{formatContext(model.contextWindow)}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        )}

        <div className="border-t border-[var(--mpi-border)] px-4 py-2">
          <p className="truncate text-xs text-[var(--mpi-muted)]">新会话默认：{defaultLabel}</p>
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              onClick={() => void writeDefault(false)}
              disabled={pending || defaultPending || currentModel === null}
              className="min-h-10 flex-1 rounded-lg border border-[var(--mpi-border)] bg-[var(--mpi-raised)] text-sm text-[var(--mpi-strong)] active:bg-[var(--mpi-hover)] disabled:opacity-50"
            >
              设为默认
            </button>
            <button
              type="button"
              onClick={() => void writeDefault(true)}
              disabled={pending || defaultPending}
              className="min-h-10 flex-1 rounded-lg border border-[var(--mpi-border)] bg-[var(--mpi-canvas)] text-sm text-[var(--mpi-strong)] active:bg-[var(--mpi-hover)] disabled:opacity-50"
            >
              跟随 pi
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
