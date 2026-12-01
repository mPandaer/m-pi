import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// 在 m-pi 拉起的 pi 会话里运行测试会继承保活开关，但不会继承对应的 FD。
// 需要保活的用例由 spawnPi 或测试子进程显式开启。
delete process.env.M_PI_LIVENESS_FD;

// 服务端测试跑在 node 环境，没有 DOM；仅在浏览器环境注册清理钩子。
afterEach(() => {
  if (typeof document !== "undefined") cleanup();
});
