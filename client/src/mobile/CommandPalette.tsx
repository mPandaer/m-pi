import { useEffect, useMemo } from "react";
import type { CommandInfo } from "@shared/session.js";
import {
  filterCommands,
  groupCommands,
  readRecentCommands,
  recordRecentCommand,
} from "../core/commands.js";
import { commandIcon } from "../core/ui/command-icons.js";

export interface MobileCommandPaletteProps {
  /** 命令来源；会话快照里合并后的应用 + pi 命令。 */
  commands: CommandInfo[];
  /** 当前行首 `/` 后的查询。 */
  query: string;
  onPick(command: CommandInfo): void;
  onClose(): void;
}

/**
 * 手机端命令面板：贴在输入区上方，点选确认，不做键盘上下选。
 * 自身 fixed 定位：内容区会裁切纵向溢出，面板不能跟着输入区一起被裁掉。
 * 最大高度取可视高度的 45%，并限到输入区上方实际剩下的高度；超出在面板内滚动。
 * 外接键盘的 Esc 可收起。
 */
export function MobileCommandPalette({ commands, query, onPick, onClose }: MobileCommandPaletteProps) {
  const groups = useMemo(
    () => groupCommands(filterCommands(commands, query), readRecentCommands()),
    [commands, query],
  );

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      // 中文输入法组合期间的 Esc 属于输入法。
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [onClose]);

  function pick(command: CommandInfo): void {
    if (command.disabledReason !== undefined) return;
    recordRecentCommand(command.name);
    onPick(command);
  }

  return (
    <div
      data-testid="mobile-command-palette"
      role="listbox"
      aria-label="命令面板"
      // 位置与限高由输入区实测后写成 CSS 变量：面板底边贴输入区上沿，顶边不越过可视区。
      style={{
        bottom: "var(--mpi-palette-bottom, 0px)",
        maxHeight: "var(--mpi-palette-max-height, 45dvh)",
      }}
      className="fixed left-[calc(0.75rem+var(--mpi-safe-left,0px))] right-[calc(0.75rem+var(--mpi-safe-right,0px))] z-20 overflow-y-auto overscroll-contain rounded-xl border border-[var(--mpi-border)] bg-[var(--mpi-surface)] py-1 shadow-[0_12px_30px_rgba(0,0,0,0.5)]"
    >
      {groups.length === 0 ? (
        <p className="px-3 py-2 text-sm text-[var(--mpi-muted)]">没有匹配的命令</p>
      ) : (
        groups.map((group) => (
          <div
            key={group.key}
            data-testid="command-group"
            data-source={group.key}
            role="group"
            aria-label={group.label}
          >
            <div className="px-3 pb-0.5 pt-2 text-[11px] text-[var(--mpi-muted)]">{group.label}</div>
            {group.commands.map((command) => {
              const disabled = command.disabledReason !== undefined;
              return (
                <button
                  key={command.name}
                  type="button"
                  role="option"
                  aria-selected={false}
                  aria-disabled={disabled || undefined}
                  data-command={command.name}
                  onClick={() => pick(command)}
                  className={`flex min-h-11 w-full items-center gap-2 px-3 py-1.5 text-left text-[15px] active:bg-[var(--mpi-hover)] ${
                    disabled ? "cursor-not-allowed opacity-50" : "text-[var(--mpi-strong)]"
                  }`}
                >
                  <span aria-hidden="true" className="flex w-4 shrink-0 justify-center text-[var(--mpi-muted)]">
                    {commandIcon(command)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex w-full items-baseline gap-2">
                      <span className="shrink-0 font-medium">{command.name}</span>
                      {command.argumentHint === undefined ? null : (
                        <span className="shrink-0 text-xs text-[var(--mpi-muted)]">{command.argumentHint}</span>
                      )}
                      {command.sourceTag === undefined ? null : (
                        <span className="shrink-0 rounded border border-[var(--mpi-border)] px-1 text-[10px] text-[var(--mpi-muted)]">
                          {command.sourceTag}
                        </span>
                      )}
                    </span>
                    {command.description === undefined ? null : (
                      <span className="mt-0.5 block w-full truncate text-xs text-[var(--mpi-muted)]">
                        {command.description}
                      </span>
                    )}
                    {command.disabledReason === undefined ? null : (
                      <span className="mt-0.5 block text-xs text-amber-400">{command.disabledReason}</span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        ))
      )}
    </div>
  );
}
