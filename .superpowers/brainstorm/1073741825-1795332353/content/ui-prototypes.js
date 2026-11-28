/* m-pi UI prototypes — data + rendering */

const DATA = {
  projects: [
    {
      id: 'opencode-plus', name: 'opencode-plus', path: '/home/me/projects/opencode-plus',
      sessions: [
        { id: 'login', title: '重构登录模块', status: 'running', updated: '刚刚', rich: true },
        { id: 'ci', title: '修复 CI 构建', status: 'unread', updated: '12 分钟前', file: 'scripts/build.ts', blurb: 'CI 在 Linux 上因为路径大小写失败，已经定位到 `scripts/build.ts`；修复补丁在等下一次构建。' },
        { id: 'rpc-tests', title: '补全 RPC 客户端测试', status: 'read', updated: '1 小时前', file: 'src/shared/jsonl.test.ts', blurb: '补了 JSONL 分帧的 6 个边界用例，覆盖 CRLF、CR 和 JSON 字符串里的 U+2028。' },
      ],
    },
    {
      id: 'ai-agent-learning', name: 'ai-agent-learning', path: '/home/me/projects/ai-agent-learning',
      sessions: [
        { id: 'loop', title: '梳理 agent 循环', status: 'read', updated: '昨天', file: 'src/agent/loop.ts', blurb: 'agent 循环的入口在 `runAgent()`，下一步可以看工具调度和事件归约。' },
        { id: 'mcp', title: '调研 MCP 工具接入', status: 'running', updated: '3 分钟前', file: '.pi/mcp.json', blurb: 'MCP server 的配置在 `.pi/mcp.json`，先确认项目信任状态和启动顺序。' },
      ],
    },
    {
      id: 'tools', name: 'tools', path: '/home/me/projects/tools',
      sessions: [
        { id: 'deploy', title: '整理部署脚本', status: 'unread', updated: '昨天', file: 'deploy/install.sh', blurb: '部署脚本还差 systemd 单元、数据备份和升级步骤；其余已经整理完。' },
      ],
    },
  ],
};

const MODELS = ['deepseek-v4.1-flash', 'claude-sonnet-5-5', 'magpie-local'];
const THINK = [['off', '关'], ['low', '低'], ['medium', '中'], ['high', '高']];

const ICON_SEND = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 13V3M4 7l4-4 4 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_STOP = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"/></svg>';
const FOLDER_ICON = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true"><path d="M1.5 4.5A1.5 1.5 0 0 1 3 3h3l1.5 1.5H13A1.5 1.5 0 0 1 14.5 6v6A1.5 1.5 0 0 1 13 13.5H3A1.5 1.5 0 0 1 1.5 12V4.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>';
const EMPTY_ICON = '<svg viewBox="0 0 20 20" width="20" height="20" fill="none" aria-hidden="true"><path d="M2.5 5.5A1.5 1.5 0 0 1 4 4h4l2 2h6A1.5 1.5 0 0 1 17.5 7.5v7A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5v-9Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>';
const SUN_ICON = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="3" stroke="currentColor" stroke-width="1.3"/><path d="M8 1.5v1.2M8 13.3v1.2M1.5 8h1.2M13.3 8h1.2M3.4 3.4l.85.85M11.75 11.75l.85.85M12.6 3.4l-.85.85M4.25 11.75l-.85.85" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>';
const MOON_ICON = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13 9.4A5.4 5.4 0 0 1 6.6 3a5.4 5.4 0 1 0 6.4 6.4Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>';

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function md(s) {
  return esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');
}
function code(s) {
  return '<pre class="code">' + esc(s) + '</pre>';
}
function modelLabel(m) { return m; }
function thinkLabel(t) { const hit = THINK.find(x => x[0] === t); return hit ? hit[1] : t; }
function brandSub(v) { return v === 'A' ? 'WEB CONSOLE' : v === 'B' ? 'Agent 工作台' : 'SESSION CONTROL'; }
function findSession(id) {
  for (const p of DATA.projects) {
    const s = p.sessions.find(x => x.id === id);
    if (s) return { p, s };
  }
  return { p: DATA.projects[0], s: DATA.projects[0].sessions[0] };
}
function statusLabel(status) {
  return status === 'running' ? '运行中' : status === 'unread' ? '已完成 · 未读' : '已完成';
}

function sidebarInnerHTML(v) {
  const st = states[v];
  const groups = DATA.projects.map(p => {
    const running = p.sessions.filter(s => st.status[s.id] === 'running').length;
    const unread = p.sessions.filter(s => st.status[s.id] === 'unread').length;
    const activeProject = p.sessions.some(s => s.id === st.selected);
    const collapsed = st.collapsed.has(p.id);
    const counts = [
      running ? `<span class="count running" title="运行中">${running}</span>` : '',
      unread ? `<span class="count unread" title="未读">${unread}</span>` : '',
    ].join('');
    return `<div class="proj ${collapsed ? 'collapsed' : ''} ${activeProject ? 'active-project' : ''}" data-proj="${p.id}">
      <button class="proj-head" title="${esc(p.path)}">
        <span class="proj-chev">▸</span>
        <span class="proj-folder">${FOLDER_ICON}</span>
        <span class="proj-name">${esc(p.name)}</span>
        <span class="proj-counts">${counts}</span>
        <span class="proj-add" title="新建会话">＋</span>
      </button>
      <div class="sess-wrap">
        <div class="sess-list">
          ${p.sessions.length ? p.sessions.map(s => {
            const status = st.status[s.id];
            const pending = (st.pending[s.id] || []).length > 0;
            return `<button class="sess ${status} ${s.id === st.selected ? 'active' : ''} ${pending ? 'pending' : ''}" data-session="${s.id}">
              <span class="dot ${status}"></span>
              <span class="sess-title">${esc(s.title)}</span>
              ${pending ? '<span class="sess-flag">待确认</span>' : `<span class="sess-time">${esc(s.updated)}</span>`}
            </button>`;
          }).join('') : '<div class="proj-empty">还没有会话 · 点 ＋ 新建</div>'}
        </div>
      </div>
    </div>`;
  }).join('');

  return `<div class="side-head">
      <div class="brand-row">
        <span class="logo">π</span>
        <div class="brand">m-pi<span class="brand-sub">${brandSub(v)}</span></div>
      </div>
    </div>
    <div class="side-scroll">
      <div class="side-label">项目 <span>${DATA.projects.length}</span></div>
      ${groups}
    </div>
    <div class="side-foot">
      <button class="add-proj">＋ 添加项目…</button>
      <button class="theme-btn" data-theme-toggle title="${theme === 'dark' ? '切换到日间' : '切换到夜间'}">${theme === 'dark' ? SUN_ICON : MOON_ICON}</button>
      <div class="add-pop">
        <label>服务器上的绝对路径</label>
        <input class="add-path" placeholder="/home/me/projects/new-project" autocomplete="off" spellcheck="false">
        <div class="pop-actions">
          <button class="btn" data-add-cancel>取消</button>
          <button class="btn primary" data-add-submit>添加</button>
        </div>
      </div>
    </div>`;
}

function headerInnerHTML(v) {
  const st = states[v];
  const { p, s } = findSession(st.selected);
  const status = st.status[s.id];
  const runSummary = st.selected === 'login'
    ? (status === 'running' ? 'RUN 02 · 2 STEPS · 6.1S' : 'RUN 02 · DONE')
    : (status === 'running' ? 'RUN 01 · RUNNING' : 'RUN 01 · DONE');
  return `<div class="head-main">
      <div class="head-title-row">
        <h1 class="head-title">${esc(s.title)}</h1>
        <span class="status-pill ${status}"><span class="dot ${status}"></span>${statusLabel(status)}</span>
        <span class="run-summary">${runSummary}</span>
      </div>
      <div class="head-path">${esc(p.path)}</div>
    </div>
    <div class="head-actions">
      ${status === 'running' ? '<button class="stop-btn" data-action="stop"><span class="stop-square"></span>停止</button>' : ''}
      <div class="head-menu">
        <button class="icon-btn" data-head-menu title="更多">⋯</button>
        <div class="menu-pop">
          <button data-menu="rename">重命名会话</button>
          <button data-menu="copy">复制项目路径</button>
          <button class="danger" data-menu="close">关闭进程</button>
        </div>
      </div>
    </div>`;
}

function richTranscript(status) {
  const running = status === 'running';
  return `<div class="msg user">
      <span class="msg-avatar">你</span>
      <div class="msg-main">
        <div class="msg-body">把登录模块的 token 刷新逻辑抽成独立函数，并补上失败重试。改完跑一下相关测试。</div>
        <div class="msg-meta">14:02</div>
      </div>
    </div>

    <div class="turn complete" data-run="01">
      <div class="turn-head"><span class="run-chip">RUN 01</span><span>4 steps</span><span>12.4s</span><span class="run-state done">DONE</span></div>
      <div class="thinking">
        <button class="think-toggle"><span class="think-chev">▸</span> 思考过程</button>
        <div class="think-body">先确认现在的刷新逻辑散落在哪些地方，再看测试怎么写的。</div>
      </div>
      <div class="block tool" data-kind="read">
        <button class="tool-head"><span class="tool-badge read">READ</span><span class="tool-name">src/auth/session.ts</span><span class="tool-meta">42 行 · 0.3s</span><span class="chev">▸</span></button>
        <div class="tool-body">${code("export async function refreshToken() {\n  const res = await fetch('/api/refresh', { method: 'POST' })\n  if (!res.ok) throw new Error('refresh failed')\n  return res.json()\n}")}</div>
      </div>
      <div class="block tool" data-kind="bash">
        <button class="tool-head"><span class="tool-badge bash">BASH</span><span class="tool-name">rg "refreshToken" -n src</span><span class="tool-meta">0.2s · 完成</span><span class="chev">▸</span></button>
        <div class="tool-body">${code("src/auth/session.ts:18:export async function refreshToken()\nsrc/http/client.ts:64:  await refreshToken()\nsrc/auth/session.test.ts:22:describe('refreshToken', ...)")}</div>
      </div>
      <div class="block text-block">刷新逻辑目前分散在 <code>session.ts</code> 和 <code>http.ts</code> 两处，重试只覆盖了网络错误。我先把它们收敛到一个函数，再加指数退避。</div>
      <div class="block diff">
        <div class="diff-head"><span class="diff-file">src/auth/session.ts</span><span class="diff-stat"><span class="plus">+9</span> <span class="minus">−5</span></span></div>
        <div class="diff-body">
          <div class="diff-line del"><span class="ln">18</span>-export async function refreshToken() {</div>
          <div class="diff-line del"><span class="ln">19</span>-  const res = await fetch('/api/refresh', { method: 'POST' })</div>
          <div class="diff-line del"><span class="ln">20</span>-  if (!res.ok) throw new Error('refresh failed')</div>
          <div class="diff-line del"><span class="ln">21</span>-  return res.json()</div>
          <div class="diff-line del"><span class="ln">22</span>-}</div>
          <div class="diff-line add"><span class="ln">18</span>+export async function refreshToken(attempt = 0): Promise&lt;TokenPair&gt; {</div>
          <div class="diff-line add"><span class="ln">19</span>+  const res = await fetch('/api/refresh', { method: 'POST' })</div>
          <div class="diff-line add"><span class="ln">20</span>+  if (!res.ok &amp;&amp; attempt &lt; 3) {</div>
          <div class="diff-line add"><span class="ln">21</span>+    await sleep(2 ** attempt * 200)</div>
          <div class="diff-line add"><span class="ln">22</span>+    return refreshToken(attempt + 1)</div>
          <div class="diff-line add"><span class="ln">23</span>+  }</div>
          <div class="diff-line add"><span class="ln">24</span>+  if (!res.ok) throw new Error('refresh failed after 3 attempts')</div>
          <div class="diff-line add"><span class="ln">25</span>+  return res.json()</div>
          <div class="diff-line add"><span class="ln">26</span>+}</div>
        </div>
      </div>
      <div class="block tool" data-kind="bash">
        <button class="tool-head"><span class="tool-badge bash">BASH</span><span class="tool-name">npm test -- auth</span><span class="tool-meta">4.2s · 完成</span><span class="chev">▸</span></button>
        <div class="tool-body">${code("PASS src/auth/session.test.ts\n  ✓ refreshes an expired token (12 ms)\n  ✓ retries twice before failing (1.4 s)\n  ✓ does not retry a 401 (3 ms)\n\nTests: 14 passed, 14 total\nTime: 4.21 s\nExit code: 0")}</div>
      </div>
      <div class="block text-block">已抽出 <code>refreshToken()</code> 并补上 3 次指数退避重试，<code>npm test -- auth</code> 全部通过。我再检查一下其他调用点。</div>
    </div>

    <div class="turn ${running ? 'running current' : 'complete'}" data-run="02">
      <div class="turn-head"><span class="run-chip ${running ? 'running' : ''}">RUN 02</span><span>2 steps</span><span class="run-state ${running ? 'live' : 'done'}">${running ? 'RUNNING' : 'DONE'}</span></div>
      <div class="thinking ${running ? 'open' : ''}">
        <button class="think-toggle"><span class="think-chev">▸</span> ${running ? '思考中' : '思考过程'}</button>
        <div class="think-body">http.ts 里的调用点可能依赖旧的异常类型，需要一起改。</div>
      </div>
      ${running ? `<div class="block tool open" data-kind="bash">
        <button class="tool-head"><span class="tool-badge bash">BASH</span><span class="tool-name">rg "refreshToken" -n src/http</span><span class="tool-meta"><span class="spinner"></span> 运行中…</span><span class="chev">▸</span></button>
        <div class="tool-body">${code("src/http/client.ts:64:  await refreshToken()\nsrc/http/retry.ts:31:    return refreshToken(attempt + 1)")}</div>
      </div>
      <div class="block text-block">正在检查 <code>http.ts</code> 的调用点，顺手把异常类型统一成 <code>TokenRefreshError</code>…<span class="cursor"></span></div>` : `<div class="block text-block">已停止。当前改动保留在 <code>src/http/client.ts</code>，可以继续让我检查。</div>`}
    </div>`;
}

function genericTranscript(p, s, status) {
  const running = status === 'running';
  return `<div class="msg user">
      <span class="msg-avatar">你</span>
      <div class="msg-main">
        <div class="msg-body">看一下这个会话现在的进展，给我下一步建议。</div>
        <div class="msg-meta">10:24</div>
      </div>
    </div>
    <div class="turn complete" data-run="01">
      <div class="turn-head"><span class="run-chip">RUN 01</span><span>2 steps</span><span>3.8s</span><span class="run-state done">DONE</span></div>
      <div class="thinking">
        <button class="think-toggle"><span class="think-chev">▸</span> 思考过程</button>
        <div class="think-body">先确认当前分支和最近的改动，再给结论。</div>
      </div>
      <div class="block text-block">${md(s.blurb)}</div>
      <div class="block tool" data-kind="read">
        <button class="tool-head"><span class="tool-badge read">READ</span><span class="tool-name">${esc(s.file)}</span><span class="tool-meta">0.1s · 完成</span><span class="chev">▸</span></button>
        <div class="tool-body">${code('// ' + s.file + '\n// 原型示意内容')}</div>
      </div>
      ${running
        ? '<div class="running-line"><span class="spinner"></span> 正在执行…</div>'
        : '<div class="block text-block">这是原型示意。真实应用会从 pi 的会话文件加载当前分支的完整历史。</div>'}
    </div>`;
}

function emptyTranscript(p, s) {
  return `<div class="empty-state">
    <div class="empty-icon">${EMPTY_ICON}</div>
    <h2>新会话</h2>
    <p>在 <b>${esc(p.name)}</b> 里开始工作。pi 会在这个目录下读写文件、运行命令。</p>
    <div class="empty-path">${esc(p.path)}</div>
    <div class="empty-suggestions">
      <button data-suggest="先看一下这个项目的结构，告诉我从哪里开始。">先看一下项目结构</button>
      <button data-suggest="跑一下现有测试，把失败的原因找出来。">跑测试并定位失败</button>
      <button data-suggest="检查最近的改动，列出需要补测试的地方。">检查最近改动</button>
    </div>
  </div>`;
}

function transcriptHTML(v) {
  const st = states[v];
  const { p, s } = findSession(st.selected);
  if (s.empty) return emptyTranscript(p, s);
  return s.rich ? richTranscript(st.status[s.id]) : genericTranscript(p, s, st.status[s.id]);
}

function composerHTML(v) {
  const st = states[v];
  const running = st.status[st.selected] === 'running';
  return `<div class="composer">
      <textarea rows="2" placeholder="${running ? '运行中，可点击右侧停止…' : '输入消息… Enter 发送，Shift+Enter 换行'}"></textarea>
      <div class="composer-bar">
        <div class="model-wrap">
          <button class="model-pill">${modelLabel(st.model)}<span class="sep">·</span>思考 ${thinkLabel(st.thinking)}</button>
          <div class="model-pop">
            <div class="pop-label">模型</div>
            ${MODELS.map(m => `<button data-model="${m}" class="${m === st.model ? 'active' : ''}">${m}</button>`).join('')}
            <div class="pop-label">思考级别</div>
            <div class="seg">${THINK.map(([k, label]) => `<button data-think="${k}" class="${k === st.thinking ? 'active' : ''}">${label}</button>`).join('')}</div>
          </div>
        </div>
        <div class="composer-right">
          <span class="hint">Enter 发送 · Shift+Enter 换行</span>
          <button class="send-btn ${running ? 'stop' : ''}" aria-label="${running ? '停止' : '发送'}">${running ? ICON_STOP : ICON_SEND}</button>
        </div>
      </div>
    </div>`;
}

function pendingBarHTML(v) {
  const st = states[v];
  const list = st.pending[st.selected] || [];
  if (!list.length) return '';
  const p = list[0];
  return `<div class="pending-bar">
    <div class="pending-icon">!</div>
    <div class="pending-main">
      <div class="pending-title">${esc(p.title)}</div>
      <div class="pending-sub">${esc(p.message)}${p.detail ? ' · ' + esc(p.detail) : ''}</div>
    </div>
    ${list.length > 1 ? `<span class="pending-count">还有 ${list.length - 1} 个</span>` : ''}
    <div class="pending-actions">
      <button class="btn" data-pending-action="deny">拒绝</button>
      <button class="btn primary" data-pending-action="allow">允许</button>
    </div>
  </div>`;
}

function appHTML(v) {
  return `<div class="shell">
    <aside class="sidebar">${sidebarInnerHTML(v)}</aside>
    <main class="main">
      <header class="chat-head">${headerInnerHTML(v)}</header>
      <div class="transcript"><div class="transcript-inner">${transcriptHTML(v)}</div></div>
      <div class="pending-wrap">${pendingBarHTML(v)}</div>
      <div class="composer-wrap">${composerHTML(v)}</div>
    </main>
  </div>`;
}