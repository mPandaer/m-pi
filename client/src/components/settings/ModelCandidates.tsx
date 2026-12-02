import type { FetchedModel, SourceField, SourceKind } from "@shared/providers.js";
import { ModelRow, toModelDraft, type ModelDraft } from "./ModelRow.js";

export interface ModelCandidate {
  draft: ModelDraft;
  selected: boolean;
  expanded: boolean;
  valid: boolean;
  manual: boolean;
  chat?: boolean;
  thinkingLevels?: string[];
  sources: Partial<Record<SourceField, SourceKind>>;
}

export function toModelCandidate(model: FetchedModel): ModelCandidate {
  return {
    draft: toModelDraft(model),
    selected: model.chat !== false,
    expanded: false,
    valid: true,
    manual: model.source === "manual",
    chat: model.chat,
    thinkingLevels: model.thinkingLevels,
    sources: model.sources ?? {},
  };
}

const contextNumber = new Intl.NumberFormat("en-US");

export function ModelCandidates({
  candidates,
  onChange,
}: {
  candidates: ModelCandidate[];
  onChange(key: string, patch: Partial<ModelCandidate>): void;
}) {
  return (
    <ul className="min-w-0 space-y-2">
      {candidates.map(({ draft, selected, expanded, valid, chat, sources, thinkingLevels }, index) => {
        const context = Number(draft.contextWindow);
        const input = [draft.inputText && "text", draft.inputImage && "image"].filter(Boolean).join("/");
        const levels = Object.entries(draft.thinkingLevelMap);
        const thinking = (levels.length > 0
          ? levels.filter(([, effort]) => effort !== null).map(([level]) => level)
          : thinkingLevels ?? []).join("/");
        return (
          <ModelRow
            key={draft.key}
            index={index}
            draft={draft}
            sources={sources}
            expanded={expanded}
            onToggle={() => onChange(draft.key, { expanded: !expanded })}
            onChange={(next) => onChange(draft.key, { draft: next })}
            onValidityChange={(next) => { if (next !== valid) onChange(draft.key, { valid: next }); }}
            summary={(
              <label className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  aria-label={`选择模型 ${draft.id}`}
                  checked={selected}
                  onChange={(event) => onChange(draft.key, { selected: event.target.checked })}
                  className="shrink-0"
                />
                <span className="min-w-0 wrap-anywhere">
                  <span className="block font-mono text-[var(--mpi-text)]">{draft.id}</span>
                  <span className="block text-[var(--mpi-muted)]">
                    上下文 {context > 0 ? contextNumber.format(context) : "未知"} · {input || "模态未知"} · 档位 {thinking || "未知"}
                    {chat === false ? " · 非聊天" : ""}
                  </span>
                </span>
              </label>
            )}
          />
        );
      })}
    </ul>
  );
}
