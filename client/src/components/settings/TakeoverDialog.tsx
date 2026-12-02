import { useState } from "react";
import type { TakeoverPreview } from "@shared/providers.js";

export interface TakeoverDialogProps {
  preview: TakeoverPreview;
  onConfirm?(): void | Promise<void>;
  onCancel(): void;
}

/**
 * 接管/创建确认弹窗：列出将被丢弃的字段路径与整条内置/扩展供应商覆盖。
 * 只有「接管并丢弃这些内容」一个推进动作；文件不存在时是「创建配置」。
 */
export function TakeoverDialog({ preview, onConfirm, onCancel }: TakeoverDialogProps) {
  const [busy, setBusy] = useState(false);
  const creating = preview.file.state === "absent";

  async function confirm(): Promise<void> {
    if (busy || onConfirm === undefined) return;
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="takeover-title"
        className="max-h-[80vh] w-full max-w-lg overflow-y-auto rounded-lg border border-neutral-700 bg-neutral-900 p-4 shadow-xl"
      >
        <h2 id="takeover-title" className="text-base font-semibold text-neutral-100">
          {creating ? "创建 models.json" : "接管 models.json"}
        </h2>
        <p className="mt-1 text-sm text-neutral-400">
          {creating
            ? "将创建一份由 m-pi 管理的空配置，之后可以添加供应商。"
            : "接管后会重写文件，以下内容将不再保留；操作前会自动备份原文件。"}
        </p>

        {preview.dropped.length > 0 ? (
          <section className="mt-3">
            <h3 className="text-xs font-medium text-amber-300">将丢弃的字段</h3>
            <ul className="mt-1 max-h-40 overflow-y-auto rounded border border-neutral-800 bg-neutral-950 p-2 font-mono text-xs text-neutral-300">
              {preview.dropped.map((path) => (
                <li key={path} className="break-all">{path}</li>
              ))}
            </ul>
          </section>
        ) : null}

        {preview.overrides.length > 0 ? (
          <section className="mt-3">
            <h3 className="text-xs font-medium text-amber-300">
              将丢弃的内置/扩展供应商覆盖
            </h3>
            <ul className="mt-1 max-h-40 overflow-y-auto rounded border border-neutral-800 bg-neutral-950 p-2 font-mono text-xs text-neutral-300">
              {preview.overrides.map((id) => (
                <li key={id} className="break-all">{id}</li>
              ))}
            </ul>
          </section>
        ) : null}

        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="rounded-md border border-neutral-700 px-3 py-1.5 text-sm text-neutral-200 hover:bg-neutral-800 disabled:opacity-60"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => void confirm()}
            disabled={busy || onConfirm === undefined}
            className="rounded-md bg-amber-300 px-3 py-1.5 text-sm font-medium text-neutral-900 hover:bg-amber-200 disabled:opacity-60"
          >
            {creating ? "创建配置" : "接管并丢弃这些内容"}
          </button>
        </div>
      </div>
    </div>
  );
}
