# magpie 集成部署手册

给已经跑着 m-pi 的服务器接入 **magpie**，把模型与供应商的管理交给它，m-pi 只做宿主（设置页里嵌入 magpie 的界面）。

> 这份手册是 [docs/deploy.md](deploy.md) 的专题补充：通用部署、systemd、日志、升级 pi 见那份；本文只讲 magpie 这一层。

## 1. 接入后是什么结构

```
浏览器 ──┬─ http://<主机>:8787  m-pi 主界面（口令登录，会话、聊天、设置）
         └─ http://<主机>:8788  m-pi 的 magpie 反代（同一个会话 cookie 认证）
                                   │
                                   └─> 127.0.0.1:3430  magpie 管理页（只绑回环）
pi 进程 ──────────────────────────> 127.0.0.1:3425  magpie 网关（模型调用）

文件归属：
  ~/.pi/agent/models.json      magpie 与 pi（m-pi 只读）
  ~/.pi/agent/settings.json    pi 与 magpie（m-pi 只读）
  ~/.config/m-pi/config.json   m-pi（含 magpie 段）
```

四条要点，先看清楚再动手：

1. **反代端口和主端口是两个端口、同一个主机名。** 浏览器的登录 cookie 不带端口、且是 `SameSite=Lax`，所以 iframe 只有同 host 不同端口时才带得上 cookie。换成另一个域名会 401。
2. **任何能登录 m-pi 的人，都能在设置页里改 magpie 的所有供应商与密钥。** 反代端口不要单独对外开放，只走 VPN 或 SSH 隧道。
3. **m-pi 不再写 `models.json`。** 以前的「接管 / 备份 / 内置供应商 / 拉取模型」都没有了。
4. **新模型不会出现在已经跑着的会话里。** pi 在进程启动时读一次 `models.json`；新加或改动的模型要新会话或重连后才出现在模型选择器里。

## 2. 前置条件

- m-pi 已经能正常启动并登录（见 [docs/deploy.md](deploy.md)）。
- magpie 与 m-pi、pi **用同一个普通账户**运行，以共享同一个 agent 目录（`~/.pi/agent`）。
- 支持的 magpie：`0.1.5447` 上验证过。更低的版本可用，但设置页会提示「未在该版本上验证」。判断依据是网关 `GET /api/hello` 返回的 `version`。
- **不支持在前方终止 TLS 的 HTTPS 部署**里使用嵌入界面（见第 10 节）。

## 3. 升级前：先备份 pi 的模型配置

m-pi 的配置里 `piAgentDir` 优先于环境变量 `PI_CODING_AGENT_DIR`，两者都没设时是服务账户的 `~/.pi/agent`。**先确认 pi 实际读的是哪个目录**，再备份那个目录下的 `models.json`（文件里可能有明文 API key，备份放在只有服务账户能读的位置）：

```bash
# 以 m-pi 的服务账户执行；把 <agent-dir> 换成上面确认的实际目录
install -m 600 <agent-dir>/models.json ~/models.json.bak-$(date +%F)
```

magpie 首次改写这两个文件前，也会在原目录各存一份 `models.json.before-magpie`、`settings.json.before-magpie`。

旧版 m-pi 写的 `~/.local/state/m-pi/models-state.json` 和 `~/.local/state/m-pi/backups/` 会留在磁盘上，新版不再读取；确认不需要旧备份后可以手动删除。

## 4. 安装 magpie

从 <https://usemagpie.ai> 或 `yetone/magpie-releases` 取对应架构的发行包，放到 `/usr/local/bin/magpie` 并确认可用：

```bash
sudo install -m 755 ./magpie /usr/local/bin/magpie
magpie version        # 期望输出形如 magpie 0.1.5447
```

不需要图形界面：`magpie serve` 是无头网关，加 `--web` 后同进程再提供浏览器管理页。

## 5. 生成并固定页面密钥

管理页的登录靠一个页面密钥（page key），m-pi 的反代要把同一个值注入给 magpie。**必须固定下来**，否则每次重启 magpie 都会换新密钥，m-pi 那边就失效了。

```bash
sudo install -d -m 700 -o <服务账户> /etc/magpie
openssl rand -hex 16 | sudo tee /etc/magpie/page-key >/dev/null   # 32 位十六进制
sudo chown <服务账户>: /etc/magpie/page-key && sudo chmod 600 /etc/magpie/page-key
```

约束：至少 16 个字符，只允许英文字母、数字和 `. _ ~ -`。m-pi 在配置阶段就会校验这一点，含空格、`;` 等字符的值会被拒绝（否则会被拼进 Cookie 后被截断）。

## 6. systemd 单元

`/etc/systemd/system/magpie.service`（替换账户与路径；`MAGPIE_WEB_KEY` 用上一步的文件内容）：

```ini
[Unit]
Description=magpie gateway and admin page
After=network.target

[Service]
User=<服务账户>
Environment=HOME=/home/<服务账户>
Environment=MAGPIE_WEB_KEY=<第 5 步生成的密钥>
ExecStart=/usr/local/bin/magpie serve --web=127.0.0.1:3430
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now magpie
systemctl status magpie --no-pager
```

两个端口：网关 `127.0.0.1:3425`（pi 用），管理页 `127.0.0.1:3430`（m-pi 反代用）。**都只绑回环**，不要对外开放。

## 7. 让 m-pi 认识 magpie

以 m-pi 的服务账户执行，密钥从标准输入给，避免出现在命令参数、shell 历史和 `ps` 里：

```bash
cd /opt/m-pi
npm run set-magpie -- --page-url http://127.0.0.1:3430 --page-key - < /etc/magpie/page-key
sudo systemctl restart m-pi
```

写入的是 `~/.config/m-pi/config.json` 的 `magpie` 段；如果 m-pi 用了 `M_PI_CONFIG` 指定别的路径，这条命令也要带同样的环境变量。

可选字段：

| 字段 | 默认 | 用途 |
|---|---|---|
| `gatewayUrl` | `http://127.0.0.1:3425` | 状态探测（`/api/hello`） |
| `proxyPort` | 主端口 + 1（即 8788） | 反代监听端口 |
| `publicOrigin` | 由请求 Host 推导 | 浏览器访问反代用的 origin，见第 9 节 |

**改完 `magpie` 段必须重启 m-pi**（配置只在启动时读一次）。改 `MAGPIE_WEB_KEY` 后，magpie 和 m-pi 两边都要重启并重新执行 `set-magpie`。

## 8. 验证

```bash
# 1. 网关在线（返回 {"name":"magpie","version":"…"}）
curl -s http://127.0.0.1:3425/api/hello

# 2. 管理页在监听（不带密钥时给登录页或重定向，不应是连接失败）
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3430/

# 3. 反代不认匿名请求：必须 401，不能是 200
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8788/
```

浏览器里逐项确认（用你自己的电脑，不要用服务器上的 curl）：

1. 打开 m-pi → 设置 →「模型与供应商」：能看到 magpie 的界面，配色与 m-pi 一致，标题行显示版本和「在线」。
2. 在 iframe 里加一个 API key 型供应商，**新建一个会话**，模型选择器里出现它的模型。
3. 手机上同一套流程可完成，且任何时候都能点「← 返回会话」。
4. `sudo systemctl stop magpie` 后刷新设置页：显示「magpie 未运行」；已有会话照常可用。再 `start` 回来，点设置页的「刷新 magpie 状态」，必要时点「重新加载 magpie 页面」。
5. `journalctl -u m-pi -n 50`：没有 `magpie` 相关的重复报错。

## 9. 在 magpie 里配模型与裁剪

界面用的是 magpie 自己的，m-pi 不代替它。三件最常做的事：

- **加供应商**：Providers 页 → 加 API key，或用订阅登录。
- **只让 pi 看到其中几个模型**（对应 m-pi 模型选择器里能选到什么）：在 Agents 页的 Pi 行里勾选，或命令行 `magpie visible pi --only-picked`；`magpie models pi` 会说明其他模型为什么没出现。这是 pi 侧真裁剪，TUI 和子代理看到的也一起变少。
- **订阅登录的回调**：magpie 的回调地址固定是 `http://localhost:1455/auth/callback`（或随机回环端口），你在自己电脑上完成授权后那个页面**必然打不开**。把浏览器地址栏里那条完整地址复制下来，粘回 magpie 登录框里的「Callback URL」，点 Finish sign-in 即可在服务器上完成换取。设置页的 iframe 上方常驻这段提示。

## 10. 特殊部署形态

### SSH 隧道

1. 服务端 `~/.config/m-pi/config.json` 的 `host` 设为 `127.0.0.1`。
2. 客户端转发**两个**端口：

   ```bash
   ssh -N -L 18787:127.0.0.1:8787 -L 18788:127.0.0.1:8788 <user>@<server>
   ```

3. 服务端设置 `magpie.publicOrigin` 为 `http://127.0.0.1:18788` 后重启 m-pi。不设的话，iframe 地址会是「请求主机名 + 真实反代端口」，也就是没被转发的 `127.0.0.1:8788`。
4. 浏览器打开 `http://127.0.0.1:18787`。`publicOrigin` 必须与浏览器打开的页面同主机名（这里是 `127.0.0.1`），否则登录 cookie 不会被发送。

### HTTPS / 反向代理终止 TLS

本版本**不支持**在这种部署里使用嵌入界面：反代是明文 HTTP，浏览器会按混合内容拦截 iframe，`Secure` 会话 cookie 也不会随明文请求发送。`secureCookie: true` 时设置页会明确提示「HTTPS 部署暂不支持」，不渲染 iframe；m-pi 的其余功能不受影响。

## 11. 故障排查

| 现象 | 原因与处理 |
|---|---|
| 设置页说「magpie 尚未配置」 | `~/.config/m-pi/config.json` 里没有 `magpie` 段，或改完没重启 m-pi |
| 说「magpie 未运行」 | magpie 没起、`pageUrl` 写错、或端口不是 3430：`systemctl status magpie`、`curl 127.0.0.1:3430/` |
| 说「页面拒绝了代理的页面密钥」 | m-pi 里的 key 与 `MAGPIE_WEB_KEY` 不一致（常见于 magpie 重启后换过 key）：重新 `set-magpie` 并重启 m-pi |
| iframe 显示 502「无法检查的页面响应」 | 上游返回了无法安全检查的 HTML（压缩过或 206 分段），或 HTML 超过 4 MiB 上限。检查 magpie 前面是否有会重压缩的代理 |
| iframe 白屏但状态显示「在线」 | 多为跨主机名访问（用 `publicOrigin` 修正）或浏览器拦了混合内容（见第 10 节） |
| 点「刷新 magpie 状态」一直失败 | 反代进程已退出（日志里会有警告），看 `journalctl -u m-pi`；`proxyPort` 是否被别的进程占用 |
| 新加的模型在选择器里看不到 | pi 进程不重读 `models.json`：新开会话或重连 |
| 老供应商还在、但设置页改不了 | 预期行为：它们在 `models.json` 里由 pi 继续使用，m-pi 只读；要改就在 magpie 里重建或直接编辑文件 |

## 12. 升级、停用与回滚

- **升级 magpie**：替换二进制 → `systemctl restart magpie`。页面密钥若因此变化，重新执行第 7 步。升级后建议重跑一次第 8 节的验证。
- **临时停用**：`systemctl stop magpie` 即可，m-pi 与已有会话不受影响，只是设置页显示不可达。
- **彻底摘掉集成**：删除 `config.json` 里的 `magpie` 段并重启 m-pi（设置页回到「尚未配置」），`systemctl disable --now magpie`。pi 仍按 `models.json` 里 magpie 写下的条目工作；如果要去掉那些条目，用 `.before-magpie` 副本恢复，或在 magpie 里清掉供应商后让它自行改写。
- **回滚 m-pi 本身**：回到接入前的版本即可，旧版会重新接管 `models.json`（旧代码仍在旧提交里），但旧版与 magpie 同时写这个文件会互相打架——回滚时请先停掉 magpie。

## 13. 验收清单

- [ ] `curl 127.0.0.1:3425/api/hello` 返回 `{"name":"magpie",…}`
- [ ] 匿名访问 `http://<主机>:8788/` 返回 401
- [ ] 电脑上设置页 iframe 正常显示，配色与 m-pi 一致
- [ ] 加一个 API key 供应商后，新会话的模型选择器里出现它的模型
- [ ] 订阅登录用「复制回调地址 → 粘回 Callback URL」完成
- [ ] 手机上可完成同一套流程，且能点「← 返回会话」
- [ ] `systemctl stop magpie` 后设置页提示不可达，会话照常
