import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  assertPiVersion,
  closePi,
  helperExtensionPath,
  spawnPi,
  UnsupportedPiError,
} from "../src/server/rpc/process.js";

const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));

it("stderr 写入会话日志，进程组随 close 一起结束", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proc-"));
  const script = join(dir, "grandchild.mjs");
  writeFileSync(script, `
    import { spawn } from "node:child_process";
    import { appendFileSync } from "node:fs";
    spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    process.stderr.write("boot stderr\\n");
    appendFileSync(${JSON.stringify(join(dir, "child.pid"))}, String(process.pid));
    process.stdin.on("end", () => setInterval(() => {}, 1000));
  `);
  const logPath = join(dir, "session.log");
  let exit: [number | null, NodeJS.Signals | null] | null = null;
  const proc = spawnPi({
    launcher: { path: process.execPath, args: [script] },
    cwd: dir, sessionArgs: [], logPath,
    onLine: () => {},
    onExit: (code, signal) => { exit = [code, signal]; },
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(readFileSync(logPath, "utf8")).toContain("boot stderr");
  const childPid = Number(readFileSync(join(dir, "child.pid"), "utf8"));
  await closePi(proc);
  expect(exit).not.toBeNull();
  expect(proc.exited).toBe(true);
  let alive = true;
  try { process.kill(childPid, 0); } catch { alive = false; }
  expect(alive).toBe(false);
}, 15_000);

it("helper 路径指向安装目录内的固定文件", () => {
  expect(helperExtensionPath()).toMatch(/extensions\/m-pi-helper\.js$/);
});

it("版本检查接受 1.6.0，并解析版本号前缀", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-ver-"));
  const scenario = join(dir, "scenario.json");
  writeFileSync(scenario, JSON.stringify({ version: "1.6.0" }));
  expect(await assertPiVersion({ path: process.execPath, args: [fakePi, scenario] })).toBe("1.6.0");

  const prefixed = join(dir, "prefixed.mjs");
  writeFileSync(prefixed, `process.stdout.write("pi 1.7.2 (m-pi test)\\n");\n`);
  expect(await assertPiVersion({ path: process.execPath, args: [prefixed] })).toBe("1.7.2");
});

it("版本检查拒绝 1.4.0，并报告实际版本", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-ver-"));
  const scenario = join(dir, "scenario.json");
  writeFileSync(scenario, JSON.stringify({ version: "1.4.0" }));
  const result = await assertPiVersion({ path: process.execPath, args: [fakePi, scenario] })
    .catch((error: unknown) => error);
  expect(result).toBeInstanceOf(UnsupportedPiError);
  expect(result).toMatchObject({ found: "1.4.0" });
});

it("stdout 每行交给 onLine，RPC 响应仍按 id 关联", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proc-"));
  const scenario = join(dir, "scenario.json");
  writeFileSync(scenario, JSON.stringify({
    steps: [{ match: "get_state", events: [{ type: "test_event", value: 1 }] }],
  }));
  const lines: string[] = [];
  const proc = spawnPi({
    launcher: { path: process.execPath, args: [fakePi, scenario] },
    cwd: dir, sessionArgs: [], logPath: join(dir, "session.log"),
    onLine: (line) => lines.push(line),
    onExit: () => {},
  });
  expect(await proc.client.send("get_state")).toMatchObject({ sessionFile: "/tmp/fake.jsonl" });
  expect(lines.map((line) => JSON.parse(line))).toEqual([
    { type: "test_event", value: 1 },
    { id: 1, result: { sessionFile: "/tmp/fake.jsonl", leafId: null } },
  ]);
  await closePi(proc);
}, 15_000);

it("关闭前先执行 abort，有序退出时无需发送信号", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proc-"));
  const script = join(dir, "graceful.mjs");
  writeFileSync(script, `
    process.stdin.on("data", (chunk) => {
      if (String(chunk).includes("abort")) process.stderr.write("aborted\\n");
    });
    process.stdin.on("end", () => {
      process.stderr.write("stdin ended\\n");
      process.exit(0);
    });
  `);
  const logPath = join(dir, "session.log");
  const calls: string[] = [];
  const proc = spawnPi({
    launcher: { path: process.execPath, args: [script] },
    cwd: dir, sessionArgs: [], logPath,
    onLine: () => {},
    onExit: (code, signal) => { calls.push(`exit:${code}:${signal}`); },
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await closePi(proc, async () => {
    calls.push("abort");
    proc.child.stdin.write("abort\n");
  });
  expect(calls).toEqual(["abort", "exit:0:null"]);
  const log = readFileSync(logPath, "utf8");
  expect(log).toContain("aborted");
  expect(log).toContain("stdin ended");
  expect(proc.exited).toBe(true);
}, 15_000);
