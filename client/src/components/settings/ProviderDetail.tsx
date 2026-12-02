import { Fragment, useState, type ReactNode } from "react";
import type {
  ExternalProvider,
  ProviderConfig,
  ProviderSources,
  SaveResult,
  TestModelResponse,
} from "@shared/providers.js";
import { ProviderForm } from "./ProviderForm.js";

export type ProviderDetailSubject =
  | { kind: "provider"; provider: ProviderConfig }
  | { kind: "external"; external: ExternalProvider };

export interface ProviderDetailProps {
  subject: ProviderDetailSubject;
  narrow?: boolean;
  builtinModelCount?: number;
  /** 逐字段来源，用于编辑模式的来源徽章。 */
  sources?: ProviderSources;
  /** 传入时才允许编辑；只读状态（unmanaged/invalid/absent）不要传。 */
  onSave?(provider: ProviderConfig, sources: ProviderSources): Promise<SaveResult | void>;
  onDelete?(id: string): Promise<void>;
  /** 编辑中的草稿，供 drift 覆盖时带上未保存修改。 */
  onDraftChange?(provider: ProviderConfig, sources: ProviderSources): void;
  /** 取消编辑时丢弃草稿；写入成功由调用方清理。 */
  onDraftDiscard?(): void;
  reservedIds?: ReadonlySet<string>;
  existingIds?: ReadonlySet<string>;
  /** 传入时才显示「测试」按钮；由调用方打到 `POST /api/providers/:id/test`。 */
  onTestModel?(modelId: string): Promise<TestModelResponse>;
  /** 有未保存的编辑时禁用测试，提示先保存。 */
  hasUnsavedChanges?: boolean;
}

const TEST_PROMPT = "请回复你好";

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function testErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message !== "") return error.message;
  return "测试失败";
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
      <h2 className="break-words text-base font-semibold text-neutral-100">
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
  narrow = false,
  builtinModelCount,
  sources,
  onSave,
  onDelete,
  onDraftChange,
  onDraftDiscard,
  reservedIds,
  existingIds,
  onTestModel,
  hasUnsavedChanges = false,
}: ProviderDetailProps) {
  const [editing, setEditing] = useState(false);
  const [confirmingModel, setConfirmingModel] = useState<string | null>(null);
  const [testingModel, setTestingModel] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TestModelResponse>>({});

  if (subject.kind === "external") return <ExternalDetail external={subject.external} />;

  const provider = subject.provider;
  if (provider.kind === "builtin") {
    return (
      <div className="p-4">
        <h2 className="break-words text-base font-semibold text-neutral-100">
          {provider.name ?? provider.id}
        </h2>
        <dl className="mt-3 divide-y divide-neutral-800">
          <Field label="ID">{provider.id}</Field>
          <Field label="API Key">{provider.apiKey ? "已配置" : "未配置"}</Field>
          <Field label="模型数量">{builtinModelCount ?? provider.models.length}</Field>
        </dl>
        <p className="mt-3 text-sm text-neutral-400">内置供应商的 Key 管理将随内置供应商分组提供。</p>
      </div>
    );
  }

  async function runTest(modelId: string): Promise<void> {
    if (onTestModel === undefined) return;
    setConfirmingModel(null);
    setTestingModel(modelId);
    try {
      const result = await onTestModel(modelId);
      setTestResults((previous) => ({ ...previous, [modelId]: result }));
    } catch (error) {
      setTestResults((previous) => ({
        ...previous,
        [modelId]: { ok: false, model: modelId, error: testErrorMessage(error) },
      }));
    } finally {
      setTestingModel(null);
    }
  }

  if (editing && onSave !== undefined) {
    return (
      <ProviderForm
        initial={provider}
        narrow={narrow}
        sources={sources}
        reservedIds={reservedIds ?? new Set()}
        existingIds={existingIds ?? new Set()}
        onSave={async (next, nextSources) => {
          await onSave(next, nextSources);
          setEditing(false);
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
              }
        }
      />
    );
  }

  const advanced =
    provider.advanced === undefined || Object.keys(provider.advanced).length === 0
      ? null
      : JSON.stringify(provider.advanced, null, 2);
  const firstModel = provider.models[0];

  return (
    <div className="p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h2 className="min-w-0 break-words text-base font-semibold text-neutral-100">
          {provider.name ?? provider.id}
        </h2>
        <div className="flex shrink-0 gap-2">
          {onTestModel === undefined || firstModel === undefined ? null : (
            <button
              type="button"
              onClick={() => setConfirmingModel(firstModel.id)}
              disabled={hasUnsavedChanges || testingModel !== null}
              title={hasUnsavedChanges ? "先保存再测试" : "测试第一个已选模型"}
              className="rounded-md border border-neutral-700 px-3 py-1 text-sm text-neutral-200 transition hover:bg-neutral-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              测试连接
            </button>
          )}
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
      </div>

      <dl className="mt-3 divide-y divide-neutral-800">
        <Field label="名称">{provider.name ?? "—"}</Field>
        <Field label="ID">{provider.id}</Field>
        <Field label="API">{provider.api}</Field>
        <Field label="Base URL">{provider.baseUrl}</Field>
        <Field label="模型数量">{provider.models.length}</Field>
      </dl>

      <h3 className="mt-5 text-sm font-medium text-neutral-300">模型</h3>
      {hasUnsavedChanges ? (
        <p className="mt-1 text-xs text-amber-300">有未保存的改动，先保存再测试。</p>
      ) : null}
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
                {onTestModel === undefined ? null : (
                  <th scope="col" className="px-3 py-2 font-medium">操作</th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-800">
              {provider.models.map((model) => {
                const result = testResults[model.id];
                return (
                  <Fragment key={model.id}>
                    <tr>
                      <td className="px-3 py-2 font-mono text-xs text-neutral-200">
                        {provider.id}/{model.id}
                      </td>
                      <td className="px-3 py-2 text-neutral-300">{model.name ?? "—"}</td>
                      <td className="px-3 py-2 text-neutral-400">{model.contextWindow ?? "—"}</td>
                      <td className="px-3 py-2 text-neutral-400">{model.maxTokens ?? "—"}</td>
                      {onTestModel === undefined ? null : (
                        <td className="px-3 py-2">
                          <button
                            type="button"
                            onClick={() => setConfirmingModel(model.id)}
                            disabled={hasUnsavedChanges || testingModel !== null}
                            title={hasUnsavedChanges ? "先保存再测试" : undefined}
                            className="rounded border border-neutral-700 px-2 py-0.5 text-xs text-neutral-200 transition hover:bg-neutral-800 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {testingModel === model.id ? "测试中…" : "测试"}
                          </button>
                        </td>
                      )}
                    </tr>
                    {confirmingModel === model.id ? (
                      <tr className="bg-neutral-900/60">
                        <td colSpan={onTestModel === undefined ? 4 : 5} className="px-3 py-2 text-xs text-neutral-300">
                          <div className="flex flex-wrap items-center gap-2">
                            <span>将发送『{TEST_PROMPT}』，可能产生少量费用</span>
                            <button
                              type="button"
                              onClick={() => void runTest(model.id)}
                              className="rounded border border-neutral-600 px-2 py-0.5 text-neutral-100 hover:bg-neutral-800"
                            >
                              确认测试
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmingModel(null)}
                              className="rounded border border-neutral-700 px-2 py-0.5 text-neutral-300 hover:bg-neutral-800"
                            >
                              取消
                            </button>
                          </div>
                        </td>
                      </tr>
                    ) : null}
                    {result === undefined ? null : (
                      <tr>
                        <td
                          colSpan={onTestModel === undefined ? 4 : 5}
                          role={result.ok ? "status" : "alert"}
                          className={
                            result.ok
                              ? "px-3 py-2 text-xs text-emerald-300"
                              : "px-3 py-2 text-xs text-red-300"
                          }
                        >
                          {result.ok
                            ? `回复：${truncate(result.reply ?? "", 200)}（${result.latencyMs ?? 0} ms）`
                            : `测试失败：${result.error ?? "未知错误"}`}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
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
