import { expect, it, vi } from "vitest";
import { chipTexts } from "../client/src/core/subagent-chips.js";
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
  const child = { runId: "r1", childId: "c1", workflowKey: "c1", agent: "explorer", label: "检查" };
  roster.applyChildStatus({ ...child, status: "started" });
  roster.applyChildStatus({ ...child, status: "started" });
  roster.applyChildStatus({ ...child, status: "stopping" });
  expect(roster.list()).toEqual([{ id: "r1:c1", agent: "explorer", label: "检查" }]);

  roster.applyChildStatus({ ...child, status: "stopped" });
  roster.applyChildStatus({ ...child, status: "stopped" });
  expect(roster.list()).toEqual([]);
});

it("工作流 chip 优先显示 agent，同名步骤才追加各自的 label", () => {
  const roster = createSubagentRoster();
  const start = (key: string) => roster.applyChildStatus({
    runId: "workflow-1", childId: key, workflowKey: key, status: "started", agent: "reviewer", label: key,
  });
  start("review");
  expect(chipTexts(roster.list())).toEqual(["reviewer"]);
  start("review-again");
  expect(chipTexts(roster.list())).toEqual(["reviewer · review", "reviewer · review-again"]);
});

it.each([true, false])("工作流的 lifecycle 与 child-status 合并（lifecycle 先到：%s）", (lifecycleFirst) => {
  const roster = createSubagentRoster();
  const lifecycle = { id: "run-1", parentWorkflowRunId: "workflow-1", workflowKey: "review", agent: "reviewer" };
  const child = { runId: "workflow-1", childId: "review", workflowKey: "review", childRunId: "run-1", agent: "reviewer" };
  const startLifecycle = () => roster.applyLifecycle({ ...lifecycle, status: "started" });
  const announceChild = () => roster.applyChildStatus({ ...child, status: "started" });
  const order = lifecycleFirst ? [startLifecycle, announceChild] : [announceChild, startLifecycle];
  for (const start of order) {
    start();
    expect(roster.list()).toEqual([{ id: "workflow-1:review", agent: "reviewer" }]);
  }
  roster.applyLifecycle({ ...lifecycle, status: "completed" });
  announceChild(); // pi-subagents 会从 events.jsonl 再转发一次 started。
  expect(roster.list()).toEqual([]);
});

it("async-complete 只结束对应的工作流子代理，不影响其他工作流的同名步骤", () => {
  const roster = createSubagentRoster();
  const child = { runId: "workflow-1", childId: "review", workflowKey: "review", childRunId: "run-1", agent: "reviewer", status: "started" };
  roster.applyChildStatus(child);
  roster.applyChildStatus({ ...child, runId: "workflow-2", childRunId: "run-2" });
  roster.applyAsyncComplete({ id: "run-1", runId: "run-1", parentWorkflowRunId: "workflow-1", state: "complete" });
  roster.applyChildStatus(child);
  expect(roster.list()).toEqual([{ id: "workflow-2:review", agent: "reviewer" }]);
});

it("延迟的工作流公告不让已完成的 childRunId 复活，重跑同一步仍可正常上报", () => {
  const roster = createSubagentRoster();
  const child = { runId: "workflow-1", childId: "review", workflowKey: "review", childRunId: "run-1", agent: "reviewer", status: "started" };
  const complete = { runId: "run-1", parentWorkflowRunId: "workflow-1", state: "complete" };
  roster.applyAsyncComplete(complete);
  roster.applyChildStatus(child);
  expect(roster.list()).toEqual([]);
  roster.applyChildStatus({ ...child, childRunId: "run-2" });
  roster.applyAsyncComplete(complete);
  expect(roster.list()).toEqual([{ id: "workflow-1:review", agent: "reviewer" }]);
});

it("child-status 名字依次取非空白的 agent、label、childId，截断到 40 字符", () => {
  const roster = createSubagentRoster();
  const childId = "child".repeat(10);
  const label = "检查".repeat(21);
  const agent = "explorer".repeat(6);
  roster.applyChildStatus({ runId: "r1", childId: "c1", workflowKey: "c1", status: "started", agent: "  ", label });
  roster.applyChildStatus({ runId: "r1", childId: "c2", workflowKey: "c2", status: "started", agent, label: "检查" });
  roster.applyChildStatus({ runId: "r1", childId, workflowKey: childId, status: "started", agent: "", label: "  " });
  expect(roster.list()).toMatchObject([
    { id: "r1:c1", agent: label.slice(0, 40) },
    { id: "r1:c2", agent: agent.slice(0, 40) },
    { id: `r1:${childId}`, agent: childId.slice(0, 40) },
  ]);
});

it("超过 20 条丢最旧，重复 started 不改变先后", () => {
  const roster = createSubagentRoster();
  const agent = "explorer".repeat(6);
  const entries = Array.from({ length: 25 }, (_, i) => ({ id: `r${i}`, agent, status: "started" }));
  entries.forEach(roster.applyLifecycle);
  roster.applyLifecycle(entries[0]);
  expect(roster.list()).toEqual(entries.slice(-20).map(({ id }) => ({ id, agent: agent.slice(0, 40) })));
});

it("未知 payload 不抛错、不改变名单", () => {
  const roster = createSubagentRoster();
  roster.applyLifecycle({ id: "r1", status: "started", agent: "explorer" });
  roster.applyChildStatus({ runId: "r1", childId: "c1", workflowKey: "c1", status: "started", agent: "reviewer" });

  for (const payload of [null, {}, { id: "r1", runId: "r1", childId: "c1", workflowKey: "c1", status: "weird" }]) {
    expect(() => roster.applyLifecycle(payload)).not.toThrow();
    expect(() => roster.applyChildStatus(payload)).not.toThrow();
  }
  roster.applyLifecycle({ id: "r1", status: "started", agent: 1 });
  roster.applyChildStatus({ runId: "r1", childId: "c1", workflowKey: "c1", status: "started", label: 1 });
  expect(roster.list()).toEqual([{ id: "r1", agent: "explorer" }, { id: "r1:c1", agent: "reviewer" }]);
  roster.clear();
  expect(roster.list()).toEqual([]);
});

const runningStep = { agent: "explorer", status: "running" };

it("single 作业按 running 步骤产生 chip", () => {
  const roster = createSubagentRoster();
  roster.beginJob({ id: "job", asyncDir: "/tmp/job" });
  roster.refreshJob("job", { mode: "single", state: "running", steps: [runningStep] });
  expect(roster.list()).toEqual([{ id: "job:0", agent: "explorer" }]);
});

it("chain 只显示当前运行步", () => {
  const roster = createSubagentRoster();
  roster.beginJob({ id: "job", asyncDir: "/tmp/job" });
  roster.refreshJob("job", { mode: "chain", state: "running", steps: [runningStep, { agent: "reviewer", status: "pending" }] });
  expect(roster.list()).toEqual([{ id: "job:0", agent: "explorer" }]);
  roster.refreshJob("job", {
    mode: "chain",
    state: "running",
    steps: [{ ...runningStep, status: "completed" }, { agent: "reviewer", status: "running", label: "复查" }],
  });
  expect(roster.list()).toEqual([{ id: "job:1", agent: "reviewer", label: "复查" }]);
});

it("parallel 整组显示，与前台共用上限，重复读取不把旧步骤移到最新", () => {
  const roster = createSubagentRoster();
  const longName = "reviewer".repeat(6);
  const status = { mode: "parallel", state: "running", steps: [runningStep, { ...runningStep, agent: longName }] };
  roster.beginJob({ id: "job", asyncDir: "/tmp/job" });
  roster.refreshJob("job", status);
  expect(roster.list()).toEqual([{ id: "job:0", agent: "explorer" }, { id: "job:1", agent: longName.slice(0, 40) }]);

  const lifecycle = Array.from({ length: 19 }, (_, index) => ({ ...runningStep, id: `r${index}`, status: "started" }));
  lifecycle.forEach(roster.applyLifecycle);
  roster.refreshJob("job", status);
  expect(roster.list()).toEqual([
    { id: "job:1", agent: longName.slice(0, 40) },
    ...lifecycle.map(({ id, agent }) => ({ id, agent })),
  ]);
});

it.each([100, 50])("后台步骤虽启动较早，较晚到达仍保留在末尾（插入时钟 %s）", (laterTime) => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  try {
    const roster = createSubagentRoster();
    const foreground = Array.from({ length: 20 }, (_, i) => ({ id: `fg${i}`, agent: "explorer" }));
    for (const agent of foreground) roster.applyLifecycle({ ...agent, status: "started" });
    clock.mockReturnValue(laterTime);
    roster.beginJob({ id: "job", asyncDir: "/tmp/job" });
    roster.refreshJob("job", { mode: "single", state: "running", steps: [{ ...runningStep, startedAt: 25 }] });
    expect(roster.list()).toEqual([...foreground.slice(1), { id: "job:0", agent: "explorer" }]);
  } finally {
    clock.mockRestore();
  }
});

it("同一毫秒中后台、工作流与前台条目仍按到达顺序排列", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  try {
    const roster = createSubagentRoster();
    roster.applyLifecycle({ id: "fg1", agent: "planner", status: "started" });
    roster.beginJob({ id: "job", asyncDir: "/tmp/job" });
    roster.refreshJob("job", { mode: "single", state: "running", steps: [runningStep] });
    roster.applyChildStatus({ runId: "workflow", childId: "review", workflowKey: "review", agent: "reviewer", status: "started" });
    roster.applyLifecycle({ id: "fg2", agent: "builder", status: "started" });
    expect(roster.list().map(({ id }) => id)).toEqual(["fg1", "job:0", "workflow:review", "fg2"]);
  } finally {
    clock.mockRestore();
  }
});

it("普通并行作业的 stopping 和 stopped 不重复或补报步骤", () => {
  const roster = createSubagentRoster();
  roster.beginJob({ id: "job", asyncDir: "/tmp/job" });
  roster.refreshJob("job", {
    mode: "parallel", state: "running", steps: [runningStep, { agent: "reviewer", status: "pending" }],
  });
  for (const status of ["stopping", "stopped"]) {
    roster.applyChildStatus({ runId: "job", childId: "step:0", status, agent: "explorer" });
    roster.applyChildStatus({ runId: "job", childId: "step:1", status, agent: "reviewer" });
    expect(roster.list()).toEqual([{ id: "job:0", agent: "explorer" }]);
  }
});

it("嵌套委托与普通步骤共用上限，重复嵌套 id 不占额外名额", () => {
  const roster = createSubagentRoster();
  const children = Array.from({ length: 20 }, (_, i) => ({ id: `child-${i}`, agent: "explorer", state: "running" }));
  const status = { mode: "single", state: "running", steps: [runningStep], nestedChildren: [...children, children[0]] };
  roster.beginJob({ id: "job", asyncDir: "/tmp/job" });
  roster.refreshJob("job", status);
  const expected = children.map(({ id, agent }) => ({ id: `job:nested:${id}`, agent }));
  expect(roster.list()).toEqual(expected);
  roster.refreshJob("job", status);
  expect(roster.list()).toEqual(expected);
  roster.refreshJob("job", { ...status, state: "complete" });
  expect(roster.list()).toEqual([]);
});

it.each(["complete", "failed", "partial", "paused", "stopped", "rejected"])("终态 %s 结束作业", (state) => {
  const roster = createSubagentRoster();
  const status = { mode: "single", state: "running", steps: [runningStep] };
  roster.beginJob({ id: "job", asyncDir: "/tmp/job" });
  roster.refreshJob("job", status);
  expect(roster.list()).toHaveLength(1);
  expect(roster.refreshJob("job", { ...status, state })).not.toBe(false);
  roster.refreshJob("job", status);
  expect(roster.list()).toEqual([]);
});

it.each([
  { mode: "chain", steps: [runningStep] },
  { state: "running", steps: [runningStep] },
  { mode: "workflow", steps: [runningStep] },
  { state: "complete", steps: [runningStep] },
  { mode: "unknown", state: "running", steps: [runningStep] },
  { mode: "chain", state: "completed", steps: [runningStep] },
  { mode: "chain", state: "running", steps: [runningStep, { agent: 42, status: "running" }] },
  null,
])("无法识别的 status 只清掉该作业的 chip：%j", (payload) => {
  const roster = createSubagentRoster();
  const status = { mode: "chain", state: "running", steps: [runningStep] };
  for (const id of ["job", "other"]) {
    roster.beginJob({ id, asyncDir: `/tmp/${id}` });
    roster.refreshJob(id, status);
  }
  expect(roster.list()).toHaveLength(2);
  expect(roster.refreshJob("job", payload)).toBe(false);
  expect(roster.list()).toEqual([{ id: "other:0", agent: "explorer" }]);
  roster.refreshJob("job", status);
  expect(roster.list()).toHaveLength(2);
});

it.each([{ mode: "workflow" }, { mode: "single", parentWorkflowRunId: "workflow-1" }])("工作流作业不从 status 产生 chip：%j", (workflow) => {
  const roster = createSubagentRoster();
  roster.beginJob({ id: "job", asyncDir: "/tmp/job" });
  roster.refreshJob("job", { ...workflow, state: "running", steps: [runningStep] });
  expect(roster.list()).toEqual([]);
});

it.each(["endJob", "id", "runId"])("%s 移除后台作业整组", (finish) => {
  const roster = createSubagentRoster();
  const status = { mode: "parallel", state: "running", steps: [runningStep, { ...runningStep, agent: "reviewer" }] };
  roster.beginJob({ id: "job", asyncDir: "/tmp/job" });
  roster.refreshJob("job", status);
  expect(roster.list()).toHaveLength(2);
  if (finish === "endJob") roster.endJob("job");
  else roster.applyAsyncComplete({ [finish]: "job" });
  roster.refreshJob("job", status);
  expect(roster.list()).toEqual([]);
});
