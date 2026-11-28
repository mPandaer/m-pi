import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  // 共享一个固定项目目录与临时数据库，测试必须串行。
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: "http://127.0.0.1:4173",
    trace: "on-first-retry",
  },
  webServer: {
    command: "npm run e2e:server",
    port: 4173,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
