import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import {
  assertPiVersion,
  closePi,
  helperExtensionPath,
  piEnv,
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
    const grandchild = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    appendFileSync(${JSON.stringify(join(dir, "grandchild.pid"))}, String(grandchild.pid));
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
  const grandchildPid = Number(readFileSync(join(dir, "grandchild.pid"), "utf8"));
  await closePi(proc);
  expect(exit).not.toBeNull();
  expect(exit?.[1]).toBe("SIGTERM"); // stdin 已关闭但子进程仍在，走 SIGTERM 分支
  expect(proc.exited).toBe(true);
  for (const pid of [childPid, grandchildPid]) {
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    expect(alive).toBe(false);
  }
}, 15_000);

it("关闭等到最终时限仍未观察到退出时报告超时", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proc-"));
  const proc = spawnPi({
    launcher: { path: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] },
    cwd: dir, sessionArgs: [], logPath: join(dir, "session.log"),
    onLine: () => {}, onExit: () => {},
  });
  const exited = new Promise<void>((resolve) => proc.child.once("exit", () => resolve()));
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  vi.useFakeTimers();
  try {
    const result = closePi(proc).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(await result).toMatchObject({ name: "PiExitTimeoutError" });
    expect(proc.exited).toBe(false);
  } finally {
    vi.useRealTimers();
    kill.mockRestore();
    proc.child.kill("SIGKILL");
    await exited;
  }
});

it("agentDir 注入 PI_CODING_AGENT_DIR，且不覆盖显式 env", () => {
  expect(piEnv({ FOO: "1" } as NodeJS.ProcessEnv, "/tmp/agent"))
    .toEqual({ FOO: "1", PI_CODING_AGENT_DIR: "/tmp/agent" });
  expect(piEnv({ PI_CODING_AGENT_DIR: "/old" } as NodeJS.ProcessEnv, "/new"))
    .toEqual({ PI_CODING_AGENT_DIR: "/new" });
  expect(piEnv({ FOO: "1" } as NodeJS.ProcessEnv, undefined)).toEqual({ FOO: "1" });
});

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

it("版本检查在探测进程卡住且忽略 SIGTERM 时有界返回", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-ver-"));
  const script = join(dir, "stalled.mjs");
  writeFileSync(script, `process.on("SIGTERM", () => {}); setTimeout(() => process.exit(0), 6000);`);
  await expect(assertPiVersion({ path: process.execPath, args: [script] })).rejects.toThrow("pi 版本检查超时");
}, 8000);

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
    {
      id: 1, type: "response", command: "get_state", success: true,
      data: { sessionFile: "/tmp/fake.jsonl", leafId: null },
    },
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

it("pi 启动失败时记录错误、通知 onExit 并关闭 RPC 客户端", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proc-"));
  let exit: [number | null, NodeJS.Signals | null] | null = null;
  const proc = spawnPi({
    launcher: { path: join(dir, "missing-pi"), args: [] },
    cwd: dir, sessionArgs: [], logPath: join(dir, "session.log"),
    onLine: () => {},
    onExit: (code, signal) => { exit = [code, signal]; },
  });
  proc.child.on("error", () => {}); // RED 阶段避免未捕获 error 击穿 worker
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(proc.error).toBeInstanceOf(Error);
  expect(proc.exited).toBe(true);
  expect(exit).toEqual([null, null]);
  await expect(proc.client.send("get_state")).rejects.toThrow(/已关闭/);
  await closePi(proc);
}, 15_000);

it("stdin 写入失败时记录错误并拒绝待处理命令", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proc-"));
  const script = join(dir, "close-stdin.mjs");
  writeFileSync(script, `
    import { closeSync } from "node:fs";
    closeSync(0);
    setInterval(() => {}, 1000);
  `);
  const proc = spawnPi({
    launcher: { path: process.execPath, args: [script] },
    cwd: dir, sessionArgs: [], logPath: join(dir, "session.log"),
    onLine: () => {}, onExit: () => {},
  });
  proc.child.stdin.on("error", () => {}); // RED 阶段避免未捕获 error 击穿 worker
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    proc.child.stdin.write(`${JSON.stringify({ id: 1, type: "get_state" })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(proc.error).toBeInstanceOf(Error);
    await expect(proc.client.send("get_state")).rejects.toThrow(/已关闭/);
    await closePi(proc);
  } finally {
    if (!proc.exited) proc.child.kill("SIGKILL");
  }
}, 15_000);

it("abort 抛错时仍完成关闭并重新抛出错误", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proc-"));
  const script = join(dir, "ignores-stdin.mjs");
  writeFileSync(script, `
    import { appendFileSync } from "node:fs";
    appendFileSync(${JSON.stringify(join(dir, "child.pid"))}, String(process.pid));
    process.stderr.write("boot stderr\\n");
    setInterval(() => {}, 1000);
    process.stdin.on("end", () => {});
  `);
  const logPath = join(dir, "session.log");
  let exit: [number | null, NodeJS.Signals | null] | null = null;
  const proc = spawnPi({
    launcher: { path: process.execPath, args: [script] },
    cwd: dir, sessionArgs: [], logPath,
    onLine: () => {},
    onExit: (code, signal) => { exit = [code, signal]; },
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const childPid = Number(readFileSync(join(dir, "child.pid"), "utf8"));
  try {
    const result = await closePi(proc, async () => { throw new Error("abort failed"); })
      .then(() => null, (error: unknown) => error);
    expect(result).toMatchObject({ message: "abort failed" });
    expect(proc.exited).toBe(true);
    expect(exit).not.toBeNull();
    expect(readFileSync(logPath, "utf8")).toContain("boot stderr");
  } finally {
    if (!proc.exited) {
      try { process.kill(-childPid, "SIGKILL"); } catch { /* RED 清理 */ }
    }
  }
}, 15_000);

it("日志写入失败时 closePi 仍正常结束", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proc-"));
  const script = join(dir, "quick-exit.mjs");
  writeFileSync(script, `process.stdin.on("end", () => process.exit(0));\n`);
  const proc = spawnPi({
    launcher: { path: process.execPath, args: [script] },
    cwd: dir, sessionArgs: [], logPath: join(dir, "missing", "session.log"),
    onLine: () => {}, onExit: () => {},
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await expect(closePi(proc)).resolves.toBeUndefined();
  expect(proc.exited).toBe(true);
}, 15_000);

it("日志流被独立进程组的后代持有时 closePi 有界等待", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proc-"));
  const script = join(dir, "holds-fd.mjs");
  writeFileSync(script, `
    import { spawn } from "node:child_process";
    import { appendFileSync } from "node:fs";
    const holder = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      stdio: ["ignore", "ignore", "inherit"], detached: true,
    });
    holder.unref();
    appendFileSync(${JSON.stringify(join(dir, "holder.pid"))}, String(holder.pid));
    process.stdin.on("end", () => setInterval(() => {}, 1000));
  `);
  const proc = spawnPi({
    launcher: { path: process.execPath, args: [script] },
    cwd: dir, sessionArgs: [], logPath: join(dir, "session.log"),
    onLine: () => {}, onExit: () => {},
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const holderPid = Number(readFileSync(join(dir, "holder.pid"), "utf8"));
  const started = Date.now();
  const closed = await Promise.race([
    closePi(proc).then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 9000)),
  ]);
  try { process.kill(holderPid, "SIGKILL"); } catch { /* 清理独立的后代进程 */ }
  expect(closed).toBe(true);
  expect(Date.now() - started).toBeLessThan(9000);
}, 20_000);
