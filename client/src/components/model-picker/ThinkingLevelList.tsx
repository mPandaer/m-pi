import type { ModelOption } from "@shared/session.js";
import { modelKey } from "./ModelList.js";

export interface ThinkingLevelListProps {
  /** 左栏高亮的模型；null 表示没有可选模型。 */
  model: ModelOption | null;
  /** 该模型可用的思考级别；当前模型用 ModelState.thinkingLevels，其他模型按 thinkingLevelMap 推导。 */
  levels: string[];
  /** false 表示该模型不支持思考。 */
  supported: boolean;
  current: string | null;
  highlightedIndex: number;
  active: boolean;
  onHighlight(index: number): void;
  onSelect(level: string): void;
}

export function ThinkingLevelList({
  model,
  levels,
  supported,
  current,
  highlightedIndex,
  active,
  onHighlight,
  onSelect,
}: ThinkingLevelListProps) {
  return (
    <div className="flex min-h-0 flex-1 flex-col border-l border-neutral-800">
      <div className="border-b border-neutral-800 px-2 py-2">
        <p className="text-xs font-medium uppercase tracking-wide text-neutral-500">思考级别</p>
        {model === null ? null : (
          <p className="truncate text-xs text-neutral-500">{modelKey(model)}</p>
        )}
      </div>

      <div
        role="listbox"
        aria-label="思考级别"
        className={`min-h-0 flex-1 overflow-y-auto p-1 ${active ? "ring-1 ring-inset ring-neutral-700" : ""}`}
      >
        {model === null ? (
          <p className="px-2 py-3 text-sm text-neutral-500">先选择一个模型</p>
        ) : !supported ? (
          <p className="px-2 py-3 text-sm text-neutral-500" data-testid="thinking-unsupported">
            不支持思考
          </p>
        ) : levels.length === 0 ? (
          <p className="px-2 py-3 text-sm text-neutral-500">没有可用思考级别</p>
        ) : (
          levels.map((level, index) => {
            const selected = level === current;
            return (
              <button
                key={level}
                type="button"
                role="option"
                aria-selected={index === highlightedIndex}
                aria-label={level}
                onMouseEnter={() => onHighlight(index)}
                onClick={() => onSelect(level)}
                className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left transition ${
                  index === highlightedIndex ? "bg-neutral-800" : "hover:bg-neutral-800/60"
                }`}
              >
                <span aria-hidden="true" className="w-3 shrink-0 text-xs text-emerald-400">
                  {selected ? "✓" : ""}
                </span>
                <span className="text-sm text-neutral-100">{level}</span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
