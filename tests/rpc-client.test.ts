import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { once } from "node:events";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { classifyRpcLine, RpcClient, type PiLine } from "../src/server/rpc/client.js";
import { createJsonlDecoder, encodeJsonl } from "../src/server/rpc/jsonl.js";

const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));

async function runFakePi(
  args: string[],
  commands: Record<string, unknown>[],
  expectedCode = 0,
): Promise<unknown[]> {
  const child = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.resume();
  const lines: unknown[] = [];
  const decode = createJsonlDecoder((line) => lines.push(JSON.parse(line)));
  child.stdout.on("data", decode);
  for (const command of commands) child.stdin.write(`${JSON.stringify(command)}\n`);
  child.stdin.end();
  const [code] = await once(child, "close");
  expect(code).toBe(expectedCode);
  return lines;
}

it("onRequest 在发送时回调命令类型与请求 id", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const seen: Array<{ id: number; type: string }> = [];
  const client = new RpcClient(
    { stdin, stdout },
    { onRequest: (id, type) => { seen.push({ id, type }); } },
  );
  const pending = client.send("prompt", { message: "hi" });
  expect(seen).toEqual([{ id: 1, type: "prompt" }]);
  stdout.write(encodeJsonl({ id: 1, type: "response", command: "prompt", success: true, data: {} }));
  await pending;
});

it("响应按 id 关联，不按到达顺序", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sent: string[] = [];
  stdin.on("data", (chunk) => sent.push(String(chunk)));
  const client = new RpcClient({ stdin, stdout });
  const first = client.send("get_state");
  const second = client.send("get_commands");
  const state = JSON.parse(sent[0]!);
  const commands = JSON.parse(sent[1]!);
  expect(state).toMatchObject({ type: "get_state" });
  expect(commands).toMatchObject({ type: "get_commands" });
  stdout.write(encodeJsonl({
    id: state.id, type: "response", command: "get_state", success: true, data: { sessionFile: "/x.jsonl" },
  }));
  stdout.write(encodeJsonl({
    id: commands.id, type: "response", command: "get_commands", success: true, data: { commands: [] },
  }));
  expect(await first).toMatchObject({ sessionFile: "/x.jsonl" });
  expect(await second).toMatchObject({ commands: [] });
});

it("命令按 { id, type, ...params } 发送", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sent: string[] = [];
  stdin.on("data", (chunk) => sent.push(String(chunk)));
  const client = new RpcClient({ stdin, stdout });
  const pending = client.send("set_model", { provider: "openai", modelId: "gpt-5" });
  const command = JSON.parse(sent[0]!);
  expect(command).toMatchObject({ type: "set_model", provider: "openai", modelId: "gpt-5" });
  expect(command.params).toBeUndefined();
  expect(command.method).toBeUndefined();
  stdout.write(encodeJsonl({
    id: command.id, type: "response", command: "set_model", success: true, data: { id: "gpt-5", provider: "openai" },
  }));
  await pending;
});

it("事件和 extension 请求不占用响应 id", () => {
  expect(classifyRpcLine({ type: "agent_start" })).toMatchObject({ kind: "event", name: "agent_start" });
  expect(classifyRpcLine({ type: "extension_ui_request", id: "r1" })).toMatchObject({ kind: "extension" });
  expect(classifyRpcLine({
    type: "response", id: 7, command: "get_state", success: true, data: {},
  })).toMatchObject({ kind: "response", id: 7, command: "get_state", success: true, data: {} });
});

it("命令超时后 reject 且不自动重发", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sent: string[] = [];
  stdin.on("data", (chunk) => sent.push(String(chunk)));
  const client = new RpcClient({ stdin, stdout }, { commandTimeoutMs: 20 });
  await expect(client.send("get_state")).rejects.toThrow(/超时/);
  expect(sent).toHaveLength(1);
});

it("错误响应按 id reject，其他仍在等待的命令不受影响", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sent: string[] = [];
  stdin.on("data", (chunk) => sent.push(String(chunk)));
  const client = new RpcClient({ stdin, stdout });
  const failed = client.send("get_state");
  const failedAssertion = expect(failed).rejects.toThrow("boom");
  const ok = client.send("get_entries");
  const [first, second] = sent.map((line) => JSON.parse(line));
  stdout.write(encodeJsonl({
    id: first!.id, type: "response", command: "get_state", success: false, error: "boom",
  }));
  stdout.write(encodeJsonl({
    id: second!.id, type: "response", command: "get_entries", success: true, data: { entries: [] },
  }));
  await failedAssertion;
  expect(await ok).toMatchObject({ entries: [] });
});

it("事件与非法行交给 onEvent，响应不重复上报", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sent: string[] = [];
  stdin.on("data", (chunk) => sent.push(String(chunk)));
  const seen: PiLine[] = [];
  const client = new RpcClient({ stdin, stdout }, { onEvent: (line) => seen.push(line) });
  const pending = client.send("get_state");
  const { id } = JSON.parse(sent[0]!);
  stdout.write("not json\n");
  stdout.write(encodeJsonl({ type: "agent_start", agent: "a" }));
  stdout.write(encodeJsonl({ type: "response", command: "parse", success: false, error: "bad" }));
  stdout.write(encodeJsonl({
    id, type: "response", command: "get_state", success: true, data: { ok: true },
  }));
  expect(await pending).toMatchObject({ ok: true });
  expect(seen).toMatchObject([
    { kind: "parse-error", raw: "not json" },
    { kind: "event", name: "agent_start", data: { agent: "a" } },
    { kind: "response", command: "parse", success: false, error: "bad" },
  ]);
});

it("close 拒绝所有未完成的命令", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const client = new RpcClient({ stdin, stdout });
  const pending = client.send("get_state");
  const assertion = expect(pending).rejects.toThrow(/关闭/);
  await client.close();
  await assertion;
});

it("prompt 不设命令超时", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sent: string[] = [];
  stdin.on("data", (chunk) => sent.push(String(chunk)));
  const client = new RpcClient({ stdin, stdout }, { commandTimeoutMs: 20 });
  const pending = client.send("prompt", { message: "hi" });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const { id, type, message } = JSON.parse(sent[0]!);
  expect(type).toBe("prompt");
  expect(message).toBe("hi");
  stdout.write(encodeJsonl({
    id, type: "response", command: "prompt", success: true, data: { disposition: "handled" },
  }));
  expect(await pending).toMatchObject({ disposition: "handled" });
});

it("分类规则保留 extension 字段与非法行的原文", () => {
  expect(classifyRpcLine({ type: "extension_ui_request", id: "r1", method: "confirm" })).toEqual({
    kind: "extension",
    request: { id: "r1", method: "confirm" },
  });
  expect(classifyRpcLine("坏行")).toEqual({ kind: "parse-error", raw: "坏行" });
  expect(classifyRpcLine({
    type: "response", id: 7, command: "get_state", success: false, error: "bad",
  })).toEqual({ kind: "response", id: 7, command: "get_state", success: false, error: "bad" });
  expect(classifyRpcLine({ type: "response", id: 7, command: "get_state" }))
    .toMatchObject({ kind: "parse-error" });
});

it("假 pi 的 --version 输出场景版本", async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [fakePi, "--version"]);
  expect(stdout.trim()).toBe("1.6.0");
});

it("假 pi 先输出步骤事件再输出响应，且步骤只消费一次", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-fake-"));
  try {
    const scenarioPath = join(dir, "scenario.json");
    const state = { sessionFile: "/tmp/fake.jsonl", leafId: "e3" };
    const entries = [{ id: "e3", parentId: null, type: "user" }];
    writeFileSync(scenarioPath, JSON.stringify({
      version: "1.6.0",
      state,
      entries,
      steps: [{
        match: "prompt",
        response: { disposition: "handled" },
        events: [
          { type: "agent_start" },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hi" } },
        ],
      }],
      exitAfterEvents: false,
    }));
    const lines = await runFakePi([fakePi, scenarioPath, "--mode", "rpc"], [
      { id: 1, type: "get_state" },
      { id: 2, type: "prompt", message: "hi" },
      { id: 3, type: "get_entries" },
      { id: 4, type: "get_commands" },
      { id: 5, type: "get_state" },
      { id: 6, type: "prompt", message: "again" },
    ]);
    expect(lines).toEqual([
      { id: 1, type: "response", command: "get_state", success: true, data: state },
      { type: "agent_start" },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hi" } },
      { id: 2, type: "response", command: "prompt", success: true, data: { disposition: "handled" } },
      { id: 3, type: "response", command: "get_entries", success: true, data: { entries, leafId: "e3" } },
      { id: 4, type: "response", command: "get_commands", success: true, data: { commands: [] } },
      { id: 5, type: "response", command: "get_state", success: true, data: state },
      { id: 6, type: "response", command: "prompt", success: true, data: { disposition: "handled" } },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("假 pi 遇到不存在的场景文件按空场景处理", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-fake-"));
  try {
    const lines = await runFakePi([fakePi, join(dir, "missing.json")], [
      { id: 1, type: "get_state" },
      { id: 2, type: "unknown_method" },
    ]);
    expect(lines).toEqual([
      {
        id: 1, type: "response", command: "get_state", success: true,
        data: { sessionFile: "/tmp/fake.jsonl", leafId: null },
      },
      { id: 2, type: "response", command: "unknown_method", success: true, data: {} },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("假 pi 在 exitAfterEvents 时写完响应后以退出码 1 结束", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-fake-"));
  try {
    const scenarioPath = join(dir, "scenario.json");
    writeFileSync(scenarioPath, JSON.stringify({
      version: "1.6.0",
      steps: [{ match: "get_state", events: [{ type: "crash_soon" }] }],
      exitAfterEvents: true,
    }));
    const lines = await runFakePi([fakePi, scenarioPath], [
      { id: 1, type: "get_state" },
    ], 1);
    expect(lines).toEqual([
      { type: "crash_soon" },
      {
        id: 1, type: "response", command: "get_state", success: true,
        data: { sessionFile: "/tmp/fake.jsonl", leafId: null },
      },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
