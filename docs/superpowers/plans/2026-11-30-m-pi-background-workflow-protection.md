# M‑PI 后台工作流保活实施计划

> **For agentic workers:** REQUIRED SUB-SKILL `superpowers:subagent-driven-development` or `superpowers:executing-plans`. Use the checkboxes to track implementation and verification.

**目标**　在当前 Pi 版本上，允许配置实例保留可能承载后台工作流的 Pi 进程。确认一个 Pi 进程已退出后，其会话才可交给下一个进程。

**架构**　M‑PI 的会话管理器集中管理 Pi 进程所有权。使用后台扩展的实例可启用保护配置，暂停空闲超时和进程数上限触发的回收。完整的自动回收依赖 Pi 提供有条件关闭入口。工作流自动重试依赖 pi-subagents 向脚本提供结构化退出证明和可核验的工作区交接能力。这两项能力各自通过验收后再接入。

**技术栈**　Node、TypeScript、Pi RPC JSONL、SQLite、Vitest、Playwright。

**依据**　[设计](../specs/2026-11-30-m-pi-background-workflow-recovery-design.md) · [真实 Pi 实测](../../real-pi-contract.md#后台工作流保活与退出证明2026-11-30)

## 约束

- 在 `fix/pi-lifecycle-logging` 上按任务执行红、绿、提交。沿用现有日志、SQLite 元数据、V2 Snapshot + Patch 和 Pi 会话 JSONL。
- 同一个会话文件任何时刻最多只有一个 Pi 写入者。独立的 Pi 退出观察常驻到退出，调用方等待时间保持有界。
- 当前版本的保护采用实例级开关，覆盖空闲超时和进程压力。只在配置中明确启用后生效，便于按当前部署是否使用后台扩展选择。使用 pi-subagents 的实例应启用。保留的进程计入总数，并继续支持显式关闭。
- 已验证的 Pi `1.7.0` 与 pi-subagents `0.90.0` 缺少安全启用完整自动回收和自动重试所需的接口。任务 1–3 交付当前版本可用的保活与手动接续，后续能力按各自验收条件纳入新的计划。

## 审查重点

- 关闭等待超时后，重开是否仍被同一进程所有权挡住（任务 1）。
- 已等待关闭的重开是否会写到被移除的会话对象（任务 1）。
- 恢复启动、改名、显式删除和服务退出是否遵守相同的所有权约束（任务 1）。
- 显式保护是否同时挡住两种回收入口并保留人工关停（任务 2）。
- 正常交付结果与超时后手动接续是否能取得区分运行实例的证据（任务 3）。

### Task 1: 真正退出前保留会话进程所有权

**文件**　`src/server/rpc/process.ts`、`src/server/sessions/manager.ts`、`src/server/routes/{sessions,projects}.ts`、`tests/rpc-process.test.ts`、`tests/session-manager.test.ts`、删除路由测试、`tests/fixtures/fake-pi.mjs`。

**接口**　沿用 `closePi(proc, abortCommand?)` 和 `PiProcess.exited`。关闭等待耗尽且未退出时 `closePi()` reject 专用 `PiExitTimeoutError`。管理器以当前 `PiProcess` 身份与 `exit` 事件为所有权依据。继续用 `closeProcess(session, request)` 作为关闭入口。

- [ ] 先加测试。关闭等待耗尽时 `await expect(closePi(proc)).rejects.toBeInstanceOf(PiExitTimeoutError)` 且 `proc.exited === false`。管理器测试分别在 `exit` 之前、之后调用 `open()`，前者返回关闭未完成且启动计数不变，后者使用一个新进程。用可控退出栅栏覆盖 `sweepIdleSessions()` 与两次 `open()`、临时改名与 `open()`、默认模型失败后启动回退、删除会话或项目与重开。检查没有提前 `process-closed`，已经关闭的旧实例的迟到回调不能移除替代进程。用进程测试替身模拟信号未退出，用 Node 假 Pi 测真实延迟退出。
- [ ] 运行 `NODE_ENV=test npm test -- --maxWorkers=2 tests/rpc-process.test.ts tests/session-manager.test.ts tests/sessions-routes.test.ts tests/projects-routes.test.ts`，确认新断言在现有实现上失败。
- [ ] 在进程层区分已退出与等待超时，保持 EOF/信号升级行为和有界日志收尾。管理器在 `exit` 回调释放匹配实例。集中登记关闭和回收决定，回收成功后同步移除及发送 `process-closed`，随后等待的 `open()` 重新查表并在登记对象上共享 `opening`。无法确认退出时保持不可写状态，活动进程仍计入总数。扫描前排除正在打开或关闭的会话，候选关闭前再核对映射与进程实例。临时改名和失败后的回退启动纳入同一会话登记。删除操作持有删除标记至元数据删除完成，期间阻止重开，失败时允许调用方重新尝试删除。
- [ ] 重跑上述测试。核对 `pi.close_requested` 和 `pi.exited` 仍按同一 PID 跨事件关联。提交 `fix: retain Pi session ownership until exit`。

### Task 2: 为当前 Pi 提供后台实例保活配置

**文件**　`src/server/config.ts`、`src/server/sessions/manager.ts`、`tests/config.test.ts`、`tests/session-manager.test.ts`、`docs/deploy.md`、`docs/superpowers/specs/2026-11-22-m-pi-goals.md`。

**接口**　`ConfigFile` 可选 `protectBackgroundWork?: boolean`。现有配置缺省值为 `false`。生产配置用 JSON 属性 `"protectBackgroundWork": true` 显式开启。`sweepIdleSessions()` 在保护开启时直接保留候选。

- [ ] 先写配置测试。缺失字段解析为 `false`，`true` 可从配置文件读取并保留，字符串值报配置错误。管理器分别构造超过 30 分钟、超过进程数上限和两个条件同时成立的场景。保护开启后断言无 EOF、无回收理由或 `process-closed`，同时在相同实例上验证用户关闭和服务退出仍可结束进程。保护关闭时重跑现有空闲及进程上限用例。
- [ ] 运行 `NODE_ENV=test npm test -- --maxWorkers=2 tests/config.test.ts tests/session-manager.test.ts`，确认新用例失败。
- [ ] 接入配置读取和统一回收开关，在启动日志中用一条结构化记录说明启用状态。避免每次扫描逐个警告。部署文档写清重启后生效、空闲进程也会保留、自动回收暂停期间占用内存、显式关停方式。能力版图标注阶段和版本限制。
- [ ] 重跑测试并提交 `feat: protect Pi background sessions on demand`。

### Task 3: 在 M‑PI 上验证保活并记录手动接续

**文件**　`scripts/smoke-pi-background.ts`、`docs/real-pi-contract.md`、`docs/deploy.md`。

- [ ] 将临时契约探针整理成可复跑的隔离测试。通过 `M_PI_PI_PATH` 和 `M_PI_SUBAGENTS_BUNDLE` 显式选择运行时，使用临时 HOME、agent 目录、SQLite、工作区和 `PI_SUBAGENTS_TEMP_ROOT`。假模型只绑定回环接口。通过测试扩展启动原生两步工作流。所有探针和运行记录均在临时环境清理。
- [ ] 开启保护，打开一个浏览器或 WS 会话，从主轮次触发两步工作流。等待主轮次结束后断开 WS。用短空闲阈值加低进程上限触发扫描。断言两个子步骤仍在同一父 PID 调度，结果写入父 JSONL，浏览器重开通过 Snapshot 读到结果。保留未开启保护的对照用例。保护配置下工作流结束后进程仍保留，显式关闭才验证自然退出或升级关闭后的实际退出。
- [ ] 复跑超时实验。子步骤 `runs.all()` 返回 `terminalOutcome.reason === "timeout"`，目标 RPC 返回 `state === "observed"` 和相同运行实例，脚本输出缺少退出证明。验证整个工作流截止走 `failureKind === "timeout"`。文档列出接续时使用工作流回执找到失败步骤和子运行 ID，查确切退出证明，检查工作区和外部副作用，沿用已有成功步骤及相同模型和推理级别。执行前由操作者确认工作区交接。
- [ ] 执行 `NODE_ENV=test npm test -- --maxWorkers=2`、`npm run build`、`npm run test:e2e`、`npm run smoke:pi`，并运行 `M_PI_SUBAGENTS_BUNDLE=<bundle/index.js> npx tsx scripts/smoke-pi-background.ts`。E2E 端口被占用时使用配置支持的隔离端口。分别报告跑过的版本、测试数量、未覆盖项，提交 `test: verify Pi background session protection`。

## 后续能力的验收条件

- **自动回收**　在新的 Pi 关闭接口上验证绑定会话和进程实例的请求。由 Pi 在开始 dispose 前检验主轮次与扩展注册表，并在同一边界提交关闭。用确定性栅栏令工作在空闲响应与关闭提交之间到达，验证 Pi 拒绝关闭并继续交付。再验证启动、`/reload`、会话切换、查询失败，以及工作完成后按两种条件回收。通过后实现正式的活跃与关闭握手。
- **子步骤重试**　在新的 pi-subagents 能力上验证脚本能读取绑定运行 ID 和执行实例的结构化退出证明，并能独占接管同一工作区。确保单次重试使用新 key、复用旧成果与原模型和推理级别。验收覆盖迟到或缺失的证明、工作流截止、重复失败和停止整个工作流后收到迟到证明。
