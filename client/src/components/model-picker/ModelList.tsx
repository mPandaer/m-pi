import type { RefObject } from "react";
import type { ModelOption, ModelProviderInfo } from "@shared/session.js";

export interface ModelGroup {
  provider: ModelProviderInfo;
  models: ModelOption[];
}

export interface ModelListProps {
  groups: ModelGroup[];
  query: string;
  /** 当前模型不可用时的提示行；null 表示当前模型可用或没有当前模型。 */
  unavailableLabel: string | null;
  currentKey: string | null;
  /** 新会话默认模型的 key；null 表示跟随 pi 默认。 */
  defaultKey?: string | null;
  highlightedKey: string | null;
  searchRef: RefObject<HTMLInputElement | null>;
  active: boolean;
  onQueryChange(value: string): void;
  onHighlight(key: string): void;
  onSelect(model: ModelOption): void;
  onActivate(): void;
}

function formatContext(value: number): string {
  if (value >= 1000) return `${Math.round(value / 1000)}K`;
  return String(value);
}

export function modelKey(model: { provider: string; modelId: string }): string {
  return `${model.provider}/${model.modelId}`;
}

export function ModelList({
  groups,
  query,
  unavailableLabel,
  currentKey,
  defaultKey = null,
  highlightedKey,
  searchRef,
  active,
  onQueryChange,
  onHighlight,
  onSelect,
  onActivate,
}: ModelListProps) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-neutral-800 p-2">
        <input
          ref={searchRef}
          value={query}
          type="text"
          aria-label="搜索模型"
          placeholder="搜索供应商或模型…"
          onFocus={onActivate}
          onChange={(event) => onQueryChange(event.target.value)}
          className="w-full rounded-md border border-neutral-700 bg-neutral-950 px-2.5 py-1.5 text-sm text-neutral-100 outline-none placeholder:text-neutral-600 focus:border-neutral-500"
        />
      </div>

      <div
        role="listbox"
        aria-label="模型"
        className={`min-h-0 flex-1 overflow-y-auto p-1 ${active ? "ring-1 ring-inset ring-neutral-700" : ""}`}
      >
        {unavailableLabel === null ? null : (
          <p
            data-testid="model-unavailable"
            className="mb-1 rounded bg-amber-950/50 px-2 py-1.5 text-xs text-amber-300"
          >
            {unavailableLabel}
          </p>
        )}

        {groups.length === 0 ? (
          <p className="px-2 py-3 text-sm text-neutral-500">没有匹配的模型</p>
        ) : (
          groups.map((group) => (
            <div key={group.provider.id} className="mb-1">
              <div className="px-2 py-1 text-xs font-medium uppercase tracking-wide text-neutral-500">
                {group.provider.name ?? group.provider.id}
              </div>
              {group.models.map((model) => {
                const key = modelKey(model);
                const current = key === currentKey;
                const isDefault = key === defaultKey;
                const highlighted = key === highlightedKey;
                return (
                  <button
                    key={key}
                    type="button"
                    role="option"
                    aria-selected={highlighted}
                    aria-label={model.label === undefined ? key : `${key} ${model.label}`}
                    data-model-key={key}
                    data-current={current ? "true" : undefined}
                    onMouseEnter={() => onHighlight(key)}
                    onClick={() => onSelect(model)}
                    className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left transition ${
                      highlighted ? "bg-neutral-800" : "hover:bg-neutral-800/60"
                    }`}
                  >
                    <span aria-hidden="true" className="w-3 shrink-0 text-xs text-emerald-400">
                      {current ? "✓" : ""}
                    </span>
                    {isDefault ? (
                      <span role="img" aria-label="新会话默认" title="新会话默认" className="shrink-0 text-xs text-amber-400">
                        ★
                      </span>
                    ) : null}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-neutral-100">{key}</span>
                      {model.label === undefined ? null : (
                        <span className="block truncate text-xs text-neutral-500">
                          {model.label}
                        </span>
                      )}
                    </span>
                    <span className="flex shrink-0 items-center gap-2 text-[11px] text-neutral-500">
                      {model.reasoning === true ? <span>推理</span> : null}
                      {model.contextWindow === undefined ? null : (
                        <span>{formatContext(model.contextWindow)}</span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
