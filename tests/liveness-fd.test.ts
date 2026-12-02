import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const helper = new URL("../extensions/m-pi-helper.js", import.meta.url);
const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
const getState = { id: 1, type: "get_state" };
const helperScript = `
  import installHelper from ${JSON.stringify(helper.href)};
  const handlers = new Map();
  const subscriptions = new Map();
  const emit = (event, payload) => subscriptions.get(event)?.(payload);
  let reload;
  installHelper({
    on: (event, handler) => handlers.set(event, handler),
    registerCommand: (name, command) => { if (name === "m-pi:reload") reload = command.handler; },
    getAllTools: () => [],
    events: {
      on: (event, handler) => {
        subscriptions.set(event, handler);
        return () => subscriptions.delete(event);
      },
    },
  });
  handlers.get("session_start")?.(null, {
    mode: "rpc",
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => "test", getSessionFile: () => undefined },
  });
  await reload("", { reload: () => console.log("reloaded") });
  console.log(Boolean(globalThis[Symbol.for("@agegr/pi-web/session-liveness/v1")]));
`;

type Fd3 = "missing" | "file" | "pipe";

function runPi(args: string[], fd3: Fd3, input = "", timeout = 3000) {
  const file = fd3 === "file" ? openSync(helper, "r") : undefined;
  try {
    return spawnSync(process.execPath, args, {
      // 回归用例只给子进程注入开关，覆盖 Vitest 的环境隔离。
      env: { ...process.env, M_PI_LIVENESS_FD: "3" },
      stdio: fd3 === "missing" ? "pipe" : ["pipe", "pipe", "pipe", file ?? "pipe"],
      input,
      encoding: "utf8",
      timeout,
    });
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

const idleFrame = { version: 1, status: "idle", agents: [] };

test.each<Fd3>(["missing", "file", "pipe"])("helper 的 FD 3 为 %s 时只在可用的通道上启用保活", (fd3) => {
  const result = runPi(["--input-type=module", "-e", helperScript], fd3);
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim().split("\n")).toEqual(["reloaded", String(fd3 === "pipe")]);
  if (fd3 === "pipe") {
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.output[3])).toEqual(idleFrame);
  } else {
    expect(result.stderr.trim().split("\n")).toEqual([expect.stringMatching(/M_PI_LIVENESS_FD.*FD 3/)]);
  }
});

test("helper 在保活状态不变时上报名单变更，并在 session_shutdown 释放订阅", () => {
  const result = runPi(["--input-type=module", "-e", helperScript + `
    await new Promise(setImmediate);
    emit("task:subagent:lifecycle", { get id() { throw Object.create(null); } });
    const lifecycle = { id: "r1", agent: "explorer", status: "started" };
    emit("task:subagent:lifecycle", lifecycle);
    emit("task:subagent:lifecycle", lifecycle);
    const child = { runId: "r2", childId: "c1", workflowKey: "c1", status: "started", agent: "reviewer" };
    emit("subagent:child-status", child);
    emit("subagent:child-status", { ...child, status: "stopped" });
    emit("task:subagent:lifecycle", { ...lifecycle, status: "completed" });
    emit("task:subagent:lifecycle", lifecycle);
    handlers.get("session_shutdown")();
    console.log(subscriptions.size);
  `], "pipe");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr.trim().split("\n")).toEqual([expect.stringMatching(/无法处理 task:subagent:lifecycle/)]);
  expect(result.stdout.trim().split("\n").at(-1)).toBe("0");
  const explorer = { id: "r1", agent: "explorer" };
  const reviewer = { id: "r2:c1", agent: "reviewer" };
  expect(result.output[3].trim().split("\n").map((line) => JSON.parse(line))).toEqual([
    idleFrame,
    { ...idleFrame, agents: [explorer] },
    { ...idleFrame, agents: [explorer, reviewer] },
    { ...idleFrame, agents: [explorer] },
    idleFrame,
    { ...idleFrame, agents: [explorer] },
    { version: 1, status: "unknown", agents: [] },
  ]);
});

test("helper 收到真实的 async-complete 事件时移除工作流子代理，无需 stopped", () => {
  const result = runPi(["--input-type=module", "-e", helperScript + `
    await new Promise(setImmediate);
    const child = { runId: "workflow-1", childId: "review", workflowKey: "review", childRunId: "run-1", agent: "reviewer", status: "started" };
    emit("subagent:child-status", child);
    emit("subagent:async-complete", { id: "run-1", runId: "run-1", asyncDir: "/tmp/run-1", agent: "reviewer", mode: "single", state: "complete", parentWorkflowRunId: "workflow-1", awaitedByWorkflow: true });
    emit("subagent:child-status", child);
  `], "pipe");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.output[3].trim().split("\n").map((line) => JSON.parse(line))).toEqual([
    idleFrame,
    { ...idleFrame, agents: [{ id: "workflow-1:review", agent: "reviewer" }] },
    idleFrame,
  ]);
});

test("helper 的工作流公告和前台 lifecycle 不会在 FD 3 重复上报同一子代理", () => {
  const result = runPi(["--input-type=module", "-e", helperScript + `
    await new Promise(setImmediate);
    emit("subagent:child-status", { runId: "workflow-1", childId: "review", workflowKey: "review", childRunId: "run-1", agent: "reviewer", status: "started" });
    const lifecycle = { id: "run-1", parentWorkflowRunId: "workflow-1", workflowKey: "review", agent: "reviewer", description: "检查" };
    emit("task:subagent:lifecycle", { ...lifecycle, status: "started" });
    emit("task:subagent:lifecycle", { ...lifecycle, status: "completed" });
  `], "pipe");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  const frames = result.output[3].trim().split("\n").map((line) => JSON.parse(line));
  expect(frames[0]).toEqual(idleFrame);
  expect(frames[1]).toEqual({ ...idleFrame, agents: [{ id: "workflow-1:review", agent: "reviewer" }] });
  expect(frames.every(({ agents }) => agents.length <= 1)).toBe(true);
  expect(frames.at(-1)).toEqual(idleFrame);
});

test("helper 从 status.json 上报后台作业，损坏时清空，async-complete 后不再读", () => {
  const result = runPi(["--input-type=module", "-e", helperScript + `
    import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import { setTimeout as delay } from "node:timers/promises";
    await new Promise(setImmediate);
    const asyncDir = mkdtempSync(join(tmpdir(), "m-pi-job-"));
    const statusFile = join(asyncDir, "status.json");
    const job = { id: "job", asyncDir, mode: "chain", agent: "explorer" };
    const status = (steps) => JSON.stringify({ mode: "chain", state: "running", steps });
    const explorer = { agent: "explorer", status: "running" };
    const reviewer = { agent: "reviewer", status: "running", label: "复查" };
    try {
      writeFileSync(statusFile, status([explorer]));
      // 状态文件即使暂未标记工作流，启动事件也能阻止重复计数。
      emit("subagent:async-started", { ...job, id: "workflow-1", mode: "workflow" });
      emit("subagent:async-started", { ...job, id: "child", parentWorkflowRunId: "workflow-1" });
      // 同一轮即覆盖文件；只有启动事件同步读取才能发出 explorer。
      emit("subagent:async-started", job);
      writeFileSync(statusFile, "invalid JSON");
      for (let i = 0; i < 3; i++) emit("subagent:jobs-changed", { version: 1 });
      await delay(1150);
      writeFileSync(statusFile, status([{ ...explorer, status: "completed" }, reviewer]));
      // 不发 jobs-changed，验证定时采样兜底。
      await delay(1100);
      emit("subagent:async-complete", { runId: job.id, state: "complete" });
      rmSync(statusFile);
      emit("subagent:jobs-changed", { version: 1 });
      await delay(1100);
      handlers.get("session_shutdown")();
    } finally {
      rmSync(asyncDir, { recursive: true, force: true });
    }
  `], "pipe", "", 4500);
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr.trim()).toBe("[m-pi] 无法读取后台作业 status.json（job）");
  const frames = result.output[3].trim().split("\n").map((line) => JSON.parse(line));
  const explorer = [{ id: "job:0", agent: "explorer" }];
  expect(frames.slice(0, 3)).toEqual([idleFrame, { ...idleFrame, status: "busy" }, { ...idleFrame, status: "busy", agents: explorer }]);
  expect(frames.at(-1)).toEqual({ version: 1, status: "unknown", agents: [] });
  const rosters = frames.map(({ agents }) => JSON.stringify(agents));
  expect(rosters.filter((roster, index) => roster !== rosters[index - 1]).map((roster) => JSON.parse(roster))).toEqual([
    [], explorer, [], [{ id: "job:1", agent: "reviewer", label: "复查" }], [],
  ]);
});

test("helper 将 status.json 中运行的嵌套委托展平并随作业完成清空", () => {
  const result = runPi(["--input-type=module", "-e", helperScript + `
    import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    await new Promise(setImmediate);
    const asyncDir = mkdtempSync(join(tmpdir(), "m-pi-job-"));
    try {
      writeFileSync(join(asyncDir, "status.json"), JSON.stringify({
        mode: "single", state: "running", steps: [{ agent: "parent", status: "running" }],
        nestedChildren: [
          { id: "child", agent: "reviewer", state: "running", depth: 1, children: [
            { id: "grandchild", agent: "explorer", state: "running", depth: 2 },
          ] },
          { id: "finished", agent: "builder", state: "complete", depth: 1 },
        ],
      }));
      emit("subagent:async-started", { id: "job", asyncDir, mode: "single", agent: "parent" });
      emit("subagent:async-complete", { runId: "job", state: "complete" });
    } finally {
      rmSync(asyncDir, { recursive: true, force: true });
    }
  `], "pipe");
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  const frames = result.output[3].trim().split("\n").map((line) => JSON.parse(line));
  expect(frames.map(({ agents }) => agents)).toEqual([[], [
    { id: "job:0", agent: "parent" },
    { id: "job:nested:child", agent: "reviewer" },
    { id: "job:nested:grandchild", agent: "explorer" },
  ], []]);
});

test.each(["state", "mode"])("helper 清除缺少 %s 的 status.json 条目并只记一行 stderr", (missingField) => {
  const result = runPi(["--input-type=module", "-e", helperScript + `
    import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import { setTimeout as delay } from "node:timers/promises";
    await new Promise(setImmediate);
    const asyncDir = mkdtempSync(join(tmpdir(), "m-pi-job-"));
    const statusFile = join(asyncDir, "status.json");
    const status = { mode: "chain", state: "running", steps: [{ agent: "explorer", status: "running" }] };
    try {
      writeFileSync(statusFile, JSON.stringify(status));
      emit("subagent:async-started", { id: "job", asyncDir, mode: "chain", agent: "explorer" });
      delete status[${JSON.stringify(missingField)}];
      writeFileSync(statusFile, JSON.stringify(status));
      emit("subagent:jobs-changed", { version: 1 });
      await delay(1150);
      handlers.get("session_shutdown")();
    } finally {
      rmSync(asyncDir, { recursive: true, force: true });
    }
  `], "pipe");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  const frames = result.output[3].trim().split("\n").map((line) => JSON.parse(line));
  expect(frames[1]).toEqual({ ...idleFrame, status: "busy", agents: [{ id: "job:0", agent: "explorer" }] });
  expect(frames.at(-2)).toEqual(idleFrame);
  expect(result.stderr.trim()).toBe("[m-pi] 无效的后台作业 status.json（job）");
});

test("helper 的探针回复和异步忙碌提示携带同一份名单", async () => {
  const child = spawn(process.execPath, ["--input-type=module", "-e", helperScript + `
    await new Promise(setImmediate);
    emit("task:subagent:lifecycle", { id: "r1", agent: "explorer", status: "started" });
    emit("subagent:async-started");
    process.stdin.resume();
  `], { env: { ...process.env, M_PI_LIVENESS_FD: "3" }, stdio: ["pipe", "ignore", "pipe", "pipe"] });
  const fd3 = child.stdio[3] as Duplex;
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  try {
    fd3.setEncoding("utf8");
    const outbound = await new Promise<unknown[]>((resolve, reject) => {
      const frames: unknown[] = [];
      let pending = "";
      const timer = setTimeout(() => reject(new Error(`等待 FD 3 探针超时：${stderr}`)), 3000);
      child.once("close", (code) => {
        clearTimeout(timer);
        reject(new Error(`helper 提前退出（${code}）：${stderr}`));
      });
      fd3.on("data", (chunk) => {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          const frame = JSON.parse(line);
          frames.push(frame);
          if (frame.status === "busy") fd3.write('{"version":1,"id":42}\n');
          if (frame.id === 42) {
            clearTimeout(timer);
            resolve(frames);
          }
        }
      });
    });
    const agents = [{ id: "r1", agent: "explorer" }];
    expect(outbound).toContainEqual({ version: 1, status: "busy", agents });
    expect(outbound.at(-1)).toEqual({ ...idleFrame, id: 42, agents });
  } finally {
    child.stdin.end();
    child.kill();
  }
});

test.each<Fd3>(["missing", "file", "pipe"])("假 pi 的 FD 3 为 %s 时仍响应 RPC，只在有效通道上发保活帧", (fd3) => {
  const result = runPi([fakePi], fd3, JSON.stringify(getState) + "\n");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  expect(JSON.parse(result.stdout)).toMatchObject({ id: 1, type: "response", command: "get_state", success: true });
  if (fd3 === "pipe") expect(JSON.parse(result.output[3])).toEqual(idleFrame);
});
