# M‑PI 后台活跃感知回收实施计划

**目标**　按方案 A 保护仍在运行或投递结果的会话。全部工作结束后重新累计空闲时长。

**实现**　Pi helper 通过专用 fd 3 上报状态并回答一次性复核。服务端按进程实例保存状态，空闲回收和容量回收共用检查。复核后仍存在 Pi 内部启动新工作的窗口。

- [x] 在 `tests/session-manager.test.ts` 覆盖后台活跃、空闲计时、容量回收、确认失败和并发用户请求。旧实现的六个新增用例均失败。
- [x] 在 `extensions/m-pi-helper.js` 使用 pi-subagents 已支持的活跃注册表。为服务端的 `src/server/rpc/liveness.ts`、`src/server/rpc/process.ts` 和 `src/server/sessions/manager.ts` 接入状态和复核。
- [x] 用 `scripts/smoke-pi-background.ts` 验证真实 Pi 在后台工作和结果送达期间保活，空闲后正常退出。
- [x] 同步设计和部署文档。全量 Vitest 通过 610 项，Playwright 通过 13 项，构建及两组真实 Pi 冒烟通过。
