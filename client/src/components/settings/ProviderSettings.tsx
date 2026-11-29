import { useCallback, useEffect, useState } from "react";
import type {
  ProvidersResponse,
  ProviderSources,
} from "@shared/providers.js";
import { ApiError, fetchProviders } from "../../lib/api.js";
import { EmptyState } from "../EmptyState.js";
import {
  ProviderList,
  externalKey,
  providerKey,
} from "./ProviderList.js";
import { ProviderDetail, type ProviderDetailSubject } from "./ProviderDetail.js";

export interface ProviderSettingsProps {
  /** 测试注入：读取 `GET /api/providers`。 */
  loadOverview?(): Promise<ProvidersResponse>;
  /** 以下动作在后续任务接入；缺省时按钮保持禁用。 */
  onCreate?(): void;
  onTakeover?(): void;
  onReload?(): void;
  onOverwrite?(): void;
  onRestore?(): void;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "供应商配置加载失败";
}

function ActionButton({
  label,
  onClick,
}: {
  label: string;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={onClick === undefined}
      className="rounded-md border border-neutral-700 px-3 py-1 text-sm text-neutral-200 transition hover:bg-neutral-800 disabled:cursor-not-allowed disabled:opacity-50"
    >
      {label}
    </button>
  );
}

function StateBanner({
  data,
  onCreate,
  onTakeover,
  onReload,
  onOverwrite,
  onRestore,
}: {
  data: ProvidersResponse;
  onCreate?: () => void;
  onTakeover?: () => void;
  onReload?: () => void;
  onOverwrite?: () => void;
  onRestore?: () => void;
}) {
  switch (data.file.state) {
    case "absent":
      return (
        <div role="status" className="border-b border-neutral-800 bg-neutral-900 px-4 py-2 text-sm text-neutral-300">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>尚未创建 models.json，创建配置后将由 m-pi 管理。</span>
            <ActionButton label="创建配置" onClick={onCreate} />
          </div>
        </div>
      );
    case "unmanaged":
      return (
        <div role="status" className="border-b border-amber-900 bg-amber-950/60 px-4 py-2 text-sm text-amber-200">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>现有 models.json 不由 m-pi 管理；接管前会先备份原文件。</span>
            <ActionButton label="备份并接管" onClick={onTakeover} />
          </div>
        </div>
      );
    case "drift":
      return (
        <div role="status" className="border-b border-amber-900 bg-amber-950/60 px-4 py-2 text-sm text-amber-200">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>models.json 已在 m-pi 之外被修改，请选择如何处理。</span>
            <div className="flex gap-2">
              <ActionButton label="重新加载" onClick={onReload} />
              <ActionButton label="覆盖" onClick={onOverwrite} />
              <ActionButton label="还原" onClick={onRestore} />
            </div>
          </div>
        </div>
      );
    case "invalid":
      return (
        <div role="alert" className="border-b border-red-900 bg-red-950/60 px-4 py-2 text-sm text-red-200">
          <p className="font-medium">models.json 解析失败</p>
          <p className="mt-0.5 break-words text-red-300">
            {data.file.error ?? "文件内容不是有效的 JSON。"}
          </p>
        </div>
      );
    case "managed":
      return (
        <div role="status" className="border-b border-neutral-800 bg-neutral-900 px-4 py-2 text-sm text-neutral-300">
          models.json 由 m-pi 管理
        </div>
      );
  }
}

function resolveSubject(
  data: ProvidersResponse,
  selectedKey: string | null,
): ProviderDetailSubject | null {
  if (selectedKey === null) return null;
  const provider = data.providers.find((item) => selectedKey === providerKey(item.id));
  if (provider !== undefined) return { kind: "provider", provider };
  const external = data.external.find((item) => selectedKey === externalKey(item.id));
  if (external !== undefined) return { kind: "external", external };
  return null;
}

export function ProviderSettings({
  loadOverview,
  onCreate,
  onTakeover,
  onReload,
  onOverwrite,
  onRestore,
}: ProviderSettingsProps) {
  const [data, setData] = useState<ProvidersResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const load = loadOverview ?? fetchProviders;
    void Promise.resolve()
      .then(() => load())
      .then(
        (value) => {
          if (cancelled) return;
          setData(value);
          setLoading(false);
        },
        (err: unknown) => {
          if (cancelled) return;
          setError(errorMessage(err));
          setLoading(false);
        },
      );

    return () => {
      cancelled = true;
    };
  }, [loadOverview, reloadToken]);

  const reload = useCallback((): void => {
    setReloadToken((token) => token + 1);
  }, []);

  if (loading) {
    return <EmptyState className="flex-1" title="正在加载供应商配置…" />;
  }

  if (error !== null || data === null) {
    return (
      <div
        role="alert"
        className="flex items-center justify-between gap-3 bg-red-950/70 px-4 py-2 text-sm text-red-200"
      >
        <span className="min-w-0 break-words">{error ?? "供应商配置加载失败"}</span>
        <button
          type="button"
          onClick={reload}
          className="shrink-0 rounded border border-red-800 px-2 py-0.5 hover:bg-red-900"
        >
          重试
        </button>
      </div>
    );
  }

  const sources: ProviderSources = data.sources ?? {};
  const subject = resolveSubject(data, selectedKey);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-neutral-800 px-4 py-3">
        <h1 className="text-sm font-semibold text-neutral-100">供应商</h1>
        <p className="mt-0.5 break-all font-mono text-xs text-neutral-500">{data.file.path}</p>
      </div>

      <StateBanner
        data={data}
        onCreate={onCreate}
        onTakeover={onTakeover}
        onReload={onReload}
        onOverwrite={onOverwrite}
        onRestore={onRestore}
      />

      {data.warnings === undefined || data.warnings.length === 0 ? null : (
        <ul className="border-b border-amber-900 bg-amber-950/40 px-4 py-2 text-xs text-amber-200">
          {data.warnings.map((warning) => (
            <li key={warning} className="break-words">{warning}</li>
          ))}
        </ul>
      )}

      <div className="flex min-h-0 flex-1">
        <div className="w-64 shrink-0">
          <ProviderList
            providers={data.providers}
            external={data.external}
            selectedKey={selectedKey}
            sources={sources}
            onSelect={setSelectedKey}
          />
        </div>
        <div className="min-w-0 flex-1 overflow-y-auto">
          {subject === null ? (
            <EmptyState title="选择一个供应商查看详情" />
          ) : (
            <ProviderDetail subject={subject} sources={sources} />
          )}
        </div>
      </div>
    </div>
  );
}
