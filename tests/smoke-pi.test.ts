import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { closePi, spawnPi } from "../src/server/rpc/process.js";
import { parseSmokeArgs, shouldRun } from "../scripts/smoke-pi.js";

it("版本低于 1.6 时跳过", () => {
  expect(shouldRun("1.4.0")).toBe(false);
  expect(shouldRun("1.6.0")).toBe(true);
});

it("--model 开启模型冒烟", () => {
  expect(parseSmokeArgs(["--model"])).toEqual({ model: true });
  expect(parseSmokeArgs([])).toEqual({ model: false });
});

it("spawnPi 把 env 传给子进程", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-env-"));
  const script = join(dir, "env.mjs");
  writeFileSync(script, "console.log(process.env.M_PI_SMOKE_HOME);\n");
  const lines: string[] = [];
  const proc = spawnPi({
    launcher: { path: process.execPath, args: [script] }, cwd: dir, sessionArgs: [],
    logPath: join(dir, "log"), env: { ...process.env, M_PI_SMOKE_HOME: "/tmp/isolated" },
    onLine: (line) => lines.push(line), onExit: () => {},
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await closePi(proc);
  expect(lines.join("\n")).toContain("/tmp/isolated");
});
