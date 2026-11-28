import type { CommandInfo, SessionStatus } from "../../shared/session.js";

export const APP_COMMANDS: CommandInfo[] = [
  { name: "/new", source: "app", action: "new", description: "新建会话" },
  { name: "/resume", source: "app", action: "resume", description: "切换或恢复会话" },
  { name: "/name", source: "app", action: "name", description: "重命名当前会话", argumentHint: "<标题>" },
  { name: "/model", source: "app", action: "model", description: "切换模型" },
  { name: "/thinking", source: "app", action: "thinking", description: "调整思考级别" },
  { name: "/compact", source: "app", action: "compact", description: "压缩会话上下文", argumentHint: "[说明]" },
  { name: "/session", source: "app", action: "session", description: "查看会话统计" },
  { name: "/export", source: "app", action: "export", description: "导出会话记录" },
  { name: "/copy", source: "app", action: "copy", description: "复制最近回复" },
  { name: "/reload", source: "app", action: "reload", description: "重新加载扩展和命令" },
  { name: "/help", source: "app", action: "help", description: "查看可用命令" },
];

export const TUI_ONLY_COMMANDS: readonly string[] = [
  "/settings",
  "/login",
  "/logout",
  "/share",
  "/scoped-models",
  "/llama",
  "/mcp",
  "/bug",
];

export function isTuiOnly(name: string): boolean {
  return TUI_ONLY_COMMANDS.includes(name);
}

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
