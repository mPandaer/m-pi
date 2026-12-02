import type { SubagentInfo } from "@shared/session.js";

export function chipTexts(subagents: readonly SubagentInfo[]): string[] {
  const totals = new Map<string, number>();
  for (const { agent } of subagents) totals.set(agent, (totals.get(agent) ?? 0) + 1);

  const seenAgents = new Map<string, number>();
  const seenAgentLabels = new Map<string, number>();
  return subagents.map(({ agent, label }) => {
    if (totals.get(agent) === 1) return agent;
    const ordinal = (seenAgents.get(agent) ?? 0) + 1;
    seenAgents.set(agent, ordinal);
    if (!label) return `${agent} ${ordinal}`;

    const pair = JSON.stringify([agent, label]);
    const labelOrdinal = (seenAgentLabels.get(pair) ?? 0) + 1;
    seenAgentLabels.set(pair, labelOrdinal);
    return labelOrdinal === 1 ? `${agent} · ${label}` : `${agent} · ${label} ${labelOrdinal}`;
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
