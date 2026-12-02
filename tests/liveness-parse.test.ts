import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { PiLiveness } from "../src/server/rpc/liveness.js";

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function frame(liveness: PiLiveness, value: unknown): void {
  (liveness as unknown as { stream: PassThrough }).stream.write(JSON.stringify(value) + "\n");
}

function create(): { liveness: PiLiveness; onAgents: ReturnType<typeof vi.fn> } {
  const stream = new PassThrough();
  const liveness = new PiLiveness(stream, () => 1);
  const onAgents = vi.fn();
  liveness.onAgents = onAgents;
  return { liveness, onAgents };
}

const roster = [
  { id: "a1", agent: "explore", label: "找文件" },
  { id: "a2", agent: "plan" },
];

it("解析 agents 帧并只在名单变化时回调", async () => {
  const { liveness, onAgents } = create();
  frame(liveness, { version: 1, agents: roster });
  await tick();
  expect(liveness.agents).toEqual(roster);
  expect(liveness.status).toBe("unknown");
  expect(onAgents).toHaveBeenCalledTimes(1);
  expect(onAgents).toHaveBeenLastCalledWith(roster);

  frame(liveness, { version: 1, agents: roster });
  await tick();
  expect(onAgents).toHaveBeenCalledTimes(1);

  frame(liveness, { version: 1, agents: [] });
  await tick();
  expect(liveness.agents).toEqual([]);
  expect(onAgents).toHaveBeenCalledTimes(2);
  liveness.close();
});

it("非法 agents 按无变化处理", async () => {
  const { liveness, onAgents } = create();
  frame(liveness, { version: 1, status: "idle", agents: roster });
  await tick();
  expect(onAgents).toHaveBeenCalledTimes(1);

  frame(liveness, { version: 1, status: "busy", agents: [{ id: 1 }] });
  frame(liveness, { version: 1, agents: "x" });
  frame(liveness, { version: 1, agents: [{ id: "", agent: "plan" }] });
  frame(liveness, { version: 1, agents: [{ id: "a1", agent: "plan", label: 2 }] });
  frame(liveness, { version: 1, agents: [{ id: "x".repeat(201), agent: "plan" }] });
  await tick();
  expect(liveness.agents).toEqual(roster);
  expect(liveness.status).toBe("idle");
  expect(onAgents).toHaveBeenCalledTimes(1);
  liveness.close();
});

it.each([
  { id: "bad", status: "idle" },
  { id: null, status: "idle" },
  { id: 1.5, status: "idle" },
  { id: Number.MAX_SAFE_INTEGER + 1, status: "idle" },
  { status: "invalid" },
  { status: null },
  { status: 0, agents: [] },
])("非法 v1 信封不变更保活状态或名单：%j", async (invalid) => {
  const { liveness, onAgents } = create();
  frame(liveness, { version: 1, status: "busy", agents: roster });
  frame(liveness, { version: 1, ...invalid });
  await tick();
  expect(liveness.agents).toEqual(roster);
  expect(liveness.status).toBe("busy");
  expect(onAgents).toHaveBeenCalledTimes(1);
  liveness.close();
});

it("缺失 agents 视为空名单", async () => {
  const { liveness, onAgents } = create();
  frame(liveness, { version: 1, agents: roster });
  await tick();
  frame(liveness, { version: 1, status: "busy" });
  await tick();
  expect(liveness.agents).toEqual([]);
  expect(liveness.status).toBe("busy");
  expect(onAgents).toHaveBeenCalledTimes(2);
  liveness.close();
});

it("close 清空名单并回调", async () => {
  const { liveness, onAgents } = create();
  frame(liveness, { version: 1, agents: roster });
  await tick();
  expect(onAgents).toHaveBeenCalledTimes(1);
  liveness.close();
  expect(liveness.agents).toEqual([]);
  expect(onAgents).toHaveBeenCalledTimes(2);
});

it("非 v1 帧不清空或替换名单", async () => {
  const { liveness, onAgents } = create();
  frame(liveness, { version: 1, agents: roster });
  await tick();

  frame(liveness, null);
  frame(liveness, { version: 2, status: "idle", agents: [{ id: "a2", agent: "plan" }] });
  await tick();
  expect(liveness.agents).toEqual(roster);
  expect(onAgents).toHaveBeenCalledTimes(1);
  liveness.close();
});

it("onAgents 中 close 后同块剩余行不再生效", async () => {
  const stream = new PassThrough();
  const liveness = new PiLiveness(stream, () => 1);
  const seen: unknown[] = [];
  liveness.onAgents = (agents) => {
    seen.push(agents);
    if (agents.length > 0) liveness.close();
  };
  const first = { version: 1, status: "idle", agents: [{ id: "a1", agent: "plan" }] };
  const second = { version: 1, status: "idle", agents: [{ id: "a2", agent: "plan" }] };
  stream.write(JSON.stringify(first) + "\n" + JSON.stringify(second) + "\n");
  await tick();
  expect(seen).toEqual([[{ id: "a1", agent: "plan" }], []]);
  expect(liveness.agents).toEqual([]);
  expect(liveness.status).toBe("unknown");
  expect(liveness.idleSince).toBeUndefined();
});
