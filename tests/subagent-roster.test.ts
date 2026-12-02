import { expect, it } from "vitest";
import { createSubagentRoster } from "../extensions/subagent-roster.js";

it.each(["completed", "failed", "aborted"])("lifecycle started 加入、%s 移除", (status) => {
  const roster = createSubagentRoster();
  const running = { id: "r1", agent: "explorer", description: "验收清单" };
  roster.applyLifecycle({ ...running, status: "started" });
  expect(roster.list()).toEqual([{ id: "r1", agent: "explorer", label: "验收清单" }]);

  roster.applyLifecycle({ id: "r1", status });
  expect(roster.list()).toEqual([]);
});

it("child-status 以 runId:childId 去重且幂等，stopping 仍在名单里", () => {
  const roster = createSubagentRoster();
  const child = { runId: "r1", childId: "c1", agent: "explorer", label: "检查" };
  roster.applyChildStatus({ ...child, status: "started" });
  roster.applyChildStatus({ ...child, status: "started" });
  roster.applyChildStatus({ ...child, status: "stopping" });
  expect(roster.list()).toEqual([{ id: "r1:c1", agent: "检查", label: "检查" }]);

  roster.applyChildStatus({ ...child, status: "stopped" });
  roster.applyChildStatus({ ...child, status: "stopped" });
  expect(roster.list()).toEqual([]);
});

it("child-status 名字依次取 label、agent、childId，截断到 40 字符", () => {
  const roster = createSubagentRoster();
  const childId = "child".repeat(10);
  const label = "检查".repeat(21);
  const agent = "explorer".repeat(6);
  roster.applyChildStatus({ runId: "r1", childId: "c1", status: "started", label });
  roster.applyChildStatus({ runId: "r1", childId: "c2", status: "started", agent });
  roster.applyChildStatus({ runId: "r1", childId, status: "started" });
  expect(roster.list()).toMatchObject([
    { id: "r1:c1", agent: label.slice(0, 40) },
    { id: "r1:c2", agent: agent.slice(0, 40) },
    { id: `r1:${childId}`, agent: childId.slice(0, 40) },
  ]);
});

it("超过 20 条丢最旧，重复 started 不改变先后", () => {
  let now = 0;
  const roster = createSubagentRoster({ now: () => now++ });
  const agent = "explorer".repeat(6);
  const entries = Array.from({ length: 25 }, (_, i) => ({ id: `r${i}`, agent, status: "started" }));
  entries.forEach(roster.applyLifecycle);
  roster.applyLifecycle(entries[0]);
  expect(roster.list()).toEqual(entries.slice(-20).map(({ id }) => ({ id, agent: agent.slice(0, 40) })));
});

it("未知 payload 不抛错、不改变名单", () => {
  const roster = createSubagentRoster();
  roster.applyLifecycle({ id: "r1", status: "started", agent: "explorer" });
  roster.applyChildStatus({ runId: "r1", childId: "c1", status: "started", agent: "reviewer" });

  for (const payload of [null, {}, { id: "r1", runId: "r1", childId: "c1", status: "weird" }]) {
    expect(() => roster.applyLifecycle(payload)).not.toThrow();
    expect(() => roster.applyChildStatus(payload)).not.toThrow();
  }
  roster.applyLifecycle({ id: "r1", status: "started", agent: 1 });
  roster.applyChildStatus({ runId: "r1", childId: "c1", status: "started", label: 1 });
  expect(roster.list()).toEqual([{ id: "r1", agent: "explorer" }, { id: "r1:c1", agent: "reviewer" }]);
  roster.clear();
  expect(roster.list()).toEqual([]);
});
