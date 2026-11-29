import type {
  ExternalProvider,
  ProviderConfig,
  ProviderSources,
} from "@shared/providers.js";

export interface ProviderListProps {
  providers: ProviderConfig[];
  external: ExternalProvider[];
  selectedKey: string | null;
  /** 逐字段来源，供后续任务显示来源徽章。 */
  sources: ProviderSources;
  onSelect(key: string): void;
}

export function providerKey(id: string): string {
  return `provider:${id}`;
}

export function externalKey(id: string): string {
  return `external:${id}`;
}

function ListButton(props: {
  selected: boolean;
  onClick(): void;
  title: string;
  subtitle: string;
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
      <span className="block truncate text-sm">{props.title}</span>
      <span className="block truncate text-xs text-neutral-500">{props.subtitle}</span>
    </button>
  );
}

export function ProviderList({
  providers,
  external,
  selectedKey,
  sources: _sources,
  onSelect,
}: ProviderListProps) {
  const empty = providers.length === 0 && external.length === 0;

  return (
    <div className="flex h-full flex-col overflow-y-auto border-r border-neutral-800 bg-neutral-900/40 p-2">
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
                subtitle={`${provider.api} · ${provider.models.length} 个模型`}
              />
            ))}
          </div>
        </section>
      )}

      {external.length === 0 ? null : (
        <section aria-label="由扩展/内置提供">
          <h2 className="px-2 py-1 text-xs font-medium text-neutral-500">由扩展/内置提供</h2>
          <div className="space-y-0.5">
            {external.map((item) => (
              <ListButton
                key={externalKey(item.id)}
                selected={selectedKey === externalKey(item.id)}
                onClick={() => onSelect(externalKey(item.id))}
                title={item.name ?? item.id}
                subtitle={`扩展/内置 · ${item.modelCount} 个模型`}
              />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
