import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// 服务端测试跑在 node 环境，没有 DOM；仅在浏览器环境注册清理钩子。
afterEach(() => {
  if (typeof document !== "undefined") cleanup();
});
