import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { buildApp } from "../src/server/app.js";
import { createSessionToken, SESSION_COOKIE } from "../src/server/auth.js";
import { defaultConfig, type Config } from "../src/server/config.js";
import { openDatabase } from "../src/server/db.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { createSessionManager } from "../src/server/sessions/manager.js";
import { PROTOCOL_VERSION } from "../src/shared/ws.js";
import { openWs } from "../tests/helpers/ws.js";

type Scenario = "automatic" | "redispatch" | "protected" | "child-timeout" | "workflow-timeout";
const handoffMarker = "isolated-handoff-route-blue";
const secondResult = "isolated-handoff-verified";
const childMarker = "isolated-smoke-child";
const deliveryMarker = "isolated-smoke-delivery";
const workflow = `const first = await runs.run('first', { agent:'mpi-probe', task:'${childMarker} 1' });
const second = await runs.run('second', { agent:'mpi-probe', task:'${childMarker} 2' });
return { first:first.ok, second:second.ok };`;
const timeoutWorkflow = `const [result] = await runs.all([{ key:'first', agent:'mpi-probe', task:'${childMarker} 1', timeoutMs:3000 }]);
const status = await runs.status(result.runId);
emit(JSON.stringify({ runId:result.runId, terminalOutcome:result.terminalOutcome, proof:status.processTerminal ?? status.lifecycleStatus ?? null }));`;

async function waitFor<T>(label: string, probe: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== undefined) return value;
    await sleep(30);
  }
  throw new Error(`等待超时：${label}`);
}

function readJson(path: string): any {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8"));
}

async function runScenario(pi: string, bundle: string, scenario: Scenario): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "mpi-bg-smoke-"));
  const agentDir = join(dir, "agent"), project = join(dir, "project"), runDir = join(dir, "runs");
  const helper = join(dir, "probe.mjs"), launchFile = join(dir, "launch.json"), proofFile = join(dir, "proof.json");
  const calls: number[] = [];
  const redispatch = scenario === "redispatch";
  const automatic = scenario === "automatic" || redispatch;
  const dispatches: number[] = [];
  let releasedThroughStep = 0;
  let releaseDelivery = false;
  let deliveryStarted = false;
  let workflowRunId: string | undefined;
  const upstream = createServer(async (request, reply) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const input = JSON.parse(body) as { model: string; messages: { role: string; content: unknown }[] };
    const taskMatch = (!redispatch || input.model === "child") && body.match(new RegExp(`${childMarker} ([12])`));
    const step = taskMatch ? Number(taskMatch[1]) : 0;
    if (step) {
      calls.push(step);
      while (releasedThroughStep < step && !reply.destroyed) await sleep(30);
    }
    // 只从本轮最后一条通知判断交接，旧通知还会留在模型上下文中。
    const lastContent = JSON.stringify(input.messages.at(-1)?.content ?? "");
    const completionNotice = lastContent.includes("Background task completed");
    const childResult = redispatch && step ? (step === 1 ? handoffMarker : secondResult) : undefined;
    const nextStep = redispatch && input.model === "fake"
      ? (completionNotice && lastContent.includes(handoffMarker) ? 2
        : lastContent.includes("Start smoke workflow") && dispatches.length === 0 ? 1 : undefined)
      : undefined;
    const delivered = redispatch ? completionNotice && lastContent.includes(secondResult)
      : workflowRunId !== undefined && body.includes("Background task completed") && body.includes(`Workflow run: ${workflowRunId}`);
    if (delivered) {
      deliveryStarted = true;
      while (!releaseDelivery && !reply.destroyed) await sleep(30);
    }
    if (reply.destroyed) return;
    const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({
      id: "smoke", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
    reply.writeHead(200, { "Content-Type": "text/event-stream" });
    reply.write(chunk({ role: "assistant" }, null));
    if (nextStep !== undefined) {
      dispatches.push(nextStep);
      const task = `${childMarker} ${nextStep}${nextStep === 2 ? ` verify result ${handoffMarker}` : ""}`;
      reply.write(chunk({ tool_calls: [{ index: 0, id: `call_smoke_${nextStep}`, type: "function",
        function: { name: "subagent", arguments: JSON.stringify({ agent: "mpi-probe", task, async: true }) },
      }] }, null));
      reply.end(chunk({}, "tool_calls") + "data: [DONE]\n\n");
    } else {
      reply.write(chunk({ content: childResult ?? (delivered ? deliveryMarker : "smoke-ok") }, null));
      reply.end(chunk({}, "stop") + "data: [DONE]\n\n");
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  assert(address && typeof address !== "string");
  mkdirSync(join(agentDir, "agents"), { recursive: true });
  mkdirSync(project);
  writeFileSync(join(agentDir, "agents", "mpi-probe.md"), `---\nname: mpi-probe\ndescription: Smoke fixture\nmodel: smoke/${redispatch ? "child" : "fake"}\n---\nReturn plain text.\n`);
  if (redispatch) {
    const extensionConfig = join(agentDir, "extensions", "subagent");
    mkdirSync(extensionConfig, { recursive: true });
    writeFileSync(join(extensionConfig, "config.json"), JSON.stringify({ toolActivation: "eager" }));
  }
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { smoke: {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", apiKey: "local-only",
    models: [{ id: "fake", name: "Smoke" }, { id: "child", name: "Smoke child" }],
  } } }));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "smoke", defaultModel: "fake" }));
  const request = { version: 1, requestId: "smoke-launch", method: "spawn", params: {
    script: scenario === "child-timeout" ? timeoutWorkflow : workflow,
    ...(scenario === "workflow-timeout" ? { timeoutMs: 3000 } : {}),
  } };
  writeFileSync(helper, `import { appendFileSync, writeFileSync } from 'node:fs';
export default function(pi) {
  if (${redispatch}) {
    pi.events.on('subagent:async-started', (event) => {
      appendFileSync(${JSON.stringify(launchFile)}, JSON.stringify({ pid: process.pid, runId: event.id }) + '\\n');
    });
    return;
  }
  let started = false;
  pi.on('agent_end', () => {
    if (started) return;
    started = true;
    pi.events.on('subagents:rpc:v1:reply:smoke-launch', reply => {
      writeFileSync(${JSON.stringify(launchFile)}, JSON.stringify({ pid:process.pid, reply }));
    });
    pi.events.emit('subagents:rpc:v1:request', ${JSON.stringify(request)});
  });
  pi.events.on('subagent:process-terminal', terminal => {
    if (${JSON.stringify(scenario)} !== 'child-timeout') return;
    const id = 'smoke-proof';
    const off = pi.events.on('subagents:rpc:v1:reply:' + id, reply => {
      off(); writeFileSync(${JSON.stringify(proofFile)}, JSON.stringify({terminal, reply}));
    });
    pi.events.emit('subagents:rpc:v1:request', {version:1,requestId:id,method:'status',params:{id:terminal.runId}});
  });
}
`);
  const db = openDatabase(join(dir, "meta.db"));
  let now = Date.now();
  const config: Config = { ...defaultConfig({ HOME: dir }), dbPath: join(dir, "meta.db"), logDir: join(dir, "logs"),
    piAgentDir: agentDir, protectBackgroundWork: !automatic, password: { algo: "scrypt", salt: "probe", hash: "probe" } };
  insertProject(db, { path: project, name: "smoke", trustProject: false, addedAt: new Date(now).toISOString() });
  const manager = createSessionManager({ config, db, now: () => now, idleCloseMs: 100, maxOpenProcesses: 1, sweepIntervalMs: 0,
    launcher: { path: "/usr/bin/env", args: ["-i", `PATH=${process.env.PATH}`, `HOME=${dir}`, `PI_CODING_AGENT_DIR=${agentDir}`,
      `PI_SUBAGENTS_TEMP_ROOT=${runDir}`, "PI_OFFLINE=1", "M_PI_LIVENESS_FD=3",
      pi, "--offline", "--no-extensions", "--no-mcp", "--no-context-files",
      "--no-skills", "-e", helper, "-e", bundle] } });
  const app = buildApp({ config, db, manager, now: () => now, staticRoot: project });
  const sockets: ReturnType<typeof openWs>[] = [];
  const closed: string[] = [];
  manager.subscribe((event) => { if (event.type === "process-closed") closed.push(event.sessionId); });
  try {
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const id = (await manager.create({ projectPath: project })).id;
    const connect = async () => {
      const token = createSessionToken(config.cookieSecret, now);
      const socket = openWs(`${url.replace(/^http/, "ws")}/ws`, `${SESSION_COOKIE}=${token}`, url);
      sockets.push(socket);
      const frames: any[] = [];
      socket.on("message", (data) => frames.push(JSON.parse(data.toString())));
      await waitFor("WebSocket open", () => socket.readyState === socket.OPEN ? true : undefined);
      socket.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION }));
      socket.send(JSON.stringify({ type: "subscribe", sessionId: id }));
      const snapshot = await waitFor("V2 snapshot", () => frames.find((message) => message.type === "snapshot"));
      return { socket, snapshot };
    };
    const { socket } = await connect();
    if (automatic) await manager.reload(id);
    socket.send(JSON.stringify({ type: "prompt", sessionId: id, text: "Start smoke workflow" }));
    if (redispatch) {
      const launches = (): { pid: number; runId: string }[] => existsSync(launchFile)
        ? readFileSync(launchFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
      const persisted = await waitFor("第一轮结束且第一位子 agent 在运行", () => {
        const row = manager.listSummaries().find((item) => item.id === id);
        if (row?.sessionFile && !row.running && row.lastCompletedAt && calls.includes(1)) return row;
      });
      const [first] = launches();
      assert(first);
      const disconnected = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      socket.close();
      await disconnected;
      now += 101;
      const idle = await manager.create({ projectPath: project });
      await manager.sweepIdleSessions();
      assert.deepEqual(closed, [idle.id]);
      assert.deepEqual(dispatches, [1]);
      assert.deepEqual(calls, [1]);
      releasedThroughStep = 1;
      const second = await waitFor("父 agent 根据交接结果派发第二位子 agent 并结束该轮", () => {
        const row = manager.listSummaries().find((item) => item.id === id);
        if (row && !row.running && row.lastCompletedAt !== persisted.lastCompletedAt && calls.includes(2)) {
          return launches()[1];
        }
      });
      assert.equal(second.pid, first.pid);
      assert.notEqual(second.runId, first.runId);
      assert.deepEqual(dispatches, [1, 2]);
      now += 101;
      await manager.sweepIdleSessions();
      assert.deepEqual(closed, [idle.id]);
      releasedThroughStep = 2;
      await waitFor("父 agent 处理第二个结果", () => deliveryStarted ? true : undefined);
      now += 101;
      await manager.sweepIdleSessions();
      assert.deepEqual(closed, [idle.id]);
      releaseDelivery = true;
      await waitFor("第二个结果写回原会话", () => readFileSync(persisted.sessionFile!, "utf8").includes(deliveryMarker) ? true : undefined);
      assert.deepEqual(calls, [1, 2]);
      await sleep(1100);
      now += 101;
      await manager.sweepIdleSessions();
      assert.deepEqual(closed, [idle.id, id]);
      assert.throws(() => process.kill(first.pid, 0), { code: "ESRCH" });
      console.log("PASS redispatch");
      return;
    }
    const launch = await waitFor("workflow launch", () => readJson(launchFile));
    assert.equal(launch.reply.success, true);
    const runId: string = launch.reply.data.details.runId;
    workflowRunId = runId;
    const runs = join(runDir, "async-subagent-runs");
    const statusPath = join(runs, runId, "status.json");
    const persisted = await waitFor("主轮次结束且第一步在假模型等待", () => {
      const row = manager.listSummaries().find((item) => item.id === id);
      if (row?.sessionFile && !row.running && row.lastCompletedAt && calls.includes(1)) return row;
    });
    if (scenario === "automatic" || scenario === "protected") {
      await waitFor("主轮次结束后生产 helper 上报运行中的 mpi-probe", () => {
        const agents = manager.getSnapshot(id)?.state.subagents;
        return agents?.length === 1 && agents[0]?.agent === "mpi-probe" ? true : undefined;
      });
      console.log(`PASS ${scenario}: 主轮次结束后名单为 mpi-probe`);
    }
    const disconnect = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.close();
    await disconnect;
    if (scenario === "protected" || scenario === "automatic") {
      now += 101;
      const idle = await manager.create({ projectPath: project });
      await manager.sweepIdleSessions();
      assert.deepEqual(closed, scenario === "automatic" ? [idle.id] : []);
      assert(process.kill(launch.pid, 0));
      releasedThroughStep = 1;
      await waitFor("第二步开始", () => calls.includes(2) ? true : undefined);
      now += 101;
      await manager.sweepIdleSessions();
      assert(!closed.includes(id));
      releasedThroughStep = 2;
      await waitFor("父会话开始处理结果", () => deliveryStarted ? true : undefined);
      now += 101;
      await manager.sweepIdleSessions();
      assert(!closed.includes(id));
      releaseDelivery = true;
      const receipt = await waitFor("两步回执", () => readJson(join(runs, runId, "workflow-receipt.json")));
      assert.equal(receipt.workflowRunId, runId);
      assert.equal(receipt.state, "complete");
      await waitFor("工作流完成后生产 helper 清空名单", () =>
        manager.getSnapshot(id)?.state.subagents?.length === 0 ? true : undefined);
      console.log(`PASS ${scenario}: 工作流完成后名单为空`);
      assert.deepEqual(receipt.workflowChildren.children.map(({ childId, state }: { childId: string; state: string }) => ({ childId, state })), [
        { childId: "first", state: "completed" },
        { childId: "second", state: "completed" },
      ]);
      assert.deepEqual(calls, [1, 2]);
      await waitFor("父会话收到结果", () => readFileSync(persisted.sessionFile!, "utf8").includes(deliveryMarker) ? true : undefined);
      const { snapshot } = await connect();
      assert(JSON.stringify(snapshot.entries).includes(deliveryMarker));
      assert.equal(readJson(statusPath).pid, launch.pid);
      await manager.sweepIdleSessions();
      assert(process.kill(launch.pid, 0));
      if (scenario === "automatic") {
        // 等 helper 发布空闲状态，再从该时刻推进测试时钟。
        await sleep(1100);
        now += 101;
        await manager.sweepIdleSessions();
        assert.deepEqual(closed, [idle.id, id]);
      } else {
        await manager.closeSession(id);
      }
      assert.throws(() => process.kill(launch.pid, 0), { code: "ESRCH" });
    } else if (scenario === "child-timeout") {
      const receipt = await waitFor("超时子步骤回执", () => readJson(join(runs, runId, "workflow-receipt.json")));
      const outcome = { state: "partial", reason: "timeout" };
      assert.deepEqual(receipt.entries.first.terminalOutcome, outcome);
      const scriptResult = JSON.parse(readJson(statusPath).workflow.emits[0]);
      assert.deepEqual(scriptResult, { runId: receipt.entries.first.latestRunId, terminalOutcome: outcome, proof: null });
      const proof = await waitFor("进程退出证明", () => readJson(proofFile));
      const exact = proof.reply.data.details.lifecycleStatus.processTerminal;
      assert.equal(exact.runId, scriptResult.runId);
      assert.equal(exact.state, "observed");
      assert.deepEqual(exact, proof.terminal);
      assert.deepEqual(exact, readJson(join(runs, exact.runId, "process-terminal.json")));
      assert.equal(exact.runnerProcessInstanceId, exact.instances[0].processInstanceId);
    } else {
      await waitFor("整个工作流截止", () => readJson(statusPath)?.workflow?.failureKind === "timeout" ? true : undefined);
      assert.deepEqual(calls, [1]);
    }
    console.log(`PASS ${scenario}`);
  } finally {
    releasedThroughStep = 2;
    releaseDelivery = true;
    for (const socket of sockets) socket.terminate();
    try {
      await manager.shutdown();
    } finally {
      await app.close();
      upstream.closeAllConnections();
      upstream.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

const pi = process.env.M_PI_PI_PATH ?? join(homedir(), ".pi", "agent", "bin", "pi");
const bundle = process.env.M_PI_SUBAGENTS_BUNDLE;
assert(bundle && isAbsolute(bundle) && existsSync(bundle), "请将 M_PI_SUBAGENTS_BUNDLE 指向 pi-subagents 的 bundle/index.js 绝对路径");
console.log(`Pi ${execFileSync(pi, ["--version"], { encoding: "utf8" }).trim()}`);
for (const scenario of ["automatic", "redispatch", "protected", "child-timeout", "workflow-timeout"] as const) await runScenario(pi, bundle, scenario);
