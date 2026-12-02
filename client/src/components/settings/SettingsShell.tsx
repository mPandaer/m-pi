import { useEffect, useState } from "react";
import { ProviderSettings } from "./ProviderSettings.js";

const NARROW_BREAKPOINT = 768;

export interface SettingsShellProps {
  onBack(): void;
}

export function SettingsShell({ onBack }: SettingsShellProps) {
  const [narrow, setNarrow] = useState(
    () => typeof window !== "undefined" && window.innerWidth < NARROW_BREAKPOINT,
  );

  useEffect(() => {
    const onResize = (): void => setNarrow(window.innerWidth < NARROW_BREAKPOINT);
    window.addEventListener("resize", onResize);
    onResize();
    return () => window.removeEventListener("resize", onResize);
  }, []);

  return (
    <div
      data-testid="settings-shell"
      className={`flex h-[var(--mpi-app-height,100dvh)] max-w-full overflow-hidden bg-neutral-950 text-neutral-100 ${narrow ? "flex-col" : ""}`}
    >
      {narrow ? (
        <header className="flex shrink-0 items-center gap-3 border-b border-[var(--mpi-border)] bg-[var(--mpi-sidebar)] px-3 text-[var(--mpi-strong)]">
          <button
            type="button"
            onClick={onBack}
            className="min-h-11 rounded-md px-2 text-sm transition hover:bg-[var(--mpi-hover)] focus-visible:outline-2 focus-visible:outline-[var(--mpi-focus)]"
          >
            ← 返回会话
          </button>
          <span className="text-sm font-semibold">设置</span>
        </header>
      ) : (
        <nav
          aria-label="设置"
          className="flex w-44 shrink-0 flex-col border-r border-neutral-800 bg-neutral-900/60"
        >
          <div className="px-3 py-3">
            <span className="text-sm font-semibold tracking-tight text-neutral-200">设置</span>
          </div>

          <div className="min-h-0 flex-1 px-2 py-2">
            <button
              type="button"
              aria-current="page"
              className="w-full rounded-md bg-neutral-800 px-2 py-2 text-left text-sm text-neutral-100"
            >
              供应商
            </button>
          </div>

          <div className="border-t border-neutral-800 p-2">
            <button
              type="button"
              onClick={onBack}
              className="w-full rounded-md px-2 py-2 text-left text-sm text-neutral-400 transition hover:bg-neutral-800 hover:text-neutral-100"
            >
              ← 返回会话
            </button>
          </div>
        </nav>
      )}

      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <ProviderSettings narrow={narrow} />
      </main>
    </div>
  );
}
