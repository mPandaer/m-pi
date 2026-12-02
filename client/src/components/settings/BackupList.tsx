import { useState } from "react";
import type { BackupInfo, BackupReason } from "@shared/providers.js";

export interface BackupListProps {
  backups: BackupInfo[];
  onRestore?(name: string): void | Promise<void>;
}

const REASON_LABELS: Record<BackupReason, string> = {
  takeover: "接管",
  save: "保存",
  "overwrite-external": "覆盖外部修改",
  "before-restore": "还原前",
  "failed-save": "保存失败",
};

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("zh-CN", { hour12: false });
}

function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/** 备份列表：不自动清理；只能手动还原。 */
export function BackupList({ backups, onRestore }: BackupListProps) {
  const [busy, setBusy] = useState<string | null>(null);

  async function restore(name: string): Promise<void> {
    if (busy !== null || onRestore === undefined) return;
    setBusy(name);
    try {
      await onRestore(name);
    } finally {
      setBusy(null);
    }
  }

  if (backups.length === 0) {
    return <p className="p-4 text-sm text-neutral-500">还没有备份。</p>;
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-max text-left text-sm">
        <thead className="bg-neutral-900 text-xs text-neutral-400">
          <tr>
            <th scope="col" className="px-3 py-2 font-medium">时间</th>
            <th scope="col" className="px-3 py-2 font-medium">原因</th>
            <th scope="col" className="px-3 py-2 font-medium">大小</th>
            <th scope="col" className="px-3 py-2 font-medium">模型数</th>
            <th scope="col" className="px-3 py-2 font-medium">操作</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-neutral-800">
          {backups.map((backup) => (
            <tr key={backup.name}>
              <td className="px-3 py-2 text-neutral-300">{formatTime(backup.createdAt)}</td>
              <td className="px-3 py-2 text-neutral-400">
                {REASON_LABELS[backup.reason] ?? backup.reason}
              </td>
              <td className="px-3 py-2 text-neutral-400">{formatSize(backup.size)}</td>
              <td className="px-3 py-2 text-neutral-400">
                {backup.modelCount === null ? "无法解析" : `${backup.modelCount} 个模型`}
              </td>
              <td className="px-3 py-2">
                <button
                  type="button"
                  aria-label={`还原 ${backup.name}`}
                  onClick={() => void restore(backup.name)}
                  disabled={busy !== null || onRestore === undefined}
                  className="rounded border border-neutral-700 px-2 py-0.5 text-xs text-neutral-200 hover:bg-neutral-800 disabled:opacity-60"
                >
                  还原
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
