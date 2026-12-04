import { useId } from "react";
import type { KeyboardEvent, RefObject } from "react";
import type { ModelOption } from "@shared/session.js";
import { Check, ICON_PROPS, Star } from "./icons.js";

export interface ModelListProps {
  models: ModelOption[];
  query: string;
  /** 当前模型不可用时的提示行；null 表示当前模型可用或没有当前模型。 */
  unavailableLabel: string | null;
  currentKey: string | null;
  /** 新会话默认模型的身份 key；null 表示跟随 pi 默认。 */
  defaultKey?: string | null;
  highlightedKey: string | null;
  searchRef: RefObject<HTMLInputElement | null>;
  listRef: RefObject<HTMLDivElement | null>;
  pending: boolean;
  onQueryChange(value: string): void;
  onSearchKeyDown(event: KeyboardEvent<HTMLInputElement>): void;
  onHighlight(identity: string): void;
  onSelect(model: ModelOption): void;
}

function formatContext(value: number): string {
  if (value >= 1000) return `${Math.round(value / 1000)}K`;
  return String(value);
}

export function modelKey(model: { provider: string; modelId: string }): string {
  return `${model.provider}/${model.modelId}`;
}

/** 身份 key：provider 与 modelId 都可能含 `/`，显示 key 因此可能撞车，比较与 React key 用这个。 */
export function modelIdentity(model: { provider: string; modelId: string }): string {
  return `${model.provider}\u0000${model.modelId}`;
}

export function ModelList({
  models,
  query,
  unavailableLabel,
  currentKey,
  defaultKey = null,
  highlightedKey,
  searchRef,
  listRef,
  pending,
  onQueryChange,
  onSearchKeyDown,
  onHighlight,
  onSelect,
}: ModelListProps) {
  const listId = useId();
  const highlightedIndex = models.findIndex((model) => modelIdentity(model) === highlightedKey);
  const optionId = (index: number) => `${listId}-${index}`;
  return (
    <div>
      <div className="border-b border-[var(--mpi-border)] p-2">
        <input
          ref={searchRef}
          value={query}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={highlightedIndex < 0 ? undefined : optionId(highlightedIndex)}
          aria-label="搜索模型"
          placeholder="搜索供应商或模型…"
          onKeyDown={onSearchKeyDown}
          onChange={(event) => onQueryChange(event.target.value)}
          className="w-full rounded-md border border-[var(--mpi-border)] bg-[var(--mpi-raised)] px-2.5 py-1.5 text-base outline-none placeholder:text-[var(--mpi-muted)] focus:border-[var(--mpi-focus)] md:text-sm"
        />
      </div>

      {unavailableLabel === null ? null : (
        <p data-testid="model-unavailable" className="m-1 rounded bg-amber-950/50 px-2 py-1.5 text-xs text-amber-300">
          {unavailableLabel}
        </p>
      )}
      {models.length === 0 ? <p role="status" className="px-3 py-2 text-sm text-[var(--mpi-muted)]">没有匹配的模型</p> : null}
      <div ref={listRef} id={listId} role="listbox" aria-label="模型" className="p-1">
        {models.map((model, index) => {
          const identity = modelIdentity(model);
          const key = modelKey(model);
          const current = identity === currentKey;
          const isDefault = identity === defaultKey;
          const highlighted = identity === highlightedKey;
          return (
            <button
              key={identity}
              id={optionId(index)}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={current}
              aria-disabled={pending || undefined}
              aria-label={model.label === undefined ? key : `${key} ${model.label}`}
              data-model-key={key}
              data-current={current ? "true" : undefined}
              onMouseEnter={() => onHighlight(identity)}
              onClick={() => onSelect(model)}
              className={`flex min-h-11 w-full items-center gap-2 rounded px-2 py-1.5 text-left transition md:min-h-0 ${
                highlighted ? "bg-[var(--mpi-hover)]" : "hover:bg-[var(--mpi-hover)]"
              }`}
            >
              <span aria-hidden="true" className="flex w-3 shrink-0 justify-center text-[var(--mpi-focus)]">
                {current ? <Check {...ICON_PROPS} size={12} data-icon="current" /> : null}
              </span>
              {isDefault ? (
                <span role="img" aria-label="新会话默认" title="新会话默认" className="flex shrink-0 text-amber-400">
                  <Star {...ICON_PROPS} size={12} fill="currentColor" data-icon="default" />
                </span>
              ) : null}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">
                  <span className="text-[var(--mpi-muted)]">{model.provider}/</span>
                  <span className="text-[var(--mpi-strong)]">{model.modelId}</span>
                </span>
                {model.label === undefined ? null : (
                  <span className="block truncate text-xs text-[var(--mpi-muted)]">{model.label}</span>
                )}
              </span>
              <span className="flex shrink-0 items-center gap-2 text-[11px] text-[var(--mpi-muted)]">
                {model.reasoning === true ? <span>推理</span> : null}
                {model.contextWindow === undefined ? null : (
                  <span>{formatContext(model.contextWindow)}</span>
                )}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
