import { APP_COMMANDS, isTuiOnly } from "../../shared/commands.js";
import type { CommandInfo, SessionStatus } from "../../shared/session.js";

export { APP_COMMANDS, isTuiOnly, TUI_ONLY_COMMANDS } from "../../shared/commands.js";

export interface CommandMergeContext {
  status?: SessionStatus;
  canReload?: boolean;
}

/** 按当前会话状态给应用命令补上禁用原因；pi 命令保持原样。 */
function applyDisabledReasons(commands: CommandInfo[], context: CommandMergeContext): CommandInfo[] {
  for (const command of commands) {
    if (command.action === "reload") {
      if (context.status === "running") command.disabledReason = "运行中无法重载";
      else if (context.canReload === false) {
        command.disabledReason = "helper 未加载，请关闭并重新打开会话";
      }
    } else if (command.action === "compact" && context.status === "running") {
      command.disabledReason = "运行中无法压缩";
    }
  }
  return commands;
}

export function mergeCommands(
  piCommands: CommandInfo[],
  context: CommandMergeContext = {},
): CommandInfo[] {
  const appNames = new Set(APP_COMMANDS.map((command) => command.name));
  const merged: CommandInfo[] = APP_COMMANDS.map((command) => ({ ...command }));

  for (const command of piCommands) {
    if (isTuiOnly(command.name)) continue;
    if (appNames.has(command.name)) {
      const alias = command.aliases?.[0];
      if (alias === undefined || isTuiOnly(alias)) continue;
      merged.push({ ...command, name: alias });
      continue;
    }
    merged.push({ ...command });
  }

  return applyDisabledReasons(merged, context);
}
