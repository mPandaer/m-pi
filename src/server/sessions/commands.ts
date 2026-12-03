import { closeSync, openSync, readSync } from "node:fs";
import { normalizeModelFields } from "../../shared/model.js";
import type { CommandInfo, ModelOption } from "../../shared/session.js";
import type { RpcClient } from "../rpc/client.js";

type UnknownRecord = Record<string, unknown>;

// prompt 模板只在开头一小段里放 frontmatter，读前 8KB 足够且避免整文件读入。
const FRONTMATTER_BYTES = 8 * 1024;

function record(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as UnknownRecord
    : null;
}

function escapeDescription(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim().replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      default: return "&#39;";
    }
  });
}

function toCommand(value: unknown): CommandInfo | null {
  const item = record(value);
  if (item === null || typeof item.name !== "string" || item.name === "") return null;
  const source = item.source;
  if (source !== "extension" && source !== "prompt" && source !== "skill") return null;
  const command: CommandInfo = {
    // 真实 pi 的 get_commands 返回不带斜杠的命令名（如 `deploy`、`accept:confirm`），
    // 但用户始终以 `/deploy` 调用；统一补上前缀，前端面板与同名判断才一致。
    name: item.name.startsWith("/") ? item.name : `/${item.name}`,
    source,
  };
  if (Array.isArray(item.aliases)) {
    command.aliases = item.aliases.filter((alias): alias is string => typeof alias === "string" && alias !== "")
      .map((alias) => alias.startsWith("/") ? alias : `/${alias}`);
  }
  if (typeof item.description === "string") command.description = escapeDescription(item.description);
  if (typeof item.argumentHint === "string") command.argumentHint = item.argumentHint;
  if (typeof item.disabledReason === "string") command.disabledReason = item.disabledReason;
  const info = record(item.sourceInfo);
  if (info !== null && typeof info.tag === "string") command.sourceTag = info.tag;
  return command;
}

/** 读取文件开头一段；文件不存在或不可读时返回 null。 */
function readFileHead(path: string, bytes: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 关闭失败不影响已读内容。
      }
    }
  }
}

/** 从开头 `---` 块里取 `argument-hint`，只做单行取值，不引入 YAML 解析。 */
function parseArgumentHint(text: string): string | undefined {
  const match = /^﻿?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (match === null) return undefined;
  const block = match[1];
  if (block === undefined) return undefined;
  for (const line of block.split(/\r?\n/)) {
    const hint = /^argument-hint\s*:\s*(.*)$/.exec(line);
    if (hint === null) continue;
    let value = (hint[1] ?? "").trim();
    if (
      value.length >= 2
      && ((value.startsWith('"') && value.endsWith('"'))
        || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1).trim();
    }
    return value === "" ? undefined : value;
  }
  return undefined;
}

function promptTemplatePath(value: unknown): string | null {
  const info = record(record(value)?.sourceInfo);
  return info !== null && typeof info.path === "string" ? info.path : null;
}

export interface CommandTable {
  commands: CommandInfo[];
  hasReloadHelper: boolean;
}

/**
 * 读取 pi 命令表，同时报告 helper 扩展提供的 `m-pi:reload` 是否存在。
 * 内部命令 `m-pi:reload` 永远不进入对外的命令表。
 */
export async function fetchCommandTable(client: RpcClient): Promise<CommandTable> {
  try {
    const result = record(await client.send<unknown>("get_commands"));
    const list = result !== null && Array.isArray(result.commands) ? result.commands : [];
    const hasReloadHelper = list.some((item) => record(item)?.name === "m-pi:reload");
    const commands: CommandInfo[] = [];
    for (const item of list) {
      const command = toCommand(item);
      if (command === null || command.name === "/m-pi:reload") continue;
      // prompt 模板的参数提示只存在于模板文件的 frontmatter，pi 不通过 RPC 返回。
      if (command.source === "prompt" && command.argumentHint === undefined) {
        const path = promptTemplatePath(item);
        if (path !== null) {
          const head = readFileHead(path, FRONTMATTER_BYTES);
          const hint = head === null ? undefined : parseArgumentHint(head);
          if (hint !== undefined) command.argumentHint = hint;
        }
      }
      commands.push(command);
    }
    return { commands, hasReloadHelper };
  } catch {
    return { commands: [], hasReloadHelper: false };
  }
}

export async function fetchCommands(client: RpcClient): Promise<CommandInfo[]> {
  return (await fetchCommandTable(client)).commands;
}

export async function fetchModels(client: RpcClient): Promise<ModelOption[]> {
  try {
    const result = record(await client.send<unknown>("get_available_models"));
    const list = result !== null && Array.isArray(result.models) ? result.models : [];
    const models: ModelOption[] = [];
    for (const item of list) {
      const model = record(item);
      if (model === null || typeof model.provider !== "string" || model.provider === "") continue;
      // 真实 pi 的 Model 用 `id`；兼容旧假 pi / 适配层的 `modelId`。
      const modelId = typeof model.id === "string" && model.id !== ""
        ? model.id
        : typeof model.modelId === "string" && model.modelId !== "" ? model.modelId : null;
      if (modelId === null) continue;
      const option: ModelOption = {
        provider: model.provider,
        modelId,
        ...normalizeModelFields(model),
      };
      if (typeof model.name === "string" && model.name !== "") option.label = model.name;
      else if (typeof model.label === "string" && model.label !== "") option.label = model.label;
      models.push(option);
    }
    return models;
  } catch {
    return [];
  }
}

export async function fetchThinkingLevels(client: RpcClient): Promise<string[]> {
  try {
    const result = record(await client.send<unknown>("get_available_thinking_levels"));
    const levels = result !== null && Array.isArray(result.levels) ? result.levels : [];
    return levels.filter((level): level is string => typeof level === "string");
  } catch {
    return [];
  }
}

export async function setModel(client: RpcClient, provider: string, modelId: string): Promise<void> {
  await client.send("set_model", { provider, modelId });
}

export async function setThinkingLevel(client: RpcClient, level: string): Promise<void> {
  await client.send("set_thinking_level", { level });
}

export async function compact(client: RpcClient, customInstructions?: string): Promise<void> {
  await client.send(
    "compact",
    customInstructions === undefined ? undefined : { customInstructions },
  );
}

export async function getSessionStats(client: RpcClient): Promise<Record<string, unknown>> {
  const result = await client.send<unknown>("get_session_stats");
  return record(result) ?? {};
}
