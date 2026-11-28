import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const unit = readFileSync("deploy/m-pi.service", "utf8");

it("systemd 单元按普通用户运行并结束整个进程组", () => {
  expect(unit).toContain("User=<USER>");
  expect(unit).toContain("Environment=HOME=<HOME>");
  expect(unit).toContain("WorkingDirectory=/opt/m-pi");
  expect(unit).toContain("ExecStart=<NODE> dist/server/index.js");
  expect(unit).toContain("Environment=PATH=<NODE_BIN>:/usr/local/bin:/usr/bin:/bin");
  expect(unit).toContain("Restart=on-failure");
  expect(unit).toContain("KillMode=control-group");
  // pi 的关闭序列最长 5s + 5s + 5s，停止超时必须留足余量。
  expect(unit).toContain("TimeoutStopSec=20");
  expect(unit).toContain("After=network.target");
});

it("提供会话日志轮转样例", () => {
  const rotate = readFileSync("deploy/m-pi.logrotate", "utf8");
  expect(rotate).toContain("/home/<USER>/.local/state/m-pi/logs/*.log");
  expect(rotate).toContain("rotate 7");
});
