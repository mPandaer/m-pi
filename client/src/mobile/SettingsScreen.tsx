import { useEffect, useState } from "react";
import type { MagpieStatus } from "@shared/magpie.js";
import type { NewSessionDefaults } from "@shared/session.js";
import { fetchMagpieStatus, fetchNewSessionDefault } from "../core/api.js";
import { signOut } from "../core/store/auth.js";
import { modelKey } from "../core/ui/ModelList.js";
import { ArrowLeft, ICON_PROPS } from "../core/ui/icons.js";
import { ActionSheet } from "./ActionSheet.js";
import type { TopLayerControl } from "./useTopLayer.js";

export interface SettingsScreenProps {
  onBack(): void;
  onOpenMagpie(): void;
  /** 手机壳的单一浮层状态：退出确认是设置页唯一的浮层。 */
  topLayer: TopLayerControl;
}

const GROUP_LABEL = "px-4 pt-4 pb-1 text-[11px] text-[var(--mpi-muted)]";
const GROUP = "border-y border-[var(--mpi-border)] bg-[var(--mpi-surface)]";
const ROW = "flex min-h-12 w-full items-center gap-2 px-4 text-left text-[15px]";
const ROW_VALUE = "shrink-0 text-xs text-[var(--mpi-muted)]";

/**
 * 手机端设置页：整屏替换会话屏，不是 sheet。
 * 三组：模型（模型与供应商 / 新会话默认模型）、账号（退出登录）、关于（版本）。
 */
export function SettingsScreen({ onBack, onOpenMagpie, topLayer }: SettingsScreenProps) {
  const [magpie, setMagpie] = useState<MagpieStatus | undefined>(undefined);
  const [defaults, setDefaults] = useState<NewSessionDefaults | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    fetchMagpieStatus().then(
      (status) => {
        if (!cancelled) setMagpie(status);
      },
      () => undefined,
    );
    fetchNewSessionDefault().then(
      (value) => {
        if (!cancelled) setDefaults(value);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const magpieValue = magpie === undefined ? null : magpie.pageReachable ? "magpie 在线" : "magpie 离线";
  const defaultLabel = defaults === undefined
    ? null
    : defaults === null
      ? "跟随 pi 默认"
      : `${modelKey(defaults)}${defaults.thinkingLevel === undefined ? "" : ` · ${defaults.thinkingLevel}`}`;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-11 shrink-0 items-center gap-1 border-b border-[var(--mpi-border)] px-2">
        <button
          type="button"
          onClick={onBack}
          className="flex min-h-11 shrink-0 items-center gap-1 rounded-md px-2 text-sm text-[var(--mpi-focus)] active:bg-[var(--mpi-hover)]"
        >
          <ArrowLeft {...ICON_PROPS} data-icon="back" />
          会话
        </button>
        <h1 className="text-sm font-semibold text-[var(--mpi-strong)]">设置</h1>
      </header>

      <div
        data-testid="mobile-settings"
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[calc(24px+env(safe-area-inset-bottom,0px))]"
      >
        <section aria-labelledby="mpi-settings-model">
          <h2 id="mpi-settings-model" className={GROUP_LABEL}>模型</h2>
          <div className={GROUP}>
            <button type="button" onClick={onOpenMagpie} className={`${ROW} active:bg-[var(--mpi-hover)]`}>
              <span className="min-w-0 flex-1 text-[var(--mpi-strong)]">模型与供应商</span>
              {magpieValue === null ? null : <span className={ROW_VALUE}>{magpieValue}</span>}
              <span aria-hidden="true" className="shrink-0 text-[13px] text-[var(--mpi-muted)]">›</span>
            </button>
            {/* 只读状态行：改默认模型要在会话的模型选择器里做，这里不放假入口。 */}
            <div className="border-t border-[var(--mpi-border)] px-4 py-2">
              <div className="flex items-center gap-2 text-[15px]">
                <span className="min-w-0 flex-1 text-[var(--mpi-strong)]">新会话默认模型</span>
                {defaultLabel === null ? null : <span className={ROW_VALUE}>{defaultLabel}</span>}
              </div>
              <p className="mt-1 text-xs text-[var(--mpi-muted)]">在会话的模型选择器里用「设为默认」修改</p>
            </div>
          </div>
        </section>

        <section aria-labelledby="mpi-settings-account">
          <h2 id="mpi-settings-account" className={GROUP_LABEL}>账号</h2>
          <div className={GROUP}>
            <button
              type="button"
              onClick={() => topLayer.open({ kind: "logout" })}
              className={`${ROW} text-[var(--mpi-danger)] active:bg-[var(--mpi-hover)]`}
            >
              退出登录
            </button>
          </div>
        </section>

        <section aria-labelledby="mpi-settings-about">
          <h2 id="mpi-settings-about" className={GROUP_LABEL}>关于</h2>
          <div className={GROUP}>
            <div className={ROW}>
              <span className="min-w-0 flex-1 text-[var(--mpi-strong)]">版本</span>
              {/* 没有构建时版本来源，显示项目名而不是编造版本号。 */}
              <span className={ROW_VALUE}>m-pi</span>
            </div>
          </div>
        </section>
      </div>

      <ActionSheet
        open={topLayer.layer.kind === "logout"}
        title="退出登录"
        // 危险项不是默认焦点：打开后长按 Enter 只会取消。
        initialFocus="cancel"
        items={[{
          label: "退出",
          danger: true,
          description: "退出后需要重新输入口令才能继续使用 m-pi。正在运行的会话不会中断。",
          onSelect: () => {
            topLayer.close();
            void signOut();
          },
        }]}
        onClose={topLayer.close}
      />
    </div>
  );
}
