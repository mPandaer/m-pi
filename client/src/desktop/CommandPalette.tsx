import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { CommandInfo } from "@shared/session.js";
import {
  filterCommands,
  groupCommands,
  readRecentCommands,
  recordRecentCommand,
} from "../core/commands.js";
import { commandIcon } from "../core/ui/command-icons.js";

export interface CommandPaletteProps {
  /** 命令来源；通常为快照里合并后的应用 + pi 命令。 */
  commands: CommandInfo[];
  onPick(command: CommandInfo): void;
  onClose(): void;
  /** 当前 `/` 后的查询；缺省时不额外过滤。 */
  query?: string;
  /** 关联的输入框。键盘事件必须来自输入框或面板。 */
  keyScope?: RefObject<HTMLElement | null>;
}

export function CommandPalette({ commands, onPick, onClose, query, keyScope }: CommandPaletteProps) {
  const paletteRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);

  const groups = useMemo(
    () => groupCommands(filterCommands(commands, query ?? ""), readRecentCommands()),
    [commands, query],
  );
  const flat = useMemo(() => groups.flatMap((group) => group.commands), [groups]);
  const enabledPositions = useMemo(
    () => flat.flatMap((command, index) => (command.disabledReason === undefined ? [index] : [])),
    [flat],
  );
  const activePosition = enabledPositions.includes(active) ? active : (enabledPositions[0] ?? -1);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      const target = event.target;
      if (!(target instanceof Node) || (!keyScope?.current?.contains(target) && !paletteRef.current?.contains(target))) return;
      // 中文输入法组合期间的 Enter 不能选中命令。
      if (event.isComposing || event.keyCode === 229) return;

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }

      const forward = event.key === "ArrowDown" || (event.key === "Tab" && !event.shiftKey);
      const backward = event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey);

      if (forward || backward) {
        event.preventDefault();
        event.stopPropagation();
        if (enabledPositions.length === 0) return;
        const current = Math.max(0, enabledPositions.indexOf(activePosition));
        const delta = forward ? 1 : -1;
        const next = (current + delta + enabledPositions.length) % enabledPositions.length;
        setActive(enabledPositions[next]);
        return;
      }

      if (event.key === "Enter" && activePosition >= 0) {
        event.preventDefault();
        event.stopPropagation();
        const command = flat[activePosition];
        if (command === undefined) return;
        recordRecentCommand(command.name);
        onPick(command);
      }
    }

    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [activePosition, enabledPositions, flat, onClose, onPick, keyScope]);

  function pick(command: CommandInfo): void {
    if (command.disabledReason !== undefined) return;
    recordRecentCommand(command.name);
    onPick(command);
  }

  return (
    <div
      ref={paletteRef}
      data-testid="command-palette"
      role="listbox"
      aria-label="命令面板"
      className="absolute bottom-full left-0 right-0 z-30 mb-2 max-h-80 overflow-y-auto rounded-lg border border-neutral-700 bg-neutral-900 py-1 shadow-xl"
    >
      {flat.length === 0 ? (
        <p className="px-3 py-2 text-xs text-neutral-500">没有匹配的命令</p>
      ) : (
        groups.map((group) => (
          <div
            key={group.key}
            data-testid="command-group"
            data-source={group.key}
            role="group"
            aria-label={group.label}
          >
            <div className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wide text-neutral-500">
              {group.label}
            </div>
            {group.commands.map((command) => {
              const index = flat.indexOf(command);
              const disabled = command.disabledReason !== undefined;
              return (
                <div
                  key={command.name}
                  role="option"
                  aria-selected={index === activePosition}
                  aria-disabled={disabled || undefined}
                  data-command={command.name}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => pick(command)}
                  className={[
                    "flex cursor-pointer items-baseline gap-2 px-3 py-1.5 text-sm",
                    index === activePosition ? "bg-neutral-800 text-neutral-100" : "text-neutral-300",
                    disabled ? "cursor-not-allowed opacity-50" : "hover:bg-neutral-800/70",
                  ].join(" ")}
                >
                  <span aria-hidden="true" className="flex shrink-0 items-center self-center text-neutral-500">
                    {commandIcon(command)}
                  </span>
                  <span className="shrink-0 font-medium">{command.name}</span>
                  {command.argumentHint === undefined ? null : (
                    <span className="shrink-0 text-xs text-neutral-500">{command.argumentHint}</span>
                  )}
                  {command.sourceTag === undefined ? null : (
                    <span className="shrink-0 rounded border border-neutral-700 px-1 text-[10px] text-neutral-400">
                      {command.sourceTag}
                    </span>
                  )}
                  {command.description === undefined ? null : (
                    <span className="min-w-0 truncate text-xs text-neutral-500">{command.description}</span>
                  )}
                  {command.disabledReason === undefined ? null : (
                    <span className="ml-auto shrink-0 text-xs text-amber-500">{command.disabledReason}</span>
                  )}
                </div>
              );
            })}
          </div>
        ))
      )}
    </div>
  );
}
