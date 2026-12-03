import { MagpieSettings } from "./MagpieSettings.js";

export interface SettingsShellProps {
  onBack(): void;
}

/** 桌面设置页：左侧导航 + 右侧内容。手机端设置页是独立实现（`mobile/SettingsScreen`）。 */
export function SettingsShell({ onBack }: SettingsShellProps) {
  return (
    <div
      data-testid="settings-shell"
      className="flex h-[var(--mpi-app-height,100dvh)] max-w-full overflow-hidden bg-[var(--mpi-canvas)] text-[var(--mpi-text)]"
    >
      <nav
        aria-label="设置"
        className="flex w-44 shrink-0 flex-col border-r border-[var(--mpi-border)] bg-[var(--mpi-sidebar)]"
      >
        <div className="px-3 py-3">
          <span className="text-sm font-semibold tracking-tight text-[var(--mpi-strong)]">设置</span>
        </div>

        <div className="min-h-0 flex-1 px-2 py-2">
          <button
            type="button"
            aria-current="page"
            className="w-full rounded-md bg-[var(--mpi-selected)] px-2 py-2 text-left text-sm text-[var(--mpi-strong)] focus-visible:outline-2 focus-visible:outline-[var(--mpi-focus)]"
          >
            模型与供应商
          </button>
        </div>

        <div className="border-t border-[var(--mpi-border)] p-2">
          <button
            type="button"
            onClick={onBack}
            className="w-full rounded-md px-2 py-2 text-left text-sm text-[var(--mpi-muted)] transition hover:bg-[var(--mpi-hover)] hover:text-[var(--mpi-strong)] focus-visible:outline-2 focus-visible:outline-[var(--mpi-focus)]"
          >
            ← 返回会话
          </button>
        </div>
      </nav>

      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <MagpieSettings />
      </main>
    </div>
  );
}
