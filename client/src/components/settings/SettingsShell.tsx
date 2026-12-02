import { ProviderSettings } from "./ProviderSettings.js";

export interface SettingsShellProps {
  onBack(): void;
}

/**
 * 设置页外壳：左侧竖 Tab（当前只有「供应商」），右侧内容，
 * 左下返回会话。Task 9 只提供只读视图。
 */
export function SettingsShell({ onBack }: SettingsShellProps) {
  return (
    <div className="flex h-[var(--mpi-app-height,100dvh)] overflow-hidden bg-neutral-950 text-neutral-100">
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

      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <ProviderSettings />
      </main>
    </div>
  );
}
