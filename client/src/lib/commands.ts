import type { CommandInfo } from "@shared/session.js";
import { isTuiOnly } from "@shared/commands.js";

/** 命令分组展示顺序。 */
export const SOURCE_ORDER = ["app", "extension", "prompt", "skill"] as const;

export type CommandSource = (typeof SOURCE_ORDER)[number];

export const SOURCE_LABEL: Record<CommandSource, string> = {
  app: "应用",
  extension: "扩展",
  prompt: "模板",
  skill: "技能",
};

export const RECENT_COMMANDS_KEY = "m-pi:recent-commands";
const RECENT_LIMIT = 5;

const WHITESPACE = /\s/;

/**
 * 判断光标是否处于输入框开头（允许前导空白）的 `/` 命令 token 内。
 * 返回去掉 `/` 的查询；空格之后进入参数区，返回 null。
 */
export function commandQuery(value: string, caret: number): { query: string } | null {
  const position = Math.max(0, Math.min(caret, value.length));

  let start = 0;
  while (start < value.length && WHITESPACE.test(value[start])) start += 1;
  if (start >= value.length || value[start] !== "/") return null;

  let end = start;
  while (end < value.length && !WHITESPACE.test(value[end])) end += 1;

  if (position < start + 1 || position > end) return null;
  return { query: value.slice(start + 1, end) };
}

/**
 * 子序列模糊匹配。分数只在同一查询下比较：
 * 连续命中、词首命中与前缀/全等会加分，无匹配返回 -1。
 */
export function fuzzyScore(query: string, text: string): number {
  if (query === "") return 0;

  const needle = query.toLowerCase();
  const haystack = text.toLowerCase();

  let score = 0;
  let from = 0;
  let previous = -2;
  let first = -1;

  for (const char of needle) {
    const index = haystack.indexOf(char, from);
    if (index === -1) return -1;

    if (first === -1) first = index;
    score += 1;
    if (index === previous + 1) score += 2;
    if (index === 0 || /[\s\-_/.]/.test(haystack[index - 1] ?? "")) score += 2;
    previous = index;
    from = index + 1;
  }

  if (haystack === needle) score += 12;
  else if (haystack.startsWith(needle)) score += 6;
  score += Math.max(0, 3 - first);
  return score;
}

function sourceRank(source: CommandInfo["source"]): number {
  const index = SOURCE_ORDER.indexOf(source as CommandSource);
  return index === -1 ? SOURCE_ORDER.length : index;
}

/**
 * 过滤并按分数排序命令：名称命中优先于描述命中，同分时应用命令优先、再按名称。
 * TUI 独有命令永远不进入结果。
 */
export function filterCommands(commands: CommandInfo[], query: string): CommandInfo[] {
  const needle = query.trim();
  const scored: Array<{ command: CommandInfo; score: number }> = [];

  for (const command of commands) {
    // 命令面板只展示 pi 的斜杠命令；内部 helper 命令（如 m-pi:reload）
    // 和不以 / 开头的条目不进入候选。
    if (!command.name.startsWith("/")) continue;
    if (isTuiOnly(command.name)) continue;

    if (needle === "") {
      scored.push({ command, score: 0 });
      continue;
    }

    const nameScore = Math.max(
      fuzzyScore(needle, command.name),
      ...(command.aliases ?? []).map((alias) => fuzzyScore(needle, alias)),
    );
    const descriptionScore = command.description === undefined
      ? -1
      : fuzzyScore(needle, command.description);

    if (nameScore < 0 && descriptionScore < 0) continue;

    // 名称/别名命中权重高于描述。
    const score = nameScore >= 0 ? nameScore * 3 + Math.max(0, descriptionScore) : descriptionScore;
    scored.push({ command, score });
  }

  scored.sort(
    (left, right) =>
      right.score - left.score ||
      sourceRank(left.command.source) - sourceRank(right.command.source) ||
      left.command.name.localeCompare(right.command.name),
  );
  return scored.map((entry) => entry.command);
}

export interface CommandGroup {
  key: "recent" | CommandSource;
  label: string;
  commands: CommandInfo[];
}

/** 最近使用过的命令名，最近的在前。 */
export function readRecentCommands(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(RECENT_COMMANDS_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === "string");
  } catch {
    return [];
  }
}

export function recordRecentCommand(name: string): void {
  if (typeof localStorage === "undefined") return;
  const next = [name, ...readRecentCommands().filter((value) => value !== name)].slice(0, RECENT_LIMIT);
  try {
    localStorage.setItem(RECENT_COMMANDS_KEY, JSON.stringify(next));
  } catch {
    // localStorage 不可写时忽略，最近使用只是锦上添花。
  }
}

/** 把已过滤的命令按最近使用 + 应用/扩展/模板/技能分组。 */
export function groupCommands(commands: CommandInfo[], recentNames: string[]): CommandGroup[] {
  const byName = new Map(commands.map((command) => [command.name, command]));
  const recent = recentNames
    .map((name) => byName.get(name))
    .filter((command): command is CommandInfo => command !== undefined);
  const recentSet = new Set(recent.map((command) => command.name));

  const groups: CommandGroup[] = [];
  if (recent.length > 0) {
    groups.push({ key: "recent", label: "最近使用", commands: recent });
  }
  for (const source of SOURCE_ORDER) {
    const items = commands.filter(
      (command) => command.source === source && !recentSet.has(command.name),
    );
    if (items.length > 0) {
      groups.push({ key: source, label: SOURCE_LABEL[source], commands: items });
    }
  }
  return groups;
}

export interface RouteHandlers {
  runApp(name: string, args: string): void;
  sendPrompt(text: string): void;
  unsupported(name: string): void;
}

/**
 * 按第一个 token 精确匹配命令：
 * TUI 独有 → unsupported；应用命令 → runApp（含剩余参数）；
 * pi 命令（extension / prompt / skill）与未知 `/` 文本、普通文本 → sendPrompt。
 */
export function routeInput(text: string, commands: CommandInfo[], handlers: RouteHandlers): void {
  const trimmed = text.replace(/^\s+/, "");
  if (!trimmed.startsWith("/")) {
    handlers.sendPrompt(text);
    return;
  }

  let end = 0;
  while (end < trimmed.length && !WHITESPACE.test(trimmed[end])) end += 1;
  const token = trimmed.slice(0, end);
  const args = trimmed.slice(end).replace(/^\s+/, "");

  if (isTuiOnly(token)) {
    handlers.unsupported(token);
    return;
  }

  const command = commands.find(
    (candidate) => candidate.name === token || (candidate.aliases ?? []).includes(token),
  );
  if (command === undefined) {
    handlers.sendPrompt(text);
    return;
  }

  if (command.source === "app") {
    handlers.runApp(command.name, args);
    return;
  }

  // pi 命令由内核执行，原样交给 prompt。
  handlers.sendPrompt(text);
}
