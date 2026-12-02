import { useState } from "react";
import type { BuiltinCatalogState } from "@shared/providers.js";

export interface BuiltinProvidersProps {
  catalog: BuiltinCatalogState;
  configuredIds: ReadonlySet<string>;
  onAdd(id: string): void;
  onOpen(id: string): void;
}

const ROW = "w-full min-w-0 rounded-md px-2 py-2 text-left text-[var(--mpi-text)] enabled:hover:bg-[var(--mpi-hover)] focus-visible:outline-2 focus-visible:outline-[var(--mpi-focus)] disabled:opacity-60";

export function BuiltinProviders({ catalog, configuredIds, onAdd, onOpen }: BuiltinProvidersProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");

  if (!catalog.available) {
    return (
      <section aria-label="内置供应商" className="min-w-0">
        <p className="px-2 py-2 text-xs text-[var(--mpi-muted)] wrap-anywhere">
          内置目录不可用，暂时只读：{catalog.reason}
        </p>
        {[...configuredIds].map((id) => (
          <button key={id} type="button" className={ROW} disabled>
            <span className="block truncate font-mono text-xs" title={id}>{id}</span>
          </button>
        ))}
      </section>
    );
  }

  const query = search.trim().toLowerCase();
  const providers = catalog.providers.filter(({ id, name }) =>
    id.toLowerCase().includes(query) || name.toLowerCase().includes(query));
  const catalogIds = new Set(catalog.providers.map(({ id }) => id));
  const missingIds = [...configuredIds].filter((id) => !catalogIds.has(id) && id.toLowerCase().includes(query));
  const configuredCount = catalog.providers.filter(({ id, configured }) => configured || configuredIds.has(id)).length;

  return (
    <section aria-label="内置供应商" className="mb-3 min-w-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="flex min-h-11 w-full items-center gap-1 rounded-md px-2 text-left text-xs font-medium text-[var(--mpi-muted)] hover:bg-[var(--mpi-hover)] focus-visible:outline-2 focus-visible:outline-[var(--mpi-focus)]"
      >
        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className={`size-4 shrink-0 ${open ? "rotate-90" : ""}`}>
          <path d="m6 4 4 4-4 4" />
        </svg>
        内置供应商（{configuredCount}/{catalog.providers.length}）
      </button>
      {open ? (
        <div className="min-w-0 space-y-1">
          <input
            type="search"
            aria-label="搜索内置供应商"
            placeholder="搜索名称或 ID"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="min-h-11 w-full min-w-0 rounded-md border border-[var(--mpi-border)] bg-[var(--mpi-canvas)] px-2 text-sm text-[var(--mpi-text)] outline-none focus:border-[var(--mpi-focus)]"
          />
          {providers.map((provider) => {
            const configured = provider.configured || configuredIds.has(provider.id);
            return (
              <button
                key={provider.id}
                type="button"
                title={provider.name}
                className={ROW}
                onClick={() => (configured || !provider.auth.includes("apiKey") ? onOpen : onAdd)(provider.id)}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm">{provider.name}</span>
                  <span className="shrink-0 rounded bg-[var(--mpi-surface)] px-1 text-xs text-[var(--mpi-muted)]">内置</span>
                </span>
                <span className="flex min-w-0 items-center gap-2 text-xs text-[var(--mpi-muted)]">
                  <span className="min-w-0 flex-1 truncate font-mono">{provider.id}</span>
                  <span className="shrink-0">{configured ? "已配置" : "未配置"}</span>
                </span>
                {provider.fromStore ? <span className="block text-xs text-[var(--mpi-muted)]">来自更新目录</span> : null}
              </button>
            );
          })}
          {missingIds.map((id) => (
            <button key={id} type="button" onClick={() => onOpen(id)} className={ROW}>
              <span className="block truncate font-mono text-xs" title={id}>{id}</span>
              <span className="block text-xs text-[var(--mpi-muted)]">pi 已不再内置该供应商</span>
            </button>
          ))}
          {providers.length === 0 && missingIds.length === 0 ? (
            <p className="px-2 py-2 text-xs text-[var(--mpi-muted)]">没有匹配的内置供应商。</p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
