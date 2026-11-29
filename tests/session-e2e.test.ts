import { expect, it } from "vitest";
import { insertProject } from "../src/server/repositories/projects.js";
import { insertSession } from "../src/server/repositories/sessions.js";
import { TOOL_RESULT_FIXTURES, toolResultScenario } from "./fixtures/tool-results.js";
import { makeTestContext } from "./helpers/app.js";

const runningScenario = {
  version: "1.6.0", state: { sessionFile: "/tmp/e2e.jsonl", leafId: null }, entries: [],
  steps: [{
    match: "prompt", response: { disposition: "accepted" },
    events: [
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "running" } },
    ],
  }],
};

function seedProjects(ctx: ReturnType<typeof makeTestContext>): void {
  for (const path of ["/srv/a", "/srv/b"]) {
    insertProject(ctx.db, { path, name: path, trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  }
}

it("两个项目各两个会话可同时存在，切换不中断", async () => {
  const ctx = makeTestContext({ scenario: runningScenario });
  seedProjects(ctx);
  const ids: string[] = [];
  for (const path of ["/srv/a", "/srv/a", "/srv/b", "/srv/b"]) {
    const session = await ctx.manager.create({ projectPath: path });
    ids.push(session.id);
  }
  await Promise.all(ids.map((id) => ctx.manager.prompt(id, "任务")));

  const snapshots = ids.map((id) => ctx.manager.getSnapshot(id)!);
  expect(new Set(snapshots.map((s) => s.sessionId)).size).toBe(4);
  expect(snapshots.filter((s) => s.state.status === "running")).toHaveLength(4);
  expect(snapshots[0]!.entries.find((entry) => entry.type === "assistant")?.text).toBe("running");
  expect(snapshots[1]!.entries.find((entry) => entry.type === "assistant")?.text).toBe("running");
  await ctx.close();
});

it("浏览器断线不影响会话：重新 open 得到最新快照", async () => {
  const ctx = makeTestContext({ scenario: runningScenario });
  seedProjects(ctx);
  const session = await ctx.manager.create({ projectPath: "/srv/a" });
  await ctx.manager.prompt(session.id, "继续");
  const reopened = await ctx.manager.open(session.id);
  expect(reopened.entries.find((entry) => entry.type === "assistant")?.text).toBe("running");
  expect(reopened.state.status).toBe("running");
  await ctx.close();
});

it("进程崩溃后会话变为未读并记录错误，reopen 可恢复", async () => {
  const ctx = makeTestContext({
    scenario: {
      ...runningScenario,
      exitAfterEvents: true,
      steps: [{ match: "prompt", response: { disposition: "accepted" }, events: [{ type: "agent_start" }] }],
    },
  });
  seedProjects(ctx);
  const session = await ctx.manager.create({ projectPath: "/srv/a" });
  await ctx.manager.prompt(session.id, "会崩");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const snapshot = ctx.manager.getSnapshot(session.id)!;
  expect(snapshot.state.status).toBe("completed-unread");
  expect(snapshot.state.error).not.toBeNull();
  await expect(ctx.manager.open(session.id)).resolves.toMatchObject({ sessionId: session.id });
  await ctx.close();
});

it("agent_start 后进程以退出码 0 结束仍标记未读并记录错误", async () => {
  const ctx = makeTestContext({
    scenario: {
      ...runningScenario,
      exitAfterEvents: true,
      exitCodeAfterEvents: 0,
      steps: [{ match: "prompt", response: { disposition: "accepted" }, events: [{ type: "agent_start" }] }],
    },
  });
  seedProjects(ctx);
  const session = await ctx.manager.create({ projectPath: "/srv/a" });
  await ctx.manager.prompt(session.id, "提前结束");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const snapshot = ctx.manager.getSnapshot(session.id)!;
  expect(snapshot.state.status).toBe("completed-unread");
  expect(snapshot.state.error).not.toBeNull();
  await ctx.close();
});

it("agent_start 之前进程非正常退出也写入错误并标记未读", async () => {
  const ctx = makeTestContext({
    scenario: {
      version: "1.6.0", state: { sessionFile: "/tmp/e2e-exit.jsonl", leafId: null }, entries: [],
      exitAfterEvents: true,
      steps: [{ match: "get_commands", events: [{ type: "notify", message: "启动即退出" }] }],
    },
  });
  seedProjects(ctx);
  insertSession(ctx.db, {
    id: "exit-before-start", sessionFile: "/tmp/e2e-exit.jsonl", projectPath: "/srv/a",
    title: "t", createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z",
  });
  await ctx.manager.open("exit-before-start");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const snapshot = ctx.manager.getSnapshot("exit-before-start")!;
  expect(snapshot.state.error).toBe("pi 进程异常退出");
  expect(snapshot.state.status).toBe("completed-unread");
  await ctx.close();
});

it("fake pi 的 bash/write 规范字段原样进入快照", async () => {
  const ctx = makeTestContext({ scenario: toolResultScenario });
  insertProject(ctx.db, {
    path: "/srv/tools",
    name: "tools",
    trustProject: false,
    addedAt: "2026-01-01T00:00:00.000Z",
  });
  const session = await ctx.manager.create({ projectPath: "/srv/tools" });
  await ctx.manager.prompt(session.id, "跑测试并写文件");

  const deadline = Date.now() + 3000;
  let tools = ctx.manager.getSnapshot(session.id)?.entries.filter((entry) => entry.type === "tool") ?? [];
  while (tools.length < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    tools = ctx.manager.getSnapshot(session.id)?.entries.filter((entry) => entry.type === "tool") ?? [];
  }

  const bash = tools.find((entry) => entry.toolName === "bash");
  const write = tools.find((entry) => entry.toolName === "write");
  expect(bash?.details).toEqual(TOOL_RESULT_FIXTURES.bash);
  expect(write?.details).toEqual(TOOL_RESULT_FIXTURES.write);

  await ctx.close();
}, 10000);
