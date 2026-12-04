# M‑PI 后台工作流中断排查与续跑记录

记录于 2026-11-30，最后更新于 12:20（UTC+8）。

## 中断原因与证据

目前最可能的原因是 M‑PI 的空闲回收。部署中的代码每分钟扫描一次，默认关闭闲置超过 30 分钟的 Pi 进程，也会在进程数超过上限时回收。保护条件只看主会话是否已收到 `agent_start` 且尚未收到 `agent_settled`。主对话结束后，子代理仍有活动也可能进入回收候选。关闭路径会结束 Pi 的标准输入。[部署中的回收逻辑](/opt/m-pi/dist/server/sessions/manager.js:613) · [Pi 关闭路径](/opt/m-pi/dist/server/rpc/process.js:117)

11 月 30 日的三次中断发生在上一条用户消息后的 30 分 54 秒、30 分 24 秒和 30 分 07 秒。每次续跑都换了 Pi PID，当时 `m-pi.service` 的重启计数为 0。`runtime-replaced` 只表明原工作流的运行环境结束，历史记录缺少回收原因与具体 PID 的对应日志。空闲回收是当前最有依据的解释，单次线上退出原因仍待验证。[父会话记录](/home/lwh/.pi/agent/sessions/--home-lwh-agent-work--/2026-11-29T13-49-25-951Z_62613090-0b29-4330-bac8-5503fe514a71.jsonl) · [11:09 停止记录](/tmp/pi-subagents-uid-1000/async-subagent-runs/bf8ab677-9fe8-40b0-a9fb-5c2ac2a4eace/events.jsonl:122)

第 5 项首个子代理在 11:01 启动，父工作流于 11:09 停止，子代理于 11:31 达到自身的 30 分钟运行上限。11:49 重新打开会话后，Pi 自动恢复工作流并重新执行第 5 项。子代理的运行超时与 M‑PI 的空闲阈值是两个独立计时器。[子代理超时记录](/tmp/pi-subagents-uid-1000/async-subagent-runs/18052642-882d-44a2-bea5-d0fdfc6520f8/events.jsonl:842) · [自动续跑记录](/tmp/pi-subagents-uid-1000/async-subagent-runs/bf8ab677-9fe8-40b0-a9fb-5c2ac2a4eace/resumed-by.1.json:1)

### 隔离复现

直接导入部署目录 `/opt/m-pi/dist/server/sessions/manager.js` 的 `createSessionManager`，使用临时 SQLite、测试时钟和仓库的 `tests/fixtures/fake-pi.mjs`。给假 Pi 加一个写临时文件的心跳，并在收到标准输入 EOF 时写标记。分别让主轮次停在 `agent_start` 或发出 `agent_settled`，确认心跳继续更新后推进时钟，调用真实的 `sweepIdleSessions()`，观察 `process-closed` 和 EOF 标记。每组只有一个测试进程。

| 主轮次 | 自上次使用起的时间 | 实测结果 |
| --- | --- | --- |
| 已结束，模拟后台心跳仍在更新 | 30 分钟 | 进程保留 |
| 已结束，模拟后台心跳仍在更新 | 30 分 01 秒 | 发出 `process-closed`，收到 EOF |
| 仍在生成，模拟后台心跳仍在更新 | 30 分 01 秒 | 进程保留 |

实验验证了部署版本的回收行为。真实 pi-subagents 的线上退出原因需要以下关联日志来验证。

## 生命周期日志

日志已实现于独立工作区 `/tmp/m-pi-pi-lifecycle-logging` 的 `fix/pi-lifecycle-logging` 分支，提交 `49393fe`。当前是本地版本。验证记录为 585 项 Vitest 测试通过、构建完成，以及更换端口的隔离环境中 13 项 Playwright 测试通过。服务端输出以下两种单行 JSON 事件。

| 事件 | 位置 | 字段 |
| --- | --- | --- |
| `pi.close_requested` | 调用关闭逻辑之前登记 | `sessionId`、`pid`、`reason`。空闲扫描同时记录 `idleMs`、`idleCloseMs`、`openProcessCount`、`maxOpenProcesses`。 |
| `pi.exited` | 进程的真实 `exit` 回调 | `sessionId`、`pid`、`code`、`signal`、此前登记的 `reason`。未登记关闭请求时，`reason` 取 `null`。 |

关闭原因至少覆盖 `idle_timeout`、`process_limit`、`user_stop`、`session_close`、`project_close`、`service_shutdown`。同时满足空闲超时和进程上限时，约定 `idle_timeout` 优先，并保留两项触发条件的布尔值。原因关联到具体进程实例，退出回调使用该实例启动时捕获的 PID。一次关闭只登记一次，退出日志以实际收到的事件为准。字段只含生命周期元数据，避免记录对话、会话文件路径和凭证。[回收调用点](/tmp/m-pi-pi-lifecycle-logging/src/server/sessions/manager.ts:789) · [退出日志](/tmp/m-pi-pi-lifecycle-logging/src/server/sessions/manager.ts:565)

systemd 已将服务标准输出接入 journal。部署含日志的版本后，按时间窗筛选事件，再以同一 `sessionId` 和 `pid` 匹配两条记录。用工作流 `status.json` 的 `pid` 与 `lastUpdate` 对照。匹配到 `idle_timeout` 的关闭请求、该 PID 的退出和工作流停止，才能确认具体这次中断由空闲回收触发。已有中断日志缺失的字段无法补录。

```sh
journalctl -u m-pi.service --since '30 minutes ago' -o cat \
  | rg 'pi\.(close_requested|exited)'
```

验收沿用三个隔离用例。超过阈值且主轮次已结束时，两条日志应依次出现且 PID 相同。对照组在清理实验前应无回收日志。另覆盖进程数上限和无关闭请求的进程退出，确认原因区分正确。

## 对话优化与手机适配进度

主 checkout 为 `/home/lwh/agent-work/m-pi`。实现位于 `/tmp/m-pi-chat-process-mobile` 的 `feat/chat-process-mobile`，基线 `832d80a`，本次核对的分支 HEAD 为 `569835d`。实现提交目前保存在本地功能分支。

| 对话计划任务 | 状态 | 已知提交 |
| --- | --- | --- |
| 1. 归约实时内容和历史工具 | 已通过独立复审 | `46591d1`、`e3c83cf` |
| 2. 确认轮次归属并重建历史 | 已通过第三轮复审 | `ad0d377` |
| 3. 以服务端结果确认停止 | 已通过第五轮复审 | `9dcca9e` |
| 4. 重建快照与断线恢复 | 已通过第五轮复审 | `0337b7a` |
| 5. 执行过程与居中对话界面 | 初版已提交，第一轮修复按用户要求停止 | `569835d` |
| 6. 滚动锚点与对话验收 | 待开始 |  |

第 5 项初版已有默认折叠的执行过程、共享消息投影、840px 居中对话列及图标按钮。实现报告记录了 665 项 Vitest、17 项 Playwright 和构建通过，这些结果对应其初版提交。首审要求增加长历史投影复用、切换会话后的两层展开状态、明确的思考证据、系统行或压缩分隔符出现时停止提示的排序等回归覆盖。第一轮修复子代理于 12:14 启动，12:20:36 随工作流停止。未提交的改动保留在 `client/src/components/ChatView.tsx`、`client/src/lib/chat-rows.ts`、`tests/client/chat-render.test.tsx` 和新增的 `client/src/lib/chat-disclosure.ts`。[实现报告](/home/lwh/.pi/agent/sessions/--home-lwh-agent-work--/subagent-artifacts/outputs/62b89719-cb2a-4f08-b653-5334fca68f7c/reports/chat-process-5-implementation.json) · [首审报告](/home/lwh/.pi/agent/sessions/--home-lwh-agent-work--/subagent-artifacts/outputs/62b89719-cb2a-4f08-b653-5334fca68f7c/reports/chat-process-5-review.json)

第 5 项复审通过后执行第 6 项。对话计划通过构建、单元测试、E2E 和独立总审后，再执行手机适配计划。手机计划尚未开始，iOS Safari 和 Android Chrome 真机验收均待验证。[对话计划](superpowers/plans/2026-11-29-m-pi-chat-process.md) · [手机计划](superpowers/plans/2026-11-29-m-pi-mobile-web.md)

## 后续如何续跑

1. 本次工作流 `62b89719-cb2a-4f08-b653-5334fca68f7c` 和修复子代理 `4a6fd9ae-c7d3-4dd1-8c9d-e8b5c4b0ba7b` 均已按用户要求停止。这次主动停止不会触发自动续跑。用户要求继续时，核对 `569835d` 上的未提交差异和第 5 项首审报告，启动新的工作流从第 5 项首轮修复接续。[停止回执](/tmp/pi-subagents-uid-1000/async-subagent-runs/62b89719-cb2a-4f08-b653-5334fca68f7c/workflow-receipt.json)
2. 若再次出现 `runtime-replaced`，重新打开原会话并检查是否已自动续跑。Pi 对过去 24 小时内符合条件的中断自动续跑一次。以最新运行 ID 为准。若没有自动续跑且状态允许，从原会话调用 `subagent({ action: "resume", id: "<最新的已停止运行 ID>" })`。Pi 会复用同一工作流中已成功的步骤，并接回仍存活的异步子代理。重复的完成通知可按子代理 ID 识别。
3. 若出现子代理超时或工作流失败，核对失败原因、分支 HEAD、工作区差异和报告，确认原写入进程已退出后，再用同一子代理流程从最近可验证的提交与未完成步骤接手。保留已有改动和测试证据。实现与修复用 `xt-deepseek/deepseek-flash:high`，独立审查用 `xt-codex/gpt-6.2-sol:high`。按任务复审结果推进到下一项。
4. 进度可从 Git 提交、子代理报告和工作树下 `.superpowers/sdd/2026-11-29-m-pi-chat-process/progress.md` 恢复。运行历史位于 `/tmp/pi-subagents-uid-1000/async-subagent-runs/`。若临时工作树或运行历史失效，可用 `feat/chat-process-mobile` 分支重建工作树，从最新提交及已保存的审查结果手动接续。未提交改动依赖现存工作树。
