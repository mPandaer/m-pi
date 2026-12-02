import { useState, type ReactNode } from "react";
import type {
  ExternalProvider,
  ProviderConfig,
  ProviderFileState,
  ProviderSources,
} from "@shared/providers.js";
import { BuiltinProviders, type BuiltinProvidersProps } from "./BuiltinProviders.js";

export interface ProviderListProps {
  narrow?: boolean;
  providers: ProviderConfig[];
  external: ExternalProvider[];
  selectedKey: string | null;
  /** 逐字段来源，供后续任务显示来源徽章。 */
  sources: ProviderSources;
  /** 文件状态决定管理供应商行的状态点。 */
  fileState: ProviderFileState;
  builtin?: BuiltinProvidersProps;
  onSelect(key: string): void;
}

export function providerKey(id: string): string {
  return `provider:${id}`;
}

export function externalKey(id: string): string {
  return `external:${id}`;
}

const FILE_STATUS: Record<ProviderFileState, { status: string; label: string; color: string }> = {
  managed: { status: "managed", label: "已接管", color: "bg-emerald-500" },
  drift: { status: "drift", label: "外部已修改", color: "bg-amber-500" },
  unmanaged: { status: "unmanaged", label: "未接管", color: "bg-neutral-500" },
  absent: { status: "absent", label: "未创建", color: "bg-neutral-600" },
  invalid: { status: "invalid", label: "文件无效", color: "bg-red-500" },
};

function StatusDot({ id, status, label, color }: {
  id: string;
  status: string;
  label: string;
  color: string;
}) {
  return (
    <span
      data-testid={`provider-status-${id}`}
      data-status={status}
      role="img"
      aria-label={label}
      title={label}
      className={`inline-block h-2 w-2 shrink-0 rounded-full ${color}`}
    />
  );
}

function ListButton(props: {
  selected: boolean;
  onClick(): void;
  title: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={props.selected}
      onClick={props.onClick}
      className={`w-full rounded-md px-2 py-2 text-left transition ${
        props.selected
          ? "bg-neutral-800 text-neutral-100"
          : "text-neutral-300 hover:bg-neutral-800/60 hover:text-neutral-100"
      }`}
    >
      {props.children}
    </button>
  );
}

export function ProviderList({
  narrow = false,
  providers,
  external,
  selectedKey,
  sources: _sources,
  fileState,
  builtin,
  onSelect,
}: ProviderListProps) {
  const empty = providers.length === 0 && external.length === 0 && !builtin?.catalog.available && !builtin?.configuredIds.size;
  const [externalOpen, setExternalOpen] = useState(false);
  const status = FILE_STATUS[fileState];

  return (
    <div
      data-testid="provider-list"
      className={`flex h-full flex-col overflow-y-auto bg-neutral-900/40 p-2 ${narrow ? "" : "border-r border-neutral-800"}`}
    >
      {empty ? (
        <p className="px-2 py-4 text-sm text-neutral-500">还没有供应商配置。</p>
      ) : null}

      {providers.length === 0 ? null : (
        <section aria-label="由 m-pi 管理" className="mb-3">
          <h2 className="px-2 py-1 text-xs font-medium text-neutral-500">由 m-pi 管理</h2>
          <div className="space-y-0.5">
            {providers.map((provider) => (
              <ListButton
                key={providerKey(provider.id)}
                selected={selectedKey === providerKey(provider.id)}
                onClick={() => onSelect(providerKey(provider.id))}
                title={provider.name ?? provider.id}
              >
                <span className="flex items-center gap-1.5">
                  <StatusDot
                    id={provider.id}
                    status={status.status}
                    label={status.label}
                    color={status.color}
                  />
                  <span className="truncate text-sm">{provider.name ?? provider.id}</span>
                </span>
                <span className="block truncate pl-3.5 font-mono text-xs text-neutral-400">
                  {provider.id}
                </span>
                <span className="block truncate pl-3.5 text-xs text-neutral-500">
                  {provider.api} · {provider.baseUrl}
                </span>
                <span className="block pl-3.5 text-xs text-neutral-500">
                  {provider.models.length} 个模型
                </span>
              </ListButton>
            ))}
          </div>
        </section>
      )}

      {builtin === undefined ? null : <BuiltinProviders {...builtin} />}

      {external.length === 0 ? null : (
        <section aria-label="由扩展/内置提供">
          <button
            type="button"
            aria-expanded={externalOpen}
            onClick={() => setExternalOpen((open) => !open)}
            className="flex w-full items-center gap-1 px-2 py-1 text-left text-xs font-medium text-neutral-500 hover:text-neutral-300"
          >
            <span aria-hidden="true">{externalOpen ? "▾" : "▸"}</span>
            由扩展/内置提供（{external.length}）
          </button>
          {externalOpen ? (
            <div className="space-y-0.5">
              {external.map((item) => (
                <ListButton
                  key={externalKey(item.id)}
                  selected={selectedKey === externalKey(item.id)}
                  onClick={() => onSelect(externalKey(item.id))}
                  title={item.name ?? item.id}
                >
                  <span className="flex items-center gap-1.5">
                    <StatusDot
                      id={item.id}
                      status="external"
                      label="由扩展/内置提供"
                      color="bg-sky-500"
                    />
                    <span className="truncate text-sm">{item.name ?? item.id}</span>
                  </span>
                  <span className="block truncate pl-3.5 font-mono text-xs text-neutral-400">
                    {item.id}
                  </span>
                  <span className="block pl-3.5 text-xs text-neutral-500">
                    扩展/内置 · {item.modelCount} 个模型
                  </span>
                </ListButton>
              ))}
            </div>
          ) : null}
        </section>
      )}
    </div>
  );
}
