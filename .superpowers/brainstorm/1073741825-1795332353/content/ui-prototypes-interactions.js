/* m-pi UI prototypes — state + interactions */

const states = {};
let activeVariant = 'A';
let theme = localStorage.getItem('m-pi-theme') || (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');

function applyTheme(t) {
  theme = t;
  document.querySelector('.stage').dataset.theme = t;
  document.body.dataset.theme = t;
  localStorage.setItem('m-pi-theme', t);
  const btn = document.querySelector('[data-theme-toggle]');
  if (btn) {
    btn.innerHTML = t === 'dark' ? SUN_ICON : MOON_ICON;
    btn.title = t === 'dark' ? '切换到日间' : '切换到夜间';
  }
}

function q(v, sel) { return document.getElementById('v' + v).querySelector(sel); }
function qa(v, sel) { return Array.from(document.getElementById('v' + v).querySelectorAll(sel)); }
function scrollBottom(v) {
  const t = q(v, '.transcript');
  if (!t) return;
  t.scrollTop = t.scrollHeight;
  requestAnimationFrame(() => {
    t.scrollTop = t.scrollHeight;
    requestAnimationFrame(() => { t.scrollTop = t.scrollHeight; });
  });
}

function refreshSidebar(v) { q(v, '.sidebar').innerHTML = sidebarInnerHTML(v); }
function refreshHeader(v) { q(v, '.chat-head').innerHTML = headerInnerHTML(v); }
function refreshComposer(v) {
  const st = states[v];
  const running = st.status[st.selected] === 'running';
  const pill = q(v, '.model-pill');
  if (pill) pill.innerHTML = modelLabel(st.model) + '<span class="sep">·</span>思考 ' + thinkLabel(st.thinking);
  const btn = q(v, '.send-btn');
  if (btn) {
    btn.classList.toggle('stop', running);
    btn.setAttribute('aria-label', running ? '停止' : '发送');
    btn.innerHTML = running ? ICON_STOP : ICON_SEND;
  }
  const ta = q(v, 'textarea');
  if (ta) ta.placeholder = running ? '运行中，可点击右侧停止…' : '输入消息… Enter 发送，Shift+Enter 换行';
}
function refreshPending(v) { const el = q(v, '.pending-wrap'); if (el) el.innerHTML = pendingBarHTML(v); }
function refreshAll(v) { refreshSidebar(v); refreshHeader(v); refreshPending(v); refreshComposer(v); }

function selectSession(v, id) {
  const st = states[v];
  if (id === st.selected) return;
  const ta = q(v, 'textarea');
  if (ta) st.drafts[st.selected] = ta.value;
  st.cache[st.selected] = q(v, '.transcript-inner').innerHTML;
  st.selected = id;
  if (st.status[id] === 'unread') st.status[id] = 'read';
  refreshAll(v);
  const cached = st.cache[id];
  q(v, '.transcript-inner').innerHTML = cached || transcriptHTML(v);
  if (ta) ta.value = st.drafts[id] || '';
  syncCachedStatus(v, id);
  scrollBottom(v);
}

function createSession(v, pid) {
  const st = states[v];
  const p = DATA.projects.find(x => x.id === pid);
  if (!p) return;
  const id = 'new-' + Date.now();
  p.sessions.unshift({ id, title: '新会话', status: 'read', updated: '刚刚', empty: true });
  st.status[id] = 'read';
  st.pending[id] = [];
  st.collapsed.delete(pid);
  selectSession(v, id);
  setTimeout(() => { const ta = q(v, 'textarea'); if (ta) ta.focus(); }, 60);
}

function submitAddProject(v) {
  const input = q(v, '.add-path');
  if (!input) return;
  const path = input.value.trim();
  if (!path) { input.focus(); return; }
  if (DATA.projects.some(p => p.path === path)) { input.select(); return; }
  const name = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
  DATA.projects.push({ id: 'proj-' + Date.now(), name, path, sessions: [] });
  refreshSidebar(v);
  setTimeout(() => { const ta = q(v, 'textarea'); if (ta) ta.focus(); }, 30);
}

function startRename(v) {
  const st = states[v];
  const { s } = findSession(st.selected);
  const titleEl = q(v, '.head-title');
  if (!titleEl) return;
  const input = document.createElement('input');
  input.className = 'rename-input';
  input.value = s.title;
  titleEl.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const commit = () => {
    if (done) return;
    done = true;
    const val = input.value.trim();
    if (val) s.title = val;
    refreshAll(v);
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    if (e.key === 'Escape') { e.preventDefault(); done = true; refreshAll(v); }
  });
  input.addEventListener('blur', commit);
}

function handleMenu(v, action) {
  const st = states[v];
  const { p, s } = findSession(st.selected);
  qa(v, '.menu-pop.open').forEach(x => x.classList.remove('open'));
  if (action === 'rename') { startRename(v); return; }
  if (action === 'copy') {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(p.path).then(() => systemLine(v, '已复制项目路径')).catch(() => systemLine(v, '已复制项目路径'));
    } else {
      systemLine(v, '已复制项目路径');
    }
    scrollBottom(v);
    return;
  }
  if (action === 'close') {
    if (st.status[s.id] === 'running') stopRun(v);
    systemLine(v, '已关闭会话进程，会话文件保留');
    st.status[s.id] = 'read';
    refreshAll(v);
    scrollBottom(v);
  }
}

function syncCachedStatus(v, id) {
  if (states[v].status[id] === 'running') return;
  const turn = q(v, '.transcript-inner .turn.running');
  if (turn) completeTurn(turn, 'DONE');
}

function completeTurn(turn, label) {
  turn.classList.remove('running');
  turn.classList.add('complete');
  const chip = turn.querySelector('.run-state');
  if (chip) {
    chip.className = 'run-state ' + (label === 'STOPPED' ? 'stopped' : 'done');
    chip.textContent = label;
  }
  turn.querySelectorAll('.spinner').forEach(x => x.remove());
  if (label === 'STOPPED') turn.querySelectorAll('.cursor').forEach(x => x.remove());
}

function appendUser(v, text) {
  const d = document.createElement('div');
  d.className = 'msg user';
  d.innerHTML = '<span class="msg-avatar">你</span><div class="msg-main"><div class="msg-body">' + esc(text) + '</div><div class="msg-meta">刚刚</div></div>';
  q(v, '.transcript-inner').appendChild(d);
}

function systemLine(v, text) {
  const d = document.createElement('div');
  d.className = 'system-line';
  d.textContent = text;
  q(v, '.transcript-inner').appendChild(d);
}

function appendTurn(v, runNo) {
  const t = document.createElement('div');
  t.className = 'turn running current';
  t.dataset.run = runNo;
  t.innerHTML = '<div class="turn-head"><span class="run-chip running">RUN ' + runNo + '</span><span>执行中</span><span class="run-state live">RUNNING</span></div>';
  q(v, '.transcript-inner').appendChild(t);
  return t;
}

function appendThinking(turn, text) {
  const d = document.createElement('div');
  d.className = 'thinking open';
  d.innerHTML = '<button class="think-toggle"><span class="think-chev">▸</span> 思考中</button><div class="think-body">' + md(text) + '</div>';
  turn.appendChild(d);
}

function appendTool(turn, kind, name, body, meta) {
  const d = document.createElement('div');
  d.className = 'block tool open';
  d.dataset.kind = kind.toLowerCase();
  d.innerHTML = '<button class="tool-head"><span class="tool-badge ' + kind.toLowerCase() + '">' + kind + '</span><span class="tool-name">' + esc(name) + '</span><span class="tool-meta">' + meta + '</span><span class="chev">▸</span></button><div class="tool-body">' + body + '</div>';
  turn.appendChild(d);
  return d;
}

function markToolDone(tool, duration) {
  const meta = tool.querySelector('.tool-meta');
  if (meta) meta.textContent = '✓ ' + duration;
}

function streamText(v, turn, token) {
  const st = states[v];
  const d = document.createElement('div');
  d.className = 'block text-block';
  d.innerHTML = '<span class="stream-text"></span><span class="cursor"></span>';
  turn.appendChild(d);
  const span = d.querySelector('.stream-text');
  const cursor = d.querySelector('.cursor');
  let timer = null;
  return {
    set(text, done) {
      if (timer) clearInterval(timer);
      span.innerHTML = '';
      if (cursor) cursor.style.display = '';
      let i = 0;
      timer = setInterval(() => {
        if (st.token !== token) { clearInterval(timer); return; }
        i += 2;
        span.textContent = text.slice(0, i);
        if (i >= text.length) {
          clearInterval(timer);
          span.innerHTML = md(text);
          if (cursor) cursor.style.display = 'none';
          if (done) done();
        }
      }, 16);
      st.timers.push(timer);
    },
  };
}

function finishRun(v, id, token, turn) {
  const st = states[v];
  if (st.token !== token) return;
  completeTurn(turn, 'DONE');
  st.status[id] = st.selected === id ? 'read' : 'unread';
  refreshAll(v);
  scrollBottom(v);
}

function stopRun(v) {
  const st = states[v];
  const id = st.selected;
  st.token++;
  st.timers.forEach(t => { clearTimeout(t); clearInterval(t); });
  st.timers = [];
  delete st.pending[id];
  const turn = q(v, '.transcript-inner .turn.running');
  if (turn) completeTurn(turn, 'STOPPED');
  systemLine(v, '运行已停止');
  st.status[id] = 'read';
  refreshAll(v);
  scrollBottom(v);
}

function addPending(v, id, opts) {
  const st = states[v];
  if (!st.pending[id]) st.pending[id] = [];
  st.pending[id].push(opts);
  refreshAll(v);
  scrollBottom(v);
}

function resolvePending(v, action) {
  const st = states[v];
  const id = st.selected;
  const list = st.pending[id];
  if (!list || !list.length) return;
  const p = list.shift();
  if (!list.length) delete st.pending[id];
  refreshAll(v);
  if (action === 'allow' && p.allow) p.allow();
  if (action === 'deny' && p.deny) p.deny();
  scrollBottom(v);
}

function simulateRun(v, id, token) {
  const st = states[v];
  const turn = appendTurn(v, '04');
  appendThinking(turn, '收到。我先看一下相关代码，再决定改哪里。');
  const stream = streamText(v, turn, token);

  st.timers.push(setTimeout(() => {
    if (st.token !== token) return;
    stream.set('我先搜一下 `refreshToken` 的调用点…');
  }, 450));

  st.timers.push(setTimeout(() => {
    if (st.token !== token) return;
    const tool = appendTool(turn, 'BASH', 'rg "refreshToken" -n src/http',
      code('src/http/client.ts:64:  await refreshToken()\nsrc/http/retry.ts:31:    return refreshToken(attempt + 1)'),
      '<span class="spinner"></span> 运行中…');
    st.timers.push(setTimeout(() => {
      if (st.token !== token) return;
      markToolDone(tool, '0.2s');
    }, 900));
  }, 1500));

  st.timers.push(setTimeout(() => {
    if (st.token !== token) return;
    stream.set('找到了两处调用点，其中 `http.ts` 需要一起改。接下来跑一下测试确认没有回归。');
  }, 2700));

  st.timers.push(setTimeout(() => {
    if (st.token !== token) return;
    addPending(v, id, {
      title: '允许执行这条命令？',
      message: 'npm test -- auth',
      detail: 'src/http/client.ts',
      allow: () => {
        systemLine(v, '已允许执行 npm test -- auth');
        const tool = appendTool(turn, 'BASH', 'npm test -- auth',
          code('PASS src/http/client.test.ts\n  ✓ refreshes an expired token (12 ms)\n  ✓ retries twice before failing (1.4 s)\n  ✓ does not retry a 401 (3 ms)\n\nTests: 14 passed, 14 total\nExit code: 0'),
          '<span class="spinner"></span> 运行中…');
        st.timers.push(setTimeout(() => {
          if (st.token !== token) return;
          markToolDone(tool, '4.2s');
          stream.set('测试全部通过。改动集中在 `src/http/client.ts`，异常类型已经统一成 `TokenRefreshError`。', () => finishRun(v, id, token, turn));
        }, 1200));
      },
      deny: () => {
        systemLine(v, '已拒绝执行 npm test -- auth');
        stream.set('好，先不跑测试。当前改动保留，等你决定下一步。', () => finishRun(v, id, token, turn));
      },
    });
  }, 3700));
}

function handleSend(v) {
  const st = states[v];
  const id = st.selected;
  if (st.status[id] === 'running') { stopRun(v); return; }
  const ta = q(v, 'textarea');
  const text = ta.value.trim();
  if (!text) return;
  const { s } = findSession(id);
  if (s.empty) {
    s.empty = false;
    s.title = text.length > 24 ? text.slice(0, 24) + '…' : text;
    const empty = q(v, '.transcript-inner .empty-state');
    if (empty) empty.remove();
  }
  appendUser(v, text);
  ta.value = '';
  ta.style.height = 'auto';
  st.drafts[id] = '';
  st.token++;
  st.status[id] = 'running';
  refreshAll(v);
  scrollBottom(v);
  simulateRun(v, id, st.token);
}

function wire(v) {
  const r = document.getElementById('v' + v);
  const st = states[v];

  r.addEventListener('click', e => {
    if (!e.target.closest('.model-wrap')) qa(v, '.model-pop.open').forEach(p => p.classList.remove('open'));
    if (!e.target.closest('.head-menu')) qa(v, '.menu-pop.open').forEach(p => p.classList.remove('open'));
    if (!e.target.closest('.side-foot')) { const ap = q(v, '.add-pop'); if (ap) ap.classList.remove('open'); }

    const pbtn = e.target.closest('[data-pending-action]');
    if (pbtn) { resolvePending(v, pbtn.dataset.pendingAction); return; }

    const sug = e.target.closest('[data-suggest]');
    if (sug) {
      const ta2 = q(v, 'textarea');
      ta2.value = sug.dataset.suggest;
      ta2.focus();
      ta2.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }

    const sess = e.target.closest('[data-session]');
    if (sess) { selectSession(v, sess.dataset.session); return; }

    const themeBtn = e.target.closest('[data-theme-toggle]');
    if (themeBtn) {
      applyTheme(theme === 'dark' ? 'light' : 'dark');
      refreshSidebar(v);
      return;
    }

    const addBtn = e.target.closest('.add-proj');
    if (addBtn) {
      const pop = q(v, '.add-pop');
      if (pop) {
        pop.classList.toggle('open');
        if (pop.classList.contains('open')) setTimeout(() => { const input = pop.querySelector('.add-path'); if (input) input.focus(); }, 0);
      }
      return;
    }

    const addSubmit = e.target.closest('[data-add-submit]');
    if (addSubmit) { submitAddProject(v); return; }

    const addCancel = e.target.closest('[data-add-cancel]');
    if (addCancel) { const pop = q(v, '.add-pop'); if (pop) pop.classList.remove('open'); return; }

    const projAdd = e.target.closest('.proj-add');
    if (projAdd) { createSession(v, projAdd.closest('.proj').dataset.proj); return; }

    const projHead = e.target.closest('.proj-head');
    if (projHead) {
      const proj = projHead.closest('.proj');
      const pid = proj.dataset.proj;
      if (st.collapsed.has(pid)) st.collapsed.delete(pid); else st.collapsed.add(pid);
      proj.classList.toggle('collapsed');
      return;
    }

    const headMenu = e.target.closest('[data-head-menu]');
    if (headMenu) {
      const pop = headMenu.parentElement.querySelector('.menu-pop');
      if (pop) pop.classList.toggle('open');
      return;
    }

    const menuAction = e.target.closest('[data-menu]');
    if (menuAction) { handleMenu(v, menuAction.dataset.menu); return; }

    const think = e.target.closest('.think-toggle');
    if (think) { think.closest('.thinking').classList.toggle('open'); return; }

    const toolHead = e.target.closest('.tool-head');
    if (toolHead) { toolHead.closest('.tool').classList.toggle('open'); return; }

    const pill = e.target.closest('.model-pill');
    if (pill) { q(v, '.model-pop').classList.toggle('open'); return; }

    const modelOpt = e.target.closest('[data-model]');
    if (modelOpt) {
      st.model = modelOpt.dataset.model;
      qa(v, '.model-pop [data-model]').forEach(b => b.classList.toggle('active', b === modelOpt));
      refreshComposer(v);
      q(v, '.model-pop').classList.remove('open');
      return;
    }

    const thinkOpt = e.target.closest('[data-think]');
    if (thinkOpt) {
      st.thinking = thinkOpt.dataset.think;
      qa(v, '.model-pop [data-think]').forEach(b => b.classList.toggle('active', b === thinkOpt));
      refreshComposer(v);
      q(v, '.model-pop').classList.remove('open');
      return;
    }

    const stop = e.target.closest('[data-action="stop"]');
    if (stop) { stopRun(v); return; }

    const send = e.target.closest('.send-btn');
    if (send) { handleSend(v); return; }
  });

  r.addEventListener('keydown', e => {
    if (e.target.classList && e.target.classList.contains('add-path')) {
      if (e.key === 'Enter') { e.preventDefault(); submitAddProject(v); }
      if (e.key === 'Escape') { const pop = q(v, '.add-pop'); if (pop) pop.classList.remove('open'); }
    }
  });

  const ta = q(v, 'textarea');
  ta.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      handleSend(v);
    }
  });
  ta.addEventListener('input', () => {
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 150) + 'px';
  });
}

function setVariant(v) {
  activeVariant = v;
  document.querySelectorAll('.variant').forEach(el => el.classList.toggle('active', el.id === 'v' + v));
  document.querySelectorAll('.proto-tabs button').forEach(b => b.classList.toggle('active', b.dataset.variant === v));
  setTimeout(() => scrollBottom(v), 120);
}

function init() {
  ['A'].forEach(v => {
    const status = {};
    DATA.projects.forEach(p => p.sessions.forEach(s => { status[s.id] = s.status; }));
    states[v] = {
      selected: 'login', status, cache: {}, drafts: {}, collapsed: new Set(), pending: {},
      model: MODELS[0], thinking: 'medium', timers: [], token: 0,
    };
    const el = document.getElementById('v' + v);
    el.innerHTML = appHTML(v);
    wire(v);
  });
  setVariant('A');
  applyTheme(theme);
  setTimeout(() => scrollBottom('A'), 60);
  setTimeout(() => scrollBottom('A'), 300);
}

init();