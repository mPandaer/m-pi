import type { ChatEntry } from "@shared/session.js";
import { readToolResult } from "@shared/tool-result.js";

/** 命令只保留一行摘要，超长截断后再接省略号，总长不超过该值。 */
const COMMAND_LIMIT = 40;

const PATH_KEYS = ["path", "file", "filePath", "file_path"] as const;

function pickString(fields: Readonly<Record<string, unknown>>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = fields[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

function basename(path: string): string {
  const parts = path.split("/").filter((part) => part !== "");
  return parts[parts.length - 1] ?? path;
}

function truncateCommand(command: string): string {
  if (command.length <= COMMAND_LIMIT) return command;
  return `${command.slice(0, COMMAND_LIMIT - 1)}…`;
}

/**
 * 执行过程卡上「此刻在干什么」：动作 + 对象，跟随当前工具切换。
 * 只读事件里已有的参数，取不到就退回工具名，不编造细节。
 */
export function toolActivity(entry: ChatEntry): string {
  const name = entry.toolName ?? "工具";
  const { data, args } = readToolResult(entry);
  if (name === "bash") {
    const command = pickString(args, ["command", "cmd"]) ?? pickString(data, ["command", "cmd"]);
    return command === undefined ? `正在执行 ${name}` : `正在运行 ${truncateCommand(command)}`;
  }
  if (name === "edit" || name === "write") {
    const path = pickString(args, PATH_KEYS) ?? pickString(data, PATH_KEYS);
    return path === undefined ? `正在执行 ${name}` : `正在修改 ${basename(path)}`;
  }
  return `正在运行 ${name}`;
}
