import { useEffect, useId, useState, type ReactNode } from "react";
import { MODEL_COST_FIELDS, type FetchedModel, type ModelCost, type ModelCostField, type ProviderModel, type SourceField, type SourceKind } from "@shared/providers.js";
import { AdvancedJson } from "./AdvancedJson.js";
import { SourceBadge } from "./SourceBadge.js";

export const MODEL_ADVANCED_FORBIDDEN = [
  "id",
  "name",
  "reasoning",
  "input",
  "contextWindow",
  "maxTokens",
  "cost",
  "thinkingLevelMap",
] as const;

export type ModelCostDraft = Record<ModelCostField, string>;

export function toModelCostDraft(cost?: ModelCost): ModelCostDraft {
  return {
    input: String(cost?.input ?? ""), output: String(cost?.output ?? ""),
    cacheRead: String(cost?.cacheRead ?? ""), cacheWrite: String(cost?.cacheWrite ?? ""),
  };
}

const IDENTITY_THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function fetchedThinkingLevelMap(model: FetchedModel): Record<string, string> {
  return Object.fromEntries(IDENTITY_THINKING_LEVELS
    .filter((level) => model.thinkingLevels?.includes(level))
    .map((level) => [level, level]));
}

export interface ModelDraft {
  /** React key；与标识无关，删除行时保持稳定。 */
  key: string;
  /** 已保存模型的原始标识，用于查来源。 */
  originalId?: string;
  id: string;
  name: string;
  contextWindow: string;
  maxTokens: string;
  inputText: boolean;
  inputImage: boolean;
  reasoning: boolean;
  /** 原模型是否显式写过 reasoning（false 也要保留）。 */
  reasoningWasDefined: boolean;
  cost: ModelCostDraft;
  thinkingLevelMap: Record<string, unknown>;
  advanced: Record<string, unknown>;
  /** 用户手改过的来源字段。 */
  manual: Partial<Record<SourceField, boolean>>;
}

let nextDraftKey = 0;

export function newDraftKey(): string {
  nextDraftKey += 1;
  return `model-draft-${nextDraftKey}`;
}

export function toModelDraft(model: ProviderModel | FetchedModel): ModelDraft {
  return {
    key: newDraftKey(),
    originalId: model.id,
    id: model.id,
    name: model.name ?? "",
    contextWindow: model.contextWindow === undefined ? "" : String(model.contextWindow),
    maxTokens: model.maxTokens === undefined ? "" : String(model.maxTokens),
    inputText: model.input?.includes("text") ?? false,
    inputImage: model.input?.includes("image") ?? false,
    reasoning: model.reasoning ?? false,
    reasoningWasDefined: model.reasoning !== undefined,
    cost: toModelCostDraft(model.cost),
    thinkingLevelMap: { ...("source" in model ? fetchedThinkingLevelMap(model) : model.thinkingLevelMap) },
    advanced: { ...("advanced" in model ? model.advanced : undefined) },
    manual: {},
  };
}

export interface ModelRowProps {
  index: number;
  draft: ModelDraft;
  sources?: Partial<Record<SourceField, SourceKind>>;
  expanded: boolean;
  onToggle(): void;
  onChange(next: ModelDraft): void;
  onRemove?(): void;
  /** 候选行用勾选框和元数据替代普通标题。 */
  summary?: ReactNode;
  /** 两个高级 JSON 文本框是否都可解析；父表单据此阻止提交。 */
  onValidityChange?(valid: boolean): void;
}

function markManual(
  draft: ModelDraft,
  field: SourceField,
): Partial<Record<SourceField, boolean>> {
  return { ...draft.manual, [field]: true };
}

export function ModelRow({
  index,
  draft,
  sources,
  expanded,
  onToggle,
  onChange,
  onRemove,
  summary,
  onValidityChange,
}: ModelRowProps) {
  const prefix = useId();
  const position = index + 1;
  const title = draft.id === "" ? "新模型" : draft.id;
  const [mapValid, setMapValid] = useState(true);
  const [advancedValid, setAdvancedValid] = useState(true);

  useEffect(() => {
    onValidityChange?.(mapValid && advancedValid);
  }, [mapValid, advancedValid, onValidityChange]);

  // 收起时高级 JSON 文本框被卸载，非法文本也随之丢弃，恢复为可提交。
  useEffect(() => {
    if (!expanded) {
      setMapValid(true);
      setAdvancedValid(true);
    }
  }, [expanded]);

  function effective(field: SourceField): SourceKind | undefined {
    return draft.manual[field] === true ? "manual" : sources?.[field];
  }

  function priceSource(): SourceKind | undefined {
    const kinds = MODEL_COST_FIELDS.filter((field) => draft.cost[field] !== "")
      .map((field) => effective(`cost.${field}`) ?? sources?.cost);
    const first = kinds[0];
    return kinds.every((kind) => kind === first) ? first : undefined;
  }

  function patch(patchValue: Partial<ModelDraft>): void {
    onChange({ ...draft, ...patchValue });
  }

  function patchCost(field: keyof ModelCostDraft, value: string): void {
    onChange({
      ...draft,
      cost: { ...draft.cost, [field]: value },
      manual: markManual(draft, `cost.${field}`),
    });
  }

  return (
    <li className="rounded border border-neutral-800">
      <div className="flex min-w-0 items-center gap-2 px-3 py-2">
        {summary}
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-label={`${expanded ? "收起" : "展开"}模型 ${title}`}
          className="max-md:max-w-[45%] max-md:truncate rounded border border-neutral-700 px-2 py-0.5 text-xs text-neutral-300 hover:bg-neutral-800"
        >
          {expanded ? "收起" : "展开"}{summary === undefined ? `模型 ${title}` : ""}
        </button>
        {summary === undefined ? (
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-neutral-300">
            {title}
            {draft.name === "" ? null : (
              <span className="ml-2 font-sans text-neutral-500">{draft.name}</span>
            )}
          </span>
        ) : null}
        {onRemove === undefined ? null : (
          <button
            type="button"
            onClick={onRemove}
            className="max-md:max-w-[45%] max-md:truncate rounded border border-neutral-700 px-2 py-0.5 text-xs text-red-300 hover:bg-red-950"
          >
            删除模型 {title}
          </button>
        )}
      </div>

      {expanded ? (
        <div className="space-y-3 border-t border-neutral-800 px-3 py-3">
          <div className="grid grid-cols-[8rem_minmax(0,1fr)] items-center gap-2">
            <label htmlFor={`${prefix}-id`} className="text-xs text-neutral-400">
              模型 ID
            </label>
            <input
              id={`${prefix}-id`}
              value={draft.id}
              onChange={(event) => patch({ id: event.target.value })}
              className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 font-mono text-xs text-neutral-200 outline-none focus:border-neutral-500"
            />
          </div>

          <div className="grid grid-cols-[8rem_minmax(0,1fr)] items-center gap-2">
            <label htmlFor={`${prefix}-name`} className="text-xs text-neutral-400">
              显示名
            </label>
            <input
              id={`${prefix}-name`}
              value={draft.name}
              onChange={(event) => patch({ name: event.target.value })}
              className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-200 outline-none focus:border-neutral-500"
            />
          </div>

          <div className="grid grid-cols-[8rem_minmax(0,1fr)] items-center gap-2">
            <label htmlFor={`${prefix}-context`} className="text-xs text-neutral-400">
              上下文
              <SourceBadge kind={effective("contextWindow")} />
            </label>
            <input
              id={`${prefix}-context`}
              aria-label={`模型 ${position} 上下文`}
              inputMode="numeric"
              value={draft.contextWindow}
              onChange={(event) =>
                onChange({
                  ...draft,
                  contextWindow: event.target.value,
                  manual: markManual(draft, "contextWindow"),
                })
              }
              className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-200 outline-none focus:border-neutral-500"
            />
          </div>

          <div className="grid grid-cols-[8rem_minmax(0,1fr)] items-center gap-2">
            <label htmlFor={`${prefix}-max`} className="text-xs text-neutral-400">
              最大输出
              <SourceBadge kind={effective("maxTokens")} />
            </label>
            <input
              id={`${prefix}-max`}
              aria-label={`模型 ${position} 最大输出`}
              inputMode="numeric"
              value={draft.maxTokens}
              onChange={(event) =>
                onChange({
                  ...draft,
                  maxTokens: event.target.value,
                  manual: markManual(draft, "maxTokens"),
                })
              }
              className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-200 outline-none focus:border-neutral-500"
            />
          </div>

          <fieldset className="grid grid-cols-[8rem_minmax(0,1fr)] items-center gap-2">
            <legend className="text-xs text-neutral-400">
              输入类型
              <SourceBadge kind={effective("input")} />
            </legend>
            <div className="flex gap-4 text-xs text-neutral-300">
              <label className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={draft.inputText}
                  onChange={(event) =>
                    onChange({
                      ...draft,
                      inputText: event.target.checked,
                      manual: markManual(draft, "input"),
                    })
                  }
                />
                text
              </label>
              <label className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={draft.inputImage}
                  onChange={(event) =>
                    onChange({
                      ...draft,
                      inputImage: event.target.checked,
                      manual: markManual(draft, "input"),
                    })
                  }
                />
                image
              </label>
            </div>
          </fieldset>

          <div className="grid grid-cols-[8rem_minmax(0,1fr)] items-center gap-2">
            <span className="text-xs text-neutral-400">
              推理
              <SourceBadge kind={effective("reasoning")} />
            </span>
            <label className="flex items-center gap-1 text-xs text-neutral-300">
              <input
                type="checkbox"
                aria-label={`模型 ${position} 推理`}
                checked={draft.reasoning}
                onChange={(event) =>
                  onChange({
                    ...draft,
                    reasoning: event.target.checked,
                    manual: markManual(draft, "reasoning"),
                  })
                }
              />
              支持推理
            </label>
          </div>

          <div className="grid grid-cols-1 items-start gap-2 md:grid-cols-[8rem_minmax(0,1fr)]">
            <span className="pt-1 text-xs text-neutral-400">
              价格
              <SourceBadge kind={priceSource()} />
            </span>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  ["input", "输入"],
                  ["output", "输出"],
                  ["cacheRead", "缓存读"],
                  ["cacheWrite", "缓存写"],
                ] as const
              ).map(([field, label]) => (
                <label key={field} className="flex items-center gap-1 text-xs text-neutral-400">
                  <span className="w-12 shrink-0">{label}</span>
                  <input
                    aria-label={`模型 ${position} 价格 ${field}`}
                    inputMode="decimal"
                    value={draft.cost[field]}
                    onChange={(event) => patchCost(field, event.target.value)}
                    className="min-w-0 w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-200 outline-none focus:border-neutral-500"
                  />
                </label>
              ))}
            </div>
          </div>

          <AdvancedJson
            label={`模型 ${position} 思考档位映射`}
            badge={<SourceBadge kind={effective("thinkingLevelMap")} />}
            value={draft.thinkingLevelMap}
            onChange={(value) => patch({ thinkingLevelMap: value, manual: markManual(draft, "thinkingLevelMap") })}
            forbidden={[]}
            onValidityChange={setMapValid}
          />

          <AdvancedJson
            label={`模型 ${position} 高级 JSON`}
            value={draft.advanced}
            onChange={(value) => patch({ advanced: value })}
            forbidden={MODEL_ADVANCED_FORBIDDEN}
            onValidityChange={setAdvancedValid}
          />
        </div>
      ) : null}
    </li>
  );
}
