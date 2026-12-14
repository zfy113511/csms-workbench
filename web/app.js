'use strict';

// ============================================================
// helpers
// ============================================================
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style') el.style.cssText = v;
      else if (k === 'html') el.innerHTML = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else if (k === 'checked') el.checked = !!v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  const add = (k) => {
    if (k === null || k === undefined || k === false) return;
    if (Array.isArray(k)) k.forEach(add);
    else el.appendChild(k instanceof Node ? k : document.createTextNode(String(k)));
  };
  kids.forEach(add);
  return el;
}

function toast(msg, kind = '') {
  const t = h('div', { class: 'toast ' + kind }, msg);
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), kind === 'err' ? 7000 : 3000);
}

async function api(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  let j = {};
  try { j = await r.json(); } catch (_) { /* ignore */ }
  if (!r.ok || j.ok === false) throw new Error(j.error || r.statusText || '请求失败');
  return j;
}

async function run(fn, okMsg) {
  try { await fn(); if (okMsg) toast(okMsg, 'ok'); return true; } catch (e) { toast(e.message, 'err'); return false; }
}

function copyText(text) {
  const done = () => toast('已复制', 'ok');
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(done, () => fallback());
  } else fallback();
  function fallback() {
    const ta = h('textarea', { style: 'position:fixed;left:-9999px' });
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch (_) { toast('复制失败', 'err'); }
    ta.remove();
  }
}

const pad = (n, w = 2) => String(n).padStart(w, '0');
function fmtTime(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}
function fmtDateTime(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${fmtTime(iso)}`;
}
function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} 秒`;
  return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
}
const pretty = (v) => JSON.stringify(v, null, 2);
function prettyText(text) {
  try { return pretty(JSON.parse(text)); } catch (_) { return text; }
}

// JSON check that tolerates {{placeholders}}
function checkJSON(text) {
  const probe = text.replace(/"\{\{\s*[^{}"]+?\s*\}\}"/g, '0').replace(/\{\{\s*[^{}]+?\s*\}\}/g, '0');
  try { JSON.parse(probe); return null; } catch (e) { return e.message; }
}

// ============================================================
// state
// ============================================================
const S = {
  config: null, server: null, version: '', dataDir: '',
  conns: new Map(), order: [], logs: new Map(), hs: new Map(), sys: [],
  cat: {}, guide: [],
  sel: null, tab: 'log', page: 'work',
  openSeq: null, polSig: '', ctlSig: '',
  sendAction: {}, adhoc: new Map(),
  settingsDirty: false,
};
const cur = () => (S.sel ? S.conns.get(S.sel) : null);

const ERROR_CODES = {
  'ocpp2.0.1': ['NotImplemented', 'NotSupported', 'InternalError', 'ProtocolError', 'SecurityError', 'FormatViolation', 'PropertyConstraintViolation', 'OccurrenceConstraintViolation', 'TypeConstraintViolation', 'GenericError', 'MessageTypeNotSupported', 'RpcFrameworkError'],
  'ocpp1.6': ['NotImplemented', 'NotSupported', 'InternalError', 'ProtocolError', 'SecurityError', 'FormationViolation', 'PropertyConstraintViolation', 'OccurenceConstraintViolation', 'TypeConstraintViolation', 'GenericError'],
};
const MODES = [['auto', '自动回复'], ['manual', '手动回复'], ['delay', '延时回复'], ['noreply', '不回复'], ['error', '返回 CallError']];
const CLOSE_CODES = [[1000, '1000 正常关闭'], [1001, '1001 离开 / 服务器关闭'], [1002, '1002 协议错误'], [1003, '1003 不支持的数据'], [1007, '1007 数据不一致'], [1008, '1008 违反策略'], [1009, '1009 消息过大'], [1011, '1011 服务器内部错误'], [1012, '1012 服务重启'], [1013, '1013 稍后再试'], [4000, '4000（自定义）']];
const catShort = (k) => (k === 'ocpp1.6' ? '1.6' : '2.0.1');

function msgDef(cat, action) { return S.cat[cat] && S.cat[cat]._by[action]; }

function applyOmit(text, omit, reqPayload) {
  if (!omit) return text;
  let obj;
  try { obj = JSON.parse(text); } catch (_) { return text; }
  let changed = false;
  for (const [k, f] of Object.entries(omit)) {
    if (!reqPayload || typeof reqPayload !== 'object' || !(f in reqPayload)) {
      if (k in obj) { delete obj[k]; changed = true; }
    }
  }
  return changed ? pretty(obj) : text;
}

function presetsFor(cat, action, kind) {
  const d = msgDef(cat, action);
  const list = [];
  const src = d ? (kind === 'req' ? d.requestPresets : d.responsePresets) : null;
  (src || []).forEach((p) => list.push({ name: p.name, payload: pretty(p.payload), user: false, omit: p.omitUnless }));
  ((S.config && S.config.userPresets[`${cat}|${action}|${kind}`]) || []).forEach((p) => list.push({ name: p.name, payload: p.payload, user: true }));
  return list;
}

function fillPresetSelect(sel, cat, action, kind, selected) {
  const list = presetsFor(cat, action, kind);
  sel.innerHTML = '';
  if (!list.length) sel.appendChild(h('option', { value: '' }, '（无预设）'));
  const cats = list.filter((p) => !p.user), users = list.filter((p) => p.user);
  if (cats.length) sel.appendChild(h('optgroup', { label: '内置预设' }, cats.map((p) => h('option', { value: p.name }, p.name))));
  if (users.length) sel.appendChild(h('optgroup', { label: '我的预设' }, users.map((p) => h('option', { value: p.name }, '★ ' + p.name))));
  if (selected && list.some((p) => p.name === selected)) sel.value = selected;
  return list;
}

// ============================================================
// JSON editor & docs
// ============================================================
function jsonEditor(value, rows = 14) {
  const ta = h('textarea', { class: 'code', spellcheck: 'false', rows });
  ta.value = value || '';
  const status = h('div', { class: 'jsonok' });
  const upd = () => {
    const e = checkJSON(ta.value);
    status.className = e ? 'jsonbad' : 'jsonok';
    status.textContent = e ? '✗ JSON 格式错误：' + e : '✓ JSON 格式正确（{{占位符}} 发送时替换）';
  };
  ta.addEventListener('input', upd);
  ta.addEventListener('keydown', (ev) => {
    if (ev.key === 'Tab') {
      ev.preventDefault();
      const s = ta.selectionStart;
      ta.setRangeText('  ', s, ta.selectionEnd, 'end');
      upd();
    }
  });
  upd();
  return {
    el: h('div', null, ta, status), ta,
    get: () => ta.value,
    set: (v) => { ta.value = v; upd(); },
    format: () => {
      try { ta.value = pretty(JSON.parse(ta.value)); upd(); } catch (e) { toast('无法格式化（含有未加引号的占位符或 JSON 错误）', 'err'); }
    },
  };
}

function typeCell(cat, type) {
  const base = type.replace(/\[.*$/, '').replace(/\s*\(.*$/, '');
  const en = S.cat[cat] && S.cat[cat].enums[base];
  if (en) return h('span', { class: 'type-link', onclick: () => { showPage('manual'); showEnum(cat, base); } }, type);
  return type;
}

function fieldsTable(cat, fields) {
  if (!fields || !fields.length) return h('div', { class: 'hint' }, '没有字段（payload 为 {}）');
  return h('table', { class: 'grid fields' },
    h('tr', null, h('th', null, '字段'), h('th', null, '类型'), h('th', null, '必填'), h('th', null, '说明')),
    fields.map(([n, t, c, d]) => h('tr', null, h('td', { class: 'mono' }, n), h('td', null, typeCell(cat, t)),
      h('td', null, c === '1' || c.startsWith('1..') ? h('b', null, '必填') : h('span', { class: 'muted' }, c)), h('td', null, d))));
}

function fieldsDetails(cat, title, fields, open) {
  return h('details', { class: 'fields', open: open || undefined }, h('summary', null, title), fieldsTable(cat, fields));
}

// ============================================================
// header / server
// ============================================================
function renderServer() {
  const s = S.server || {};
  $('#app-version').textContent = S.version ? 'v' + S.version.replace(/^v/, '') : '';
  $('#srv-dot').className = 'dot ' + (s.listening ? 'on' : 'off');
  $('#srv-text').textContent = s.listening ? 'OCPP 服务运行中' : (s.error ? '未运行：' + s.error : 'OCPP 服务已停止');
  $('#srv-urls').textContent = s.listening ? s.urls.join('   ') : '';
  $('#srv-toggle').textContent = s.listening ? '停止服务' : '启动服务';
}

$('#srv-urls').addEventListener('click', () => {
  const u = (S.server && S.server.urls) || [];
  if (u.length) copyText(u[0].replace('<充电桩ID>', ''));
});
$('#srv-toggle').addEventListener('click', () => {
  if (S.server && S.server.listening) {
    run(() => api('/api/server/stop', { closeConns: false }), '已停止监听（已有连接保持不变）');
  } else run(() => api('/api/server/start'), '服务已启动');
});

// ============================================================
// sidebar
// ============================================================
function renderHandshakes() {
  const box = $('#hs-list');
  box.innerHTML = '';
  $('#hs-wrap').style.display = S.hs.size ? '' : 'none';
  for (const x of S.hs.values()) box.appendChild(hsCard(x));
  updateTitle();
}

function hsCard(x) {
  const i = x.info;
  const subSel = h('select');
  const opts = [];
  i.offered.forEach((p) => opts.push([p, p]));
  ['ocpp2.0.1', 'ocpp2.1', 'ocpp1.6'].forEach((p) => { if (!i.offered.includes(p)) opts.push([p, p + '（充电桩未请求）']); });
  opts.push(['__none__', '（不返回子协议）']);
  opts.forEach(([v, t]) => subSel.appendChild(h('option', { value: v }, t)));
  subSel.value = x.suggestSub;
  const stSel = h('select', null, [400, 401, 403, 404, 500, 503].map((c) => h('option', { value: c }, 'HTTP ' + c)));
  stSel.value = String((S.config && S.config.rejectStatus) || 401);
  const decide = (accept) => run(() => api('/api/handshake/' + x.id, accept
    ? { accept: true, subprotocol: subSel.value }
    : { accept: false, status: Number(stSel.value), reason: '手动拒绝' }));
  return h('div', { class: 'hs-card' },
    h('div', { class: 'title' }, h('span', { class: 'dot wait' }), x.chargerId,
      h('span', { class: 'grow' }), h('span', { class: 'small muted', 'data-deadline': x.deadlineAt }, `剩 ${Math.max(0, Math.round((new Date(x.deadlineAt).getTime() - Date.now()) / 1000))} 秒`)),
    h('div', { class: 'kv' }, '来源 ', i.remote, '　路径 ', i.path),
    h('div', { class: 'kv' }, '请求子协议：', i.offered.length ? i.offered.join(', ') : '（无）'),
    h('div', { class: 'kv' }, 'Basic Auth：', i.hasAuth ? `用户名 ${i.authUser} / 密码 ${i.authPass}` : '未携带', '（', i.authResult, '）'),
    i.clientCert ? h('div', { class: 'kv' }, '客户端证书：', i.clientCert) : null,
    h('div', { class: 'row' }, '返回', subSel, h('button', { class: 'btn small primary', onclick: () => decide(true) }, '接受')),
    h('div', { class: 'row' }, stSel, h('button', { class: 'btn small danger', onclick: () => decide(false) }, '拒绝')));
}

function renderConnList() {
  const box = $('#conn-list');
  box.innerHTML = '';
  if (!S.order.length) {
    box.appendChild(h('div', { class: 'empty small' }, '还没有充电桩连接'));
    return;
  }
  for (const id of [...S.order].reverse()) {
    const c = S.conns.get(id);
    if (!c) continue;
    const n = c.pendingIn.length;
    box.appendChild(h('div', {
      class: 'conn-item' + (id === S.sel ? ' active' : '') + (c.state === 'closed' ? ' closed' : ''),
      onclick: () => selectConn(id),
    },
    h('div', { class: 'l1' }, h('span', { class: 'dot ' + (c.state === 'open' ? 'on' : c.state === 'closing' ? 'wait' : 'off') }),
      h('span', { class: 'name' }, c.chargerId || '(无 ID)'),
      h('span', { class: 'badge' }, catShort(c.catalog)),
      n ? h('span', { class: 'badge warn' }, `待回复 ${n}`) : null),
    h('div', { class: 'l2' }, `${c.id} · ${c.hs.remote} · ${fmtTime(c.connectedAt).slice(0, 8)}` + (c.state === 'closed' ? ' · 已关闭' : ''))));
  }
  updateTitle();
}

$('#btn-clear-closed').addEventListener('click', async () => {
  const ids = S.order.filter((id) => S.conns.get(id) && S.conns.get(id).state === 'closed');
  if (!ids.length) { toast('没有已关闭的连接'); return; }
  for (const id of ids) await run(() => api(`/api/conn/${id}/remove`));
});

function renderSys() {
  const box = $('#sys-list');
  box.innerHTML = '';
  S.sys.slice(-200).reverse().forEach((e) => box.appendChild(h('div', { class: e.level }, fmtTime(e.time).slice(0, 8), ' ', e.text)));
}

function updateTitle() {
  let n = S.hs.size;
  for (const c of S.conns.values()) n += c.pendingIn.length;
  document.title = (n ? `(${n}) ` : '') + 'CSMS Workbench';
}

// ============================================================
// welcome
// ============================================================
function renderWelcome() {
  const box = $('#welcome');
  const s = S.server || {};
  box.innerHTML = '';
  box.appendChild(h('div', { style: 'max-width:760px' },
    h('h2', null, 'OCPP 测试用 CSMS'),
    s.listening
      ? h('div', null, h('p', null, '在充电桩的 CSMS 地址里填写下面任一地址（把 ', h('code', null, '<充电桩ID>'), ' 换成充电桩自己的 ID，点击可复制）：'),
        (s.urls || []).map((u) => h('div', null, h('span', { class: 'url', onclick: () => copyText(u.replace('<充电桩ID>', '')) }, u))))
      : h('p', null, h('b', null, 'OCPP 服务未运行。'), s.error ? ' ' + s.error + ' ' : ' ', h('button', { class: 'btn primary', onclick: () => run(() => api('/api/server/start'), '服务已启动') }, '启动服务')),
    h('h3', null, '使用步骤'),
    h('ol', null,
      h('li', null, '充电桩连接后会出现在左侧列表，点击进入。'),
      h('li', null, '在 ', h('b', null, '回复策略'), ' 里把要观察的消息（例如 TransactionEvent）设为“手动回复”。'),
      h('li', null, '收到消息后，在 ', h('b', null, '待回复'), ' 里选择预设（例如 Blocked）或自己修改内容，然后发送。'),
      h('li', null, '在 ', h('b', null, '发送指令'), ' 里主动向充电桩发送消息（例如 RequestStartTransaction）。'),
      h('li', null, '所有消息都在 ', h('b', null, '消息日志'), ' 中，可以导出发给客户。')),
    h('p', null, '不熟悉 OCPP？先看 ', h('a', { href: '#', onclick: (e) => { e.preventDefault(); showPage('manual'); showGuide('quickstart'); } }, '手册 → 快速上手'), ' 和 ',
      h('a', { href: '#', onclick: (e) => { e.preventDefault(); showPage('manual'); showGuide('scenarios'); } }, '测试场景手册'), '。'),
    h('p', { class: 'hint' }, '数据目录：', S.dataDir, '（配置、日志、证书都保存在这里）')));
}

// ============================================================
// connection view
// ============================================================
function selectConn(id) {
  S.sel = id;
  S.openSeq = null;
  S.polSig = '';
  S.ctlSig = '';
  renderConnList();
  renderConnView();
}

function renderConnView() {
  const c = cur();
  $('#welcome').style.display = c ? 'none' : '';
  $('#conn-view').style.display = c ? 'flex' : 'none';
  if (!c) { renderWelcome(); return; }
  renderHead();
  renderLog();
  $('#tab-pending').innerHTML = '';
  syncPending();
  renderSend();
  renderPolicy(true);
  renderControl(true);
  renderHS();
  setTab(S.tab);
}

function setTab(t) {
  S.tab = t;
  $$('#conn-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  $$('#conn-view .tab-body').forEach((b) => b.classList.toggle('active', b.id === 'tab-' + t));
  if (t === 'log') scrollLogBottom(true);
  updatePendingBadges();
}
$$('#conn-tabs button').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));

function renderHead() {
  const c = cur();
  const head = $('#conn-head');
  head.innerHTML = '';
  const stateBadge = c.state === 'open' ? h('span', { class: 'badge out' }, '已连接')
    : c.state === 'closing' ? h('span', { class: 'badge warn' }, '正在关闭') : h('span', { class: 'badge err' }, '已关闭');
  const manualAll = h('input', { type: 'checkbox', checked: c.manualAll, onchange: (e) => run(() => api(`/api/conn/${c.id}/settings`, { manualAll: e.target.checked })) });
  head.appendChild(h('div', { class: 't1' },
    h('h2', null, c.chargerId || '(无 ID)'), stateBadge,
    h('span', { class: 'badge accent' }, c.hs.subprotocol || '无子协议'),
    h('span', { class: 'muted small' }, `${c.id} · ${c.hs.remote} · 连接于 ${fmtDateTime(c.connectedAt)}`),
    h('span', { class: 'grow' }),
    h('label', { class: 'check', title: '所有收到的请求都停下来等你手动回复（临时覆盖回复策略）' }, manualAll, '全部手动回复'),
    h('a', { class: 'btn small', href: `/api/conn/${c.id}/export?fmt=txt` }, '导出 TXT'),
    h('a', { class: 'btn small', href: `/api/conn/${c.id}/export?fmt=json` }, '导出 JSON'),
    h('button', { class: 'btn small', onclick: () => { if (confirm('清空界面上的日志？（日志文件不受影响）')) run(() => api(`/api/conn/${c.id}/clearlog`)); } }, '清空日志'),
    c.state === 'closed' ? h('button', { class: 'btn small danger', onclick: () => run(() => api(`/api/conn/${c.id}/remove`)) }, '移除') : null));
  const chips = [];
  if (c.boot) chips.push(h('span', { class: 'chip' }, '设备：', h('b', null, c.boot)));
  for (const [k, v] of Object.entries(c.connectors || {}).sort()) chips.push(h('span', { class: 'chip' }, k, '：', h('b', null, v)));
  (c.txs || []).slice(0, 4).forEach((t) => chips.push(h('span', { class: 'chip', title: '交易' }, '交易 ', h('b', null, String(t.id)), ' · ', t.lastEvent, t.idToken ? ' · ' + t.idToken : '')));
  if (c.lastIdToken) chips.push(h('span', { class: 'chip' }, '最近 idToken：', h('b', null, c.lastIdToken)));
  if (c.closeInfo) chips.push(h('span', { class: 'chip', style: 'color:var(--err)' }, c.closeInfo));
  if (chips.length) head.appendChild(h('div', { class: 't2' }, chips));
  updatePendingBadges();
}

function updatePendingBadges() {
  const c = cur();
  if (!c) return;
  const n = c.pendingIn.length;
  const cnt = $('#pending-count');
  cnt.style.display = n ? '' : 'none';
  cnt.textContent = n;
  const banner = $('#pending-banner');
  banner.classList.toggle('show', n > 0 && S.tab !== 'pending');
  banner.textContent = n ? `⏸ 有 ${n} 条消息正在等待你回复：${c.pendingIn.map((p) => p.action).join('、')}　→ 点击处理` : '';
}
$('#pending-banner').addEventListener('click', () => { setTab('pending'); updatePendingBadges(); });

// ---------------- log ----------------
function passesFilter(e) {
  if ($('#log-hide-ping').checked && (e.kind === 'ping' || e.kind === 'pong')) return false;
  if ($('#log-hide-hb').checked && e.action === 'Heartbeat') return false;
  const q = $('#log-filter').value.trim().toLowerCase();
  if (q) {
    const hay = [e.action, e.msgId, e.note, e.raw, e.errCode].join(' ').toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

function summarize(e) {
  const short = (v) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s && s.length > 220 ? s.slice(0, 220) + '…' : s; };
  switch (e.kind) {
    case 'call': case 'result': return short(e.payload);
    case 'error': return `${e.errCode} ${e.errDesc ? '“' + e.errDesc + '”' : ''} ${e.payload && JSON.stringify(e.payload) !== '{}' ? short(e.payload) : ''}`;
    case 'ping': case 'pong': return e.raw ? 'data=' + e.raw : '';
    case 'raw': case 'bad': return (e.note ? e.note + '：' : '') + short(e.raw);
    default: return e.note || '';
  }
}

const KIND_LABEL = { call: 'CALL', result: 'RESULT', error: 'ERROR', raw: 'RAW', bad: '无效', ping: 'PING', pong: 'PONG', open: '连接', close: '关闭', note: '说明' };

function logRow(e) {
  const dirBadge = e.dir === 'in' ? h('span', { class: 'badge in' }, '↓ 充电桩') : e.dir === 'out' ? h('span', { class: 'badge out' }, '↑ CSMS') : h('span', { class: 'badge' }, '• 系统');
  const kb = h('span', { class: 'badge ' + (e.kind === 'error' || e.kind === 'bad' ? 'err' : e.kind === 'call' ? 'accent' : '') }, KIND_LABEL[e.kind] || e.kind);
  const how = e.how === 'auto' ? '（自动）' : e.how === 'delay' ? '（延时）' : e.how === 'manual' && e.kind !== 'call' ? '（手动）' : '';
  const row = h('div', {
    class: 'log-row' + (e.dir === 'sys' ? ' sys' : '') + (e.kind === 'error' || e.kind === 'bad' ? ' kerr' : '') + (S.openSeq === e.seq ? ' sel' : ''),
    'data-seq': e.seq, onclick: () => toggleDetail(e, row),
  }, h('span', { class: 'time' }, fmtTime(e.time)), h('span', null, dirBadge), h('span', null, kb),
  h('span', { class: 'act', title: e.action || '' }, e.action || '', how ? h('span', { class: 'muted small', style: 'font-weight:400' }, ' ' + how) : null),
  h('span', { class: 'sum' }, summarize(e)));
  return row;
}

function findLog(seq) {
  const l = S.logs.get(S.sel) || [];
  return l.find((x) => x.seq === seq);
}

function toggleDetail(e, row) {
  const old = $('#log-list .log-detail');
  const wasOpen = S.openSeq === e.seq;
  if (old) old.remove();
  $$('#log-list .log-row.sel').forEach((r) => r.classList.remove('sel'));
  if (wasOpen) { S.openSeq = null; return; }
  S.openSeq = e.seq;
  row.classList.add('sel');
  row.after(logDetail(e));
}

function jumpToLog(seq) {
  setTab('log');
  const row = $(`#log-list .log-row[data-seq="${seq}"]`);
  if (!row) { toast('该条日志不在当前列表中（可能被筛选隐藏）'); return; }
  const e = findLog(seq);
  if (S.openSeq !== seq) toggleDetail(e, row);
  row.scrollIntoView({ block: 'center' });
}

function logDetail(e) {
  const c = cur();
  const btns = [];
  if (e.payload !== undefined) btns.push(h('button', { class: 'btn small', onclick: () => copyText(pretty(e.payload)) }, '复制 payload'));
  if (e.raw) btns.push(h('button', { class: 'btn small', onclick: () => copyText(e.raw) }, '复制原始帧'));
  if (e.rel) btns.push(h('button', { class: 'btn small', onclick: () => jumpToLog(e.rel) }, '跳到对应消息'));
  if (e.dir === 'in' && e.kind === 'call' && c && c.state === 'open') {
    btns.push(h('button', { class: 'btn small primary', onclick: () => openAdhocReply(e) }, '（再次）回复此请求'));
  }
  if (e.dir === 'out' && e.kind === 'call') {
    btns.push(h('button', { class: 'btn small', onclick: () => { setTab('send'); setSendAction(e.action, pretty(e.payload)); } }, '填入“发送指令”再发一次'));
  }
  if (e.action) btns.push(h('button', { class: 'btn small', onclick: () => { showPage('manual'); showMsg(c.catalog, e.action); } }, '查看手册'));
  const meta = [`时间 ${fmtDateTime(e.time)}`];
  if (e.msgId) meta.push(`消息 ID ${e.msgId}`);
  if (e.errCode) meta.push(`错误码 ${e.errCode}`);
  if (e.errDesc) meta.push(`描述 ${e.errDesc}`);
  return h('div', { class: 'log-detail', onclick: (ev) => ev.stopPropagation() },
    h('div', { class: 'row small muted' }, meta.join('　')),
    e.note ? h('div', { class: 'row' }, e.note) : null,
    e.payload !== undefined ? h('pre', { class: 'json' }, pretty(e.payload)) : (e.raw ? h('pre', { class: 'json' }, prettyText(e.raw)) : null),
    e.raw && e.payload !== undefined ? h('details', { class: 'fields' }, h('summary', null, '原始帧'), h('pre', { class: 'json' }, e.raw)) : null,
    h('div', { class: 'row', style: 'margin-top:8px' }, btns));
}

function renderLog() {
  const box = $('#log-list');
  box.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const e of S.logs.get(S.sel) || []) if (passesFilter(e)) frag.appendChild(logRow(e));
  box.appendChild(frag);
  if (!box.children.length) box.appendChild(h('div', { class: 'empty' }, '没有消息'));
  scrollLogBottom(true);
}

function appendLog(e) {
  const box = $('#log-list');
  const empty = $('.empty', box);
  if (empty) empty.remove();
  if (passesFilter(e)) box.appendChild(logRow(e));
  while (box.children.length > 6000) box.firstChild.remove();
  scrollLogBottom(false);
}

function scrollLogBottom(force) {
  if (!$('#log-autoscroll').checked && !force) return;
  if (S.openSeq !== null && !force) return;
  const tb = $('#tab-log');
  tb.scrollTop = tb.scrollHeight;
}

['#log-filter', '#log-hide-hb', '#log-hide-ping'].forEach((s) => $(s).addEventListener('input', () => { if (S.sel) renderLog(); }));

// ---------------- pending replies ----------------
function syncPending() {
  const c = cur();
  const box = $('#tab-pending');
  const want = new Set(c.pendingIn.map((p) => p.msgId));
  $$('.pend-card', box).forEach((card) => {
    if (card.dataset.adhoc) return;
    if (!want.has(card.dataset.msgid)) card.remove();
  });
  for (const p of c.pendingIn) {
    if (!$(`.pend-card[data-msgid="${CSS.escape(p.msgId)}"]:not([data-adhoc])`, box)) box.appendChild(pendCard(c, p, false));
  }
  let empty = $('.empty', box);
  if (!$('.pend-card', box)) {
    if (!empty) box.appendChild(h('div', { class: 'empty' }, '没有等待回复的消息。', h('br'), '在“回复策略”里把某种消息设为“手动回复”，收到时就会停在这里。'));
  } else if (empty) empty.remove();
  updatePendingBadges();
}

function openAdhocReply(e) {
  const c = cur();
  const pol = effectivePolicy(c, e.action);
  const list = presetsFor(c.catalog, e.action, 'res');
  const pre = list.find((p) => p.name === pol.preset) || list[0];
  const p = { msgId: e.msgId, action: e.action, payload: e.payload, receivedAt: e.time, mode: 'adhoc',
    suggested: pre ? applyOmit(pre.payload, pre.omit, e.payload) : '{}', preset: pre ? pre.name : '' };
  const box = $('#tab-pending');
  const empty = $('.empty', box);
  if (empty) empty.remove();
  const card = pendCard(c, p, true);
  box.prepend(card);
  setTab('pending');
  box.scrollTop = 0;
}

function pendCard(c, p, adhoc) {
  const def = msgDef(c.catalog, p.action);
  const presetSel = h('select');
  let presets = fillPresetSelect(presetSel, c.catalog, p.action, 'res', p.preset);
  const ed = jsonEditor(p.suggested, 12);
  presetSel.addEventListener('change', () => {
    const pr = presets.find((x) => x.name === presetSel.value);
    if (pr) ed.set(applyOmit(pr.payload, pr.omit, p.payload));
  });
  const codeSel = h('select', null, (ERROR_CODES[c.catalog] || ERROR_CODES['ocpp2.0.1']).map((x) => h('option', { value: x }, x)));
  codeSel.value = 'InternalError';
  const descIn = h('input', { type: 'text', placeholder: '错误描述（可空）', style: 'width:200px' });
  const detIn = h('input', { type: 'text', placeholder: 'errorDetails JSON，默认 {}', style: 'width:180px', class: 'mono' });
  const errBox = h('div', { class: 'err-box' }, '错误码', codeSel, descIn, detIn,
    h('button', { class: 'btn small danger', onclick: () => send('error') }, '确认发送 CallError'));
  const card = h('div', { class: 'pend-card', 'data-msgid': p.msgId, 'data-adhoc': adhoc ? '1' : undefined });
  const finish = () => { if (adhoc) { card.remove(); syncPending(); } };
  async function send(kind) {
    const body = { msgId: p.msgId, kind };
    if (kind === 'result') body.payload = ed.get();
    if (kind === 'error') { body.errorCode = codeSel.value; body.errorDesc = descIn.value; body.details = detIn.value; }
    if (await run(() => api(`/api/conn/${c.id}/reply`, body), kind === 'drop' ? '已标记为不回复' : '已发送')) finish();
  }
  const modeBadge = adhoc ? h('span', { class: 'badge accent' }, '再次回复（该请求可能已回复过）')
    : p.mode === 'delay' ? h('span', { class: 'badge warn' }, '延时回复，预定 ' + fmtTime(p.dueAt).slice(0, 8) + ' 自动发送')
      : h('span', { class: 'badge warn' }, '等待手动回复');
  card.append(
    h('div', { class: 'ph' }, h('span', { class: 'act' }, p.action), modeBadge,
      h('span', { class: 'small muted' }, '消息 ID ', p.msgId),
      h('span', { class: 'grow' }),
      h('span', { class: 'small' }, '收到于 ', fmtTime(p.receivedAt).slice(0, 8), '，已等待 ', h('b', { 'data-since': p.receivedAt }, fmtElapsed(Date.now() - new Date(p.receivedAt).getTime()))),
      adhoc ? h('button', { class: 'btn small', onclick: () => card.remove() }, '关闭') : null),
    h('div', { class: 'pb' },
      h('div', null, h('div', { class: 'small muted' }, '充电桩发来的请求'), h('pre', { class: 'json' }, pretty(p.payload)),
        def ? fieldsDetails(c.catalog, '请求字段说明', def.req) : null,
        def && def.notes && def.notes.length ? h('details', { class: 'fields' }, h('summary', null, '测试要点'), h('ul', { class: 'small' }, def.notes.map((n) => h('li', null, n)))) : null),
      h('div', null,
        h('div', { class: 'row', style: 'margin-bottom:6px' }, h('span', { class: 'small muted' }, '回复内容 · 预设'), presetSel,
          h('button', { class: 'btn small', onclick: () => ed.format() }, '格式化'),
          h('button', { class: 'btn small', onclick: () => savePresetPrompt(c.catalog, p.action, 'res', ed.get(), presetSel.value) }, '存为预设'),
          h('button', { class: 'btn small', title: '删除选中的“我的预设”', onclick: () => deletePreset(c.catalog, p.action, 'res', presetSel.value) }, '删除预设')),
        ed.el,
        def ? fieldsDetails(c.catalog, '回复字段说明', def.res) : null,
        errBox)),
    h('div', { class: 'pf' },
      h('button', { class: 'btn primary', onclick: () => send('result') }, '发送 CallResult'),
      h('button', { class: 'btn danger', onclick: () => errBox.classList.toggle('show') }, '发送 CallError…'),
      adhoc ? null : h('button', { class: 'btn', onclick: () => send('drop'), title: '不发送任何回复（充电桩会等到超时）' }, '不回复'),
      h('span', { class: 'hint' }, '可用占位符 {{now}}、{{seq}}、{{req.字段}} 等，见手册“模板占位符”')));
  card._refreshPresets = () => { const v = presetSel.value; presets = fillPresetSelect(presetSel, c.catalog, p.action, 'res', v); };
  return card;
}

async function savePresetPrompt(cat, action, kind, payload, current) {
  const err = checkJSON(payload);
  if (err) { toast('JSON 有错误，不能保存：' + err, 'err'); return; }
  const name = prompt(`为 ${action} 的${kind === 'req' ? '请求' : '回复'}保存预设，名称：`, current && !current.startsWith('★') ? current + '（修改）' : '');
  if (!name) return;
  await run(() => api('/api/presets', { catalog: cat, action, kind, name, payload }), '预设已保存');
}

async function deletePreset(cat, action, kind, name) {
  const users = (S.config.userPresets[`${cat}|${action}|${kind}`] || []).map((p) => p.name);
  if (!users.includes(name)) { toast('只能删除“我的预设”（带 ★ 的）', 'err'); return; }
  if (!confirm(`删除预设“${name}”？`)) return;
  await run(() => api('/api/presets', { catalog: cat, action, kind, name, delete: true }), '已删除');
}

// ---------------- send ----------------
let sendUI = null;

function renderSend() {
  const c = cur();
  const box = $('#tab-send');
  box.innerHTML = '';
  const msgs = (S.cat[c.catalog] ? S.cat[c.catalog].messages : []).filter((m) => m.dir !== 'cs2csms');
  const actSel = h('select', { style: 'min-width:260px' });
  for (const cat of S.cat[c.catalog].categories) {
    const items = msgs.filter((m) => m.cat === cat);
    if (items.length) actSel.appendChild(h('optgroup', { label: cat }, items.map((m) => h('option', { value: m.action }, m.action))));
  }
  actSel.appendChild(h('optgroup', { label: '其他' }, h('option', { value: '__custom__' }, '自定义 Action…')));
  const customIn = h('input', { type: 'text', placeholder: 'Action 名称', style: 'display:none;width:200px' });
  const presetSel = h('select', { style: 'min-width:200px' });
  const ed = jsonEditor('{}', 16);
  const idIn = h('input', { type: 'text', placeholder: '留空自动生成', style: 'width:300px', class: 'mono' });
  const delayIn = h('input', { type: 'number', min: 0, step: 1, value: 0, style: 'width:90px' });
  const doc = h('div', { class: 'side' });
  const calls = h('div');
  let presets = [];

  const action = () => (actSel.value === '__custom__' ? customIn.value.trim() : actSel.value);
  function loadAction(a, payload) {
    if (msgs.some((m) => m.action === a)) { actSel.value = a; customIn.style.display = 'none'; } else { actSel.value = '__custom__'; customIn.style.display = ''; customIn.value = a || ''; }
    S.sendAction[c.catalog] = a;
    presets = fillPresetSelect(presetSel, c.catalog, a, 'req');
    ed.set(payload !== undefined ? payload : (presets[0] ? presets[0].payload : '{}'));
    renderDoc(a);
  }
  function renderDoc(a) {
    doc.innerHTML = '';
    const d = msgDef(c.catalog, a);
    if (!d) { doc.appendChild(h('div', { class: 'hint' }, '自定义 Action：没有内置说明。')); return; }
    doc.append(h('h3', { style: 'margin:0 0 4px' }, a, ' ', h('span', { class: 'badge out' }, 'CSMS → 充电桩')),
      h('div', null, d.summary),
      d.desc ? h('div', { class: 'small', style: 'margin-top:6px', html: d.desc }) : null,
      fieldsDetails(c.catalog, '请求字段', d.req, true),
      fieldsDetails(c.catalog, '充电桩应答字段', d.res, true),
      d.notes && d.notes.length ? h('details', { class: 'fields', open: true }, h('summary', null, '测试要点'), h('ul', { class: 'small' }, d.notes.map((n) => h('li', null, n)))) : null,
      h('p', null, h('a', { href: '#', onclick: (e) => { e.preventDefault(); showPage('manual'); showMsg(c.catalog, a); } }, '在手册中查看')));
  }
  actSel.addEventListener('change', () => { if (actSel.value === '__custom__') { customIn.style.display = ''; presets = fillPresetSelect(presetSel, c.catalog, customIn.value, 'req'); renderDoc(''); } else loadAction(actSel.value); });
  customIn.addEventListener('change', () => { presets = fillPresetSelect(presetSel, c.catalog, customIn.value.trim(), 'req'); });
  presetSel.addEventListener('change', () => { const p = presets.find((x) => x.name === presetSel.value); if (p) ed.set(p.payload); });

  async function send() {
    const a = action();
    if (!a) { toast('请填写 Action', 'err'); return; }
    const err = checkJSON(ed.get());
    if (err) { toast('JSON 格式错误：' + err, 'err'); return; }
    const delay = Math.round(Number(delayIn.value || 0) * 1000);
    if (await run(() => api(`/api/conn/${c.id}/call`, { action: a, payload: ed.get(), msgId: idIn.value.trim(), delayMs: delay }), delay ? `已计划 ${delayIn.value} 秒后发送` : `${a} 已发送`)) {
      idIn.value = '';
    }
  }

  box.appendChild(h('div', { class: 'send-grid' },
    h('div', null,
      h('div', { class: 'form-row' }, h('label', null, 'Action'), actSel, customIn),
      h('div', { class: 'form-row' }, h('label', null, '预设'), presetSel,
        h('button', { class: 'btn small', onclick: () => ed.format() }, '格式化'),
        h('button', { class: 'btn small', onclick: () => savePresetPrompt(c.catalog, action(), 'req', ed.get(), presetSel.value) }, '存为预设'),
        h('button', { class: 'btn small', onclick: () => deletePreset(c.catalog, action(), 'req', presetSel.value) }, '删除预设')),
      ed.el,
      h('div', { class: 'form-row', style: 'margin-top:8px' }, h('label', null, '消息 ID'), idIn),
      h('div', { class: 'form-row' }, h('label', null, '延时发送'), delayIn, h('span', { class: 'hint' }, '秒（0 = 立即发送）')),
      h('div', { class: 'form-row' }, h('label', null, ''), h('button', { class: 'btn primary', onclick: send }, '发送 ▶'),
        c.state !== 'open' ? h('span', { class: 'jsonbad' }, '连接已关闭，无法发送') : null),
      h('h3', { style: 'margin:18px 0 6px;font-size:14px' }, '最近发送的指令'),
      calls),
    doc));
  sendUI = { calls, refreshPresets: () => { const v = presetSel.value; presets = fillPresetSelect(presetSel, c.catalog, action(), 'req', v); }, loadAction };
  loadAction(S.sendAction[c.catalog] || (c.catalog === 'ocpp1.6' ? 'RemoteStartTransaction' : 'RequestStartTransaction'));
  renderCalls();
}

function setSendAction(a, payload) { if (sendUI) sendUI.loadAction(a, payload); }

function renderCalls() {
  const c = cur();
  if (!sendUI || !c) return;
  const box = sendUI.calls;
  box.innerHTML = '';
  const list = [...(c.calls || [])].reverse().slice(0, 30);
  if (!list.length) { box.appendChild(h('div', { class: 'hint' }, '还没有发送过指令')); return; }
  const st = { waiting: ['等待应答', 'warn'], result: ['已应答', 'out'], error: ['CallError', 'err'], timeout: ['超时', 'err'], 'late-result': ['超时后应答', 'warn'], 'late-error': ['超时后 CallError', 'err'] };
  box.appendChild(h('table', { class: 'grid calls-table' },
    h('tr', null, h('th', null, '时间'), h('th', null, 'Action'), h('th', null, '状态'), h('th', null, '应答')),
    list.map((k) => {
      const resp = k.respSeq ? findLog(k.respSeq) : null;
      const s = st[k.status] || [k.status, ''];
      return h('tr', null, h('td', { class: 'mono' }, fmtTime(k.sentAt)), h('td', null, k.action),
        h('td', null, h('span', { class: 'badge ' + s[1] }, s[0])),
        h('td', { class: 'mono', style: 'cursor:pointer;max-width:380px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', onclick: () => jumpToLog(k.respSeq || k.logSeq) },
          resp ? summarize(resp) : '—'));
    })));
}

// ---------------- policies ----------------
function effectivePolicy(c, action) {
  if (c.policies[action]) return c.policies[action];
  const d = S.config.defaultPolicies[c.catalog];
  if (d && d[action]) return d[action];
  if (msgDef(c.catalog, action)) return { mode: 'auto' };
  return { mode: 'error', errorCode: 'NotImplemented', errorDesc: 'Unknown action' };
}

function renderPolicy(force) {
  const c = cur();
  const sig = JSON.stringify([c.id, c.policies, c.manualAll, S.config.userPresets, S.config.defaultPolicies[c.catalog]]);
  if (!force && sig === S.polSig) return;
  S.polSig = sig;
  const box = $('#tab-policy');
  const scroll = box.scrollTop;
  box.innerHTML = '';
  const cat = S.cat[c.catalog];
  const actions = cat.messages.filter((m) => m.dir !== 'csms2cs').map((m) => m.action);
  const seen = new Set(actions);
  for (const a of Object.keys(c.policies)) if (!seen.has(a)) { actions.push(a); seen.add(a); }
  for (const e of S.logs.get(c.id) || []) if (e.dir === 'in' && e.kind === 'call' && !seen.has(e.action)) { actions.push(e.action); seen.add(e.action); }

  const rows = actions.map((a) => {
    const p = effectivePolicy(c, a);
    const def = msgDef(c.catalog, a);
    const modeSel = h('select', null, MODES.map(([v, t]) => h('option', { value: v }, t)));
    modeSel.value = p.mode || 'auto';
    const presetSel = h('select', { style: 'max-width:240px' });
    const list = fillPresetSelect(presetSel, c.catalog, a, 'res', p.preset);
    if (!p.preset && list.length) presetSel.value = list[0].name;
    const delayIn = h('input', { type: 'number', min: 0, step: 100, value: p.delayMs || 3000, style: 'width:90px' });
    const codeSel = h('select', null, (ERROR_CODES[c.catalog] || []).map((x) => h('option', { value: x }, x)));
    codeSel.value = p.errorCode || 'NotImplemented';
    const descIn = h('input', { type: 'text', value: p.errorDesc || '', placeholder: '错误描述', style: 'width:140px' });
    const extra = h('td');
    const showExtra = () => {
      extra.innerHTML = '';
      if (modeSel.value === 'delay') extra.append(delayIn, ' 毫秒');
      if (modeSel.value === 'error') extra.append(codeSel, ' ', descIn);
      presetSel.disabled = modeSel.value === 'noreply' || modeSel.value === 'error';
    };
    showExtra();
    const save = () => {
      showExtra();
      const pol = { mode: modeSel.value, preset: presetSel.value, delayMs: Number(delayIn.value) || 0, errorCode: codeSel.value, errorDesc: descIn.value };
      run(() => api(`/api/conn/${c.id}/policy`, { action: a, policy: pol }));
    };
    [modeSel, presetSel, delayIn, codeSel, descIn].forEach((el) => el.addEventListener('change', save));
    return h('tr', { class: (c.policies[a] ? 'overridden ' : '') + 'mode-' + (p.mode || 'auto') },
      h('td', null, h('b', null, a), def ? h('div', { class: 'small muted' }, def.summary) : h('div', { class: 'small', style: 'color:var(--warn)' }, '不在消息目录中')),
      h('td', null, modeSel), h('td', null, presetSel), extra);
  });

  box.appendChild(h('div', { class: 'tab-pad' },
    h('div', { class: 'row', style: 'margin-bottom:10px' },
      h('span', { class: 'hint grow' }, '充电桩发来请求时，CSMS 按这里的设置回复。修改立即生效，只影响本连接。“手动回复”的消息会出现在“待回复”里。',
        c.manualAll ? h('b', { style: 'color:var(--warn)' }, '　当前已开启“全部手动回复”，下表暂时不起作用。') : null),
      h('button', { class: 'btn small', onclick: () => run(() => api(`/api/conn/${c.id}/policy-default`), '已保存：以后新连接（同一 OCPP 版本）默认使用这些策略') }, '设为新连接的默认策略'),
      h('button', { class: 'btn small', onclick: () => { if (confirm('清除已保存的默认策略？（新连接将恢复为全部自动回复）')) run(() => api('/api/policy-default/clear', { catalog: c.catalog }), '已清除'); } }, '清除默认策略')),
    h('table', { class: 'grid pol-table' },
      h('tr', null, h('th', null, '收到的消息'), h('th', null, '回复方式'), h('th', null, '回复预设'), h('th', null, '参数')),
      rows)));
  box.scrollTop = scroll;
}

// ---------------- control ----------------
function renderControl(force) {
  const c = cur();
  const sig = JSON.stringify([c.id, c.state, c.autoPong, c.catalog]);
  if (!force && sig === S.ctlSig) return;
  S.ctlSig = sig;
  const box = $('#tab-control');
  box.innerHTML = '';
  const open = c.state === 'open';
  const codeSel = h('select', null, CLOSE_CODES.map(([v, t]) => h('option', { value: v }, t)));
  const codeIn = h('input', { type: 'number', value: 1000, style: 'width:80px' });
  codeSel.addEventListener('change', () => { codeIn.value = codeSel.value; });
  const reasonIn = h('input', { type: 'text', placeholder: 'reason（可空）', style: 'width:220px' });
  const pingIn = h('input', { type: 'text', placeholder: 'Ping 数据（可空）', style: 'width:200px' });
  const rawTa = h('textarea', { class: 'code', rows: 6, spellcheck: 'false' });
  rawTa.value = '[2, "{{uuid}}", "Heartbeat", {}]';
  const tpl = (t) => () => { rawTa.value = t; };
  const catSel = h('select', null, h('option', { value: 'ocpp2.0.1' }, 'OCPP 2.0.1'), h('option', { value: 'ocpp1.6' }, 'OCPP 1.6'));
  catSel.value = c.catalog;
  catSel.addEventListener('change', () => run(() => api(`/api/conn/${c.id}/settings`, { catalog: catSel.value })));
  box.appendChild(h('div', { class: 'tab-pad', style: 'max-width:900px' },
    !open ? h('p', { class: 'jsonbad' }, '连接已关闭，以下操作不可用。') : null,
    h('div', { class: 'ctl-section card tab-pad' }, h('h3', null, '关闭连接'),
      h('div', { class: 'row' }, 'Close code', codeSel, codeIn, reasonIn,
        h('button', { class: 'btn danger', disabled: !open, onclick: () => run(() => api(`/api/conn/${c.id}/close`, { code: Number(codeIn.value), reason: reasonIn.value }), '已发送 Close 帧') }, '发送 Close 帧')),
      h('div', { class: 'row', style: 'margin-top:8px' },
        h('button', { class: 'btn danger', disabled: !open, onclick: () => { if (confirm('直接断开 TCP 连接（不发送 Close 帧，模拟网络中断）？')) run(() => api(`/api/conn/${c.id}/close`, { abrupt: true })); } }, '直接断开 TCP（模拟断网）'),
        h('span', { class: 'hint' }, '发送 Close 帧 = 正常关闭；直接断开 = 充电桩看到的是异常断线（1006）'))),
    h('div', { class: 'ctl-section card tab-pad' }, h('h3', null, 'WebSocket Ping / Pong'),
      h('div', { class: 'row' }, pingIn, h('button', { class: 'btn', disabled: !open, onclick: () => run(() => api(`/api/conn/${c.id}/ping`, { data: pingIn.value }), '已发送 Ping') }, '发送 Ping')),
      h('div', { class: 'row', style: 'margin-top:8px' },
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: c.autoPong, disabled: !open, onchange: (e) => run(() => api(`/api/conn/${c.id}/settings`, { autoPong: e.target.checked })) }), '自动回应充电桩的 Ping'),
        h('span', { class: 'hint' }, '关闭后 CSMS 不再回 Pong，可测试充电桩的断线检测（WebSocketPingInterval）。'))),
    h('div', { class: 'ctl-section card tab-pad' }, h('h3', null, '发送原始帧'),
      h('div', { class: 'row', style: 'margin-bottom:6px' }, '模板：',
        h('button', { class: 'btn small', onclick: tpl('[2, "{{uuid}}", "Heartbeat", {}]') }, 'CALL'),
        h('button', { class: 'btn small', onclick: tpl('[3, "消息ID", {}]') }, 'CALLRESULT'),
        h('button', { class: 'btn small', onclick: tpl('[4, "消息ID", "InternalError", "description", {}]') }, 'CALLERROR'),
        h('button', { class: 'btn small', onclick: tpl('[2, "{{uuid}}", "UnknownAction", {}]') }, '未知 Action'),
        h('button', { class: 'btn small', onclick: tpl('{"this is": "not an array"}') }, '格式错误'),
        h('button', { class: 'btn small', onclick: tpl('[2, "{{uuid}}", "Reset"') }, '不完整 JSON')),
      rawTa,
      h('div', { class: 'row', style: 'margin-top:6px' },
        h('button', { class: 'btn primary', disabled: !open, onclick: () => run(() => api(`/api/conn/${c.id}/raw`, { text: rawTa.value }), '已发送') }, '发送原始帧'),
        h('span', { class: 'hint' }, '内容原样发送（占位符会被替换），不做任何格式检查。'))),
    h('div', { class: 'ctl-section card tab-pad' }, h('h3', null, '消息目录'),
      h('div', { class: 'row' }, '本连接使用的预设和说明：', catSel,
        h('span', { class: 'hint' }, '根据握手时的子协议自动选择；只有在充电桩没有发送子协议等情况下才需要手动修改。')))));
}

function renderHS() {
  const c = cur();
  const i = c.hs;
  const box = $('#tab-hs');
  box.innerHTML = '';
  const kv = [
    ['请求路径', i.path], ['来源地址', i.remote], ['充电桩请求的子协议', i.offered.length ? i.offered.join(', ') : '（无）'],
    ['CSMS 返回的子协议', i.subprotocol || '（未返回）'], ['TLS', i.tls ? '是（wss）' : '否（ws）'],
    ['客户端证书', i.clientCert || '（无）'], ['Basic Auth', i.hasAuth ? `用户名：${i.authUser}　密码：${i.authPass}` : '未携带'],
    ['认证结果', i.authResult],
  ];
  box.appendChild(h('div', { class: 'tab-pad', style: 'max-width:1000px' },
    h('table', { class: 'grid' }, kv.map(([k, v]) => h('tr', null, h('th', { style: 'width:200px;position:static' }, k), h('td', { class: 'mono' }, v)))),
    h('h3', { style: 'font-size:14px' }, 'HTTP 请求头'),
    h('table', { class: 'grid' }, Object.entries(i.headers || {}).sort().map(([k, v]) => h('tr', null, h('th', { style: 'width:240px;position:static' }, k), h('td', { class: 'mono', style: 'word-break:break-all' }, v.join(', ')))))));
}

function updateConnView() {
  const c = cur();
  if (!c) return;
  renderHead();
  syncPending();
  renderCalls();
  renderPolicy(false);
  renderControl(false);
}

// ============================================================
// handbook
// ============================================================
let manQuery = '';
let manSel = null;

function renderManNav() {
  const nav = $('#man-nav');
  nav.innerHTML = '';
  const search = h('input', { type: 'text', placeholder: '搜索消息、字段、说明…', value: manQuery });
  search.addEventListener('input', () => { manQuery = search.value; renderManNav(); const s = $('#man-nav input'); s.focus(); s.setSelectionRange(s.value.length, s.value.length); });
  nav.appendChild(search);
  const q = manQuery.trim().toLowerCase();
  const link = (key, label, onclick, dir) => {
    const a = h('a', { class: manSel === key ? 'active' : '', onclick }, label, dir ? h('span', { class: 'd' }, dir) : null);
    return a;
  };
  nav.appendChild(h('div', { class: 'grp' }, '指南'));
  S.guide.filter((g) => !q || (g.title + g.html).toLowerCase().includes(q))
    .forEach((g) => nav.appendChild(link('g:' + g.id, g.title, () => showGuide(g.id))));
  for (const key of ['ocpp2.0.1', 'ocpp1.6']) {
    const cat = S.cat[key];
    if (!cat) continue;
    nav.appendChild(h('div', { class: 'grp' }, cat.title));
    for (const cg of cat.categories) {
      const items = cat.messages.filter((m) => m.cat === cg && (!q || JSON.stringify(m).toLowerCase().includes(q)));
      if (!items.length) continue;
      nav.appendChild(h('div', { class: 'sub' }, cg));
      items.forEach((m) => nav.appendChild(link(`m:${key}:${m.action}`, m.action, () => showMsg(key, m.action),
        m.dir === 'cs2csms' ? '桩→CSMS' : m.dir === 'csms2cs' ? 'CSMS→桩' : '双向')));
    }
    const enums = Object.keys(cat.enums).filter((n) => !q || (n + JSON.stringify(cat.enums[n])).toLowerCase().includes(q));
    if (enums.length) {
      nav.appendChild(h('div', { class: 'sub' }, '枚举类型'));
      enums.forEach((n) => nav.appendChild(link(`e:${key}:${n}`, n, () => showEnum(key, n))));
    }
  }
}

function manShow(key, ...content) {
  manSel = key;
  renderManNav();
  const body = $('#man-body');
  body.innerHTML = '';
  body.append(...content.filter(Boolean));
  body.scrollTop = 0;
}

function showGuide(id) {
  const g = S.guide.find((x) => x.id === id);
  if (!g) return;
  manShow('g:' + id, h('h1', null, g.title), h('div', { html: g.html }));
}

function showMsg(catKey, action) {
  const cat = S.cat[catKey];
  const m = cat && cat._by[action];
  if (!m) { toast(`手册里没有 ${action}`, 'err'); return; }
  const dirText = m.dir === 'cs2csms' ? '充电桩 → CSMS（CSMS 回复）' : m.dir === 'csms2cs' ? 'CSMS → 充电桩（充电桩回复）' : '双向';
  const c = cur();
  const presetBlock = (title, list, kind) => (list && list.length ? [h('h3', null, title), list.map((p) => h('div', { class: 'preset' },
    h('div', { class: 'row' }, h('b', null, p.name),
      h('button', { class: 'btn small', onclick: () => copyText(pretty(p.payload)) }, '复制'),
      kind === 'req' && c && c.catalog === catKey && c.state === 'open'
        ? h('button', { class: 'btn small primary', onclick: () => { showPage('work'); setTab('send'); setSendAction(action, pretty(p.payload)); } }, `填入“发送指令”（${c.chargerId}）`) : null),
    h('pre', { class: 'json' }, pretty(p.payload))))] : null);
  manShow(`m:${catKey}:${action}`,
    h('h1', null, action),
    h('div', { class: 'row' }, h('span', { class: 'badge ' + (m.dir === 'cs2csms' ? 'in' : 'out') }, dirText), h('span', { class: 'badge' }, cat.title), m.uc ? h('span', { class: 'badge' }, '用例 ' + m.uc) : null),
    h('p', null, h('b', null, m.summary)),
    m.desc ? h('p', { html: m.desc }) : null,
    h('h3', null, m.dir === 'csms2cs' ? '请求字段（CSMS 发送）' : '请求字段（充电桩发送）'), fieldsTable(catKey, m.req),
    h('h3', null, m.dir === 'csms2cs' ? '应答字段（充电桩回复）' : '应答字段（CSMS 回复）'), fieldsTable(catKey, m.res),
    m.notes && m.notes.length ? h('div', null, h('h3', null, '测试要点'), h('ul', null, m.notes.map((n) => h('li', null, n)))) : null,
    presetBlock(m.dir === 'cs2csms' ? '请求示例' : '请求预设', m.requestPresets, m.dir === 'cs2csms' ? 'example' : 'req'),
    presetBlock(m.dir === 'csms2cs' ? '应答示例' : '回复预设', m.responsePresets, 'res'));
}

function showEnum(catKey, name) {
  const e = S.cat[catKey] && S.cat[catKey].enums[name];
  if (!e) return;
  manShow(`e:${catKey}:${name}`, h('h1', null, name), h('p', null, e.desc),
    h('table', null, h('tr', null, h('th', null, '值'), h('th', null, '含义')),
      e.values.map(([v, d]) => h('tr', null, h('td', { class: 'mono' }, v), h('td', null, d)))));
}

// ============================================================
// settings
// ============================================================
async function renderSettings() {
  const cfg = JSON.parse(JSON.stringify(S.config));
  const box = $('#settings');
  box.innerHTML = '';
  let ifs = [];
  try { ifs = await (await fetch('/api/interfaces')).json(); } catch (_) { /* ignore */ }
  const ipSel = h('select');
  ipSel.appendChild(h('option', { value: '0.0.0.0' }, '0.0.0.0（所有网卡，推荐）'));
  ifs.forEach((ip) => ipSel.appendChild(h('option', { value: ip }, ip)));
  if (cfg.listenIp && cfg.listenIp !== '0.0.0.0' && !ifs.includes(cfg.listenIp)) ipSel.appendChild(h('option', { value: cfg.listenIp }, cfg.listenIp + '（当前不存在）'));
  ipSel.value = cfg.listenIp;
  const portIn = h('input', { type: 'number', min: 1, max: 65535, value: cfg.port, style: 'width:100px' });
  const pathIn = h('input', { type: 'text', value: cfg.pathHint, style: 'width:160px' });
  const tlsCk = h('input', { type: 'checkbox', checked: cfg.tls });
  const certIn = h('input', { type: 'text', value: cfg.certFile, placeholder: '留空 = 自动生成自签名证书', style: 'width:380px' });
  const keyIn = h('input', { type: 'text', value: cfg.keyFile, placeholder: '留空 = 自动生成', style: 'width:380px' });
  const ccCk = h('input', { type: 'checkbox', checked: cfg.requestClientCert });
  const autoCk = h('input', { type: 'checkbox', checked: cfg.autoStart });
  const hsSel = h('select', null, h('option', { value: 'auto' }, '自动接受（认证通过即接受）'), h('option', { value: 'manual' }, '手动确认（每次连接由我决定）'), h('option', { value: 'reject' }, '全部拒绝'));
  hsSel.value = cfg.handshakeMode;
  const rejSel = h('select', null, [400, 401, 403, 404, 500, 503].map((c) => h('option', { value: c }, 'HTTP ' + c)));
  rejSel.value = String(cfg.rejectStatus);
  const hsTo = h('input', { type: 'number', min: 5, value: cfg.handshakeTimeoutSec, style: 'width:90px' });
  const known = ['auto', 'client-first', 'none', 'ocpp2.0.1', 'ocpp2.1', 'ocpp1.6'];
  const spSel = h('select', null,
    h('option', { value: 'auto' }, '自动（按下面的优先顺序选择充电桩请求的）'),
    h('option', { value: 'client-first' }, '使用充电桩列出的第一个'),
    h('option', { value: 'none' }, '不返回子协议（测试）'),
    h('option', { value: 'ocpp2.0.1' }, '强制返回 ocpp2.0.1'),
    h('option', { value: 'ocpp2.1' }, '强制返回 ocpp2.1'),
    h('option', { value: 'ocpp1.6' }, '强制返回 ocpp1.6'),
    h('option', { value: '__custom__' }, '强制返回自定义值…'));
  const spCustom = h('input', { type: 'text', style: 'width:160px;display:none', placeholder: '子协议名' });
  if (known.includes(cfg.subprotocolMode)) spSel.value = cfg.subprotocolMode; else { spSel.value = '__custom__'; spCustom.value = cfg.subprotocolMode; spCustom.style.display = ''; }
  spSel.addEventListener('change', () => { spCustom.style.display = spSel.value === '__custom__' ? '' : 'none'; });
  const prefIn = h('input', { type: 'text', value: cfg.preferredProtocols.join(', '), style: 'width:300px' });
  const authSel = h('select', null, h('option', { value: 'off' }, '不检查（接受任何密码或无密码）'), h('option', { value: 'check' }, '检查密码（不正确返回 HTTP 401）'));
  authSel.value = cfg.authMode;
  const userCk = h('input', { type: 'checkbox', checked: cfg.authCheckUser });
  const pwBody = h('tbody');
  const addPw = (id = '', pw = '') => {
    const tr = h('tr', null,
      h('td', null, h('input', { type: 'text', value: id, placeholder: '充电桩 ID（* = 全部）', class: 'pw-id' })),
      h('td', null, h('input', { type: 'text', value: pw, placeholder: '密码', class: 'pw-pw mono', style: 'width:260px' })),
      h('td', null, h('button', { class: 'btn small', onclick: () => tr.remove() }, '删除')));
    pwBody.appendChild(tr);
  };
  (cfg.authPasswords || []).forEach((e) => addPw(e.chargerId, e.password));
  const toIn = h('input', { type: 'number', min: 1, value: cfg.callTimeoutSec, style: 'width:90px' });

  const collect = () => {
    cfg.listenIp = ipSel.value; cfg.port = Number(portIn.value); cfg.pathHint = pathIn.value;
    cfg.tls = tlsCk.checked; cfg.certFile = certIn.value.trim(); cfg.keyFile = keyIn.value.trim(); cfg.requestClientCert = ccCk.checked;
    cfg.autoStart = autoCk.checked; cfg.handshakeMode = hsSel.value; cfg.rejectStatus = Number(rejSel.value); cfg.handshakeTimeoutSec = Number(hsTo.value);
    cfg.subprotocolMode = spSel.value === '__custom__' ? spCustom.value.trim() : spSel.value;
    cfg.preferredProtocols = prefIn.value.split(',').map((s) => s.trim()).filter(Boolean);
    cfg.authMode = authSel.value; cfg.authCheckUser = userCk.checked;
    cfg.authPasswords = $$('tr', pwBody).map((tr) => ({ chargerId: $('.pw-id', tr).value.trim(), password: $('.pw-pw', tr).value })).filter((e) => e.chargerId);
    cfg.callTimeoutSec = Number(toIn.value);
    return cfg;
  };
  const save = (restart) => run(async () => { await api('/api/config', { config: collect(), restart }); S.settingsDirty = false; }, restart ? '设置已保存，服务已重启' : '设置已保存');
  const row = (label, ...kids) => h('div', { class: 'form-row' }, h('label', null, label), ...kids);

  box.append(
    h('fieldset', null, h('legend', null, 'OCPP 服务（充电桩连接的地址）'),
      row('监听 IP', ipSel, h('span', { class: 'hint' }, '选择充电桩所在网络的网卡，或 0.0.0.0 监听全部')),
      row('端口', portIn),
      row('路径提示', pathIn, h('span', { class: 'hint' }, '只用于显示地址；实际接受任何路径，路径最后一段作为充电桩 ID')),
      row('', h('label', { class: 'check' }, autoCk, '程序启动时自动开始服务')),
      row('TLS (wss)', h('label', { class: 'check' }, tlsCk, '启用 TLS（安全等级 2/3）'), h('a', { href: '/api/cert', class: 'btn small' }, '下载当前证书')),
      row('证书文件', certIn), row('私钥文件', keyIn),
      row('', h('label', { class: 'check' }, ccCk, '请求客户端证书（安全等级 3，只记录不校验）'))),
    h('fieldset', null, h('legend', null, '连接建立（握手）'),
      row('握手模式', hsSel), row('拒绝时返回', rejSel, h('span', { class: 'hint' }, '“全部拒绝”模式使用')),
      row('手动确认超时', hsTo, h('span', { class: 'hint' }, '秒，超时自动拒绝（HTTP 503）')),
      row('返回子协议', spSel, spCustom),
      row('优先顺序', prefIn, h('span', { class: 'hint' }, '“自动”模式时使用，逗号分隔'))),
    h('fieldset', null, h('legend', null, '充电桩认证（HTTP Basic Auth）'),
      row('认证检查', authSel),
      row('', h('label', { class: 'check' }, userCk, '同时检查用户名必须等于充电桩 ID')),
      h('table', { class: 'grid', style: 'width:auto' }, h('thead', null, h('tr', null, h('th', null, '充电桩 ID'), h('th', null, '密码'), h('th', null, ''))), pwBody),
      h('div', { style: 'margin-top:6px' }, h('button', { class: 'btn small', onclick: () => addPw() }, '+ 添加'),
        h('span', { class: 'hint' }, '　ID 填 * 表示所有充电桩共用该密码'))),
    h('fieldset', null, h('legend', null, '其他'),
      row('指令超时', toIn, h('span', { class: 'hint' }, '秒，CSMS 发出的指令超过此时间没有应答则标记为超时')),
      h('div', { class: 'hint' }, '数据目录：', S.dataDir)),
    h('div', { class: 'actions' },
      h('button', { class: 'btn primary', onclick: () => save(true) }, '保存并重启服务'),
      h('button', { class: 'btn', onclick: () => save(false) }, '仅保存'),
      h('span', { class: 'hint' }, '重启服务不会断开已有连接；监听地址/端口/TLS 的修改需要重启服务才生效。')));
  box.addEventListener('input', () => { S.settingsDirty = true; }, { once: true });
}

// ============================================================
// pages & events
// ============================================================
function showPage(p) {
  S.page = p;
  $$('header nav button').forEach((b) => b.classList.toggle('active', b.dataset.page === p));
  $$('.page').forEach((el) => el.classList.toggle('active', el.id === 'page-' + p));
  if (p === 'manual' && !manSel) showGuide('quickstart');
  if (p === 'settings') { S.settingsDirty = false; renderSettings(); }
}
$$('header nav button').forEach((b) => b.addEventListener('click', () => showPage(b.dataset.page)));

function refreshPresetSelects() {
  $$('.pend-card').forEach((card) => card._refreshPresets && card._refreshPresets());
  if (sendUI) sendUI.refreshPresets();
  if (S.sel) renderPolicy(false);
}

function handle(m) {
  switch (m.t) {
    case 'snapshot': {
      S.config = m.config; S.server = m.server; S.version = m.version; S.dataDir = m.dataDir;
      S.conns = new Map(m.conns.map((c) => [c.id, c]));
      S.order = m.conns.map((c) => c.id);
      S.logs = new Map(Object.entries(m.logs || {}));
      S.hs = new Map((m.handshakes || []).map((x) => [x.id, x]));
      S.sys = m.sys || [];
      if (S.sel && !S.conns.has(S.sel)) S.sel = null;
      if (!S.sel && S.order.length) S.sel = S.order[S.order.length - 1];
      renderServer(); renderHandshakes(); renderConnList(); renderSys(); renderConnView();
      if (S.page === 'settings' && !S.settingsDirty) renderSettings();
      if (!S.hashApplied) { S.hashApplied = true; applyHash(); }
      break;
    }
    case 'server': S.server = m.server; renderServer(); if (!S.sel) renderWelcome(); break;
    case 'config':
      S.config = m.config;
      refreshPresetSelects();
      if (S.page === 'settings' && !S.settingsDirty) renderSettings();
      break;
    case 'hs': S.hs.set(m.hs.id, m.hs); renderHandshakes(); break;
    case 'hsdone': S.hs.delete(m.id); renderHandshakes(); break;
    case 'conn': {
      const isNew = !S.conns.has(m.conn.id);
      S.conns.set(m.conn.id, m.conn);
      if (isNew) {
        S.order.push(m.conn.id);
        if (!S.logs.has(m.conn.id)) S.logs.set(m.conn.id, []);
        const c0 = cur();
        if (!c0 || c0.state === 'closed') { selectConn(m.conn.id); break; }
      }
      renderConnList();
      if (m.conn.id === S.sel) updateConnView();
      break;
    }
    case 'connrm': {
      S.conns.delete(m.id); S.logs.delete(m.id); S.order = S.order.filter((x) => x !== m.id);
      if (S.sel === m.id) { S.sel = null; renderConnView(); }
      renderConnList();
      break;
    }
    case 'log': {
      if (!S.logs.has(m.conn)) S.logs.set(m.conn, []);
      const l = S.logs.get(m.conn);
      l.push(m.e);
      if (l.length > 6000) l.splice(0, l.length - 6000);
      if (m.conn === S.sel) appendLog(m.e);
      break;
    }
    case 'logclear': S.logs.set(m.conn, []); if (m.conn === S.sel) renderLog(); break;
    case 'sys': S.sys.push(m.e); if (S.sys.length > 1000) S.sys.shift(); renderSys(); break;
    default: break;
  }
}

// deep links: #page=manual&guide=scenarios  #tab=pending  #msg=ocpp2.0.1:TransactionEvent
function applyHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  if (p.get('conn') && S.conns.has(p.get('conn'))) selectConn(p.get('conn'));
  if (p.get('tab') && S.sel) setTab(p.get('tab'));
  if (p.get('page')) showPage(p.get('page'));
  if (p.get('guide')) { showPage('manual'); showGuide(p.get('guide')); }
  if (p.get('msg')) { const [c, a] = p.get('msg').split(':'); showPage('manual'); showMsg(c, a); }
}

function connectEvents() {
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/events');
  ws.onopen = () => $('#ui-offline').classList.remove('show');
  ws.onmessage = (ev) => { try { handle(JSON.parse(ev.data)); } catch (e) { console.error(e); } };
  ws.onclose = () => { $('#ui-offline').classList.add('show'); setTimeout(connectEvents, 1500); };
}

setInterval(() => {
  const now = Date.now();
  $$('[data-since]').forEach((el) => { el.textContent = fmtElapsed(now - new Date(el.dataset.since).getTime()); });
  $$('[data-deadline]').forEach((el) => { el.textContent = `剩 ${Math.max(0, Math.round((new Date(el.dataset.deadline).getTime() - now) / 1000))} 秒`; });
}, 1000);

async function init() {
  const [c201, c16, guide] = await Promise.all(['/api/catalog/ocpp2.0.1', '/api/catalog/ocpp1.6', '/api/guide'].map((u) => fetch(u).then((r) => r.json())));
  for (const c of [c201, c16]) {
    c._by = {};
    c.messages.forEach((m) => { c._by[m.action] = m; });
    S.cat[c.key] = c;
  }
  S.guide = guide;
  connectEvents();
}
init().catch((e) => toast('初始化失败：' + e.message, 'err'));
