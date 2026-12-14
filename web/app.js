'use strict';

// ============================================================
// helpers
// ============================================================
// i18n: Chinese source strings are the keys; S.dict maps them to the chosen language.
function t(s, vars) {
  let out = (S.dict && S.dict[s]) || s;
  if (vars) out = out.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
  return out;
}
// tn translates a sentence whose {name} parts are elements; it returns a list for h().
function tn(s, nodes) {
  return ((S.dict && S.dict[s]) || s).split(/(\{\w+\})/).map((part) => {
    const m = /^\{(\w+)\}$/.exec(part);
    return m && m[1] in nodes ? nodes[m[1]] : part;
  }).filter((x) => x !== '');
}
const LANGS = [['zh', '中文'], ['en', 'English'], ['ja', '日本語']];
function browserLang() {
  const l = (navigator.language || '').toLowerCase();
  return l.startsWith('ja') ? 'ja' : l.startsWith('zh') ? 'zh' : 'en';
}
function i18nStatic() {
  document.documentElement.lang = S.lang === 'zh' ? 'zh-CN' : S.lang;
  for (const el of document.querySelectorAll('[data-i18n]')) {
    const n = [...el.childNodes].find((x) => x.nodeType === 3 && x.textContent.trim());
    if (n) n.textContent = n.textContent.replace(n.textContent.trim(), t(n.textContent.trim()));
  }
  for (const el of document.querySelectorAll('[placeholder]')) el.placeholder = t(el.placeholder);
  for (const el of document.querySelectorAll('[title]')) el.title = t(el.title);
}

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
  const el = h('div', { class: 'toast ' + kind }, msg);
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), kind === 'err' ? 7000 : 3000);
}

async function api(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  let j = {};
  try { j = await r.json(); } catch (_) { /* ignore */ }
  if (!r.ok || j.ok === false) throw new Error(j.error || r.statusText || t('请求失败'));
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
  if (s < 60) return t('{n} 秒', { n: s });
  return t('{m} 分 {s} 秒', { m: Math.floor(s / 60), s: s % 60 });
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
  lang: 'zh', dict: {}, scenarios: [],
  polOpen: new Set(), polDraft: {}, polExtra: {}, setSel: '',
};
const cur = () => (S.sel ? S.conns.get(S.sel) : null);

const CATALOGS = ['ocpp2.0.1', 'ocpp1.6', 'ocpp2.1'];
const ERROR_CODES = {
  'ocpp2.0.1': ['NotImplemented', 'NotSupported', 'InternalError', 'ProtocolError', 'SecurityError', 'FormatViolation', 'PropertyConstraintViolation', 'OccurrenceConstraintViolation', 'TypeConstraintViolation', 'GenericError', 'MessageTypeNotSupported', 'RpcFrameworkError'],
  'ocpp1.6': ['NotImplemented', 'NotSupported', 'InternalError', 'ProtocolError', 'SecurityError', 'FormationViolation', 'PropertyConstraintViolation', 'OccurenceConstraintViolation', 'TypeConstraintViolation', 'GenericError'],
};
const MODES = () => [['auto', t('自动回复')], ['manual', t('手动回复')], ['delay', t('延时回复')], ['noreply', t('不回复')], ['error', t('返回 CallError')], ['raw', t('原始帧回复')]];
const errorCodes = (cat) => ERROR_CODES[cat === 'ocpp1.6' ? 'ocpp1.6' : 'ocpp2.0.1'];
const CLOSE_CODES = () => [[1000, t('1000 正常关闭')], [1001, t('1001 离开 / 服务器关闭')], [1002, t('1002 协议错误')], [1003, t('1003 不支持的数据')], [1007, t('1007 数据不一致')], [1008, t('1008 违反策略')], [1009, t('1009 消息过大')], [1011, t('1011 服务器内部错误')], [1012, t('1012 服务重启')], [1013, t('1013 稍后再试')], [4000, t('4000（自定义）')]];
const catShort = (k) => (k === 'ocpp1.6' ? '1.6' : k === 'ocpp2.1' ? '2.1' : '2.0.1');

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
  (src || []).forEach((p) => list.push({ name: p.name, label: p.label || p.name, payload: pretty(p.payload), user: false, omit: p.omitUnless }));
  const fam = cat === 'ocpp2.1' ? ['ocpp2.1', 'ocpp2.0.1'] : [cat];
  fam.forEach((k) => ((S.config && S.config.userPresets[`${k}|${action}|${kind}`]) || []).forEach((p) => {
    if (!list.some((x) => x.user && x.name === p.name)) list.push({ name: p.name, label: p.name, payload: p.payload, user: true, cat: k });
  }));
  return list;
}

function fillPresetSelect(sel, cat, action, kind, selected) {
  const list = presetsFor(cat, action, kind);
  sel.innerHTML = '';
  if (!list.length) sel.appendChild(h('option', { value: '' }, t('（无预设）')));
  const cats = list.filter((p) => !p.user), users = list.filter((p) => p.user);
  if (cats.length) sel.appendChild(h('optgroup', { label: t('内置预设') }, cats.map((p) => h('option', { value: p.name }, p.label))));
  if (users.length) sel.appendChild(h('optgroup', { label: t('我的预设') }, users.map((p) => h('option', { value: p.name }, '★ ' + p.label))));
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
    status.textContent = e ? t('✗ JSON 格式错误：') + e : t('✓ JSON 格式正确（{{占位符}} 发送时替换）');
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
  if (!fields || !fields.length) return h('div', { class: 'hint' }, t('没有字段（payload 为 {}）'));
  return h('table', { class: 'grid fields' },
    h('tr', null, h('th', null, t('字段')), h('th', null, t('类型')), h('th', null, t('必填')), h('th', null, t('说明'))),
    fields.map(([n, ty, c, d]) => h('tr', null, h('td', { class: 'mono' }, n), h('td', null, typeCell(cat, ty)),
      h('td', null, c === '1' || c.startsWith('1..') ? h('b', null, t('必填')) : h('span', { class: 'muted' }, c)), h('td', null, d))));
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
  $('#srv-text').textContent = s.listening ? t('OCPP 服务运行中') : (s.error ? t('未运行：') + s.error : t('OCPP 服务已停止'));
  $('#srv-urls').textContent = s.listening ? s.urls.join('   ') : '';
  $('#srv-toggle').textContent = s.listening ? t('停止服务') : t('启动服务');
}

$('#srv-urls').addEventListener('click', () => {
  const u = (S.server && S.server.urls) || [];
  if (u.length) copyText(u[0].replace(t('<充电桩ID>'), ''));
});
$('#srv-toggle').addEventListener('click', () => {
  if (S.server && S.server.listening) {
    run(() => api('/api/server/stop', { closeConns: false }), t('已停止监听（已有连接保持不变）'));
  } else run(() => api('/api/server/start'), t('服务已启动'));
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
  ['ocpp2.0.1', 'ocpp2.1', 'ocpp1.6'].forEach((p) => { if (!i.offered.includes(p)) opts.push([p, p + t('（充电桩未请求）')]); });
  opts.push(['__none__', t('（不返回子协议）')]);
  opts.forEach(([v, x]) => subSel.appendChild(h('option', { value: v }, x)));
  subSel.value = x.suggestSub;
  const stSel = h('select', null, [400, 401, 403, 404, 500, 503].map((c) => h('option', { value: c }, 'HTTP ' + c)));
  stSel.value = String((S.config && S.config.rejectStatus) || 401);
  const decide = (accept) => run(() => api('/api/handshake/' + x.id, accept
    ? { accept: true, subprotocol: subSel.value }
    : { accept: false, status: Number(stSel.value), reason: t('手动拒绝') }));
  return h('div', { class: 'hs-card' },
    h('div', { class: 'title' }, h('span', { class: 'dot wait' }), x.chargerId,
      h('span', { class: 'grow' }), h('span', { class: 'small muted', 'data-deadline': x.deadlineAt }, t('剩 {n} 秒', { n: Math.max(0, Math.round((new Date(x.deadlineAt).getTime() - Date.now()) / 1000)) }))),
    h('div', { class: 'kv' }, t('来源 '), i.remote, t('　路径 '), i.path),
    h('div', { class: 'kv' }, t('请求子协议：'), i.offered.length ? i.offered.join(', ') : t('（无）')),
    h('div', { class: 'kv' }, t('Basic Auth：'), i.hasAuth ? t('用户名 {u} / 密码 {p}', { u: i.authUser, p: i.authPass }) : t('未携带'), t('（'), i.authResult, t('）')),
    i.clientCert ? h('div', { class: 'kv' }, t('客户端证书：'), i.clientCert) : null,
    h('div', { class: 'row' }, t('返回'), subSel, h('button', { class: 'btn small primary', onclick: () => decide(true) }, t('接受'))),
    h('div', { class: 'row' }, stSel, h('button', { class: 'btn small danger', onclick: () => decide(false) }, t('拒绝'))));
}

function renderConnList() {
  const box = $('#conn-list');
  box.innerHTML = '';
  if (!S.order.length) {
    box.appendChild(h('div', { class: 'empty small' }, t('还没有充电桩连接')));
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
      h('span', { class: 'name' }, c.chargerId || t('(无 ID)')),
      h('span', { class: 'badge' }, catShort(c.catalog)),
      n ? h('span', { class: 'badge warn' }, t('待回复 {n}', { n })) : null),
    h('div', { class: 'l2' }, `${c.id} · ${c.hs.remote} · ${fmtTime(c.connectedAt).slice(0, 8)}` + (c.state === 'closed' ? t(' · 已关闭') : ''))));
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
    h('h2', null, t('OCPP 测试用 CSMS')),
    s.listening
      ? h('div', null, h('p', null, ...tn('在充电桩的 CSMS 地址里填写下面任一地址（把 {id} 换成充电桩自己的 ID，点击可复制）：', { id: h('code', null, t('<充电桩ID>')) })),
        (s.urls || []).map((u) => h('div', null, h('span', { class: 'url', onclick: () => copyText(u.replace(t('<充电桩ID>'), '')) }, u))))
      : h('p', null, h('b', null, t('OCPP 服务未运行。')), s.error ? ' ' + s.error + ' ' : ' ', h('button', { class: 'btn primary', onclick: () => run(() => api('/api/server/start'), t('服务已启动')) }, t('启动服务'))),
    h('h3', null, t('使用步骤')),
    h('ol', null,
      h('li', null, t('充电桩连接后会出现在左侧列表，点击进入。')),
      h('li', null, ...tn('在 {tab} 里把要观察的消息（例如 TransactionEvent）设为“手动回复”。', { tab: h('b', null, t('回复策略')) })),
      h('li', null, ...tn('收到消息后，在 {tab} 里选择预设（例如 Blocked）或自己修改内容，然后发送。', { tab: h('b', null, t('待回复')) })),
      h('li', null, ...tn('在 {tab} 里主动向充电桩发送消息（例如 RequestStartTransaction）。', { tab: h('b', null, t('发送指令')) })),
      h('li', null, ...tn('所有消息都在 {tab} 中，可以导出发给客户。', { tab: h('b', null, t('消息日志')) }))),
    h('p', null, ...tn('不熟悉 OCPP？先看 {a} 和 {b}。', {
      a: h('a', { href: '#', onclick: (e) => { e.preventDefault(); showPage('manual'); showGuide('quickstart'); } }, t('手册 → 快速上手')),
      b: h('a', { href: '#', onclick: (e) => { e.preventDefault(); showPage('manual'); showGuide('scenarios'); } }, t('测试场景手册')) })),
    h('p', { class: 'hint' }, t('数据目录：'), S.dataDir, t('（配置、日志、证书都保存在这里）'))));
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

function setTab(tab) {
  S.tab = tab;
  $$('#conn-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $$('#conn-view .tab-body').forEach((b) => b.classList.toggle('active', b.id === 'tab-' + tab));
  if (tab === 'log') scrollLogBottom(true);
  updatePendingBadges();
}
$$('#conn-tabs button').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));

function renderHead() {
  const c = cur();
  const head = $('#conn-head');
  head.innerHTML = '';
  const stateBadge = c.state === 'open' ? h('span', { class: 'badge out' }, t('已连接'))
    : c.state === 'closing' ? h('span', { class: 'badge warn' }, t('正在关闭')) : h('span', { class: 'badge err' }, t('已关闭'));
  const manualAll = h('input', { type: 'checkbox', checked: c.manualAll, onchange: (e) => run(() => api(`/api/conn/${c.id}/settings`, { manualAll: e.target.checked })) });
  head.appendChild(h('div', { class: 't1' },
    h('h2', null, c.chargerId || t('(无 ID)')), stateBadge,
    h('span', { class: 'badge accent' }, c.hs.subprotocol || t('无子协议')),
    h('span', { class: 'muted small' }, `${c.id} · ${c.hs.remote} · ` + t('连接于 {time}', { time: fmtDateTime(c.connectedAt) })),
    h('span', { class: 'grow' }),
    h('label', { class: 'check', title: t('所有收到的请求都停下来等你手动回复（临时覆盖回复策略）') }, manualAll, t('全部手动回复')),
    h('a', { class: 'btn small', href: `/api/conn/${c.id}/export?fmt=txt` }, t('导出 TXT')),
    h('a', { class: 'btn small', href: `/api/conn/${c.id}/export?fmt=json` }, t('导出 JSON')),
    h('button', { class: 'btn small', onclick: () => { if (confirm(t('清空界面上的日志？（日志文件不受影响）'))) run(() => api(`/api/conn/${c.id}/clearlog`)); } }, t('清空日志')),
    c.state === 'closed' ? h('button', { class: 'btn small danger', onclick: () => run(() => api(`/api/conn/${c.id}/remove`)) }, t('移除')) : null));
  const chips = [];
  if (c.boot) chips.push(h('span', { class: 'chip' }, t('设备：'), h('b', null, c.boot)));
  for (const [k, v] of Object.entries(c.connectors || {}).sort()) chips.push(h('span', { class: 'chip' }, k, t('：'), h('b', null, v)));
  (c.txs || []).slice(0, 4).forEach((x) => chips.push(h('span', { class: 'chip', title: t('交易') }, t('交易 '), h('b', null, String(x.id)), ' · ', x.lastEvent, x.idToken ? ' · ' + x.idToken : '')));
  if (c.lastIdToken) chips.push(h('span', { class: 'chip' }, t('最近 idToken：'), h('b', null, c.lastIdToken)));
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
  banner.textContent = n ? t('⏸ 有 {n} 条消息正在等待你回复：{list}　→ 点击处理', { n, list: c.pendingIn.map((p) => p.action).join(', ') }) : '';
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
    case 'call': case 'result': case 'send': return (e.note && e.dir === 'out' ? '[' + e.note + '] ' : '') + short(e.payload);
    case 'error': return `${e.errCode} ${e.errDesc ? '“' + e.errDesc + '”' : ''} ${e.payload && JSON.stringify(e.payload) !== '{}' ? short(e.payload) : ''}`;
    case 'ping': case 'pong': return e.raw ? 'data=' + e.raw : '';
    case 'raw': case 'bad': return (e.note ? e.note + t('：') : '') + short(e.raw);
    default: return e.note || '';
  }
}

const KIND_LABEL = { call: 'CALL', result: 'RESULT', error: 'ERROR', raw: 'RAW', send: 'SEND', bad: '无效', ping: 'PING', pong: 'PONG', open: '连接', close: '关闭', note: '说明' };

function logRow(e) {
  const dirBadge = e.dir === 'in' ? h('span', { class: 'badge in' }, t('↓ 充电桩')) : e.dir === 'out' ? h('span', { class: 'badge out' }, '↑ CSMS') : h('span', { class: 'badge' }, t('• 系统'));
  const kb = h('span', { class: 'badge ' + (e.kind === 'error' || e.kind === 'bad' ? 'err' : e.kind === 'call' || e.kind === 'send' ? 'accent' : '') }, t(KIND_LABEL[e.kind] || e.kind));
  const how = e.how === 'auto' ? t('（自动）') : e.how === 'delay' ? t('（延时）') : e.how === 'follow' ? t('（跟进）') : e.how === 'manual' && e.kind !== 'call' ? t('（手动）') : '';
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
  if (e.payload !== undefined) btns.push(h('button', { class: 'btn small', onclick: () => copyText(pretty(e.payload)) }, t('复制 payload')));
  if (e.raw) btns.push(h('button', { class: 'btn small', onclick: () => copyText(e.raw) }, t('复制原始帧')));
  if (e.rel) btns.push(h('button', { class: 'btn small', onclick: () => jumpToLog(e.rel) }, t('跳到对应消息')));
  if (e.dir === 'in' && e.kind === 'call' && c && c.state === 'open') {
    btns.push(h('button', { class: 'btn small primary', onclick: () => openAdhocReply(e) }, t('（再次）回复此请求')));
  }
  if (e.dir === 'out' && e.kind === 'call') {
    btns.push(h('button', { class: 'btn small', onclick: () => { setTab('send'); setSendAction(e.action, pretty(e.payload)); } }, t('填入“发送指令”再发一次')));
  }
  if (e.action) btns.push(h('button', { class: 'btn small', onclick: () => { showPage('manual'); showMsg(c.catalog, e.action); } }, t('查看手册')));
  const meta = [t('时间 {v}', { v: fmtDateTime(e.time) })];
  if (e.msgId) meta.push(t('消息 ID {v}', { v: e.msgId }));
  if (e.errCode) meta.push(t('错误码 {v}', { v: e.errCode }));
  if (e.errDesc) meta.push(t('描述 {v}', { v: e.errDesc }));
  return h('div', { class: 'log-detail', onclick: (ev) => ev.stopPropagation() },
    h('div', { class: 'row small muted' }, meta.join(t('　'))),
    e.note ? h('div', { class: 'row' }, e.note) : null,
    e.payload !== undefined ? h('pre', { class: 'json' }, pretty(e.payload)) : (e.raw ? h('pre', { class: 'json' }, prettyText(e.raw)) : null),
    e.raw && e.payload !== undefined ? h('details', { class: 'fields' }, h('summary', null, t('原始帧')), h('pre', { class: 'json' }, e.raw)) : null,
    h('div', { class: 'row', style: 'margin-top:8px' }, btns));
}

function renderLog() {
  const box = $('#log-list');
  box.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const e of S.logs.get(S.sel) || []) if (passesFilter(e)) frag.appendChild(logRow(e));
  box.appendChild(frag);
  if (!box.children.length) box.appendChild(h('div', { class: 'empty' }, t('没有消息')));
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
    if (!empty) box.appendChild(h('div', { class: 'empty' }, t('没有等待回复的消息。'), h('br'), t('在“回复策略”里把某种消息设为“手动回复”，收到时就会停在这里。')));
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
  const codeSel = h('select', null, errorCodes(c.catalog).map((x) => h('option', { value: x }, x)));
  codeSel.value = 'InternalError';
  const rawEd = jsonEditor('', 4);
  const rawBox = h('div', { class: 'err-box' }, h('div', { style: 'flex:1' },
    h('div', { class: 'small muted' }, t('原始帧原样发送（可以改消息 ID、帧类型等，用来测试异常回复）')), rawEd.ta,
    h('div', { class: 'row', style: 'margin-top:4px' }, h('button', { class: 'btn small primary', onclick: () => send('raw') }, t('发送原始帧')))));
  const openRaw = () => {
    let body = ed.get();
    try { body = JSON.stringify(JSON.parse(body)); } catch (_) { /* keep text with placeholders */ }
    rawEd.set(`[3, "${p.msgId}", ${body}]`);
    rawBox.classList.toggle('show');
  };
  const descIn = h('input', { type: 'text', placeholder: t('错误描述（可空）'), style: 'width:200px' });
  const detIn = h('input', { type: 'text', placeholder: t('errorDetails JSON，默认 {}'), style: 'width:180px', class: 'mono' });
  const errBox = h('div', { class: 'err-box' }, t('错误码'), codeSel, descIn, detIn,
    h('button', { class: 'btn small danger', onclick: () => send('error') }, t('确认发送 CallError')));
  const card = h('div', { class: 'pend-card', 'data-msgid': p.msgId, 'data-adhoc': adhoc ? '1' : undefined });
  const finish = () => { if (adhoc) { card.remove(); syncPending(); } };
  async function send(kind) {
    const body = { msgId: p.msgId, kind };
    if (kind === 'result') body.payload = ed.get();
    if (kind === 'error') { body.errorCode = codeSel.value; body.errorDesc = descIn.value; body.details = detIn.value; }
    if (kind === 'raw') body.payload = rawEd.get();
    if (await run(() => api(`/api/conn/${c.id}/reply`, body), kind === 'drop' ? t('已标记为不回复') : t('已发送'))) finish();
  }
  const modeBadge = adhoc ? h('span', { class: 'badge accent' }, t('再次回复（该请求可能已回复过）'))
    : p.mode === 'delay' ? h('span', { class: 'badge warn' }, t('延时回复，预定 ') + fmtTime(p.dueAt).slice(0, 8) + t(' 自动发送'))
      : h('span', { class: 'badge warn' }, t('等待手动回复'));
  card.append(
    h('div', { class: 'ph' }, h('span', { class: 'act' }, p.action), modeBadge,
      p.rule ? h('span', { class: 'badge accent' }, t('命中规则：{rule}', { rule: p.rule })) : null,
      h('span', { class: 'small muted' }, t('消息 ID '), p.msgId),
      h('span', { class: 'grow' }),
      h('span', { class: 'small' }, t('收到于 '), fmtTime(p.receivedAt).slice(0, 8), t('，已等待 '), h('b', { 'data-since': p.receivedAt }, fmtElapsed(Date.now() - new Date(p.receivedAt).getTime()))),
      adhoc ? h('button', { class: 'btn small', onclick: () => card.remove() }, t('关闭')) : null),
    h('div', { class: 'pb' },
      h('div', null, h('div', { class: 'small muted' }, t('充电桩发来的请求')), h('pre', { class: 'json' }, pretty(p.payload)),
        def ? fieldsDetails(c.catalog, t('请求字段说明'), def.req) : null,
        def && def.notes && def.notes.length ? h('details', { class: 'fields' }, h('summary', null, t('测试要点')), h('ul', { class: 'small' }, def.notes.map((n) => h('li', null, n)))) : null),
      h('div', null,
        h('div', { class: 'row', style: 'margin-bottom:6px' }, h('span', { class: 'small muted' }, t('回复内容 · 预设')), presetSel,
          h('button', { class: 'btn small', onclick: () => ed.format() }, t('格式化')),
          h('button', { class: 'btn small', onclick: () => savePresetPrompt(c.catalog, p.action, 'res', ed.get(), presetSel.value) }, t('存为预设')),
          h('button', { class: 'btn small', title: t('删除选中的“我的预设”'), onclick: () => deletePreset(c.catalog, p.action, 'res', presetSel.value) }, t('删除预设'))),
        ed.el,
        def ? fieldsDetails(c.catalog, t('回复字段说明'), def.res) : null,
        errBox, rawBox,
        p.after && p.after.length ? h('div', { class: 'hint', style: 'margin-top:6px' }, t('处理完后将自动发送：'),
          p.after.map((f) => t('{action}（{sec} 秒后）', { action: f.action, sec: f.delaySec || 0 })).join(t('，'))) : null)),
    h('div', { class: 'pf' },
      h('button', { class: 'btn primary', onclick: () => send('result') }, t('发送 CallResult')),
      h('button', { class: 'btn danger', onclick: () => errBox.classList.toggle('show') }, t('发送 CallError…')),
      h('button', { class: 'btn', onclick: openRaw }, t('以原始帧回复…')),
      adhoc ? null : h('button', { class: 'btn', onclick: () => send('drop'), title: t('不发送任何回复（充电桩会等到超时）') }, t('不回复')),
      h('span', { class: 'hint' }, t('可用占位符 {{now}}、{{seq}}、{{req.字段}} 等，见手册“模板占位符”'))));
  card._refreshPresets = () => { const v = presetSel.value; presets = fillPresetSelect(presetSel, c.catalog, p.action, 'res', v); };
  return card;
}

async function savePresetPrompt(cat, action, kind, payload, current) {
  const err = checkJSON(payload);
  if (err) { toast('JSON 有错误，不能保存：' + err, 'err'); return; }
  const name = prompt(kind === 'req' ? t('为 {action} 的请求保存预设，名称：', { action }) : t('为 {action} 的回复保存预设，名称：', { action }), current ? current + t('（修改）') : '');
  if (!name) return;
  await run(() => api('/api/presets', { catalog: cat, action, kind, name, payload }), t('预设已保存'));
}

async function deletePreset(cat, action, kind, name) {
  const p = presetsFor(cat, action, kind).find((x) => x.user && x.name === name);
  if (!p) { toast(t('只能删除“我的预设”（带 ★ 的）'), 'err'); return; }
  if (!confirm(t('删除预设“{name}”？', { name }))) return;
  await run(() => api('/api/presets', { catalog: p.cat, action, kind, name, delete: true }), t('已删除'));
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
  actSel.appendChild(h('optgroup', { label: t('其他') }, h('option', { value: '__custom__' }, t('自定义 Action…'))));
  const customIn = h('input', { type: 'text', placeholder: t('Action 名称'), style: 'display:none;width:200px' });
  const presetSel = h('select', { style: 'min-width:200px' });
  const ed = jsonEditor('{}', 16);
  const idIn = h('input', { type: 'text', placeholder: t('留空自动生成'), style: 'width:300px', class: 'mono' });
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
    if (!d) { doc.appendChild(h('div', { class: 'hint' }, t('自定义 Action：没有内置说明。'))); return; }
    doc.append(h('h3', { style: 'margin:0 0 4px' }, a, ' ', h('span', { class: 'badge out' }, t('CSMS → 充电桩'))),
      h('div', null, d.summary),
      d.desc ? h('div', { class: 'small', style: 'margin-top:6px', html: d.desc }) : null,
      fieldsDetails(c.catalog, t('请求字段'), d.req, true),
      fieldsDetails(c.catalog, t('充电桩应答字段'), d.res, true),
      d.notes && d.notes.length ? h('details', { class: 'fields', open: true }, h('summary', null, t('测试要点')), h('ul', { class: 'small' }, d.notes.map((n) => h('li', null, n)))) : null,
      h('p', null, h('a', { href: '#', onclick: (e) => { e.preventDefault(); showPage('manual'); showMsg(c.catalog, a); } }, t('在手册中查看'))));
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
    if (await run(() => api(`/api/conn/${c.id}/call`, { action: a, payload: ed.get(), msgId: idIn.value.trim(), delayMs: delay }), delay ? t('已计划 {n} 秒后发送', { n: delayIn.value }) : t('{action} 已发送', { action: a }))) {
      idIn.value = '';
    }
  }

  box.appendChild(h('div', { class: 'send-grid' },
    h('div', null,
      h('div', { class: 'form-row' }, h('label', null, 'Action'), actSel, customIn),
      h('div', { class: 'form-row' }, h('label', null, t('预设')), presetSel,
        h('button', { class: 'btn small', onclick: () => ed.format() }, t('格式化')),
        h('button', { class: 'btn small', onclick: () => savePresetPrompt(c.catalog, action(), 'req', ed.get(), presetSel.value) }, t('存为预设')),
        h('button', { class: 'btn small', onclick: () => deletePreset(c.catalog, action(), 'req', presetSel.value) }, t('删除预设'))),
      ed.el,
      h('div', { class: 'form-row', style: 'margin-top:8px' }, h('label', null, t('消息 ID')), idIn),
      h('div', { class: 'form-row' }, h('label', null, t('延时发送')), delayIn, h('span', { class: 'hint' }, t('秒（0 = 立即发送）'))),
      h('div', { class: 'form-row' }, h('label', null, ''), h('button', { class: 'btn primary', onclick: send }, t('发送 ▶')),
        c.state !== 'open' ? h('span', { class: 'jsonbad' }, t('连接已关闭，无法发送')) : null),
      h('h3', { style: 'margin:18px 0 6px;font-size:14px' }, t('最近发送的指令')),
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
  if (!list.length) { box.appendChild(h('div', { class: 'hint' }, t('还没有发送过指令'))); return; }
  const st = { waiting: [t('等待应答'), 'warn'], result: [t('已应答'), 'out'], error: ['CallError', 'err'], timeout: [t('超时'), 'err'], 'late-result': [t('超时后应答'), 'warn'], 'late-error': [t('超时后 CallError'), 'err'] };
  box.appendChild(h('table', { class: 'grid calls-table' },
    h('tr', null, h('th', null, t('时间')), h('th', null, 'Action'), h('th', null, t('状态')), h('th', null, t('应答'))),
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
  if (action !== '*' && msgDef(c.catalog, action)) return { mode: 'auto' };
  if (action !== '*') {
    if (c.policies['*']) return c.policies['*'];
    if (d && d['*']) return d['*'];
  }
  return { mode: 'error', errorCode: 'NotImplemented', errorDesc: 'Unknown action' };
}

const clone = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));
const RAW_DEFAULT = '[3, "{{msgId}}", {}]';
const OPS = () => [['eq', t('等于')], ['ne', t('不等于')], ['in', t('是其中之一')], ['notin', t('不是其中任何一个')], ['contains', t('包含')], ['notcontains', t('不包含')],
  ['prefix', t('开头是')], ['regex', t('匹配正则表达式')], ['exists', t('存在')], ['missing', t('不存在')], ['gt', '>'], ['ge', '≥'], ['lt', '<'], ['le', '≤']];
const NO_VALUE_OPS = ['exists', 'missing'];
const SPECIAL_FIELDS = () => [['$count', t('本连接第几次收到这种消息（含本次，从 1 开始）')], ['$chargerCount', t('这台充电桩第几次收到这种消息（重连也累计）')], ['$chargerId', t('充电桩 ID')]];

function csmsActions(cat) { return ((S.cat[cat] && S.cat[cat].messages) || []).filter((m) => m.dir !== 'cs2csms').map((m) => m.action); }

// modeParams builds the controls for one reply policy (mode, preset, delay / error / raw).
// It edits `pol` in place and calls onChange(structural) after every change.
function modeParams(c, action, pol, onChange, withRaw) {
  const modeSel = h('select', null, MODES().map(([v, x]) => h('option', { value: v }, x)));
  modeSel.value = pol.mode || 'auto';
  const presetSel = h('select', { style: 'max-width:240px' });
  const list = fillPresetSelect(presetSel, c.catalog, action, 'res', pol.preset);
  if (!pol.preset && list.length) presetSel.value = list[0].name;
  const delayIn = h('input', { type: 'number', min: 0, step: 100, value: pol.delayMs || 3000, style: 'width:90px' });
  const codeSel = h('select', null, errorCodes(c.catalog).map((x) => h('option', { value: x }, x)));
  codeSel.value = pol.errorCode || 'NotImplemented';
  const descIn = h('input', { type: 'text', value: pol.errorDesc || '', placeholder: t('错误描述'), style: 'width:140px' });
  const rawEd = jsonEditor(pol.raw || RAW_DEFAULT, 3);
  rawEd.ta.classList.add('raw-frame');
  const extra = h('span', { class: 'row', style: 'display:inline-flex' });
  const rawBox = h('div', { class: 'raw-box' }, h('div', { class: 'small muted' }, t('原始帧（整帧原样发送，{{msgId}} = 请求的消息 ID）')), rawEd.ta);
  const showExtra = () => {
    extra.innerHTML = '';
    if (modeSel.value === 'delay') extra.append(delayIn, ' ', t('毫秒'));
    if (modeSel.value === 'error') extra.append(codeSel, ' ', descIn);
    presetSel.disabled = ['noreply', 'error', 'raw'].includes(modeSel.value);
    rawBox.style.display = withRaw && modeSel.value === 'raw' ? '' : 'none';
  };
  showExtra();
  const collect = (structural) => {
    pol.mode = modeSel.value; pol.preset = presetSel.value; pol.delayMs = Number(delayIn.value) || 0;
    pol.errorCode = codeSel.value; pol.errorDesc = descIn.value;
    if (pol.mode === 'raw' && !(pol.raw || '').trim()) { pol.raw = RAW_DEFAULT; rawEd.set(RAW_DEFAULT); }
    showExtra();
    onChange(structural);
  };
  modeSel.addEventListener('change', () => collect(true));
  [presetSel, delayIn, codeSel, descIn].forEach((el) => el.addEventListener('change', () => collect(false)));
  rawEd.ta.addEventListener('input', () => { pol.raw = rawEd.get(); onChange(false); });
  return { modeSel, presetSel, extra, rawBox };
}

// followEditor edits a list of follow-up calls in place.
function followEditor(c, list, onChange) {
  const box = h('div', { class: 'follow-list' });
  const acts = csmsActions(c.catalog);
  const dlId = 'dl-csms-' + c.catalog.replace(/\W/g, '');
  const draw = () => {
    box.innerHTML = '';
    if (!document.getElementById(dlId)) document.body.appendChild(h('datalist', { id: dlId }, acts.map((a) => h('option', { value: a }))));
    list.forEach((f, i) => {
      const actIn = h('input', { type: 'text', value: f.action || '', list: dlId, style: 'width:230px', placeholder: 'Action' });
      const preSel = h('select', { style: 'max-width:220px' });
      const ed = jsonEditor(f.payload || '', 6);
      const delayIn = h('input', { type: 'number', min: 0, step: 0.5, value: f.delaySec || 0, style: 'width:80px' });
      const fill = () => {
        const presets = fillPresetSelect(preSel, c.catalog, actIn.value.trim(), 'req', f.preset);
        preSel.appendChild(h('option', { value: '__custom__' }, t('自定义内容…')));
        if (f.payload) preSel.value = '__custom__';
        else if (!f.preset && presets.length) { preSel.value = presets[0].name; f.preset = presets[0].name; }
        ed.el.style.display = preSel.value === '__custom__' ? '' : 'none';
        return presets;
      };
      let presets = fill();
      actIn.addEventListener('change', () => { f.action = actIn.value.trim(); f.preset = ''; f.payload = ''; presets = fill(); onChange(false); });
      preSel.addEventListener('change', () => {
        if (preSel.value === '__custom__') {
          const cur0 = presets.find((p) => p.name === f.preset) || presets[0];
          f.payload = cur0 ? cur0.payload : '{}';
          ed.set(f.payload);
        } else { f.preset = preSel.value; f.payload = ''; }
        ed.el.style.display = preSel.value === '__custom__' ? '' : 'none';
        onChange(false);
      });
      ed.ta.addEventListener('input', () => { f.payload = ed.get(); onChange(false); });
      delayIn.addEventListener('change', () => { f.delaySec = Math.max(0, Number(delayIn.value) || 0); onChange(false); });
      box.appendChild(h('div', { class: 'follow-item' },
        h('div', { class: 'row' }, h('span', { class: 'small muted' }, t('等待')), delayIn, h('span', { class: 'small muted' }, t('秒后发送')), actIn, preSel,
          h('button', { class: 'btn small', title: t('删除'), onclick: () => { list.splice(i, 1); draw(); onChange(true); } }, '×')),
        ed.el));
    });
    box.appendChild(h('button', { class: 'btn small', onclick: () => {
      list.push({ action: acts.includes(c.catalog === 'ocpp1.6' ? 'RemoteStartTransaction' : 'RequestStartTransaction') ? (c.catalog === 'ocpp1.6' ? 'RemoteStartTransaction' : 'RequestStartTransaction') : (acts[0] || ''), preset: '', payload: '', delaySec: 10 });
      draw(); onChange(true);
    } }, t('+ 添加跟进指令')));
  };
  draw();
  return box;
}

function condRow(c, action, rule, i, redraw, dirty) {
  const cd = rule.conds[i];
  const dl = 'dl-f-' + c.catalog.replace(/\W/g, '') + '-' + action.replace(/\W/g, '_');
  if (!document.getElementById(dl)) {
    const def = msgDef(c.catalog, action);
    document.body.appendChild(h('datalist', { id: dl },
      SPECIAL_FIELDS().map(([v, d]) => h('option', { value: v }, d)),
      ((def && def.req) || []).map((f) => h('option', { value: f[0] }, f[3] || ''))));
  }
  const fIn = h('input', { type: 'text', value: cd.field || '', list: dl, placeholder: t('字段，如 idToken.idToken'), style: 'width:220px', class: 'mono' });
  const opSel = h('select', null, OPS().map(([v, x]) => h('option', { value: v }, x)));
  opSel.value = cd.op || 'eq';
  const vIn = h('input', { type: 'text', value: cd.value || '', placeholder: cd.op === 'in' || cd.op === 'notin' ? t('多个值用逗号分隔') : t('值'), style: 'width:180px' });
  vIn.style.visibility = NO_VALUE_OPS.includes(opSel.value) ? 'hidden' : '';
  fIn.addEventListener('input', () => { cd.field = fIn.value.trim(); dirty(); });
  opSel.addEventListener('change', () => { cd.op = opSel.value; vIn.style.visibility = NO_VALUE_OPS.includes(opSel.value) ? 'hidden' : ''; vIn.placeholder = cd.op === 'in' || cd.op === 'notin' ? t('多个值用逗号分隔') : t('值'); dirty(); });
  vIn.addEventListener('input', () => { cd.value = vIn.value; dirty(); });
  return h('div', { class: 'row cond' }, h('span', { class: 'small muted', style: 'width:28px' }, i === 0 ? t('如果') : t('并且')), fIn, opSel, vIn,
    h('button', { class: 'btn small', title: t('删除条件'), onclick: () => { rule.conds.splice(i, 1); redraw(); } }, '×'));
}

function ruleCard(c, action, rules, i, redraw, dirty) {
  const r = rules[i];
  r.conds = r.conds || [];
  r.then = r.then || { mode: 'auto' };
  r.then.after = r.then.after || [];
  const nameIn = h('input', { type: 'text', value: r.name || '', placeholder: t('规则 {n}', { n: i + 1 }), style: 'width:220px' });
  nameIn.addEventListener('input', () => { r.name = nameIn.value; dirty(); });
  const onCk = h('input', { type: 'checkbox', checked: !r.off, onchange: (e) => { r.off = !e.target.checked; dirty(); } });
  const mp = modeParams(c, action, r.then, (structural) => (structural ? redraw() : dirty()), true);
  const move = (d) => { const j = i + d; if (j < 0 || j >= rules.length) return; [rules[i], rules[j]] = [rules[j], rules[i]]; redraw(); };
  return h('div', { class: 'rule-card' + (r.off ? ' off' : '') },
    h('div', { class: 'row' }, h('label', { class: 'check' }, onCk, t('启用')), nameIn, h('span', { class: 'grow' }),
      h('button', { class: 'btn small', title: t('上移'), onclick: () => move(-1) }, '↑'),
      h('button', { class: 'btn small', title: t('下移'), onclick: () => move(1) }, '↓'),
      h('button', { class: 'btn small danger', onclick: () => { rules.splice(i, 1); redraw(); } }, t('删除规则'))),
    r.conds.map((_, k) => condRow(c, action, r, k, redraw, dirty)),
    h('div', { class: 'row' }, h('button', { class: 'btn small', onclick: () => { r.conds.push({ field: '', op: 'eq', value: '' }); redraw(); } }, t('+ 条件')),
      !r.conds.length ? h('span', { class: 'hint' }, t('没有条件 = 总是满足')) : null),
    h('div', { class: 'row then' }, h('b', null, t('则')), mp.modeSel, mp.presetSel, mp.extra),
    mp.rawBox,
    h('details', { class: 'fields', open: r.then.after.length ? true : undefined }, h('summary', null, t('命中这条规则时额外发送（{n}）', { n: r.then.after.length })),
      followEditor(c, r.then.after, (structural) => (structural ? redraw() : dirty()))));
}

function draftKey(c, a) { return c.id + '|' + a; }

function policyPanel(c, a, p) {
  const key = draftKey(c, a);
  if (!S.polDraft[key]) S.polDraft[key] = { raw: p.raw || '', after: clone(p.after || []), rules: clone(p.rules || []), dirty: false };
  const d = S.polDraft[key];
  const panel = h('div', { class: 'pol-panel' });
  const status = h('span', { class: 'hint' });
  const dirty = () => { d.dirty = true; status.textContent = t('● 有未保存的修改'); status.style.color = 'var(--warn)'; };
  const redraw = () => { dirty(); const np = policyPanel(c, a, effectivePolicy(c, a)); panel.replaceWith(np); };
  const save = () => {
    const base = clone(effectivePolicy(c, a));
    const pol = { mode: base.mode || 'auto', preset: base.preset, delayMs: base.delayMs, errorCode: base.errorCode, errorDesc: base.errorDesc,
      raw: d.raw, after: d.after.filter((f) => f.action), rules: d.rules };
    if (pol.mode === 'raw' && !(pol.raw || '').trim()) pol.raw = RAW_DEFAULT;
    run(async () => { await api(`/api/conn/${c.id}/policy`, { action: a, policy: pol }); delete S.polDraft[key]; S.polSig = ''; renderPolicy(true); }, t('已保存'));
  };
  const discard = () => { delete S.polDraft[key]; S.polSig = ''; renderPolicy(true); };
  const rawEd = jsonEditor(d.raw || p.raw || RAW_DEFAULT, 3);
  rawEd.ta.addEventListener('input', () => { d.raw = rawEd.get(); dirty(); });
  if (d.dirty) dirty();
  panel.append(...[
    (p.mode || 'auto') === 'raw' ? h('div', { class: 'pol-sec' }, h('h4', null, t('原始帧回复内容')),
      h('div', { class: 'hint' }, t('整帧原样发送，不做格式检查。{{msgId}} = 请求的消息 ID，也可以用 {{req.字段}}、{{now}} 等。可用来测试错误的消息 ID、错误的帧类型、不完整的 JSON 等。')), rawEd.el) : null,
    h('div', { class: 'pol-sec' }, h('h4', null, t('处理完这条消息后自动发送（跟进指令，无论是否命中规则）')),
      h('div', { class: 'hint' }, t('无论自动、手动、延时还是不回复，处理完后都会按设定的秒数发送。内容里可以用 {{req.字段}} 引用充电桩发来的请求，例如 {{req.idToken.idToken}}。')),
      followEditor(c, d.after, (structural) => (structural ? redraw() : dirty()))),
    h('div', { class: 'pol-sec' }, h('h4', null, t('条件规则（{n} 条）', { n: d.rules.length })),
      h('div', { class: 'hint' }, t('从上到下检查，第一条“所有条件都满足”的规则生效；都不满足时使用表格这一行的设置。字段写请求里的路径（如 eventType、idToken.idToken、evse.id，数组用数字或 *），也可以用 $count（第几次收到）。')),
      d.rules.map((_, i) => ruleCard(c, a, d.rules, i, redraw, dirty)),
      h('button', { class: 'btn small', onclick: () => { d.rules.push({ name: '', conds: [{ field: '', op: 'eq', value: '' }], then: { mode: 'auto', after: [] } }); redraw(); } }, t('+ 添加规则'))),
    h('div', { class: 'row', style: 'margin-top:8px' },
      h('button', { class: 'btn primary', onclick: save }, t('保存规则和跟进指令')),
      h('button', { class: 'btn', onclick: discard }, t('放弃修改')), status)].flat(3).filter(Boolean));
  return panel;
}

function policySummary(p) {
  const n = (p.rules || []).filter((r) => !r.off).length;
  const f = (p.after || []).length;
  const parts = [];
  if (n) parts.push(t('{n} 条规则', { n }));
  if (f) parts.push(t('{n} 条跟进', { n: f }));
  if (p.mode === 'raw') parts.push(t('原始帧'));
  return parts.length ? parts.join(' · ') : t('规则 / 跟进');
}

function polRow(c, a, label, sub) {
  const p = effectivePolicy(c, a);
  const open = S.polOpen.has(draftKey(c, a));
  const work = clone(p);
  const mp = modeParams(c, a, work, (structural) => {
    const pol = { ...clone(p), mode: work.mode, preset: work.preset, delayMs: work.delayMs, errorCode: work.errorCode, errorDesc: work.errorDesc };
    if (pol.mode === 'raw') { pol.raw = (S.polDraft[draftKey(c, a)] && S.polDraft[draftKey(c, a)].raw) || p.raw || RAW_DEFAULT; S.polOpen.add(draftKey(c, a)); }
    run(() => api(`/api/conn/${c.id}/policy`, { action: a, policy: pol }));
    if (structural) S.polSig = '';
  }, false);
  const hasMore = (p.rules || []).length || (p.after || []).length || p.mode === 'raw';
  const toggle = h('button', { class: 'btn small' + (hasMore ? ' warn' : ''), onclick: () => {
    const k = draftKey(c, a);
    if (S.polOpen.has(k)) S.polOpen.delete(k); else S.polOpen.add(k);
    S.polSig = ''; renderPolicy(true);
  } }, (open ? '▾ ' : '▸ ') + policySummary(p));
  const rows = [h('tr', { class: (c.policies[a] ? 'overridden ' : '') + 'mode-' + (p.mode || 'auto') },
    h('td', null, label, sub),
    h('td', { class: 'cnt mono', 'data-cnt': a }, String((c.counts || {})[a] || 0)),
    h('td', null, mp.modeSel), h('td', null, mp.presetSel), h('td', null, mp.extra), h('td', null, toggle))];
  if (open) rows.push(h('tr', { class: 'pol-detail' }, h('td', { colspan: 6 }, policyPanel(c, a, p))));
  return rows;
}

function updateCounts() {
  const c = cur();
  if (!c) return;
  $$('#tab-policy td[data-cnt]').forEach((td) => { td.textContent = String((c.counts || {})[td.dataset.cnt] || 0); });
}

function setsFor(c) {
  const fam = c.catalog === 'ocpp2.1' ? ['ocpp2.1', 'ocpp2.0.1'] : [c.catalog];
  return {
    builtin: S.scenarios.filter((s) => fam.includes(s.catalog)),
    mine: (S.config.policySets || []).filter((s) => fam.includes(s.catalog)),
  };
}

function setsBar(c) {
  const { builtin, mine } = setsFor(c);
  const sel = h('select', { style: 'max-width:330px' },
    h('optgroup', { label: t('内置方案') }, builtin.map((s) => h('option', { value: 'b:' + s.name }, s.label || s.name))),
    mine.length ? h('optgroup', { label: t('我的方案') }, mine.map((s) => h('option', { value: 'u:' + s.name }, '★ ' + s.name))) : null);
  if (S.setSel && [...sel.options].some((o) => o.value === S.setSel)) sel.value = S.setSel;
  const desc = h('div', { class: 'hint', style: 'margin-top:4px' });
  const pick = () => {
    S.setSel = sel.value;
    const [k, name] = [sel.value.slice(0, 1), sel.value.slice(2)];
    const s = (k === 'b' ? builtin : mine).find((x) => x.name === name);
    desc.textContent = s ? (s.descLabel || s.desc || '') : '';
  };
  sel.addEventListener('change', pick);
  pick();
  const apply = () => {
    const [k, name] = [sel.value.slice(0, 1), sel.value.slice(2)];
    const label = (sel.selectedOptions[0] || {}).textContent || name;
    if (!confirm(t('应用方案「{name}」？本连接当前的回复策略会被替换。', { name: label }))) return;
    S.polDraft = {}; S.polOpen.clear();
    run(() => api(`/api/conn/${c.id}/policyset`, { name, builtin: k === 'b' }), t('已应用'));
  };
  const saveAs = () => {
    const name = prompt(t('把本连接当前的回复策略保存为方案，名称：'));
    if (!name) return;
    run(() => api('/api/policysets', { connId: c.id, name }), t('方案已保存'));
  };
  const del = () => {
    const [k, name] = [sel.value.slice(0, 1), sel.value.slice(2)];
    if (k !== 'u') { toast(t('只能删除“我的方案”（带 ★ 的）'), 'err'); return; }
    const s = mine.find((x) => x.name === name);
    if (!confirm(t('删除方案「{name}」？', { name }))) return;
    run(() => api('/api/policysets', { name, catalog: s ? s.catalog : c.catalog, delete: true }), t('已删除'));
  };
  return h('div', { class: 'sets-bar card' },
    h('div', { class: 'row' }, h('b', null, t('回复方案')), sel,
      h('button', { class: 'btn small primary', onclick: apply }, t('应用到本连接')),
      h('button', { class: 'btn small', onclick: saveAs }, t('另存为方案…')),
      h('button', { class: 'btn small', onclick: del }, t('删除方案'))),
    desc);
}

function renderPolicy(force) {
  const c = cur();
  const sig = JSON.stringify([c.id, c.catalog, c.policies, c.manualAll, S.config.userPresets, S.config.defaultPolicies[c.catalog], S.config.policySets, [...S.polOpen], S.polExtra[c.id] || []]);
  if (!force && sig === S.polSig) { updateCounts(); return; }
  // keep typing undisturbed: do not rebuild while the user edits inside the tab
  const ae = document.activeElement;
  if (!force && ae && $('#tab-policy').contains(ae) && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) { updateCounts(); return; }
  S.polSig = sig;
  const box = $('#tab-policy');
  const scroll = box.scrollTop;
  box.innerHTML = '';
  const cat = S.cat[c.catalog];
  const actions = cat.messages.filter((m) => m.dir !== 'csms2cs').map((m) => m.action);
  const seen = new Set(actions);
  const addA = (a) => { if (a && a !== '*' && !seen.has(a)) { actions.push(a); seen.add(a); } };
  Object.keys(c.policies).forEach(addA);
  Object.keys(c.counts || {}).forEach(addA);
  (S.polExtra[c.id] || []).forEach(addA);
  for (const e of S.logs.get(c.id) || []) if (e.dir === 'in' && e.kind === 'call') addA(e.action);

  const rows = actions.map((a) => {
    const def = msgDef(c.catalog, a);
    const sub = def ? h('div', { class: 'small muted' }, def.summary, def.send ? h('b', null, ' ' + t('（SEND 消息，CSMS 不回复）')) : null)
      : h('div', { class: 'small', style: 'color:var(--warn)' }, t('不在消息目录中'));
    return polRow(c, a, h('b', null, a), sub);
  });
  rows.push(polRow(c, '*', h('b', null, t('其他未知 Action')), h('div', { class: 'small muted' }, t('消息目录中没有、上面也没有单独设置的 Action（默认：CallError NotImplemented）'))));

  const addIn = h('input', { type: 'text', placeholder: t('Action 名称，如厂商自定义消息'), style: 'width:260px' });
  const addBtn = h('button', { class: 'btn small', onclick: () => {
    const a = addIn.value.trim();
    if (!a) return;
    S.polExtra[c.id] = [...(S.polExtra[c.id] || []), a];
    renderPolicy(true);
  } }, t('添加'));

  box.appendChild(h('div', { class: 'tab-pad' },
    setsBar(c),
    h('div', { class: 'row', style: 'margin:10px 0' },
      h('span', { class: 'hint grow' }, t('充电桩发来请求时，CSMS 按这里的设置回复。修改立即生效，只影响本连接。“手动回复”的消息会出现在“待回复”里。'),
        c.manualAll ? h('b', { style: 'color:var(--warn)' }, t('　当前已开启“全部手动回复”，下表的回复方式暂时不起作用（规则选中的预设仍会作为建议内容）。')) : null),
      h('button', { class: 'btn small', onclick: () => run(() => api(`/api/conn/${c.id}/policy-default`), t('已保存：以后新连接（同一 OCPP 版本）默认使用这些策略')) }, t('设为新连接的默认策略')),
      h('button', { class: 'btn small', onclick: () => { if (confirm(t('清除已保存的默认策略？（新连接将恢复为全部自动回复）'))) run(() => api('/api/policy-default/clear', { catalog: c.catalog }), t('已清除')); } }, t('清除默认策略')),
      h('button', { class: 'btn small', title: t('$count / $chargerCount 从 0 重新开始'), onclick: () => run(() => api(`/api/conn/${c.id}/settings`, { resetCounts: true }), t('计数已清零')) }, t('计数清零'))),
    h('table', { class: 'grid pol-table' },
      h('tr', null, h('th', null, t('收到的消息')), h('th', { title: t('本连接收到的次数') }, t('次数')), h('th', null, t('回复方式')), h('th', null, t('回复预设')), h('th', null, t('参数')), h('th', null, t('规则 / 跟进'))),
      rows),
    h('div', { class: 'row', style: 'margin-top:10px' }, h('span', { class: 'small muted' }, t('为其他 Action 设置回复：')), addIn, addBtn)));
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
  const codeSel = h('select', null, CLOSE_CODES().map(([v, x]) => h('option', { value: v }, x)));
  const codeIn = h('input', { type: 'number', value: 1000, style: 'width:80px' });
  codeSel.addEventListener('change', () => { codeIn.value = codeSel.value; });
  const reasonIn = h('input', { type: 'text', placeholder: t('reason（可空）'), style: 'width:220px' });
  const pingIn = h('input', { type: 'text', placeholder: t('Ping 数据（可空）'), style: 'width:200px' });
  const rawTa = h('textarea', { class: 'code', rows: 6, spellcheck: 'false' });
  rawTa.value = '[2, "{{uuid}}", "Heartbeat", {}]';
  const tpl = (x) => () => { rawTa.value = x; };
  const catSel = h('select', null, h('option', { value: 'ocpp2.0.1' }, 'OCPP 2.0.1'), h('option', { value: 'ocpp2.1' }, 'OCPP 2.1'), h('option', { value: 'ocpp1.6' }, 'OCPP 1.6'));
  catSel.value = c.catalog;
  catSel.addEventListener('change', () => run(() => api(`/api/conn/${c.id}/settings`, { catalog: catSel.value })));
  box.appendChild(h('div', { class: 'tab-pad', style: 'max-width:900px' },
    !open ? h('p', { class: 'jsonbad' }, t('连接已关闭，以下操作不可用。')) : null,
    h('div', { class: 'ctl-section card tab-pad' }, h('h3', null, t('关闭连接')),
      h('div', { class: 'row' }, 'Close code', codeSel, codeIn, reasonIn,
        h('button', { class: 'btn danger', disabled: !open, onclick: () => run(() => api(`/api/conn/${c.id}/close`, { code: Number(codeIn.value), reason: reasonIn.value }), t('已发送 Close 帧')) }, t('发送 Close 帧'))),
      h('div', { class: 'row', style: 'margin-top:8px' },
        h('button', { class: 'btn danger', disabled: !open, onclick: () => { if (confirm(t('直接断开 TCP 连接（不发送 Close 帧，模拟网络中断）？'))) run(() => api(`/api/conn/${c.id}/close`, { abrupt: true })); } }, t('直接断开 TCP（模拟断网）')),
        h('span', { class: 'hint' }, t('发送 Close 帧 = 正常关闭；直接断开 = 充电桩看到的是异常断线（1006）')))),
    h('div', { class: 'ctl-section card tab-pad' }, h('h3', null, 'WebSocket Ping / Pong'),
      h('div', { class: 'row' }, pingIn, h('button', { class: 'btn', disabled: !open, onclick: () => run(() => api(`/api/conn/${c.id}/ping`, { data: pingIn.value }), t('已发送 Ping')) }, t('发送 Ping'))),
      h('div', { class: 'row', style: 'margin-top:8px' },
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: c.autoPong, disabled: !open, onchange: (e) => run(() => api(`/api/conn/${c.id}/settings`, { autoPong: e.target.checked })) }), t('自动回应充电桩的 Ping')),
        h('span', { class: 'hint' }, t('关闭后 CSMS 不再回 Pong，可测试充电桩的断线检测（WebSocketPingInterval）。')))),
    h('div', { class: 'ctl-section card tab-pad' }, h('h3', null, t('发送原始帧')),
      h('div', { class: 'row', style: 'margin-bottom:6px' }, t('模板：'),
        h('button', { class: 'btn small', onclick: tpl('[2, "{{uuid}}", "Heartbeat", {}]') }, 'CALL'),
        h('button', { class: 'btn small', onclick: tpl(t('[3, "消息ID", {}]')) }, 'CALLRESULT'),
        h('button', { class: 'btn small', onclick: tpl(t('[4, "消息ID", "InternalError", "description", {}]')) }, 'CALLERROR'),
        h('button', { class: 'btn small', title: 'OCPP 2.1', onclick: tpl(t('[5, "消息ID", "FormatViolation", "description", {}]')) }, 'CALLRESULTERROR'),
        h('button', { class: 'btn small', title: 'OCPP 2.1', onclick: tpl('[6, "{{uuid}}", "NotifyWebPaymentStarted", {"evseId": 1, "timeout": 60}]') }, 'SEND'),
        h('button', { class: 'btn small', onclick: tpl('[2, "{{uuid}}", "UnknownAction", {}]') }, t('未知 Action')),
        h('button', { class: 'btn small', onclick: tpl('{"this is": "not an array"}') }, t('格式错误')),
        h('button', { class: 'btn small', onclick: tpl('[2, "{{uuid}}", "Reset"') }, t('不完整 JSON'))),
      rawTa,
      h('div', { class: 'row', style: 'margin-top:6px' },
        h('button', { class: 'btn primary', disabled: !open, onclick: () => run(() => api(`/api/conn/${c.id}/raw`, { text: rawTa.value }), t('已发送')) }, t('发送原始帧')),
        h('span', { class: 'hint' }, t('内容原样发送（占位符会被替换），不做任何格式检查。')))),
    h('div', { class: 'ctl-section card tab-pad' }, h('h3', null, t('消息目录')),
      h('div', { class: 'row' }, t('本连接使用的预设和说明：'), catSel,
        h('span', { class: 'hint' }, t('根据握手时的子协议自动选择；只有在充电桩没有发送子协议等情况下才需要手动修改。'))))));
}

function renderHS() {
  const c = cur();
  const i = c.hs;
  const box = $('#tab-hs');
  box.innerHTML = '';
  const kv = [
    [t('请求路径'), i.path], [t('来源地址'), i.remote], [t('充电桩请求的子协议'), i.offered.length ? i.offered.join(', ') : t('（无）')],
    [t('CSMS 返回的子协议'), i.subprotocol || t('（未返回）')], ['TLS', i.tls ? t('是（wss）') : t('否（ws）')],
    [t('客户端证书'), i.clientCert || t('（无）')], ['Basic Auth', i.hasAuth ? t('用户名：{u}　密码：{p}', { u: i.authUser, p: i.authPass }) : t('未携带')],
    [t('认证结果'), i.authResult],
  ];
  box.appendChild(h('div', { class: 'tab-pad', style: 'max-width:1000px' },
    h('table', { class: 'grid' }, kv.map(([k, v]) => h('tr', null, h('th', { style: 'width:200px;position:static' }, k), h('td', { class: 'mono' }, v)))),
    h('h3', { style: 'font-size:14px' }, t('HTTP 请求头')),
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
  const search = h('input', { type: 'text', placeholder: t('搜索消息、字段、说明…'), value: manQuery });
  search.addEventListener('input', () => { manQuery = search.value; renderManNav(); const s = $('#man-nav input'); s.focus(); s.setSelectionRange(s.value.length, s.value.length); });
  nav.appendChild(search);
  const q = manQuery.trim().toLowerCase();
  const link = (key, label, onclick, dir) => {
    const a = h('a', { class: manSel === key ? 'active' : '', onclick }, label, dir ? h('span', { class: 'd' }, dir) : null);
    return a;
  };
  nav.appendChild(h('div', { class: 'grp' }, t('指南')));
  S.guide.filter((g) => !q || (g.title + g.html).toLowerCase().includes(q))
    .forEach((g) => nav.appendChild(link('g:' + g.id, g.title, () => showGuide(g.id))));
  for (const key of ['ocpp2.0.1', 'ocpp2.1', 'ocpp1.6']) {
    const cat = S.cat[key];
    if (!cat) continue;
    const own = cat.own ? new Set(cat.own.messages) : null;
    const ownEnums = cat.own ? new Set(cat.own.enums) : null;
    nav.appendChild(h('div', { class: 'grp' }, own ? t('{title}（新增消息）', { title: cat.title }) : cat.title));
    for (const cg of cat.categories) {
      const items = cat.messages.filter((m) => m.cat === cg && (!own || own.has(m.action)) && (!q || JSON.stringify(m).toLowerCase().includes(q)));
      if (!items.length) continue;
      nav.appendChild(h('div', { class: 'sub' }, cg));
      items.forEach((m) => nav.appendChild(link(`m:${key}:${m.action}`, m.action, () => showMsg(key, m.action),
        m.dir === 'cs2csms' ? t('桩→CSMS') : m.dir === 'csms2cs' ? t('CSMS→桩') : t('双向'))));
    }
    const enums = Object.keys(cat.enums).filter((n) => (!ownEnums || ownEnums.has(n)) && (!q || (n + JSON.stringify(cat.enums[n])).toLowerCase().includes(q)));
    if (enums.length) {
      nav.appendChild(h('div', { class: 'sub' }, t('枚举类型')));
      enums.forEach((n) => nav.appendChild(link(`e:${key}:${n}`, n, () => showEnum(key, n))));
    }
  }
}

function manShow(key, ...content) {
  manSel = key;
  renderManNav();
  const body = $('#man-body');
  body.innerHTML = '';
  body.append(...content.flat(3).filter(Boolean));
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
  if (!m) { toast(t('手册里没有 {action}', { action }), 'err'); return; }
  const dirText = m.dir === 'cs2csms' ? t('充电桩 → CSMS（CSMS 回复）') : m.dir === 'csms2cs' ? t('CSMS → 充电桩（充电桩回复）') : t('双向');
  const c = cur();
  const presetBlock = (title, list, kind) => (list && list.length ? [h('h3', null, title), list.map((p) => h('div', { class: 'preset' },
    h('div', { class: 'row' }, h('b', null, p.label || p.name),
      h('button', { class: 'btn small', onclick: () => copyText(pretty(p.payload)) }, t('复制')),
      kind === 'req' && c && c.catalog === catKey && c.state === 'open'
        ? h('button', { class: 'btn small primary', onclick: () => { showPage('work'); setTab('send'); setSendAction(action, pretty(p.payload)); } }, t('填入“发送指令”（{id}）', { id: c.chargerId })) : null),
    h('pre', { class: 'json' }, pretty(p.payload))))] : null);
  manShow(`m:${catKey}:${action}`,
    h('h1', null, action),
    h('div', { class: 'row' }, h('span', { class: 'badge ' + (m.dir === 'cs2csms' ? 'in' : 'out') }, dirText), h('span', { class: 'badge' }, cat.title), m.uc ? h('span', { class: 'badge' }, t('用例 ') + m.uc) : null),
    h('p', null, h('b', null, m.summary)),
    cat.note && cat.own && cat.own.messages.includes(action) ? h('p', { class: 'hint' }, cat.note) : null,
    m.send ? h('p', null, h('span', { class: 'badge warn' }, t('SEND 消息：单向发送，CSMS 不回复'))) : null,
    m.desc ? h('p', { html: m.desc }) : null,
    h('h3', null, m.dir === 'csms2cs' ? t('请求字段（CSMS 发送）') : t('请求字段（充电桩发送）')), fieldsTable(catKey, m.req),
    h('h3', null, m.dir === 'csms2cs' ? t('应答字段（充电桩回复）') : t('应答字段（CSMS 回复）')), fieldsTable(catKey, m.res),
    m.notes && m.notes.length ? h('div', null, h('h3', null, t('测试要点')), h('ul', null, m.notes.map((n) => h('li', null, n)))) : null,
    presetBlock(m.dir === 'cs2csms' ? t('请求示例') : t('请求预设'), m.requestPresets, m.dir === 'cs2csms' ? 'example' : 'req'),
    presetBlock(m.dir === 'csms2cs' ? t('应答示例') : t('回复预设'), m.responsePresets, 'res'));
}

function showEnum(catKey, name) {
  const e = S.cat[catKey] && S.cat[catKey].enums[name];
  if (!e) return;
  manShow(`e:${catKey}:${name}`, h('h1', null, name), h('p', null, e.desc),
    h('table', null, h('tr', null, h('th', null, t('值')), h('th', null, t('含义'))),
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
  ipSel.appendChild(h('option', { value: '0.0.0.0' }, t('0.0.0.0（所有网卡，推荐）')));
  ifs.forEach((ip) => ipSel.appendChild(h('option', { value: ip }, ip)));
  if (cfg.listenIp && cfg.listenIp !== '0.0.0.0' && !ifs.includes(cfg.listenIp)) ipSel.appendChild(h('option', { value: cfg.listenIp }, cfg.listenIp + t('（当前不存在）')));
  ipSel.value = cfg.listenIp;
  const portIn = h('input', { type: 'number', min: 1, max: 65535, value: cfg.port, style: 'width:100px' });
  const pathIn = h('input', { type: 'text', value: cfg.pathHint, style: 'width:160px' });
  const tlsCk = h('input', { type: 'checkbox', checked: cfg.tls });
  const certIn = h('input', { type: 'text', value: cfg.certFile, placeholder: t('留空 = 自动生成自签名证书'), style: 'width:380px' });
  const keyIn = h('input', { type: 'text', value: cfg.keyFile, placeholder: t('留空 = 自动生成'), style: 'width:380px' });
  const ccCk = h('input', { type: 'checkbox', checked: cfg.requestClientCert });
  const autoCk = h('input', { type: 'checkbox', checked: cfg.autoStart });
  const hsSel = h('select', null, h('option', { value: 'auto' }, t('自动接受（认证通过即接受）')), h('option', { value: 'manual' }, t('手动确认（每次连接由我决定）')), h('option', { value: 'reject' }, t('全部拒绝')));
  hsSel.value = cfg.handshakeMode;
  const rejSel = h('select', null, [400, 401, 403, 404, 500, 503].map((c) => h('option', { value: c }, 'HTTP ' + c)));
  rejSel.value = String(cfg.rejectStatus);
  const hsTo = h('input', { type: 'number', min: 5, value: cfg.handshakeTimeoutSec, style: 'width:90px' });
  const known = ['auto', 'client-first', 'none', 'ocpp2.0.1', 'ocpp2.1', 'ocpp1.6'];
  const spSel = h('select', null,
    h('option', { value: 'auto' }, t('自动（按下面的优先顺序选择充电桩请求的）')),
    h('option', { value: 'client-first' }, t('使用充电桩列出的第一个')),
    h('option', { value: 'none' }, t('不返回子协议（测试）')),
    h('option', { value: 'ocpp2.0.1' }, t('强制返回 ocpp2.0.1')),
    h('option', { value: 'ocpp2.1' }, t('强制返回 ocpp2.1')),
    h('option', { value: 'ocpp1.6' }, t('强制返回 ocpp1.6')),
    h('option', { value: '__custom__' }, t('强制返回自定义值…')));
  const spCustom = h('input', { type: 'text', style: 'width:160px;display:none', placeholder: t('子协议名') });
  if (known.includes(cfg.subprotocolMode)) spSel.value = cfg.subprotocolMode; else { spSel.value = '__custom__'; spCustom.value = cfg.subprotocolMode; spCustom.style.display = ''; }
  spSel.addEventListener('change', () => { spCustom.style.display = spSel.value === '__custom__' ? '' : 'none'; });
  const prefIn = h('input', { type: 'text', value: cfg.preferredProtocols.join(', '), style: 'width:300px' });
  const authSel = h('select', null, h('option', { value: 'off' }, t('不检查（接受任何密码或无密码）')), h('option', { value: 'check' }, t('检查密码（不正确返回 HTTP 401）')));
  authSel.value = cfg.authMode;
  const userCk = h('input', { type: 'checkbox', checked: cfg.authCheckUser });
  const pwBody = h('tbody');
  const addPw = (id = '', pw = '') => {
    const tr = h('tr', null,
      h('td', null, h('input', { type: 'text', value: id, placeholder: t('充电桩 ID（* = 全部）'), class: 'pw-id' })),
      h('td', null, h('input', { type: 'text', value: pw, placeholder: t('密码'), class: 'pw-pw mono', style: 'width:260px' })),
      h('td', null, h('button', { class: 'btn small', onclick: () => tr.remove() }, t('删除'))));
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
  const save = (restart) => run(async () => { await api('/api/config', { config: collect(), restart }); S.settingsDirty = false; }, restart ? t('设置已保存，服务已重启') : t('设置已保存'));
  const row = (label, ...kids) => h('div', { class: 'form-row' }, h('label', null, label), ...kids);

  box.append(
    h('fieldset', null, h('legend', null, t('OCPP 服务（充电桩连接的地址）')),
      row(t('监听 IP'), ipSel, h('span', { class: 'hint' }, t('选择充电桩所在网络的网卡，或 0.0.0.0 监听全部'))),
      row(t('端口'), portIn),
      row(t('路径提示'), pathIn, h('span', { class: 'hint' }, t('只用于显示地址；实际接受任何路径，路径最后一段作为充电桩 ID'))),
      row('', h('label', { class: 'check' }, autoCk, t('程序启动时自动开始服务'))),
      row('TLS (wss)', h('label', { class: 'check' }, tlsCk, t('启用 TLS（安全等级 2/3）')), h('a', { href: '/api/cert', class: 'btn small' }, t('下载当前证书'))),
      row(t('证书文件'), certIn), row(t('私钥文件'), keyIn),
      row('', h('label', { class: 'check' }, ccCk, t('请求客户端证书（安全等级 3，只记录不校验）')))),
    h('fieldset', null, h('legend', null, t('连接建立（握手）')),
      row(t('握手模式'), hsSel), row(t('拒绝时返回'), rejSel, h('span', { class: 'hint' }, t('“全部拒绝”模式使用'))),
      row(t('手动确认超时'), hsTo, h('span', { class: 'hint' }, t('秒，超时自动拒绝（HTTP 503）'))),
      row(t('返回子协议'), spSel, spCustom),
      row(t('优先顺序'), prefIn, h('span', { class: 'hint' }, t('“自动”模式时使用，逗号分隔')))),
    h('fieldset', null, h('legend', null, t('充电桩认证（HTTP Basic Auth）')),
      row(t('认证检查'), authSel),
      row('', h('label', { class: 'check' }, userCk, t('同时检查用户名必须等于充电桩 ID'))),
      h('table', { class: 'grid', style: 'width:auto' }, h('thead', null, h('tr', null, h('th', null, t('充电桩 ID')), h('th', null, t('密码')), h('th', null, ''))), pwBody),
      h('div', { style: 'margin-top:6px' }, h('button', { class: 'btn small', onclick: () => addPw() }, t('+ 添加')),
        h('span', { class: 'hint' }, t('　ID 填 * 表示所有充电桩共用该密码')))),
    h('fieldset', null, h('legend', null, t('其他')),
      row(t('指令超时'), toIn, h('span', { class: 'hint' }, t('秒，CSMS 发出的指令超过此时间没有应答则标记为超时'))),
      h('div', { class: 'hint' }, t('数据目录：'), S.dataDir)),
    h('div', { class: 'actions' },
      h('button', { class: 'btn primary', onclick: () => save(true) }, t('保存并重启服务')),
      h('button', { class: 'btn', onclick: () => save(false) }, t('仅保存')),
      h('span', { class: 'hint' }, t('重启服务不会断开已有连接；监听地址/端口/TLS 的修改需要重启服务才生效。'))));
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
      if (m.config.lang && m.config.lang !== S.lang) { location.reload(); return; }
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
  $$('[data-deadline]').forEach((el) => { el.textContent = t('剩 {n} 秒', { n: Math.max(0, Math.round((new Date(el.dataset.deadline).getTime() - now) / 1000)) }); });
}, 1000);

function langSelect() {
  const sel = $('#lang-sel');
  sel.innerHTML = '';
  LANGS.forEach(([v, x]) => sel.appendChild(h('option', { value: v }, x)));
  sel.value = S.lang;
  sel.addEventListener('change', () => run(() => api('/api/lang', { lang: sel.value })));
}

async function init() {
  const st = await (await fetch('/api/lang')).json();
  S.lang = st.lang || browserLang();
  if (!st.lang) { try { await api('/api/lang', { lang: S.lang }); } catch (_) { /* keep going */ } }
  const q = '?lang=' + S.lang;
  const [dict, c201, c16, c21, guide, scen] = await Promise.all(['/api/i18n/' + S.lang, '/api/catalog/ocpp2.0.1' + q, '/api/catalog/ocpp1.6' + q, '/api/catalog/ocpp2.1' + q, '/api/guide' + q, '/api/scenarios' + q]
    .map((u) => fetch(u).then((r) => r.json())));
  S.dict = dict || {};
  for (const c of [c201, c16, c21]) {
    c._by = {};
    c.messages.forEach((m) => { c._by[m.action] = m; });
    S.cat[c.key] = c;
  }
  S.guide = guide;
  S.scenarios = scen || [];
  i18nStatic();
  langSelect();
  connectEvents();
}
init().catch((e) => toast('初始化失败：' + e.message, 'err'));
