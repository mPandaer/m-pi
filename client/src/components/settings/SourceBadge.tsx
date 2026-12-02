import type { SourceKind } from "@shared/providers.js";

const LABELS: Record<SourceKind, string> = {
  provider: "供应商",
  "pi-catalog": "pi 目录",
  "models-dev": "目录（参考）",
  default: "默认",
  manual: "手填",
};

/** 逐字段来源徽章；`sources` 里没有该字段时不渲染。 */
export function SourceBadge({ kind }: { kind?: SourceKind }) {
  if (kind === undefined) return null;
  return (
    <span className="ml-1 rounded bg-neutral-800 px-1 py-0.5 text-[10px] font-normal text-neutral-400">
      {LABELS[kind]}
    </span>
  );
}
