import type { SubagentInfo } from "@shared/session.js";

/** 按名单顺序生成两两不同的 chip 文字。 */
export function chipTexts(subagents: readonly SubagentInfo[]): string[] {
  const totals = new Map<string, number>();
  for (const { agent } of subagents) totals.set(agent, (totals.get(agent) ?? 0) + 1);

  const baseTexts = subagents.map(({ agent, label }) =>
    totals.get(agent) !== 1 && label ? `${agent} · ${label}` : agent,
  );
  // 先保留所有原始文字，生成的序号不能占用后面条目的原始文字或已分配的文字。
  const takenTexts = new Set(baseTexts);
  const usedBaseTexts = new Set<string>();
  const seenAgents = new Map<string, number>();
  return subagents.map(({ agent, label }, index) => {
    const base = baseTexts[index];
    const agentOrdinal = (seenAgents.get(agent) ?? 0) + 1;
    seenAgents.set(agent, agentOrdinal);

    const needsAgentOrdinal = !label && totals.get(agent) !== 1;
    if (!needsAgentOrdinal && !usedBaseTexts.has(base)) {
      usedBaseTexts.add(base);
      return base;
    }

    let ordinal = needsAgentOrdinal ? agentOrdinal : 2;
    while (takenTexts.has(`${base} ${ordinal}`)) ordinal += 1;
    const text = `${base} ${ordinal}`;
    takenTexts.add(text);
    return text;
  });
}

export function visibleChipCount(widths: readonly number[], available: number): number {
  if (available <= 0 || widths.every((width) => width === 0)) return widths.length;

  let used = 0;
  for (const [index, width] of widths.entries()) {
    used += width;
    if (used > available) return index;
  }
  return widths.length;
}
