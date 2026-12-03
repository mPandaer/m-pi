# 供应商与模型交给 magpie，m-pi 只做宿主

- 日期：2026-12-03
- 状态：待批准
- 范围：`client/` 设置页、`src/server/`（删除 `providers/`、新增 `magpie/`）、`src/shared/`
- 取代：`2026-12-02-m-pi-provider-settings-v2-design.md`（v2 全文作废，含 §8 元数据管线、§9 内置供应商、§13 服务端设计）
- 前置阅读：`2026-11-29-m-pi-provider-settings-design.md`（v1，历史）、`docs/acceptance.md`
- Spike 与验证记录：`/opt/magpie_test/README.md`（本机已跑通，见 §8）

## 1. 意图与动机

供应商与模型的管理，m-pi 自己做了两版（v1、v2），越做越重：`src/server/providers/` ~2900 行、
设置页 UI ~2800 行，仍然解不掉三个真实痛点——内置供应商的模型无法裁剪、中转站元数据要靠猜、
订阅型账号（Claude Max / ChatGPT / Copilot）根本进不来。

而同一个人在服务器上已经跑着 **magpie**（yetone/magpie，Go）：它把订阅登录、API key、本地模型、
账号池、额度、目录刷新、以及「每个 agent 只看到哪几个模型」全做完了，并且免费开源。

结论：**m-pi 不再自己管理供应商。** 把 magpie 的配置页嵌进 m-pi 的设置里，写操作全部落在 magpie，
m-pi 只负责宿主：一个反代、一条只读状态、一个 iframe、一层外观对齐。

### 1.1 已完成的 spike（结论不是推演出来的）

本机 `/opt/magpie_test` 已跑起 magpie 0.1.5447 + 一个 60 行反代，实测：

| 验证点 | 结果 |
|---|---|
| magpie 主页面是否允许被 iframe | 允许：无 `X-Frame-Options`、无 `frame-ancestors`（只有 plugin/library 子页有 CSP） |
| 登录 cookie 能否跨端口 | 能：`HttpOnly` + 无 `Domain` + `SameSite=Lax`，端口不参与 same-site 判定；同 host 不同端口的 iframe 带得上 |
| 反代是否需要改写 Origin | 必须：magpie 用 Go 的 `CrossOriginProtection` 要求 `/api/*` 的 Origin 与 Host 同源，不改写全部 403 |
| 主题能否用变量覆盖 | 能：`app.css` 6204 行、1742 处 `var(--…)`；注入一段覆盖 `:root` 变量的 CSS 后实测 `--accent`=`#3574f0`、`--bg`=`#1e1f22` |
| 手机是否可用 | 可用：magpie 自己把侧栏折成底部 Tab 栏，390px 无横向滚动 |
| 有无 WebSocket/SSE | 无，纯 HTTP 轮询，反代不必处理 upgrade |
| OAuth 回调 | 回调固定 `http://localhost:1455/auth/callback`（codex/chatgpt）或 `127.0.0.1:<随机端口>`；magpie 自带「粘贴回调地址」收尾（`POST /api/signin` 响应里 `pasteCallback: true`） |

## 2. 目标

1. 设置页出现「模型与供应商」，内容是 magpie 的配置页，**在手机和电脑上都能操作**。
2. 视觉与 m-pi 的 IDEA Dark 一致到「不像外来的」：颜色由 m-pi 的变量驱动，而不是 fork magpie 的样式表。
3. 单一口令：能进 m-pi 的人才能进这个页面，不需要第二次登录，也不把 magpie 的页面 key 交给浏览器。
4. 手机端任何时候都能回到会话（m-pi 自己的返回入口不能被 iframe 顶掉）。
5. 删掉 m-pi 自己的供应商实现（写盘、接管、备份、内置目录、拉取模型、来源徽章），不留死代码。
6. magpie 不在时优雅降级：设置页说明现状与启动方式，pi 与会话功能完全不受影响。

## 3. 非目标

- 不重写 magpie 的界面（不 fork `app.css`、不改它的 JS）。
- 不代理 magpie 的网关路由（`/v1/*`、`/v1beta/*`）：pi 在本机直接连 `127.0.0.1:3425`，绕一层没有收益。
- 不实现 magpie 的 `Agents` 行、路由组、额度转移等任何业务逻辑。
- 不在 m-pi 里做「模型裁剪」开关：它是 magpie 的 `visible` / 勾选功能，m-pi 只展示结果。
- 不写 `models.json` / `settings.json`（pi 的这两个文件完全交给 magpie 和 pi 自己）。
- 不做 magpie 的升级/安装管理（用户自己装、自己升）。
- **不做 TLS-only 部署与 SSH 隧道的开箱支持**：本轮按明文局域网访问验收（§8.1.1）；隧道只需客户端多一条 `-L`（写进部署文档），反向代理终止 TLS 的部署给出显式 `notice` 而不渲染 iframe。

## 4. 反目标

- 两个写者同时改 `models.json`，把 pi 的 provider 配置改坏。
- 把 magpie 的 page key 放进浏览器地址栏、日志或前端的任何响应里。
- 反代用路径前缀（`/magpie/`）实现，靠改写 magpie 的 JS 绝对路径 `/api/…` 让它工作。
- magpie 不在时设置页整页报错，或让「模型选择器」跟着坏。
- 手机上打开设置后回不到会话。

## 5. 约束

1. **pi 是内核**：m-pi 不重写模型接入。改造后 m-pi 对模型配置**只读**。
2. **不新增运行时依赖**：反代用 Node 内置 `http`，主题用 m-pi 自己的 CSS 变量。前端允许引入 Radix 无样式原语（当前需求里没有必须用的场景，本轮不引）。
3. **单一口令**：反代必须复用 m-pi 的会话 cookie 校验，不能另开一道没有认证的口子。
4. **magpie 只绑回环**：`magpie serve --web=127.0.0.1:3430`；局域网里只有 m-pi 的反代端口。
5. **降级不静默**：magpie 不可达、key 不对、版本不兼容，都要在界面上说清楚是什么问题。
6. 现有会话协议（V2 Snapshot + Patch）与 pi 的所有交互不变。

## 6. 已定决策

| # | 决策 | 来源 |
|---|---|---|
| 1 | 用 magpie 做供应商与模型的唯一管理者，m-pi 只留宿主 | 本次对话 |
| 2 | 嵌入方式：**同 host、独立端口的透明反代 + iframe**，不做路径前缀改写 | spike（§8.2） |
| 3 | 保留双层导航（m-pi 侧栏 + magpie 自己的侧栏/底部 Tab） | 本次对话 |
| 4 | 外观：注入 CSS 变量映射，不 fork magpie 的样式表 | spike（§8.4） |
| 5 | OAuth 走 magpie 自带的「粘贴回调地址」，m-pi 只负责在界面上用中文说清这一步 | spike（§8.6） |
| 6 | page key 只存在于 m-pi 服务端：反代注入 cookie，浏览器全程看不到 | 本次对话 |
| 7 | `models.json` 归 magpie 与 pi，m-pi 放弃一切写盘、接管、备份 | 本次对话 |
| 8 | 删除 `src/server/providers/` 全部与设置页的供应商 UI | 本次对话 |
| 9 | 手机端 m-pi 自己的返回入口常驻（`SettingsShell` 的窄屏头部），iframe 只占剩余高度 | 本次对话 |
| 10 | magpie 集成是**可选**的：未配置时设置页显示说明，不影响 pi 与会话 | 本文件（builder 前的判断） |

## 7. 方案比较

### 7.1 怎么把 magpie 的配置页放进 m-pi

- **A（选中）同 host 独立端口反代 + iframe。** 反代把 `0.0.0.0:<proxyPort>` 的请求原样转给
  `127.0.0.1:3430`，补上认证 cookie、改写 `Origin`/`Referer`、在 HTML 里注入主题。
  页面里的相对路径与绝对路径 `/api/…` 全部保持不变。
- B 路径前缀反代（`/magpie/`）。同源、CSP 不用改，但 magpie 的 `api()` 是 `fetch("/api/" + path)`，
  `app.js` 里另有十余处 `/api/...` 字面量：必须改写它的 JS 资源，或注入 `<base>` + 运行时钩子。
  脆弱，且每次 magpie 发版都要复核 → 弃。
- C 用 magpie 的内部 `/api/*` 自己写一套 UI。样式天然一致，但要重写 OAuth 向导、插件、账号池、
  路由组、额度：等于重写 magpie 一半前端，且绑定未文档化的内部 API → 弃。
- D 不嵌，只在新标签页打开 magpie。零成本，但用户明确要求「不要分开配置」→ 弃。

选 A。代价只有两条：多一个监听端口；m-pi 的 CSP 需要为这个端口放开 `frame-src`。

### 7.2 主题怎么对齐

- **A（选中）只覆盖 CSS 变量。** magpie 的 `app.css` 是变量驱动的（6204 行、1742 处 `var()`），
  注入一段 `:root[data-theme="dark"]` 覆盖即可。上游改版只要变量名不变就自动跟随。
- B fork `app.css` 改成 IDEA Dark。观感最彻底，但等于长期维护一个前端 fork → 弃。
- C 不套主题，接受 magpie 的深色。观感割裂，用户要求对齐 → 弃。

选 A。变量缺失时的回退是 magpie 自带的深色主题，不会变成不可读。

### 7.3 认证

- **A（选中）复用 m-pi 的会话 cookie。** cookie 是 host 级的、不带端口，浏览器访问反代端口时会自动带上
  `m_pi_session`；反代用 `verifySessionToken` 校验，未登录返回 401 页面。
- B 反代不认证，只靠 magpie 自己的 page key。等于把管理面直接开给局域网 → 弃。
- C 反代自己再做一个口令。多一道登录，违背「单一口令」→ 弃。

## 8. 详细设计

### 8.1 配置

`~/.config/m-pi/config.json` 新增可选字段：

```json
{
  "magpie": {
    "pageUrl": "http://127.0.0.1:3430",
    "pageKey": "…",
    "gatewayUrl": "http://127.0.0.1:3425",
    "proxyPort": 8788,
    "publicOrigin": null
  }
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `pageUrl` | 是 | magpie 的页面地址，只能是回环或私网 http(s)；服务端用它做上游 |
| `pageKey` | 是 | `MAGPIE_WEB_KEY` 的值；匹配 `^[A-Za-z0-9._~-]{16,}$`；**只存在服务端** |
| `gatewayUrl` | 否 | 默认 `http://127.0.0.1:3425`；用于状态探测 |
| `proxyPort` | 否 | 默认主端口 + 1；反代监听端口 |
| `publicOrigin` | 否 | 浏览器访问反代用的 scheme + host + port；缺省时按请求的 `Host` 推导。**host 必须与访问 m-pi 的 host 相同**（见下） |

校验规则（`config.ts`）：URL 可解析且 scheme 为 http(s)；`pageKey` 匹配 `^[A-Za-z0-9._~-]{16,}$`；`proxyPort` 1–65535 且不等于主端口；`magpie` 缺省或为 `null` 时视为「未配置」，全部功能降级。

**`publicOrigin` 只允许换 scheme 与端口，不允许换主机名。** 反代复用 m-pi 的 `m_pi_session` cookie，它是 `HttpOnly`、无 `Domain`、`SameSite=Lax`：

- 同 host 不同端口 = same-site，cookie 会随 iframe 请求发出（spike 已验证）；
- 不同 hostname = cross-site 子资源，浏览器**不发** Lax cookie，反代会 401 每一个请求。

要在不同主机名下工作，就得把会话 cookie 改成 `SameSite=None; Secure`（等于把 m-pi 的登录 cookie 变成第三方 cookie，还会被 Safari/Chrome 的第三方 cookie 策略拦）。这不在本次范围内：配置校验时如果 `publicOrigin` 与 m-pi 的访问 host 不同，`GET /api/magpie` 返回 `notice` 说明不支持，而不是让用户面对一个空白的 iframe。

### 8.1.1 支持的访问方式（与 `docs/deploy.md` 对齐）

**本轮以甲为准，并按甲验收**：浏览器直连 `http://<服务器地址>:8787`，反代在同 host 的 `:8788`。

| 访问方式 | 反代是否可用 | 说明 |
|---|---|---|
| 局域网/内网 `http://<host>:8787` | ✅ | 现状部署形态；反代在 `http://<host>:8788` |
| SSH 隧道（`ssh -L 18787:127.0.0.1:8787`） | ⚠️ 需多加一条 | 客户端浏览器里 `Host` 是 `localhost`，`embedUrl` 会变成 `localhost:8788`，指向用户自己的机器。必须在部署文档里写成两条：`-L 18787:127.0.0.1:8787 -L 18788:127.0.0.1:8788`，并由设置页把 `embedUrl` 原样显示出来，方便用户自己补 |
| 反向代理终止 TLS（`secureCookie: true`） | ❌ 本次不支持 | 反代是明文 http 端口：浏览器会按混合内容拦掉 iframe，而且收不到 `Secure` 会话 cookie。`GET /api/magpie` 对这种部署（`config.secureCookie === true`）直接返回 `notice`：「当前是 HTTPS 部署，magpie 嵌入暂不支持」，不渲染 iframe，pi 与会话不受影响 |

设置口令的 CLI 一并扩展，写入同一份 `config.json`（权限 `0600`）。通过 npm 运行时用
`npm run set-magpie -- --page-url http://127.0.0.1:3430 --page-key - < /path/to/page-key`，从标准输入读取 key，避免 npm 在脚本输出或调试日志中记录 key。不要把实际 key 放在 npm 参数中。
直接调用 `m-pi set-magpie` 时仍支持 `--page-key <key>`，但参数可能出现在 shell 历史或进程列表中。

### 8.2 反代（`src/server/magpie/proxy.ts`）

独立 Fastify 实例，监听 `0.0.0.0:<proxyPort>`：

1. **认证**：`preHandler` 校验 `m_pi_session`（复用 `auth.ts` 的 `verifySessionToken`，`now` 由依赖注入）。
   未登录 → 返回一张自带样式的 401 页面（不重定向到 `/`，因为 `/` 在另一个端口）。
2. **上游转发**：`http.request`，保留 method/path/query/body。
   - 复制除 hop-by-hop 之外的请求头；
   - `Host` 改为上游的 `host:port`；
   - `Origin`→`http://127.0.0.1:<port>`，`Referer`→同源根路径（magpie 的 `CrossOriginProtection` 要求）；
   - 补 `Cookie: magpie_web_<upstreamPort>=<pageKey>`（浏览器已有就不覆盖）；
   - 去掉 `Accept-Encoding`，避免要解压才能注入 HTML。
3. **响应**：
   - 所有响应体流式检查页面密钥的原文、URL 编码和 JSON 转义形式。命中时，若尚未发送响应头则返回通用 502，否则断开客户端和上游。不转发无法直接检查的压缩响应体。
   - `text/html` 最多缓冲 4 MiB。将 `<link rel="stylesheet" href="/__mpi/theme.css">` 放在 `</head>` 前，重算 `content-length`。超过上限返回 502。
   - 其他响应检查通过后逐字节透传。
4. **本地路由**：`GET /__mpi/theme.css` 返回由 m-pi 生成的变量映射（见 §8.3）。有意省略 `GET /__mpi/health`，状态层直接探测上游。
5. **错误**：上游不可达 → 502 页面，写明「magpie 未运行」与启动命令；上游返回 401/403 → 透传，但页面顶部由 m-pi 的前端另外提示 key 可能过期。
6. **生命周期**：绑定失败（端口被占、权限不足）**不能让 m-pi 启动失败**——记录一条诊断、关闭反代、`GET /api/magpie` 返回 `notice`，pi 与会话照常工作。配置在启动时读一次，所以改 `magpie` 段需要重启 m-pi，设置页要写明这一点。

不做：gzip 透传（上游被要求不压缩）、Range、302 的 Location 改写（magpie 的重定向都是同源相对或绝对到自己的页面端口——**待实现时用 e2e 确认**，若出现绝对跳回 `3430`，在响应头里把 Location 的 host 换成本次请求的 host）。

### 8.3 主题（`src/server/magpie/theme.ts`）

生成一段 CSS 字符串（不进 `dist/client`，由服务端持有，便于单测断言）：

```css
:root[data-theme="dark"] { --bg:#1e1f22; --card:#25262a; --card-2:#2b2d30; … }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { … 同一组 … } }
```

映射表（m-pi 变量 → magpie 变量）：`canvas`→`--bg`、`surface`→`--card`、`sidebar`→`--card-2`、
`raised`→`--pill`、`hover`→`--pill-hover`、`border`→`--line`、`strong`→`--fg`、`text`→`--fg-2`、
`muted`→`--muted`、`focus`→`--accent`、`selected`→`--sel`/`--accent-soft`。另外对齐 `--font`/`--code`。
主题仅映射变量，有意省略独立的焦点环规则。iframe 的 `src` 带 `?theme=dark`，保证浏览器是浅色主题时也是深色。

### 8.4 状态接口（`GET /api/magpie`）

```ts
export interface MagpieStatus {
  /** 配置了 magpie 才为 true；false 时其余字段为空。 */
  configured: boolean;
  /** 页面端口可达（`GET pageUrl/` 得到 200/30x）。 */
  pageReachable: boolean;
  /** 网关可达且有版本（`GET gatewayUrl/api/hello` → `{name:"magpie",version}`）。 */
  gatewayReachable: boolean;
  version?: string;
  /** 反代是否真的在监听（绑定失败时为 false）。 */
  proxyListening: boolean;
  /** 浏览器要 iframe 的地址，服务端按 publicOrigin 或请求 Host + proxyPort 拼好。 */
  embedUrl?: string;
  /** 需要用户处理的一句话，例如「magpie 未运行」「页面 key 可能已过期」「HTTPS 部署暂不支持」。 */
  notice?: string;
}
```

- 探测超时 2s，两个探测并行；失败不抛错，转成字段。
- **不做硬性版本门槛**：只把 `version` 显示出来。低于 spike 验证过的 `0.1.5447` 时附一句「未在该版本上验证」，不阻止使用。magpie 的迭代很快，硬门槛只会制造无谓的阻塞。
- 不探测 pi 的模型清单：模型选择器本来就来自 `get_available_models`，无需重复问。

### 8.5 前端

`SettingsShell`（保留，改造）：

- 桌面：左侧竖直 Tab 保留，Tab 项改为「模型与供应商」（迁移 v2 设计里已实现的 IDEA Dark 样式）。
- 窄屏：头部保留 `← 返回会话` + 标题，**始终渲染**（这是手机上唯一的返回入口）；`main` 用
  `100dvh - 头部高度`，避让 `env(safe-area-inset-bottom)`。

新增 `components/settings/MagpieSettings.tsx`：

```
┌ 模型与供应商 ──────────────────── magpie 0.1.5447 · 在线 · [在新标签页打开 ↗] ┐
│ 从别的电脑登录订阅时：授权后浏览器会停在打不开的 localhost 地址，     │
│ 这是正常的——复制那条完整地址，粘回 magpie 的「Callback URL」框。      │
├──────────────────────────────────────────────────────────────────────┤
│  <iframe src={embedUrl} title="magpie 供应商与模型" />                │
└──────────────────────────────────────────────────────────────────────┘
```

- 未配置：不渲染 iframe，显示一段说明 + 配置示例（含 `magpie serve --web`、`MAGPIE_WEB_KEY`、改完要重启 m-pi）。
- 已配置但不可达：显示 `notice` 与重试按钮，保留 iframe（它会显示反代的 502 页面）。
- `notice` 为「HTTPS 部署暂不支持」时：不渲染 iframe，只显示说明。没有可用的 `embedUrl` 时隐藏「在新标签页打开」。
- OAuth 提示条常驻在 iframe 上方（用户要求：点登录之前就能看到），桌面与手机同一位置。
- 有 `embedUrl` 时在头部显示「在新标签页打开」：既是 OAuth 弹窗被浏览器拦时的退路（§11.2），也是 tunnels 场景下用户自己排查 `embedUrl` 的入口（§8.1.1）。手机上缩成一个图标按钮，保留无障碍名。
- **不做浏览器侧的健康检测**（那要把 `connect-src` 放宽到反代源并给反代加 CORS）。状态从不可达恢复时自动重载 iframe，头部也可手动「重新加载 magpie 页面」。
- 加载失败不阻塞设置页的其它内容；`iframe` 不设 `sandbox`（magpie 需要弹窗做 OAuth）。

### 8.6 CSP 与 iframe

`app.ts` 现在的 CSP 含 `default-src 'self'`（`frame-src` 回落到它）与 `frame-ancestors 'none'`。
发送 HTML 时按请求 `Host` 动态拼接：

```
frame-src http://<hostname>:<proxyPort>
```

- CSP 与状态接口共用嵌入资格判定，反代先于主站绑定。没有可用的 `embedUrl` 时保持 `default-src 'self'`。
- `hostname` 取请求 `Host` 去掉端口。配置同主机的 `publicOrigin` 时只允许该 origin，CSP 不使用通配。

### 8.7 删除与保留

| 删除 | 说明 |
|---|---|
| `src/server/providers/`（11 个文件，~2900 行） | 全部：`service` `schema` `fetch` `catalog` `normalize` `models-file` `state` `paths` `probe` `pi-catalog` `builtin-meta` |
| `src/server/routes/providers.ts`（297 行） | 换成 `routes/magpie.ts`（§8.4 一条 GET） |
| `client/src/components/settings/` 下 12 个文件 | `ProviderSettings` `ProviderList` `ProviderDetail` `ProviderForm` `AddProviderFlow` `ModelRow` `ModelCandidates` `BuiltinProviders` `BuiltinProviderDetail` `TakeoverDialog` `SourceBadge` `slug` |
| `src/shared/providers.ts` | 换成 `src/shared/magpie.ts`（`MagpieStatus`） |
| 相关单测与 e2e（`tests/providers*`、e2e 里的假供应商上游、接管/备份用例） | 同步删除，新增反代与嵌入用例 |
| `docs/handoff-2026-11-29-provider-settings.md` | 内容已被取代 |

| 保留 | 原因 |
|---|---|
| `routes/sessions.ts` 的 `GET /api/sessions/:id/model-state` | 仍需要 provider 显示名；改为读 `models.json` 的 `providers[].name`（**只读、无状态文件、无哈希**），失败返回空表 |
| `client/src/components/ModelPicker.tsx` 与 `model-picker/` | 模型选择器与本次改动无关；`managed` 标记永远为 false，排序逻辑不变 |
| `SettingsShell.tsx` | 改造为宿主壳（§8.5） |

### 8.8 数据所有权（写进文档与 AGENTS.md）

```
~/.pi/agent/models.json      ← magpie 与用户；m-pi 只读
~/.pi/agent/settings.json    ← pi 与 magpie；m-pi 只读
~/.pi/agent/auth.json        ← pi；m-pi 不碰
~/.local/state/m-pi/*        ← 只剩 models-state.json 之外的东西（该文件随 providers 模块一起删除）
~/.config/m-pi/config.json   ← m-pi（新增 magpie 段）
```

`models-state.json`（指纹、`kinds`、来源）随模块删除；已有文件保留在磁盘上不清理（无引用的孤儿文件，§16 风险 4）。

### 8.9 升级时已有的供应商（m-pi 写进去的那些）

旧版 m-pi 往 `models.json` 写过 `providers.<id>`（含明文 `apiKey` 与 `models[]`）。改造后：

- **这些条目不会丢**。magpie 只编辑自己那一段（`theirsKept(path, "providers.magpie", …)`，见上游 `internal/agent/agents.go:841-863`），首次写盘前还会把 `models.json`/`settings.json` 拷成 `.before-magpie`。所以旧条目继续留在文件里，pi 照常能用，模型选择器里仍然看得到。
- **m-pi 不再能改它们**。设置页显示可关闭的说明，关闭后在当前浏览器中记住：「原有 N 个供应商仍在 models.json 里（pi 继续可用）；要修改它们，在 magpie 里重建，或直接编辑该文件」。统计 N 的方式：只读解析 `models.json`，数 `providers` 里除 `magpie` 以外的条目。
- 部署文档写一句：升级前可手动备份 pi 实际使用的 `models.json`（magpie 的 `.before-magpie` 也能充当这个备份）。

## 9. 测试与验收

### 9.1 单元（Vitest）

- `config`：`magpie` 缺省/`null`/合法/`pageKey` 太短/`pageUrl` 非 http/`proxyPort` 撞主端口。
- `magpie` 状态：`publicOrigin` 的 host 与访问 host 不同 → `notice`；`secureCookie: true` → `notice` 且不返回 `embedUrl`；代理绑定失败 → `proxyListening: false` + `notice`，且 `buildApp` 不抛错。
- `models.json` 只读统计：旧条目计数排除 `magpie`；文件缺失/非法时返回 0 而不报错。
- `theme`：生成的 CSS 含约定的 12 个变量映射，且不含 `!important`。
- `proxy`（注入假上游 http server）：
  - 带上 cookie 与改写后的 `Origin`；
  - HTML 里注入 `<link>`；非 HTML 原样透传；
  - 未登录 → 401；
  - 上游不可达 → 502 且文案含「magpie 未运行」；
  - 已有 `magpie_web_<port>` cookie 时不覆盖。
- `magpie` 状态接口：上游 200/连接拒绝/超时三种情况分别映射到字段。

### 9.2 客户端（RTL）

- 未配置：渲染说明与配置示例，不渲染 iframe。
- 已配置：iframe 的 `src` 等于 `embedUrl`，OAuth 提示条可见。
- 窄屏：`← 返回会话` 存在且可点击（回归用户反馈）。

### 9.3 Playwright

- e2e 起一个假 magpie（同一个 Node 服务，`/` 返回带 `</head>` 的 HTML、`/api/state` 返回 JSON、
  校验 `Cookie` 里有 `magpie_web_<port>=<key>`）：登录 m-pi → 设置 → iframe 内容出现 → 网络请求全部 200。
- 假 magpie 关掉：显示 `notice`，pi 侧新建会话与模型选择器仍工作。
- `secureCookie: true` 的配置：设置页不渲染 iframe，显示「HTTPS 部署暂不支持」；`models.json` 里的旧供应商计数说明可见。
- 390px：设置页头部固定、`← 返回会话` 可点、页面无横向滚动。
- CSP：设置页响应头含 `frame-src http://<host>:<proxyPort>`。

### 9.4 真机验收（用户在服务器 + 笔记本 + 手机确认）

1. 电脑上打开 m-pi → 设置 →「模型与供应商」：iframe 正常显示、配色与 m-pi 一致。
2. 在 iframe 里加一个 API key 供应商，**新建一个会话**时模型出现在模型选择器里（运行中的 pi 进程不会重读 `models.json`，见 §11.6）。
3. 加一个订阅账号：授权后回调页打不开 → 复制地址 → 粘回 Callback URL → 完成登录。
4. 手机上同一套流程可完成，且任何时候都能点「← 返回会话」。
5. 停掉 magpie：设置页显示不可达；已存在的会话与模型选择器仍照常工作。

## 10. 迁移与文档

- `AGENTS.md`：目录表删掉 `src/server/providers/`、加 `src/server/magpie/`；「依赖下限」加一句
  「供应商与模型由 magpie 管理（可选）；未安装时设置页显示说明」；命令一节加 `npm run set-magpie`。
- `docs/superpowers/specs/2026-12-02-m-pi-provider-settings-v2-design.md` 顶部加一行「已废弃，见 2026-12-03」。
- `docs/deploy.md`：新增 magpie 的 systemd 单元样例（`magpie serve --web=127.0.0.1:3430`、
  `Environment=MAGPIE_WEB_KEY=…`），以及 `m-pi set-magpie` 的配置步骤。
- `docs/acceptance.md`：把原「供应商设置」相关条目替换为 §9.4 的五条。

## 11. 风险与未决

1. **magpie 前端改版**：CSS 变量名或登录 cookie 名（`magpie_web_<port>`）变化会让主题或认证失效。
   缓解：主题失效只退回 magpie 自带深色，不会不可读；cookie 名放进配置项 `pageCookieName`（默认按端口推导），
   并在 e2e 里对假上游断言；升级 magpie 后跑一次 `npm run test:e2e` 与真机验收。
2. **iframe 里的 OAuth**：登录会 `window.open` 或整页跳转到厂商站点。整页跳转没问题；`window.open`
   在 iframe 里默认允许（我们不设 `sandbox`），但可能被浏览器弹窗策略拦。缓解：若验收发现被拦，
   把登录动作改为「在新标签页打开 magpie 页面」（`embedUrl` 已经在手，改动很小）。
3. **反代的健壮性**：目前的设计不做 gzip、不做 Range、不改写 302 的 Location（除 §8.2 第 5 条的兜底）。
   若 magpie 某个页面依赖这些（例如导出大文件），需要补。缓实现时用 e2e 覆盖「页面 + 主要 GET/POST」，
   发现依赖再补，不提前做。
4. **孤儿文件**：`~/.local/state/m-pi/models-state.json` 与旧的 `backups/` 目录删除模块后不再被引用。
   保留不清理（里面可能有用户配置的历史副本），在部署文档里说明可以手动删除。
5. **安全边界变化**：能登录 m-pi 的人能改 magpie 的全部供应商与密钥。这是「一个地方配置」的必然结果，
   写进 `docs/deploy.md` 的安全说明；反代端口不要在没有 m-pi 认证的情况下另外暴露。
6. **配置刷新不即时（已实测）**：pi 在进程启动时构建模型注册表，运行中的进程不会重读 `models.json`。实测：先启动 `pi --mode rpc`，在它运行期间往 `models.json` 加一个自定义供应商，再调 `get_available_models`，新供应商不出现。所以验收口径是「**新会话或重连后**出现」，而不是「立刻」。缓解：从设置页返回时刷新一次 `model-state`，设置页持续提示「新模型会在新会话或重连后出现在模型选择器中」；不做自动重启会话。

## 12. 实施顺序（供写 plan 参考）

1. `config.ts` 加 `magpie` 段与校验 + `npm run set-magpie`。
2. `src/server/magpie/{proxy,theme,status}.ts` + `routes/magpie.ts` + `app.ts` 接线（含 CSP）。
3. 单测：config / theme / proxy（假上游）。
4. 前端：`SettingsShell` 改造 + `MagpieSettings`（含窄屏返回、在新标签页打开、旧供应商一次性说明）。
5. 删除 `providers/`、旧设置页与相关测试；`sessions.ts` 的 provider 名字改为只读读取。
6. e2e：假 magpie、离线降级、390px、CSP。
7. 部署文档与 `AGENTS.md`；真机验收。
