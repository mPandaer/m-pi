# magpie 独立页、设置页与更新任务设计

- 日期：2026-12-03
- 状态：待批准
- 涉及：`client/src/components/`（导航、设置、magpie、输入区、排队气泡）、`src/server/`（更新检查与触发）、`deploy/`（magpie 更新单元）、`scripts/`（兼容门禁）、`docs/deploy*.md`

## 1. 意图

现在维护 pi 和 magpie 的版本靠 SSH 加手工步骤（[deploy.md](../deploy.md) 第 9 节、[deploy-magpie.md](../deploy-magpie.md)），Web 控制台里既看不到"有没有新版"，也不能发起更新。同时设置页目前只是 magpie 的壳：左栏只有一项，magpie 页顶部常驻两行说明文字，窄屏进一步挤压嵌入区域，右侧栏底部只有一个齿轮。

要的是三件事：

1. magpie 从设置页拆出来单独成页，入口是会话列表右下角的 magpie 矢量图标；页顶只有「返回对话」，不再有第二层左侧栏；页面顶部那两行说明收成一个图标，悬浮/聚焦才展开。
2. 设置页成为真正的设置页（顶部一条栏 + 内容分区），新增「更新」分区：自动检查 pi 与 magpie 的新版本，显示当前/最新，更新必须由用户点击。
3. 更新分两条路径：**pi 的更新由 pi 自己执行**（固定任务 = 一个技能 + 一个固定脚本，点击后新建会话、把固定指令交给 pi，门禁全绿才切换）；**magpie 的更新由 root 的固定 systemd 单元执行**（窄权限助手，脚本无参数、自己解析最新版并校验 SHA256，失败自动回滚）。

顺带修两个移动端问题：输入区底部动作行在 320px 视口溢出（停止键被裁）、排队气泡一行放三个文字块。

谁用：这台服务器的唯一操作者（单用户控制台）。

## 2. 目标

- 会话列表右下角出现 magpie 图标，点击进入独立的 magpie 页；返回后仍是原会话。
- magpie 页无左侧栏；两行说明收进一个小图标；错误、离线、未配置、密钥被拒、版本未验证这些状态仍然常显。
- 设置页有自己的入口与页面，含只读的「关于」信息和「更新」分区。
- 设置页能看到 pi 与 magpie 的当前版本、最新版本、上次检查时间，能手动重新检查。
- 点「更新 pi」→ 新建一个会话，pi 按固定技能跑门禁脚本；门禁不过就不动系统 pi，并说明卡在哪一步。
- 点「更新 magpie」→ 触发 root 固定单元；m-pi 显示阶段与结果；新版本起不来时自动回滚。
- 320px 与 390px 视口下，输入区动作行所有按钮都在输入框边框内。

## 3. 非目标

- 不重写 magpie 的界面；magpie 页仍然是 iframe + 反代 + 主题注入。
- 不做定时或自动更新：每次都要人点。
- 不做 m-pi 自身的更新。
- 不改 pi 的托管安装布局，不改 pi 的模型配置读取。
- 不改 WebSocket 会话协议（仍是版本 3）。

## 4. 反目标（技术上跑通也算失败）

- 门禁结论由模型判断（模型读测试输出后说"通过"）——判断必须来自脚本退出码。
- 线上目录 `/opt/m-pi` 里跑 e2e（会重建 `dist/client`，等于顺手换掉生产前端）。
- Web 层获得任意 root 执行能力（例如带参数的命令、可配置的下载地址）。
- 更新任务并发跑两次。

## 5. 约束（来自 AGENTS.md 第 5 节与前端规则）

- pi 是内核：更新 pi 仍是 pi 自己的事（`pi update self`），m-pi 不写 pi 的文件。
- 不改变 pi 的安全模型：不给 Web 加工具审批、不提供交互式 sudo。
- 前端沿用 IDEA Dark 变量；所有页面在手机窄屏可读可操作；常见操作优先用含义明确的图标，但**状态与需要说明后果的操作保留文字**。
- magpie 页面与 m-pi 必须同主机不同端口，HTTPS 部署不支持嵌入（保持现状）。

## 6. 实测事实（设计依据）

- 本机 pi 1.7.0（`~/.pi/agent/install`，`current-version` 指针），npm 最新 1.8.0。
- magpie 0.1.5447，二进制 `/usr/local/bin/magpie` 属 root:root，服务账户 `lwh` 无写权限；magpie 页 API `GET /api/update` 已返回 `{state,current,latest,notes,url}`，另有 `POST /api/update/check`、`POST /api/update/install/<v>`；官方发布 `magpie-cli-linux-amd64` + `SHA256SUMS`。
- **`pi update` 不接受版本参数**：`pi update <target>` 里的 target 是 package source；是否更新由 **pi.dev** 的发布决定（`cli.md` 第 6 节、`PI_SELF_UPDATE_COMMAND` 的 `{version}` 来自 pi.dev）。pi 自己的权威接口是 `GET https://pi.dev/api/latest-version` → `{ok, version:"1.8.0", packageName}`；npm registry 的 `latest` 同为 1.8.0，但两者不是同一个源，设计上只认前者。
- `pi update` 以 `lwh` 身份可用（托管安装：`~/.pi/agent/install/releases/<v>` + `current-version` 指针）；launcher 每次启动读指针，所以新会话自动用新版本，不必重启 m-pi。
- pi 的 bash 工具输入是 `{ command, timeout?: number }`，单次调用可以显式给超时（`extensions.md` 的 `tool_call` 示例），所以长命令不必拆成一串短命令。
- m-pi 的单测与 e2e 都用**假 pi**；真实 pi 的信号只有 `npm run smoke:pi`（支持 `M_PI_PI_PATH` 指定候选）。
- `/opt/m-pi` 是 rsync 部署目录，不是 git 仓库；服务器已装 Playwright 浏览器。
- 输入区动作行实测（320px 视口，行宽 266）：空闲时动作组 270、运行中 310；停止键 321–353，整个越出输入框边框并被视口裁掉。模型 chip 上限 160px。

## 7. 方案与取舍

**pi 更新的执行方式**（已选甲）：

- **甲. 技能 + 固定脚本**：判定在脚本里，pi 做宿主和叙述者。可复现、过程可见、能中途叫停。
- 乙. 纯技能、纯 prompt：最"抽象"，失败形态随机、判定不可复现。
- 丙. 纯脚本、不经过 pi：最确定，但没有对话过程、不能中途调整。

**magpie 更新的执行权**（已选 B）：窄权限 systemd 单元（选项 A 挪二进制到可写位置、选项 C 只生成命令清单）。

**UI 的两处判断**（我的判断，可推翻）：

- 两个独立页都用"顶部一条栏 + 内容"，不保留设置页现在那个只有一项的左侧导航。
- 排队气泡的「排队中」用漏斗图标；漏斗在别处常被读作"筛选"，用虚线胶囊 + 悬浮提示消歧，宽屏保留文字。

## 8. 详细设计

### 8.1 导航

侧栏底部一行（窄屏抽屉里同一行）：`＋ 添加项目…`（占满剩余宽度）、magpie 图标按钮、齿轮按钮。两个图标按钮都是 32px 点击区、`size-4` 图标、`aria-label` + `title`。

magpie 图标用官方矢量图（`usemagpie.ai/img/magpie-small.svg`，44×44 单 path），内联成组件并显式 `fill="currentColor"` 以跟随主题。

页面状态 `pageView: "sessions" | "magpie" | "settings"`，与现在一致：整块替换工作区，`返回对话` 回到会话；从 magpie 页返回时照旧刷新当前会话的模型状态。

### 8.2 magpie 页

- 顶部一行：`← 返回对话`、标题「模型与供应商」、`magpie <版本>`、在线圆点、刷新状态、重载 iframe、在新标签页打开。
- 说明性文字只留一个 `ⓘ` 图标按钮：悬浮、聚焦、点击（触屏）都展开一张小卡，内容两条——跨机登录订阅时回调地址要复制回 magpie 的 Callback URL；新模型要新会话或重连才出现在模型选择器里。
- 常显不变：未配置引导、magpie 未运行、密钥被拒、版本未验证、原有供应商迁移提示、状态读取失败。也就是**只有那两行"说明"进图标，错误与状态不进**。
- 嵌入 iframe 占据剩余高度；窄屏下顶部一行允许换行但不出现左侧栏。
- 探活新增一项嵌入健康检查，结果进 `MagpieStatus.themeOk`：带 pageKey 取**上游首页 HTML**，断言（a）存在 `</head>`（否则注入点没有）、（b）没有阻断 iframe 的响应头（`X-Frame-Options` 为 DENY/SAMEORIGIN，或 CSP 的 `frame-ancestors` 不含 m-pi 的 origin）、（c）HTML 里不含 pageKey。注意**不能**去取 `<pageUrl>/__mpi/theme.css`——那个路径由 m-pi 的反代自己返回（`magpie/proxy.ts` 与 `magpie/theme.ts`），永远 200，证明不了上游的任何事。失败时该页显示红字，并提示可用 `magpie.prev` 回滚。

### 8.3 设置页

顶部一行：`← 返回对话` + 「设置」。内容是纵向分区：

1. **更新**：两张卡，pi 与 magpie 各一。每张显示当前版本、最新版本、上次检查时间、状态文案（检查中 / 已是最新 / 有新版 / 无法检查＋原因），按钮 `检查` 与 `更新…`。
   - `更新…` 先弹确认框说明后果：pi 会新建会话跑门禁，几分钟，不动系统 pi 直到全绿；magpie 会重启网关，短暂断流，失败自动回滚。
   - pi 更新成功后卡片提示"已切换到 x.y.z，新会话生效；本会话仍跑旧版本"。
2. **关于**（只读）：m-pi 版本、`piPath`、pi 实际版本、magpie 页面地址、会话协议版本。避免设置页只有一个分区。

### 8.4 服务端接口

`GET /api/updates`（登录后可用）：

```
{
  pi:     { current?: string, latest?: string, checkedAt: string, error?: string },
  magpie: { current?: string, latest?: string, checkedAt: string, error?: string, notesUrl?: string },
  running: { pi?: { sessionId: string, target: string },
             magpie?: { stage: string, target?: string, from?: string, result?: string, startedAt?: string } }
}
```

- 服务端缓存 10 分钟；`?force=1` 绕过；单次检查每项 5s 超时，失败只填 `error`，不阻塞页面。
- pi 当前版本复用 `checkPi(launcher)`；最新版本读 `https://pi.dev/api/latest-version` 的 `version`（pi 自己用的就是这个接口），同时读 `https://registry.npmjs.org/@earendil-works%2Fpi-coding-agent/latest` 做交叉核对；两者不一致时界面注明"pi.dev 与 npm 发布不一致"，并以 pi.dev 为准。
- magpie 当前版本用现有 `/api/hello` 探测；最新版本优先读 `<pageUrl>/api/update`（magpie 自己按 `updateEvery` 定时检查，带 pageKey cookie），不可用时退回 `https://api.github.com/repos/yetone/magpie-releases/releases/latest` 的 `tag_name`。
- 版本比较只对 `x.y.z` 做数值比较；不规范版本照原样显示、不判大小。

`POST /api/updates/pi/update`：

- 更新项目路径来自配置 `updateProjectPath`（默认 `/opt/m-pi`，可在测试里指向临时目录），校验它是已注册且 `trustProject=true` 的项目，否则 400 并提示先添加/信任（否则 pi 不加载项目技能）。
- 已有在跑的 pi 更新任务则 409。
- 新建会话（标题「更新 pi 到 <目标版本>」），发送固定指令：`按 m-pi-update 技能执行，目标版本 <v>。` 返回 `{ sessionId }`，前端跳到该会话。

`POST /api/updates/magpie/update`：

- 若 `magpie-update.service` 正在运行则 409。
- 依次尝试 `systemctl start magpie-update.service`，失败再试 `sudo -n systemctl start magpie-update.service`；两者都失败返回 500，附部署指引（装单元与授权规则）。
- 不传任何版本参数：目标版本由 root 脚本自己解析。

`MagpieStatus` 增加可选 `themeOk`；其余字段不变。

### 8.5 pi 更新：技能 + 固定脚本

**技能** `skills/m-pi-update/SKILL.md`，部署后位于 `/opt/m-pi/.agents/skills/m-pi-update/SKILL.md`（受信项目才会被 pi 加载）。正文写死：

- 只允许执行：`npm run update:pi -- --to <v>`（及 `--check`）。
- 禁止：改任何代码、删会话、跳过步骤、根据日志自行判断通过、自行尝试别的安装方式。
- 汇报格式：照抄脚本最后一行 `RESULT ...`，并说明失败阶段与日志路径。

**版本来源与钉版问题**：`pi update` 不接受版本参数，是否更新由 pi.dev 决定；而兼容门禁必须按一个具体版本跑。所以设计成：**门禁目标版本 = `https://pi.dev/api/latest-version` 报的版本**（唯一权威），候选包按同版本号从 npm 装；切换用 `pi update`，切完**断言 `pi --version === 门禁版本`**。断言不相等时报 `stage=switch-mismatch` 并给出指针回滚方法（把 `~/.pi/agent/install/current-version` 写回旧值），不自动回滚——那一刻 pi 已经自己切过，改 pi 的文件属人工决定。若 npm 上没有该版本，第 3 步直接失败，不下载任何东西。

**脚本** `scripts/update-pi.ts`（`npm run update:pi -- [--check | --to <版>]`，默认目标为 pi.dev 最新），步骤：

1. 取锁 `/tmp/m-pi-update.lock`（内容 `pid startedAt`）；已存在时若 pid 不存活或超过 30 分钟则接管（防止模型中途停掉后锁死后续更新）。`--check` 只报当前/最新/是否可更新，然后退出。
2. 目标版本 ≤ 当前 → `RESULT status=skip reason=up-to-date`，退出 0。
3. 建门禁副本：`mktemp -d`；`rsync -a --exclude node_modules --exclude dist --exclude test-results --exclude .git <updateProjectPath>/ <tmp>/`；`cp -al <updateProjectPath>/node_modules <tmp>/node_modules`（硬链接，只读使用；不可用时回退 `npm ci`）。
4. 装候选：`npm install --prefix <tmp>/candidate @earendil-works/pi-coding-agent@<v> --ignore-scripts`，候选入口 `<tmp>/candidate/node_modules/.bin/pi`。
5. 真实兼容信号：`M_PI_PI_PATH=<候选> npm run smoke:pi`；`smoke:pi:model` 需 provider，默认跳过，`M_PI_UPDATE_MODEL_SMOKE=1` 时执行。
6. m-pi 回归：在副本里 `npm run build:client`、`npm test`、`npm run test:e2e`（生产 dist 不动）。
7. 全绿 → `pi update` → 断言版本 → 用新版本复跑 `smoke:pi`。
8. 第 7 步之前的任何失败：系统 pi 完全不动；第 7 步之后（已切版本、复跑不过）报 `stage=post-switch-smoke` 并打印回滚命令。
9. 最后一行固定格式：`RESULT status=<pass|fail|skip> stage=<阶段> from=<旧> to=<新> log=<目录>`。

每一步单独 `execFile` 并各自设超时（smoke 180s、单测 300s、e2e 600s、装包 300s），脚本总上限 20 分钟。**门禁是一次调用**，技能要求 pi 用 bash 工具时显式传 `timeout`（建议 1800000 = 30 分钟），而不是拆成多步短命令——bash 工具输入支持 `{ command, timeout }`。

### 8.6 magpie 更新：root 固定单元

`deploy/magpie-update`（安装到 `/usr/local/sbin/magpie-update`，root:root 0755，无参数）：

1. 从 `/usr/local/bin/magpie version` 读当前版本；从 GitHub 最新发布读目标版本；相同则 `result=up-to-date` 退出 0。
2. 下载 `magpie-cli-linux-<arch>` 与 `SHA256SUMS` 到临时目录，校验 SHA256。
3. 备份当前二进制到 `/usr/local/bin/magpie.prev`，原子替换（写 `.magpie.new` 后 `mv`）。
4. `systemctl restart magpie`，轮询 `http://127.0.0.1:3425/api/hello` 直到版本等于目标（≤30s）。
5. 失败或超时：还原 `.prev` 并再 `restart`，`result=rolled-back`。
6. 全程写 `/var/log/magpie-update/status.json`（0644，lwh 可读）：`{ stage, from, to, target, startedAt, finishedAt, result, detail }`，stage ∈ fetch/verify/install/restart/probe/done。

`deploy/magpie-update.service`：`Type=oneshot`、`User=root`、`TimeoutStartSec=180`、`NoNewPrivileges=yes`、`PrivateTmp=yes`、`ProtectSystem=strict`、`ReadWritePaths=/usr/local/bin /var/log/magpie-update`。

触发授权（部署时二选一）：polkit 规则只允许 `lwh` 管理 `magpie-update.service`；不支持 polkit 时用 sudoers 精确一行 `/usr/bin/systemctl start magpie-update.service`（无通配、无其他参数）。

m-pi 侧进度：每 2s 读 `status.json`（缺失显示"排队中"），单元结束后读到最终 `result`；成功判定再叠加自身探活（`pageReachable && version === target`）。

### 8.7 输入区窄屏动作行（修 bug）

根因：动作行是单行 `flex`，右侧动作组 `shrink-0`，左侧提示是唯一可压缩项（能到 0），模型 chip 上限 160px；组内最小宽度在 ≤348px 视口下超过行宽，溢出向右、被父级 `overflow-hidden` 裁掉。

修法：

- 模型 chip 改 `min-w-0 flex-1 max-w-40`（可压缩），动作组加 `min-w-0`。
- 左侧 `Enter 发送 · Shift+Enter 换行` 提示在 `<640px` 隐藏（placeholder 已含同样信息）。
- 动作行加 `flex-wrap`，仅作为 <280px 的兜底。

验收：320px 下空闲与运行中，每个按钮的右边缘 ≤ 输入框右边缘；390px 下不换行、不增高。

### 8.8 排队气泡

- `排队中` 虚线胶囊 → 漏斗图标（14px，`currentColor`），`aria-label="排队中"`；`≥sm` 在图标后保留文字「排队中」，`<sm` 只留图标。
- `立即发` → 32px 图标按钮，用与发送键同一个箭头图标 + 蓝色描边，`aria-label="立即发"`、`title="停掉当前轮并立即发送"`。
- 撤回 × 不变。

## 9. 测试与验收

单测（Vitest）：

- 版本比较与 `GET /api/updates` 的缓存、`force`、超时、单项失败降级；pi.dev 与 npm 不一致时的展示。
- `POST /api/updates/pi/update` 的成功路径（`updateProjectPath` 指向临时项目）与项目信任校验、409、固定指令内容。
- `POST /api/updates/magpie/update` 的 409 与触发命令失败路径。
- `status.json` 解析（缺失/半写/异常）。
- 嵌入健康检查：有 `</head>` / 无 `</head>` / `X-Frame-Options: DENY` / CSP `frame-ancestors` 不含本机 四种样本。
- `scripts/update-pi.ts`：`--check`、目标≤当前、锁接管、失败时不调用 `pi update`（注入假 exec 记录调用序列）。

e2e（Playwright）：

- magpie 页：从侧栏图标进入、无左侧栏、两行说明收在图标里（悬浮后可见）、返回会话。
- 设置页：两张更新卡在假 registry / 假 status.json 下的四种状态；`更新…` 确认框。
- 320px 与 390px 的动作行几何断言（空闲、运行中）。
- 排队气泡图标有无障碍名。

外部依赖替身：pi.dev、npm registry 与 GitHub 用本地 fixture 服务，通过环境变量指向（`M_PI_UPDATES_PI_DEV_BASE`、`M_PI_UPDATES_REGISTRY_BASE`、`M_PI_MAGPIE_RELEASES_BASE`）。

真实环境验收（验收服务器）：

- `npm run update:pi -- --check` 与 `--to <当前版本>` 走通"无需更新"路径。
- 有新版时按门禁完整跑一次，确认 `RESULT` 与版本切换。
- 触发一次 magpie 更新到当前版本，确认 `up-to-date` 路径与 `status.json`。

## 10. 部署与迁移

- 新的一次性 root 步骤：安装 `/usr/local/sbin/magpie-update`、`magpie-update.service`、polkit 规则（或 sudoers 行）、`/var/log/magpie-update/`（属主 root、0644 可读）。
- 部署时把 `skills/` 与 `scripts/update-pi.ts` 一并 rsync 到 `/opt/m-pi`；在 m-pi 里注册 `/opt/m-pi` 为受信项目。
- 文档：`deploy-magpie.md` 增「更新 magpie」一节；`deploy.md` 第 9 节改为指向新流程；`AGENTS.md` 的"当前状态"补一段。

## 11. 回滚

- magpie：`status.json` 的 `result=rolled-back` 表示已自动回滚；手工回滚 `install -m 755 /usr/local/bin/magpie.prev /usr/local/bin/magpie && systemctl restart magpie`。
- pi：把 `~/.pi/agent/install/current-version` 写回旧版本（旧 release 目录保留）。
- 本设计的前端/服务端改动：随构建一起回滚，无数据迁移。

## 12. 风险

- 门禁副本用硬链接共享 `node_modules`：若有人在副本里跑 `npm ci` 会动到生产依赖（技能明令禁止，脚本用只读方式使用）。
- e2e 需要 Playwright 浏览器与约 3–6 分钟；服务器已有浏览器缓存。
- 门禁期间资源占用高（e2e 会起服务），但不影响线上端口。
- 更新检查依赖外网；不可达时只提示，不缓存超过 10 分钟。
- magpie 升级后主题注入可能失效：探活已包含主题路径检查，失败会显式提示。

## 13. 留给构建者

- 说明小卡用 popover 还是原生 `title`：需要触屏可展开，倾向受控 popover。
- 设置页「关于」块保留哪些字段。
- `status.json` 的字段命名细节。
- 门禁副本的 `node_modules` 策略（硬链接 vs `npm ci`）与锁文件校验。
- `scripts/update-pi.ts` 的日志格式与各阶段超时的具体数值。
- `updateProjectPath` 是否还要出现在设置页的「关于」块里（只读展示）。
