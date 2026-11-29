import { useState, type ReactNode } from "react";
import type {
  ExternalProvider,
  ProviderConfig,
  ProviderSources,
} from "@shared/providers.js";
import { ProviderForm } from "./ProviderForm.js";

export type ProviderDetailSubject =
  | { kind: "provider"; provider: ProviderConfig }
  | { kind: "external"; external: ExternalProvider };

export interface ProviderDetailProps {
  subject: ProviderDetailSubject;
  /** 逐字段来源，用于编辑模式的来源徽章。 */
  sources?: ProviderSources;
  /** 传入时才允许编辑；只读状态（unmanaged/invalid/absent）不要传。 */
  onSave?(provider: ProviderConfig, sources: ProviderSources): Promise<void>;
  onDelete?(id: string): Promise<void>;
  /** 编辑中的草稿，供 drift 覆盖时带上未保存修改。 */
  onDraftChange?(provider: ProviderConfig, sources: ProviderSources): void;
  onDraftDiscard?(): void;
  reservedIds?: ReadonlySet<string>;
  existingIds?: ReadonlySet<string>;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7rem_minmax(0,1fr)] gap-2 py-1.5">
      <dt className="text-xs text-neutral-500">{label}</dt>
      <dd className="min-w-0 break-words text-sm text-neutral-200">{children}</dd>
    </div>
  );
}

function ExternalDetail({ external }: { external: ExternalProvider }) {
  return (
    <div className="p-4">
      <h2 className="text-base font-semibold text-neutral-100">
        {external.name ?? external.id}
      </h2>
      <dl className="mt-3 divide-y divide-neutral-800">
        <Field label="ID">{external.id}</Field>
        <Field label="模型数量">{external.modelCount}</Field>
        <Field label="来源">扩展/内置提供，不在此处编辑</Field>
      </dl>
    </div>
  );
}

export function ProviderDetail({
  subject,
  sources,
  onSave,
  onDelete,
  onDraftChange,
  onDraftDiscard,
  reservedIds,
  existingIds,
}: ProviderDetailProps) {
  const [editing, setEditing] = useState(false);

  if (subject.kind === "external") return <ExternalDetail external={subject.external} />;

  const provider = subject.provider;

  if (editing && onSave !== undefined) {
    return (
      <ProviderForm
        initial={provider}
        sources={sources}
        reservedIds={reservedIds ?? new Set()}
        existingIds={existingIds ?? new Set()}
        onSave={async (next, nextSources) => {
          await onSave(next, nextSources);
          setEditing(false);
          onDraftDiscard?.();
        }}
        onCancel={() => {
          setEditing(false);
          onDraftDiscard?.();
        }}
        onDraftChange={onDraftChange}
        onDelete={
          onDelete === undefined
            ? undefined
            : async () => {
                await onDelete(provider.id);
                setEditing(false);
                onDraftDiscard?.();
              }
        }
      />
    );
  }

  const advanced =
    provider.advanced === undefined || Object.keys(provider.advanced).length === 0
      ? null
      : JSON.stringify(provider.advanced, null, 2);

  return (
    <div className="p-4">
      <div className="flex items-start justify-between gap-2">
        <h2 className="text-base font-semibold text-neutral-100">
          {provider.name ?? provider.id}
        </h2>
        {onSave === undefined ? null : (
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="rounded-md border border-neutral-700 px-3 py-1 text-sm text-neutral-200 transition hover:bg-neutral-800"
          >
            编辑
          </button>
        )}
      </div>

      <dl className="mt-3 divide-y divide-neutral-800">
        <Field label="名称">{provider.name ?? "—"}</Field>
        <Field label="ID">{provider.id}</Field>
        <Field label="API">{provider.api}</Field>
        <Field label="Base URL">{provider.baseUrl}</Field>
        <Field label="模型数量">{provider.models.length}</Field>
      </dl>

      <h3 className="mt-5 text-sm font-medium text-neutral-300">模型</h3>
      {provider.models.length === 0 ? (
        <p className="mt-2 text-sm text-neutral-500">还没有配置模型。</p>
      ) : (
        <div className="mt-2 overflow-x-auto rounded border border-neutral-800">
          <table className="w-full min-w-max text-left text-sm">
            <thead className="bg-neutral-900 text-xs text-neutral-400">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">ID</th>
                <th scope="col" className="px-3 py-2 font-medium">名称</th>
                <th scope="col" className="px-3 py-2 font-medium">上下文</th>
                <th scope="col" className="px-3 py-2 font-medium">最大输出</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-800">
              {provider.models.map((model) => (
                <tr key={model.id}>
                  <td className="px-3 py-2 font-mono text-xs text-neutral-200">
                    {provider.id}/{model.id}
                  </td>
                  <td className="px-3 py-2 text-neutral-300">{model.name ?? "—"}</td>
                  <td className="px-3 py-2 text-neutral-400">{model.contextWindow ?? "—"}</td>
                  <td className="px-3 py-2 text-neutral-400">{model.maxTokens ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {advanced === null ? null : (
        <>
          <h3 className="mt-5 text-sm font-medium text-neutral-300">高级配置</h3>
          <pre className="mt-2 overflow-x-auto rounded border border-neutral-800 bg-neutral-950 p-3 text-xs text-neutral-300">
            {advanced}
          </pre>
        </>
      )}
    </div>
  );
}
