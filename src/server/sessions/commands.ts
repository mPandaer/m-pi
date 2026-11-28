import type { CommandInfo } from "../../shared/session.js";
import type { RpcClient } from "../rpc/client.js";

type UnknownRecord = Record<string, unknown>;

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
    name: item.name,
    source,
  };
  if (typeof item.description === "string") command.description = escapeDescription(item.description);
  if (typeof item.argumentHint === "string") command.argumentHint = item.argumentHint;
  if (typeof item.disabledReason === "string") command.disabledReason = item.disabledReason;
  const info = record(item.sourceInfo);
  if (info !== null && typeof info.tag === "string") command.sourceTag = info.tag;
  return command;
}

export async function fetchCommands(client: RpcClient): Promise<CommandInfo[]> {
  try {
    const result = record(await client.send<unknown>("get_commands"));
    const list = result !== null && Array.isArray(result.commands) ? result.commands : [];
    return list
      .map(toCommand)
      .filter((command): command is CommandInfo => command !== null && command.name !== "m-pi:reload");
  } catch {
    return [];
  }
}

export async function fetchModels(
  client: RpcClient,
): Promise<Array<{ provider: string; modelId: string }>> {
  try {
    const result = record(await client.send<unknown>("get_available_models"));
    const list = result !== null && Array.isArray(result.models) ? result.models : [];
    const models: Array<{ provider: string; modelId: string }> = [];
    for (const item of list) {
      const model = record(item);
      if (model === null || typeof model.provider !== "string") continue;
      const modelId = typeof model.id === "string" ? model.id : model.modelId;
      if (typeof modelId === "string") models.push({ provider: model.provider, modelId });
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

export async function compact(client: RpcClient): Promise<void> {
  await client.send("compact");
}

export async function getSessionStats(client: RpcClient): Promise<Record<string, unknown>> {
  const result = await client.send<unknown>("get_session_stats");
  return record(result) ?? {};
}
