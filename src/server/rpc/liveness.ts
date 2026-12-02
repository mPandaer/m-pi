import type { Duplex } from "node:stream";
import type { SubagentInfo } from "../../shared/session.js";
import { createJsonlDecoder, encodeJsonl } from "./jsonl.js";

type Status = "idle" | "busy" | "unknown";
const PROBE_TIMEOUT_MS = 500;
const MAX_AGENTS = 20;
const MAX_AGENT_FIELD = 200;

function isAgentField(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_AGENT_FIELD;
}

function readAgent(value: unknown): SubagentInfo | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { id, agent, label } = value as Record<string, unknown>;
  if (!isAgentField(id) || !isAgentField(agent)) return undefined;
  if (label !== undefined && typeof label !== "string") return undefined;
  return label === undefined ? { id, agent } : { id, agent, label };
}

/** 名单来自子进程，任何一项不合法都整帧丢弃，保留上一份有效名单。 */
function readAgents(value: unknown): SubagentInfo[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const agents: SubagentInfo[] = [];
  for (const item of value) {
    const agent = readAgent(item);
    if (agent === undefined) return undefined;
    agents.push(agent);
  }
  return agents.slice(0, MAX_AGENTS);
}

function sameAgents(a: SubagentInfo[], b: SubagentInfo[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 每个 Pi 实例有独立通道。回复超时后，迟到的回复不能参与后续回收。 */
export class PiLiveness {
  idleSince: number | undefined;
  status: Status = "unknown";
  agents: SubagentInfo[] = [];
  onAgents?: (agents: SubagentInfo[]) => void;
  private sequence = 0;
  private pending?: { id: number; finish: (status: Status) => void };
  private closed = false;

  constructor(private readonly stream: Duplex, private readonly now: () => number) {
    stream.on("data", createJsonlDecoder((line) => {
      if (this.closed) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        this.observe("unknown");
        return;
      }
      const isV1 = message?.version === 1;
      const id = message?.id;
      let agents: SubagentInfo[] | undefined;
      if (isV1) {
        if ((id !== undefined && !Number.isSafeInteger(id)) ||
          (message.status !== undefined && message.status !== "idle" && message.status !== "busy" && message.status !== "unknown")) return;
        agents = "agents" in message ? readAgents(message.agents) : [];
        if (agents === undefined) return;
      }
      const status = isV1 && (message.status === "idle" || message.status === "busy")
        ? message.status : "unknown";
      if (id === undefined) {
        this.observe(status);
      } else if (this.pending?.id === id) {
        this.pending?.finish(status);
      }
      // 回调可能在状态记账后同步 close，此时不再写回名单。
      if (agents !== undefined) this.replaceAgents(agents);
    }));
    stream.on("error", () => this.close());
    stream.on("end", () => this.close());
    stream.on("close", () => this.close());
  }

  private observe(status: Status): void {
    this.status = status;
    this.idleSince = status === "idle" ? this.idleSince ?? this.now() : undefined;
  }

  private replaceAgents(agents: SubagentInfo[]): void {
    if (this.closed || sameAgents(this.agents, agents)) return;
    this.agents = agents;
    this.onAgents?.(agents);
  }

  probe(): Promise<Status> {
    if (this.closed || this.pending !== undefined) return Promise.resolve("unknown");
    const id = ++this.sequence;
    return new Promise((resolve) => {
      const finish = (status: Status): void => {
        clearTimeout(timer);
        this.pending = undefined;
        this.observe(status);
        resolve(status);
      };
      const timer = setTimeout(() => finish("unknown"), PROBE_TIMEOUT_MS);
      this.pending = { id, finish };
      this.stream.write(encodeJsonl({ version: 1, id }), (error) => {
        if (error && this.pending?.id === id) finish("unknown");
      });
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pending?.finish("unknown");
    this.observe("unknown");
    this.agents = [];
    this.onAgents?.(this.agents);
    this.stream.destroy();
  }
}
