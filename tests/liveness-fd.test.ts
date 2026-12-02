import { spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const helper = new URL("../extensions/m-pi-helper.js", import.meta.url);
const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
const getState = { id: 1, type: "get_state" };
const helperScript = `
  import installHelper from ${JSON.stringify(helper.href)};
  const handlers = new Map();
  let reload;
  installHelper({
    on: (event, handler) => handlers.set(event, handler),
    registerCommand: (name, command) => { if (name === "m-pi:reload") reload = command.handler; },
    getAllTools: () => [],
    events: { on: () => () => {} },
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

function runPi(args: string[], fd3: Fd3, input = "") {
  const file = fd3 === "file" ? openSync(helper, "r") : undefined;
  try {
    return spawnSync(process.execPath, args, {
      // 回归用例只给子进程注入开关，覆盖 Vitest 的环境隔离。
      env: { ...process.env, M_PI_LIVENESS_FD: "3" },
      stdio: fd3 === "missing" ? "pipe" : ["pipe", "pipe", "pipe", file ?? "pipe"],
      input,
      encoding: "utf8",
      timeout: 3000,
    });
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

const idleFrame = { version: 1, status: "idle" };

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

test.each<Fd3>(["missing", "file", "pipe"])("假 pi 的 FD 3 为 %s 时仍响应 RPC，只在有效通道上发保活帧", (fd3) => {
  const result = runPi([fakePi], fd3, JSON.stringify(getState) + "\n");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  expect(JSON.parse(result.stdout)).toMatchObject({ id: 1, type: "response", command: "get_state", success: true });
  if (fd3 === "pipe") expect(JSON.parse(result.output[3])).toEqual({ version: 1, status: "idle", agents: [] });
});
