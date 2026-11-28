import type { ReactNode } from "react";

export interface EmptyStateProps {
  title: string;
  description?: string;
  action?: ReactNode;
  /** 额外容器类，便于在侧栏等窄容器里调整留白。 */
  className?: string;
}

/** 统一的空态/引导块：标题必填，说明与操作可选。 */
export function EmptyState({ title, description, action, className = "" }: EmptyStateProps) {
  return (
    <div
      className={`flex flex-col items-center justify-center gap-2 px-4 py-10 text-center ${className}`}
    >
      <p className="text-sm font-medium text-neutral-300">{title}</p>
      {description === undefined ? null : (
        <p className="max-w-sm text-xs leading-relaxed text-neutral-500">{description}</p>
      )}
      {action === undefined ? null : <div className="mt-2">{action}</div>}
    </div>
  );
}
