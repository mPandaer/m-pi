# m-pi 部署指南

本文说明如何在一台 Linux 服务器上以普通账户部署 m-pi，并用 systemd 托管。V1 的访问边界是 VPN，不内置 TLS；不要直接暴露到公网。

部署完成后的 V1 验收步骤与本次实测结果见 [acceptance.md](acceptance.md)。

## 1. 前置条件

- Linux + systemd 的服务器，单用户使用。
- Node.js ≥ 22.19（`node --version`）。可用 nvm 安装，但 systemd 不会自动加载 nvm 环境，后文会处理。
- pi ≥ 1.6，且服务器上已经完成 provider / 模型配置（`pi` 能正常对话）。`pi --version` 应输出 ≥ 1.6。
- 一个 VPN 网卡地址，例如 `10.8.0.2`（用 `ip -4 addr` 确认自己的地址）。m-pi 绑定该地址，只有 VPN 内可访问。
- 可用的反向代理（可选，仅在需要 TLS 时使用）。
- 数据目录：配置在 `~/.config/m-pi/config.json`，数据与日志在 `~/.local/state/m-pi/`。

以下示例以目标服务器为例：

| 项 | 示例值 |
| --- | --- |
| 服务账户 | `lwh` |
| HOME | `/home/lwh` |
| node | `/home/lwh/.nvm/versions/node/v24.21.0/bin/node` |
| pi | `/home/lwh/.pi/agent/bin/pi` |
| VPN 地址 | `10.8.0.2` |

部署时请替换为你的实际值。

## 2. 安装

部署目录固定为 `/opt/m-pi`，由普通账户拥有。

```bash
# 方式一：git clone（首次）
sudo mkdir -p /opt/m-pi
sudo chown "$USER":"$USER" /opt/m-pi
git clone <仓库地址> /opt/m-pi

# 方式二：在本地构建后 rsync 只同步源码与锁文件
rsync -av --exclude node_modules --exclude dist ./ <USER>@<服务器>:/opt/m-pi/

cd /opt/m-pi
npm ci          # 安装依赖；better-sqlite3 优先使用预编译二进制
npm run build   # 产出 dist/server/index.js 与 dist/client
npm run set-password
```

`npm run set-password` 会交互式询问口令，生成 scrypt 哈希并写入 `~/.config/m-pi/config.json`（权限强制为 `600`）。之后编辑该文件配置下面各项。

注意：`npm run build` 会编译服务端并构建前端；如果 `dist/client` 缺失，服务会回落到 `public/` 占位页，启动日志会提示先运行 `npm run build`。

## 3. 配置

配置文件：`~/.config/m-pi/config.json`（systemd 单元里通过 `M_PI_CONFIG` 显式指到同一路径）。示例：

```json
{
  "host": "10.8.0.2",
  "port": 8787,
  "piPath": "/home/lwh/.pi/agent/bin/pi",
  "dbPath": "/home/lwh/.local/state/m-pi/m-pi.db",
  "logDir": "/home/lwh/.local/state/m-pi/logs",
  "cookieSecret": "由 set-password 生成，保持不变",
  "secureCookie": false,
  "password": { "algo": "scrypt", "salt": "...", "hash": "..." }
}
```

- `host`：绑定 VPN 网卡地址（如 `10.8.0.2`），不要绑定 `0.0.0.0`。
- `port`：默认 `8787`。
- `piPath`：**建议写绝对路径**（如 `/home/lwh/.pi/agent/bin/pi`）。systemd 的 `PATH` 通常不包含 nvm 的 bin 目录，写 `pi` 会找不到。
- `dbPath`：SQLite 元数据文件，必须绝对路径或以 `~/` 开头。
- `logDir`：每个 pi 会话的 stderr 日志目录，同样必须是绝对路径或以 `~/` 开头。
- `secureCookie`：V1 平常为 `false`；只有在前方反向代理终止 TLS 时才设为 `true`。
- M‑PI 在回收前通过 helper 复核主轮次和后台活动。支持状态注册的 pi-subagents 会在任务运行、结果投递和父会话待唤醒时阻止回收。检测不到状态时会保留进程。`protectBackgroundWork` 默认为 `false`。如果要完全暂停空闲超时和进程数超限两种自动回收，填写 `"protectBackgroundWork": true` 并重启服务。启动日志 `pi.background_protection` 记录该开关。暂停期间空闲 Pi 继续占用内存，可以手动关闭会话来释放。最后一次空闲回复到 EOF 之间，Pi 内部仍可能启动新工作。
- `cookieSecret` / `password` 由 `set-password` 生成，不要手改；如需改口令，重新运行 `npm run set-password`。

**安全提示：** 如果绑定 `0.0.0.0`（不建议），启动日志会明确提示“口令是唯一防线”——此时任何能连到端口的人都只能靠口令阻挡，且流量未加密。v1 以 VPN 为边界，不要直接公网暴露。

## 4. better-sqlite3 是原生模块

`better-sqlite3` 通过 `npm ci` 安装时优先下载对应平台的预编译二进制，一般无需编译工具。

- 若服务器架构没有预编译包（或使用较新的 Node ABI），需要安装编译依赖：

  ```bash
  sudo apt-get install -y python3 make g++
  cd /opt/m-pi && npm ci
  ```

- 升级 Node 后，原生模块需要按新 ABI 重新编译：

  ```bash
  cd /opt/m-pi && npm rebuild better-sqlite3
  ```

- 构建/启动时报 `NODE_MODULE_VERSION` 不匹配，按上面两条处理。

## 5. systemd

单元模板在 `deploy/m-pi.service`，使用 `<USER>`、`<HOME>`、`<NODE>`、`<NODE_BIN>`、`<PI_PATH>` 占位。复制前替换为实际值（`<NODE_BIN>` 是 node 可执行文件所在目录，通常是 `dirname "$(command -v node)"`）：

```bash
cd /opt/m-pi

# 先确认实际路径
command -v node   # 例如 /home/lwh/.nvm/versions/node/v24.21.0/bin/node
command -v pi     # 例如 /home/lwh/.pi/agent/bin/pi

sudo sed \
  -e 's|<USER>|lwh|g' \
  -e 's|<HOME>|/home/lwh|g' \
  -e 's|<NODE>|/home/lwh/.nvm/versions/node/v24.21.0/bin/node|g' \
  -e 's|<NODE_BIN>|/home/lwh/.nvm/versions/node/v24.21.0/bin|g' \
  -e 's|<PI_PATH>|/home/lwh/.pi/agent/bin/pi|g' \
  deploy/m-pi.service | sudo tee /etc/systemd/system/m-pi.service >/dev/null
```

### PATH 与 pi 的 node 依赖

单元里的 `Environment=PATH=<NODE_BIN>:/usr/local/bin:/usr/bin:/bin` 是必需的：`pi` 的 shebang 是 `#!/usr/bin/env node`，而 systemd 默认 `PATH` 不含 nvm 的 bin 目录。缺少这一行时服务本身能启动，但每次创建会话都会因找不到 node 而失败。

- nvm 安装：`<NODE_BIN>` 填 `dirname "$(command -v node)"`，例如 `/home/lwh/.nvm/versions/node/v24.21.0/bin`。
- 系统目录安装（如 `/usr/bin/node`）：`<NODE_BIN>` 填 `/usr/bin`（若已在默认 PATH 中，仍保留该行即可，重复无副作用）。

替换完成后确认单元中的 PATH 指向 `pi` 实际使用的 node：

```bash
grep '^Environment=PATH=' /etc/systemd/system/m-pi.service
head -1 "$(command -v pi)"   # 应为 #!/usr/bin/env node
```

### 启停

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now m-pi
sudo systemctl status m-pi
journalctl -u m-pi -f        # 查看服务日志
journalctl -u m-pi --since today
```

单元要点：

- `User=<USER>` 以普通账户运行，不需要 root，也不要在 Web 层做工具权限审批。
- `KillMode=control-group` + `TimeoutStopSec=20`：停止/重启时结束整个进程组，pi RPC 子进程及其 bash/扩展子进程一起退出，不留孤儿。pi 的关闭序列是「关闭 stdin（最多 5s）→ SIGTERM（最多 5s）→ SIGKILL」，因此停止超时不能低于 15s，否则 systemd 会在应用清理完成前直接 SIGKILL。
- `Restart=on-failure`、`RestartSec=3`：异常退出自动拉起。
- `After=network.target`：等待网络就绪。
- `Environment=HOME=<HOME>`：显式设置 HOME，保证 `~/.pi`、配置文件与数据目录定位正确。
- `Environment=PATH=<NODE_BIN>:...`：把 node 所在目录带进服务环境，保证 `pi` 的 `#!/usr/bin/env node` 能解析（nvm 场景必需）。
- 修改单元后都要 `sudo systemctl daemon-reload` 再重启。

## 6. 反向代理与 TLS

V1 不内置 TLS，默认 `secureCookie: false`。只有在**前方有反向代理终止 TLS**（例如 nginx/Caddy 提供 HTTPS，再转发到 `10.8.0.2:8787`）时，才把 `secureCookie` 设为 `true`。这会让登录 Cookie 带 `Secure` 属性，纯 HTTP 下将无法登录。

- 不要在反向代理里做路径改写；`/`、`/api`、`/ws` 都由同一个服务处理，WebSocket 需要透传 `Upgrade`。
- 不要把端口直接暴露到公网；即使有 TLS，V1 的访问边界仍是 VPN。
- 本版本的 magpie iframe 不支持前方终止 TLS 的 HTTPS 部署，详见 [magpie 集成](#12-magpie-集成可选)。

## 7. 数据与备份

- 元数据数据库：`~/.local/state/m-pi/m-pi.db`（WAL 模式）。备份用 SQLite 在线备份命令：

  ```bash
  sqlite3 ~/.local/state/m-pi/m-pi.db ".backup backup.db"
  ```

  V1 不提供自动定时备份，请自行用 cron/timer 调度。

- 对话正文的唯一事实是 pi 的 JSONL 会话文件，位于 `~/.pi/agent`，由 pi 自己管理；m-pi 不复制消息内容。备份策略请一并覆盖该目录。
- 服务启动会执行数据库 `PRAGMA integrity_check`；失败会拒绝启动并保留文件，此时用备份恢复而不是删除。
- `dbPath`、`logDir` 所在目录需由服务账户可写。

## 8. 日志

- 服务自身日志写 stdout，由 systemd 交给 journald 收集：`journalctl -u m-pi`。
- 每个 pi 会话的 stderr 写到 `logDir/<sessionId>.log`；V1 不自动轮转。可用仓库中的 `deploy/m-pi.logrotate`（weekly、保留 7 份、压缩、`copytruncate`）交给 logrotate：

  ```bash
  sudo sed 's|<USER>|lwh|g' /opt/m-pi/deploy/m-pi.logrotate | sudo tee /etc/logrotate.d/m-pi
  sudo logrotate --debug /etc/logrotate.d/m-pi   # 先演练，确认无误
  ```

  logrotate 由系统定时器自动执行，m-pi 不内置轮转。
- journald 的保留策略由 `/etc/systemd/journald.conf` 控制，按需设置 `SystemMaxUse`。
- 排查 Pi 会话进程中断时，可筛选生命周期事件并按 `sessionId`、`pid` 配对。`pi.close_requested` 记录服务发起关闭的原因。空闲扫描还记录时长、阈值和扫描时的进程数量。`pi.exited` 在收到实际退出事件后记录退出码、信号和已登记的原因。`reason: null` 表示 M‑PI 没有为该进程登记关闭请求。排查工作流中断时，将这里的 Pi PID 与工作流状态记录的 PID 对照。

  ```bash
  journalctl -u m-pi.service --since '30 minutes ago' -o cat |
    rg 'pi\.(close_requested|exited)'
  ```

### 子代理超时后手动接续

1. 在工作流回执里找到最后一个已通过的步骤、失败步骤以及对应的子运行 ID。记录本次使用的工作区、分支、模型和推理级别。
2. 对该子运行执行扩展的 `status` 查询，检查 `details.lifecycleStatus.processTerminal` 或该运行目录中的 `process-terminal.json`。确认 `state` 为 `observed`，且运行 ID 与 runner 实例都匹配。结果已结束或仅看到 `pending`、`unknown` 时，继续通过宿主核实旧写入者已退出，再接管工作区。
3. 核对工作区中的已提交和未提交改动，确认没有其他写入者并核实可能已发生的外部操作。按原模型和推理级别从失败步骤开始，保留已通过步骤的结果。主动停止的工作流由操作者决定是否重新发起。

## 9. 升级 pi

升级前先在服务器上跑冒烟（不需要模型的部分）：

```bash
cd /opt/m-pi
npm run smoke:pi          # 协议/扩展/reload/导出；pi < 1.6 输出 SKIP
npm run smoke:pi:model    # 需要已配置 provider，验证文本与工具调用、停止
```

当前对话分支的停止与重开由假 pi 端到端覆盖，真实 provider 上仍待验证。上述命令与既往真实 pi 的验收记录见 [对话分支验收](acceptance.md#7-对话优化与阅读锚点验收2026-11-29)。

- 失败时按输出定位：属于适配层的问题，先补测试再改代码；属于 pi 侧配置的问题，按提示修复。
- 升级 pi 后：
  1. 重跑上述两条冒烟；
  2. 在终端对照 TUI 的 slash commands 与 keybindings，检查能力版图（goals 第 7 节）是否退步；
  3. `sudo systemctl restart m-pi`，让服务用新版本重启会话子进程。

## 10. 故障排查

| 现象 | 检查 |
| --- | --- |
| 服务起不来 | `journalctl -u m-pi -n 100`；配置文件是否为合法 JSON、权限 600 |
| 页面是占位页 | `dist/client` 是否缺失，重跑 `npm run build` |
| 创建会话报找不到 pi | `piPath` 是否为绝对路径；单元里的 `PATH` 是否包含 node 所在目录 |
| 登录后立刻掉线 | 启用 `secureCookie: true` 但通过 HTTP 访问；改回 false 或改用 HTTPS |
| `better-sqlite3` 报 ABI 错误 | `npm rebuild better-sqlite3` |
| 8787 端口无法访问 | 是否绑定到 VPN 地址；VPN 路由/防火墙是否放行 |
| 日志出现“未找到 helper 扩展” | 会话仍可聊天，`/reload` 置灰；确认 `/opt/m-pi/extensions/m-pi-helper.js` 存在，重新 rsync/构建后重启服务 |

## 11. 本次验收部署记录

以下命令是 2026-11-28 在 `lwh@server.local.com` 上实际执行的步骤，可作为完整示例；其中口令用占位符代替。

```bash
# 1. 同步源码（工作机 → 服务器；排除依赖与构建产物）
rsync -az --exclude node_modules --exclude dist --exclude .git \
  --exclude test-results --exclude playwright-report --exclude .superpowers \
  ./ lwh@server.local.com:/opt/m-pi/

# 2. 安装依赖并构建
ssh lwh@server.local.com
cd /opt/m-pi
export PATH=/home/lwh/.nvm/versions/node/v24.21.0/bin:$PATH
npm ci
npm run build

# 3. 设置口令（非交互；口令由部署者保存，不写入库/文档）
M_PI_PASSWORD='<验收口令>' npm run set-password

# 4. 配置 piPath 与监听地址（权限保持 600）
#    验收期 host 用 127.0.0.1，便于 SSH 隧道；生产改成 VPN 地址。
node -e 'const fs=require("fs");const p=process.env.HOME+"/.config/m-pi/config.json";const c=JSON.parse(fs.readFileSync(p,"utf8"));c.host="127.0.0.1";c.piPath="/home/lwh/.pi/agent/bin/pi";fs.writeFileSync(p,JSON.stringify(c,null,2)+"\n",{mode:0o600});fs.chmodSync(p,0o600)'

# 5. 安装 systemd 单元（模板占位符替换后写入 /etc/systemd/system）
sed -e 's|<USER>|lwh|g' -e 's|<HOME>|/home/lwh|g' \
  -e 's|<NODE>|/home/lwh/.nvm/versions/node/v24.21.0/bin/node|g' \
  -e 's|<NODE_BIN>|/home/lwh/.nvm/versions/node/v24.21.0/bin|g' \
  -e 's|<PI_PATH>|/home/lwh/.pi/agent/bin/pi|g' \
  deploy/m-pi.service > /tmp/m-pi.service
sudo install -m 644 /tmp/m-pi.service /etc/systemd/system/m-pi.service
sudo systemctl daemon-reload
sudo systemctl enable --now m-pi
sudo systemctl status m-pi --no-pager

# 6. 验证登录与 API
curl -s -c /tmp/mpi-cookies.txt -X POST http://127.0.0.1:8787/api/login \
  -H 'Content-Type: application/json' -H 'Origin: http://127.0.0.1:8787' \
  -d '{"password":"<验收口令>"}'
curl -s -b /tmp/mpi-cookies.txt http://127.0.0.1:8787/api/sessions

# 7. 真实 pi 冒烟
npm run smoke:pi
npm run smoke:pi:model
```

**从验收绑定切换到 VPN 地址**：把 `~/.config/m-pi/config.json` 的 `host` 改成 `ip -4 addr` 显示的 VPN 网卡地址（例如 `10.8.0.2`），确认防火墙只放行 VPN 网段，然后 `sudo systemctl restart m-pi`。不要改成 `0.0.0.0`；若确需监听所有地址，启动日志会提示“口令是唯一防线”，且流量未加密。

**本次部署的实测要点**：

- 服务以 `lwh` 普通账户运行，单元为 `/etc/systemd/system/m-pi.service`，`ExecStart=/home/lwh/.nvm/versions/node/v24.21.0/bin/node dist/server/index.js`。
- 配置权限为 `600`；监听 `127.0.0.1:8787`，验收通过 `ssh -L 18787:127.0.0.1:8787` 隧道访问。
- `TimeoutStopSec=20`：有会话时 `systemctl stop` 约 0.05s 完成，停止后无 `pi --mode rpc` 或 Node 服务残留进程。
- 真实 pi 1.7.0 的隔离冒烟、模型冒烟与 `pi --resume`/终端继续均通过，详见 [acceptance.md](acceptance.md)。

## 12. magpie 集成（可选）

magpie 管理模型与供应商。m-pi 的设置页嵌入 magpie 界面，对 pi 配置只读。未配置 magpie 或 magpie 停止时，m-pi 仍可启动和使用会话。通过 magpie 新增的模型在新建或重开 pi 进程后生效。

### 升级前备份

先确认 m-pi 启动的 pi 实际使用哪个 agent 目录。m-pi 配置中的 `piAgentDir` 优先于服务环境中的 `PI_CODING_AGENT_DIR`，两者都未设置时使用服务账户的 `~/.pi/agent`。升级前，将该目录下实际使用的 `models.json` 备份到只有服务账户能读的位置，因为文件可能含有明文 API key。

将 magpie 中 pi agent 的配置目录也指向同一路径。magpie 首次改写 `models.json` 和 `settings.json` 前会在原目录保存已有文件的副本 `models.json.before-magpie` 和 `settings.json.before-magpie`。原有供应商仍由 pi 读取，m-pi 对模型配置只读。

旧版的 `~/.local/state/m-pi/models-state.json` 和 `~/.local/state/m-pi/backups/` 会保留在磁盘上，新版不再读取。确认不再需要旧备份后，可以手动删除。

### 启动与配置

安装 magpie 后，按下面的样例创建 `/etc/systemd/system/magpie.service`。用与 m-pi 相同的普通账户运行，以便 magpie 与 pi 使用同一个 agent 配置目录。替换账户、路径与 `MAGPIE_WEB_KEY` 占位值（至少 16 个字符，仅限英文字母、数字和 `. _ ~ -`），页面端口只绑定回环地址。

```ini
[Unit]
Description=magpie
After=network.target

[Service]
User=lwh
Environment=HOME=/home/lwh
Environment=MAGPIE_WEB_KEY=…
ExecStart=/usr/local/bin/magpie serve --web=127.0.0.1:3430
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now magpie
```

以 m-pi 服务账户运行以下命令。从标准输入提供与 `MAGPIE_WEB_KEY` 相同的密钥。示例使用仅服务账户可读的密钥文件，避免把密钥放入命令参数。

```bash
cd /opt/m-pi
npm run set-magpie -- --page-url http://127.0.0.1:3430 --page-key - < /path/to/page-key
sudo systemctl restart m-pi
```

命令写入 `~/.config/m-pi/config.json`。如果服务指定了 `M_PI_CONFIG`，为命令设置相同路径。修改 `magpie` 配置后需要重启 m-pi，修改 `MAGPIE_WEB_KEY` 后也要重启 magpie 并更新 m-pi 中保存的密钥。

浏览器应通过同一主机名访问 m-pi 和反代。主端口为 `8787` 时，反代端口默认为 `8788`，监听所有 IPv4 地址。防火墙应将两个端口限制在 VPN 或指定访问范围内，上游 `3430` 不应对外开放。**任何能登录 m-pi 的人都能在设置页修改 magpie 的供应商与密钥。**

### 通过 SSH 隧道访问

1. 将服务端 `~/.config/m-pi/config.json` 的 `host` 设为 `127.0.0.1`。两条转发都指向服务端回环地址。
2. 从客户端转发主端口和反代端口。

   ```bash
   ssh -N -L 18787:127.0.0.1:8787 -L 18788:127.0.0.1:8788 <user>@<server>
   ```

3. 保持 `magpie.pageUrl` 为服务端上游 `http://127.0.0.1:3430`，将 `magpie.publicOrigin` 设为 `http://127.0.0.1:18788` 后重启 m-pi。默认 iframe 地址使用请求主机名和服务端反代端口，即未在客户端转发的 `127.0.0.1:8788`。
4. 浏览器打开 `http://127.0.0.1:18787`。`publicOrigin` 必须与浏览器打开的页面使用同一主机名（这里是 `127.0.0.1`），因为登录 Cookie 按主机作用且使用 `SameSite=Lax`。

### HTTPS 限制

本版本不支持在前方终止 TLS 的 HTTPS 部署里使用 magpie iframe。内置反代是 HTTP，浏览器会拦截混合内容，`Secure` 登录 Cookie 也不会随普通 HTTP 请求发送。在 `secureCookie: true` 的部署中，设置页会提示暂不支持嵌入，会话功能照常。
