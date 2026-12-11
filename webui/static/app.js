/* Day Trader local UI. Plain JavaScript, no build step, no outside requests.
   Every value from the tools goes in with textContent, never innerHTML. */
'use strict';

// ------------------------------------------------------------------ helpers
const $ = (sel, el) => (el || document).querySelector(sel);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SVGNS = 'http://www.w3.org/2000/svg';

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  setAttrs(el, attrs);
  append(el, kids);
  return el;
}
function s(tag, attrs, ...kids) {
  const el = document.createElementNS(SVGNS, tag);
  setAttrs(el, attrs);
  append(el, kids);
  return el;
}
function setAttrs(el, attrs) {
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.setAttribute('class', v);
    else if (k === 'style') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
}
function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k === null || k === undefined || k === false) continue;
    el.appendChild(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}
function num(x, d) {
  if (x === null || x === undefined || x === '' || isNaN(Number(x))) return '-';
  return Number(x).toLocaleString('en-US', { minimumFractionDigits: d === undefined ? 2 : d, maximumFractionDigits: d === undefined ? 2 : d });
}
const money = (x, d) => (x === null || x === undefined || isNaN(Number(x)) ? '-' : '$' + num(x, d));
const pct = (p, d) => (p === null || p === undefined ? '-' : (Number(p) * 100).toFixed(d === undefined ? 1 : d) + ' %');
const signed = (x, d) => (x === null || x === undefined ? '-' : (Number(x) > 0 ? '+' : '') + num(x, d));
function big(x) {
  if (x === null || x === undefined) return '-';
  const a = Math.abs(x);
  if (a >= 1e9) return '$' + (x / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return '$' + (x / 1e6).toFixed(1) + 'M';
  return money(x, 0);
}
function safeHref(u) {
  return typeof u === 'string' && /^https?:\/\//i.test(u) ? u : null;
}
const NY = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const NYCLOCK = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
function nyTime(iso) {
  const d = new Date(iso);
  return isNaN(d) ? String(iso || '') : NY.format(d) + ' ET';
}
function ago(sec) {
  const d = Date.now() / 1000 - sec;
  if (d < 60) return 'just now';
  if (d < 3600) return Math.round(d / 60) + ' min ago';
  if (d < 86400) return Math.round(d / 3600) + ' h ago';
  return Math.round(d / 86400) + ' d ago';
}

async function api(path, body) {
  const opt = body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Trader-UI': '1' },
    body: JSON.stringify(body),
  };
  const r = await fetch(path, opt);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

let toastTimer = null;
function toast(msg, err) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast show' + (err ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = 'toast'; }, err ? 6000 : 3000);
}

// ------------------------------------------------------------------ state
let S = null; // /api/state
const ui = {
  tab: (location.hash || '').slice(1) || localStorage.getItem('tab') || 'overview',
  forms: JSON.parse(localStorage.getItem('forms') || '{}'),
  results: {},  // action -> parsed JSON result
  jobs: {},     // action -> job view with all lines
  sort: { key: null, dir: 1 },
  filter: '',
  autoAlerts: false,
  market: null,
};
const doc = (k) => (S && S.files[k] ? S.files[k].doc : null);
const mtime = (k) => (S && S.files[k] ? S.files[k].mtime : null);
function saveForms() { localStorage.setItem('forms', JSON.stringify(ui.forms)); }
function fv(action, name, dflt) {
  const f = ui.forms[action] || {};
  return f[name] === undefined ? dflt : f[name];
}
function setFv(action, name, v) {
  ui.forms[action] = ui.forms[action] || {};
  ui.forms[action][name] = v;
  saveForms();
}
function currentSymbol() {
  const p = doc('plan'), e = doc('entry');
  return (p && p.symbol) || (e && e.symbol) || fv('entry_check', 'symbol', '') || '';
}
function useSymbol(sym) {
  for (const a of ['entry_check', 'entry_watch']) setFv(a, 'symbol', sym);
  setFv('news', 'tickers', sym);
  setFv('analyst', 'tickers', sym);
  toast(sym + ' is the symbol for News, Entry and the Analyst.');
}

let lastSig = '';
// force=false (the 15 s timer) redraws the results only when a file changed,
// so it never wipes a half-typed setting or steals focus from the filter box.
async function refresh(force) {
  try {
    S = await api('/api/state');
  } catch (e) {
    toast('Lost the server: ' + e.message, true);
    return;
  }
  const sig = S.mode + JSON.stringify(Object.entries(S.files).map(([k, v]) => [k, v.mtime]));
  const changed = sig !== lastSig;
  lastSig = sig;
  renderTop();
  if (force !== false || changed) {
    renderStrip();
    renderNav();
    renderResults();
  }
}

// ------------------------------------------------------------------ jobs
async function startJob(action, params, opts) {
  opts = opts || {};
  let job;
  try {
    job = await api('/api/run', { action, params: params || {} });
  } catch (e) {
    toast(e.message, true);
    return null;
  }
  job.lines = job.lines || [];
  if (!opts.quiet) { ui.jobs[action] = job; renderJob(action); }
  let since = job.next || 0;
  for (;;) {
    await sleep(opts.quiet ? 250 : 500);
    let v;
    try {
      v = await api('/api/jobs/' + job.id + '?since=' + since);
    } catch (e) {
      toast(e.message, true);
      return null;
    }
    since = v.next;
    job.lines.push(...v.lines);
    Object.assign(job, { status: v.status, code: v.code, note: v.note, seconds: v.seconds, result: v.result });
    if (!opts.quiet && ui.jobs[action] === job) renderJob(action);
    if (v.status !== 'running' && v.status !== 'stopping') break;
  }
  if (job.result !== null && job.result !== undefined) ui.results[action] = job.result;
  if (!opts.quiet) {
    if (job.status === 'failed') toast(action.replace(/_/g, ' ') + ' failed: see the output below.', true);
    await refresh();
    renderJob(action);
  }
  return job;
}

async function stopJob(action) {
  const j = ui.jobs[action];
  if (!j) return;
  try { await api('/api/jobs/' + j.id + '/stop', {}); } catch (e) { toast(e.message, true); }
}

function renderJob(action) {
  const box = document.getElementById('job-' + action);
  if (!box) return;
  const j = ui.jobs[action];
  box.replaceChildren();
  if (!j) return;
  const running = j.status === 'running' || j.status === 'stopping';
  const label = ({ running: 'Running', stopping: 'Stopping', done: 'Done', failed: 'Failed (exit ' + j.code + ')', stopped: 'Stopped' }[j.status] || j.status) +
    (j.note ? ': ' + j.note : '');
  box.append(h('div', { class: 'jobline' },
    running ? h('span', { class: 'spinner' }) : null,
    h('span', { class: j.status === 'failed' ? 'neg' : j.status === 'done' ? 'pos' : 'muted' }, label),
    h('span', { class: 'muted' }, (j.seconds || 0) + ' s'),
    running ? h('button', { class: 'stop', type: 'button', onclick: () => stopJob(action) }, 'Stop') : null));
  const pre = h('pre', { class: 'mono' }, j.lines.join('\n') || (running ? 'Working...' : '(no text output)'));
  const det = h('details', { class: 'console', open: running || j.status === 'failed' || !ACTION_JSON.has(action) },
    h('summary', null, 'Output'), h('div', { class: 'cmd mono' }, '$ ' + j.command), pre);
  box.append(det);
  pre.scrollTop = pre.scrollHeight;
  const btn = document.getElementById('run-' + action);
  if (btn) btn.disabled = running;
}

const ACTION_JSON = new Set(['news', 'analyst', 'pelosi', 'tickets', 'alerts_check', 'clock']);

// ------------------------------------------------------------------ forms
// field: {name, label, type, placeholder, options, def, wide}
function field(action, f) {
  const v = fv(action, f.name, f.def === undefined ? '' : f.def);
  if (f.type === 'checkbox') {
    return h('label', { class: 'check' },
      h('input', { type: 'checkbox', checked: !!v, onchange: (e) => setFv(action, f.name, e.target.checked) }), f.label);
  }
  if (f.type === 'select') {
    const sel = h('select', { onchange: (e) => setFv(action, f.name, e.target.value) },
      f.options.map(([val, txt]) => h('option', { value: val }, txt)));
    sel.value = v;
    return h('label', null, f.label, sel);
  }
  return h('label', null, f.label,
    h('input', {
      type: f.type === 'number' ? 'number' : 'text', step: f.step || 'any', value: v, placeholder: f.placeholder || '',
      class: f.wide ? 'wide' : null, spellcheck: 'false', autocomplete: 'off',
      oninput: (e) => setFv(action, f.name, e.target.value),
      onkeydown: (e) => { if (e.key === 'Enter') document.getElementById('run-' + action).click(); },
    }));
}
function params(action, fields) {
  const out = {};
  for (const f of fields) {
    let v = fv(action, f.name, f.def === undefined ? '' : f.def);
    if (f.type === 'checkbox') { if (v) out[f.name] = true; continue; }
    if (typeof v === 'string') v = v.trim();
    if (v === '' || v === null || v === undefined) continue;
    if (f.type === 'number') v = Number(v);
    out[f.name] = v;
  }
  return out;
}
function actionCard(action, title, desc, fields, opts) {
  opts = opts || {};
  return h('section', { class: 'card' },
    h('h2', null, title, desc ? h('span', { class: 'muted' }, '  ' + desc) : null),
    h('div', { class: 'form' },
      fields.map((f) => field(action, f)),
      h('div', { class: 'actions' },
        h('button', {
          class: 'run', type: 'button', id: 'run-' + action,
          onclick: async () => {
            if (opts.confirm && !window.confirm(opts.confirm)) return;
            const job = await startJob(action, params(action, fields));
            if (job && opts.after) opts.after(job);
          },
        }, opts.button || 'Run'),
        opts.extra || null)),
    h('div', { id: 'job-' + action }));
}

// ------------------------------------------------------------------ tabs
const TABS = [
  { id: 'overview', name: 'Overview' },
  { group: 'One trade' },
  { id: 'scanner', name: '1  Scanner', file: 'watchlist' },
  { id: 'news', name: '2  News' },
  { id: 'entry', name: '3  Entry timer', file: 'entry' },
  { id: 'exit', name: '4  Exit plan', file: 'plan' },
  { id: 'tm', name: '5  Time Machine', file: 'timemachine' },
  { id: 'budget', name: '6  Budget', file: 'orders' },
  { id: 'risk', name: '7  Risk check', file: 'risk' },
  { id: 'broker', name: '8  Broker ticket' },
  { group: 'While it is open' },
  { id: 'alerts', name: 'Alerts', file: 'alerts' },
  { group: 'Research' },
  { id: 'analyst', name: 'Earnings analyst' },
  { id: 'pelosi', name: 'Pelosi tracker' },
  { group: 'Setup' },
  { id: 'settings', name: 'Settings' },
];

function go(tab) {
  ui.tab = VIEWS[tab] ? tab : 'overview';
  localStorage.setItem('tab', ui.tab);
  if (location.hash !== '#' + ui.tab) history.replaceState(null, '', '#' + ui.tab);
  renderNav();
  renderMain();
}
window.addEventListener('hashchange', () => { const t = location.hash.slice(1); if (t !== ui.tab && VIEWS[t]) go(t); });

function renderNav() {
  const nav = $('#nav');
  nav.replaceChildren();
  for (const t of TABS) {
    if (t.group) { nav.append(h('div', { class: 'group' }, t.group)); continue; }
    let dot = '';
    if (t.file && doc(t.file)) dot = 'done';
    if (t.id === 'risk' && doc('risk') && doc('risk').block > 0) dot = 'block';
    nav.append(h('button', {
      type: 'button', class: ui.tab === t.id ? 'on' : null,
      onclick: () => go(t.id),
    }, t.name, t.file ? h('span', { class: 'dot ' + dot, title: dot ? 'has a file' : 'nothing yet' }) : null));
  }
}

function renderTop() {
  for (const b of document.querySelectorAll('.mode button')) b.classList.toggle('on', S && b.dataset.mode === S.mode);
  const cfg = doc('config') || {};
  const badge = $('#paper-badge');
  if (S && S.mode === 'demo') { badge.textContent = 'DEMO, saved data'; badge.className = 'badge demo'; }
  else if (cfg.paper === false) { badge.textContent = 'LIVE ACCOUNT in config'; badge.className = 'badge live'; }
  else { badge.textContent = 'PAPER'; badge.className = 'badge paper'; }
  $('#workdir').textContent = S ? S.trader : '';
  const m = ui.market;
  $('#market').textContent = m ? (m.open ? 'Market open' : 'Market closed: ' + (m.reason || '') + (m.next_open ? ', opens ' + m.next_open : '')) : '';
  $('#market').className = m && m.open ? 'pos' : 'muted';
}

function tickClock() {
  const el = $('#clock');
  if (S && S.mode === 'demo') el.textContent = 'Mon 10:16 ET (demo)';
  else el.textContent = NYCLOCK.format(new Date()) + ' ET';
}

async function updateMarket() {
  const j = await startJob('clock', {}, { quiet: true });
  if (j && j.result) { ui.market = j.result; renderTop(); }
}

function renderStrip() {
  const strip = $('#strip');
  strip.replaceChildren();
  const p = doc('plan'), e = doc('entry'), tm = doc('timemachine'), o = doc('orders'), r = doc('risk');
  const sym = (p && p.symbol) || (e && e.symbol);
  if (!sym) {
    strip.append(h('div', { class: 'empty' }, S && S.mode === 'demo'
      ? 'Demo mode: open the Overview and run the whole chain on the README\'s TSLA trade.'
      : 'No trade in progress. Start with the Scanner, or switch to Demo to see the whole flow on saved data.'));
    return;
  }
  const cell = (k, v, cls) => h('div', { class: 'cell' }, h('div', { class: 'k' }, k), h('div', { class: 'v ' + (cls || '') }, v));
  strip.append(cell('Symbol', sym));
  if (e && e.symbol === sym) strip.append(cell('Entry signal', e.status, e.status === 'triggered' ? 'pos' : 'warn'));
  if (p) {
    strip.append(cell('Entry', money(p.entry)), cell('Stop', money(p.stop), 'neg'), cell('Target', money(p.target), 'pos'),
      cell('Risk / share', money(p.risk_per_share)), cell('Flat by', p.flat_by + ' ET'));
  }
  if (tm && tm.plan && p && tm.plan.symbol === p.symbol && tm.plan.entry === p.entry) {
    strip.append(cell('Target first', pct(tm.mc.p_target), 'pos'), cell('Stop first', pct(tm.mc.p_stop), 'neg'));
  }
  if (o && o.orders && o.orders[0] && o.orders[0].symbol === sym) strip.append(cell('Size', o.orders[0].qty + ' sh'));
  if (r && r.results && r.results.length) strip.append(cell('Risk', r.block ? r.block + ' BLOCK' : 'PASS', r.block ? 'neg' : 'pos'));
}

// main = intro + forms (built on tab change) + results (rebuilt on refresh)
function renderMain() {
  const main = $('#main');
  main.replaceChildren();
  const view = VIEWS[ui.tab] || VIEWS.overview;
  main.append(h('h1', null, view.title), view.lede ? h('p', { class: 'lede' }, view.lede) : null);
  if (view.forms) main.append(view.forms());
  main.append(h('div', { id: 'results' }));
  renderResults();
  for (const a of Object.keys(ui.jobs)) renderJob(a);
  if (view.onOpen) view.onOpen();
}
function renderResults() {
  const box = $('#results');
  if (!box) return;
  const view = VIEWS[ui.tab] || VIEWS.overview;
  box.replaceChildren();
  if (view.results) {
    try { append(box, [view.results()]); } catch (err) {
      box.append(h('div', { class: 'notice' }, 'Could not draw this file: ' + err.message));
      console.error(err);
    }
  }
}
function fileNote(key, extra) {
  const t = mtime(key);
  return h('span', { class: 'muted' }, ' trader/' + (key === 'risk' ? 'state/risk' : key) + '.json, ' + (t ? ago(t) : 'not written yet') + (extra || ''));
}
const empty = (msg) => h('div', { class: 'card muted' }, msg);

// ------------------------------------------------------------------ views
const SETUP = {
  orb: 'opening-range breakout', breakout_20d: '20-day high breakout', bull_flag: 'bull flag',
  reclaim_ma20: 'reclaimed 20-day avg', oversold: 'oversold (RSI < 30)', oversold_bounce: 'oversold bounce',
};

function sortable(rows, cols, onUse) {
  const { key, dir } = ui.sort;
  if (key) {
    const c = cols.find((c) => c.key === key);
    if (c) rows = rows.slice().sort((a, b) => {
      const x = c.get(a), y = c.get(b);
      return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * dir;
    });
  }
  return h('table', null,
    h('thead', null, h('tr', null, cols.map((c) => h('th', {
      class: 'sort' + (c.num ? ' num' : ''),
      onclick: () => { ui.sort = { key: c.key, dir: ui.sort.key === c.key ? -ui.sort.dir : (c.num ? -1 : 1) }; renderResults(); },
    }, c.label + (key === c.key ? (dir > 0 ? ' ↑' : ' ↓') : ''))), onUse ? h('th') : null)),
    h('tbody', null, rows.map((r) => h('tr', null,
      cols.map((c) => h('td', { class: c.num ? 'num' : null }, c.show ? c.show(r) : c.get(r))),
      onUse ? h('td', null, h('button', { class: 'link', type: 'button', onclick: () => onUse(r) }, 'Use')) : null))));
}

const VIEWS = {};

VIEWS.overview = {
  title: 'Overview',
  lede: 'Each step runs one of the pack\'s tools and writes a file in trader/; the next step reads it. ' +
    'The page shows what the tools wrote. It never places an order.',
  forms: () => {
    const demo = S && S.mode === 'demo';
    const sym = demo ? 'TSLA' : (fv('chain', 'symbol', '') || currentSymbol());
    const input = h('input', {
      type: 'text', value: sym, placeholder: 'TSLA', disabled: demo, spellcheck: 'false',
      oninput: (e) => setFv('chain', 'symbol', e.target.value),
    });
    return h('section', { class: 'card' },
      h('h2', null, 'Run steps 3 to 8 in one go', h('span', { class: 'muted' }, '  entry, exit plan, Time Machine, budget, risk, ticket')),
      demo ? h('p', { class: 'muted' }, 'Demo mode replays the README\'s trade: TSLA on Monday October 19 2026, from the saved fixtures. Same numbers as the README, no network.')
        : h('p', { class: 'muted' }, 'Live mode reads Yahoo\'s free charts now. The entry step needs market hours; outside them it reports waiting or expired and the chain stops there.'),
      h('div', { class: 'form' }, h('label', null, 'Symbol', input),
        h('div', { class: 'actions' },
          h('button', { class: 'run', type: 'button', id: 'run-chain', onclick: () => runChain((input.value || '').trim().toUpperCase()) }, 'Run the chain'))),
      h('div', { id: 'chain-log' }));
  },
  results: () => {
    const steps = [
      ['scanner', 'Scanner', 'watchlist', (d) => d.hits.length + ' hits, ' + d.mode + ', ' + d.as_of],
      ['entry', 'Entry timer', 'entry', (d) => d.symbol + ' ' + d.status + (d.time ? ' at ' + d.time : '')],
      ['exit', 'Exit plan', 'plan', (d) => d.symbol + ' entry ' + money(d.entry) + ', stop ' + money(d.stop) + ', target ' + money(d.target)],
      ['tm', 'Time Machine', 'timemachine', (d) => d.verdict],
      ['budget', 'Budget', 'orders', (d) => (d.orders || []).map((o) => o.side + ' ' + o.qty + ' ' + o.symbol).join(', ') || 'no orders'],
      ['risk', 'Risk check', 'risk', (d) => d.pass + ' pass, ' + d.block + ' block'],
    ];
    return h('section', { class: 'card' }, h('h2', null, 'Where things stand'),
      h('table', null, h('tbody', null, steps.map(([tab, name, key, fmt]) => {
        const d = doc(key);
        let txt = '-';
        try { txt = d ? fmt(d) : 'not run yet'; } catch (e) { txt = 'written'; }
        return h('tr', null,
          h('td', null, h('button', { class: 'link', type: 'button', onclick: () => go(tab) }, name)),
          h('td', { class: d ? null : 'muted' }, txt),
          h('td', { class: 'muted num' }, mtime(key) ? ago(mtime(key)) : ''));
      }))));
  },
};

async function runChain(sym) {
  const demo = S && S.mode === 'demo';
  if (!demo && !/^[A-Z][A-Z0-9.\-]{0,9}$/.test(sym)) { toast('Give a ticker first.', true); return; }
  const btn = $('#run-chain');
  const log = $('#chain-log');
  const say = (t, cls) => log && log.append(h('div', { class: 'jobline ' + (cls || '') }, t));
  if (btn) btn.disabled = true;
  if (log) log.replaceChildren();
  const steps = [
    ['entry_check', 'Entry timer', { symbol: demo ? 'TSLA' : sym, setup: 'orb' }],
    ['exit_plan', 'Exit plan', { stop: fv('exit_plan', 'stop', 'or-mid') || 'or-mid', target: fv('exit_plan', 'target', '1R') || '1R' }],
    ['timemachine', 'Time Machine', {}],
    ['budget', 'Budget', {}],
    ['risk', 'Risk check', {}],
    ['tickets', 'Broker ticket', {}],
  ];
  try {
    for (const [action, name, p] of steps) {
      say(name + '...', 'muted');
      const job = await startJob(action, p);
      if (!job || job.status !== 'done') { say(name + ' stopped the chain. Open its tab for the output.', 'neg'); return; }
      if (action === 'entry_check') {
        const e = doc('entry');
        if (!e || e.symbol !== (demo ? 'TSLA' : sym)) { say('No entry saved for ' + sym + '. Open the Entry tab for the output.', 'neg'); return; }
        if (e.status !== 'triggered') {
          say('Entry is "' + e.status + '": no trigger, so there is nothing to plan yet. ' + (e.reason || ''), 'warn');
          return;
        }
      }
      say(name + ': done', 'pos');
    }
    say('Done. Read the Time Machine before anything else, then the Broker ticket. Placing it happens in Claude: /trader-broker.', 'pos');
  } finally {
    if (btn) btn.disabled = false;
  }
}

VIEWS.scanner = {
  title: 'Chart Scanner',
  lede: 'A scan is a list of charts that match a rule, not a list of stocks to buy. The daily scan reads ~5,900 charts and takes a few minutes.',
  forms: () => h('div', null,
    actionCard('scan_orb', 'Opening-range breakouts', 'today, 5-minute bars, from 9:45 ET', [
      { name: 'at', label: 'Cut the clock at (ET)', placeholder: 'now' },
      { name: 'or_minutes', label: 'Range minutes', type: 'number', placeholder: '15' },
      { name: 'min_price', label: 'Min price $', type: 'number', placeholder: 'config' },
      { name: 'symbols', label: 'Only these tickers', placeholder: 'whole universe', wide: true },
    ]),
    actionCard('scan_daily', 'Daily setups', 'pre-market, from daily closes', [
      { name: 'min_price', label: 'Min price $', type: 'number', placeholder: '5' },
      { name: 'min_volume', label: 'Min volume', type: 'number', placeholder: 'default' },
      { name: 'limit', label: 'Only the first N symbols', type: 'number', placeholder: 'all' },
    ]),
    actionCard('scan_universe', 'Universe', 'rebuild the symbol list from Nasdaq Trader (once a day is plenty)', [])),
  results: () => {
    const w = doc('watchlist');
    if (!w) return empty('No watchlist yet. Run a scan.');
    const q = ui.filter.toUpperCase();
    let hits = (w.hits || []).filter((r) => !q || r.symbol.includes(q) || (r.setups || []).some((x) => (SETUP[x] || x).toUpperCase().includes(q)));
    const use = (r) => useSymbol(r.symbol);
    const cols = w.mode === 'orb' ? [
      { key: 'at', label: 'Broke out', get: (r) => r.bar_index, show: (r) => r.at },
      { key: 'symbol', label: 'Symbol', get: (r) => r.symbol, show: (r) => h('b', null, r.symbol) },
      { key: 'price', label: 'Price', num: true, get: (r) => r.price, show: (r) => money(r.price) },
      { key: 'range', label: 'Opening range', get: (r) => r.or_low, show: (r) => num(r.or_low) + ' to ' + num(r.or_high) },
      { key: 'pct', label: '% over', num: true, get: (r) => r.pct_over, show: (r) => signed(r.pct_over) + '%' },
    ] : [
      { key: 'symbol', label: 'Symbol', get: (r) => r.symbol, show: (r) => h('b', null, r.symbol) },
      { key: 'price', label: 'Price', num: true, get: (r) => r.price, show: (r) => money(r.price) },
      { key: 'setups', label: 'Setups', get: (r) => (r.setups || []).join(), show: (r) => (r.setups || []).map((x) => h('span', { class: 'tag' }, SETUP[x] || x)) },
      { key: 'rsi', label: 'RSI', num: true, get: (r) => r.rsi, show: (r) => num(r.rsi, 1) },
      { key: 'volume', label: 'Volume', num: true, get: (r) => r.volume, show: (r) => num(r.volume, 0) },
      { key: 'close_date', label: 'Close', get: (r) => r.close_date },
    ];
    const filter = h('input', {
      type: 'text', placeholder: 'Filter: ticker or setup', value: ui.filter,
      oninput: (e) => { ui.filter = e.target.value; const pos = e.target.selectionStart; renderResults(); const f = $('#results input'); if (f) { f.focus(); f.setSelectionRange(pos, pos); } },
    });
    return h('section', { class: 'card' },
      h('h2', null, (w.mode === 'orb' ? 'Opening-range breakouts' : 'Daily setups') + ': ' + w.hits.length + ' hits',
        h('span', { class: 'muted' }, '  as of ' + w.as_of + ', ' + w.scanned + ' of ' + w.universe + ' charts read'), fileNote('watchlist')),
      h('div', { class: 'actions' }, filter, h('span', { class: 'muted' }, '"Use" sends the ticker to News, Entry and the Analyst.')),
      sortable(hits, cols, use));
  },
};

VIEWS.news = {
  title: 'News Monitor',
  lede: 'Headlines, SEC filings and today\'s move for each ticker. Headlines are leads, not facts: open the story before acting.',
  forms: () => actionCard('news', 'Check the news', '', [
    { name: 'tickers', label: 'Tickers', placeholder: 'default: watchlist + plan', wide: true },
    { name: 'hours', label: 'Last hours', type: 'number', def: '12' },
    { name: 'all', label: 'Show items seen before', type: 'checkbox' },
    { name: 'no_sec', label: 'Headlines only', type: 'checkbox' },
  ]),
  results: () => {
    const r = ui.results.news;
    const box = h('div');
    const cfg = doc('config') || {};
    if (S.mode === 'live' && !S.sec_user_agent_env && (!cfg.sec_user_agent || /you@example\.com/.test(cfg.sec_user_agent))) {
      box.append(h('div', { class: 'notice info' }, 'SEC filings are skipped until you add your name and email as the SEC user agent in Settings (SEC asks every client to identify itself).'));
    }
    if (!r) { box.append(empty('Run a check to see headlines.')); return box; }
    if (r.moves && r.moves.length) {
      box.append(h('section', { class: 'card' }, h('h2', null, 'Today\'s move'),
        h('table', null, h('thead', null, h('tr', null, ['Ticker', 'Price', 'Prev close', 'Change', 'At', ''].map((x) => h('th', null, x)))),
          h('tbody', null, r.moves.map((m) => h('tr', null,
            h('td', null, h('b', null, m.ticker)), h('td', null, money(m.price)), h('td', null, money(m.prev_close)),
            h('td', { class: m.pct >= 0 ? 'pos' : 'neg' }, signed(m.pct) + '%'), h('td', { class: 'muted' }, nyTime(m.time)),
            h('td', null, m.moving ? h('span', { class: 'tag warn' }, 'MOVING') : '')))))));
    }
    const items = r.items || [];
    box.append(h('section', { class: 'card' }, h('h2', null, items.length + ' items', h('span', { class: 'muted' }, '  checked ' + nyTime(r.checked))),
      items.length ? items.map((it) => {
        const href = safeHref(it.link);
        return h('div', { class: 'news-item' },
          h('div', { class: 'meta' }, nyTime(it.time) + '  ', h('b', null, it.ticker || ''), '  ' + (it.source || '') + (it.kind === 'filing' ? ' filing' : ''),
            it.new ? h('span', { class: 'tag' }, 'new') : null),
          href ? h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, it.title) : h('span', null, it.title),
          h('div', null, (it.tags || []).map((t) => h('span', { class: 'tag' }, t))),
          it.summary ? h('div', { class: 'sum' }, it.summary) : null);
      }) : h('div', { class: 'muted' }, 'Nothing new in that window.')));
    return box;
  },
};

VIEWS.entry = {
  title: 'Entry Timer',
  lede: 'Opening-range breakout: the first 5-minute close above the first 15 minutes\' high. "Check" looks once and saves trader/entry.json; "Watch" polls bar by bar until it triggers or expires.',
  forms: () => {
    const sym = { name: 'symbol', label: 'Symbol', placeholder: 'TSLA', def: currentSymbol() };
    const setup = { name: 'setup', label: 'Setup', type: 'select', options: [['orb', 'Opening-range breakout'], ['level', 'Close above a level']], def: 'orb' };
    const level = { name: 'level', label: 'Level $ (setup level)', type: 'number' };
    return h('div', null,
      actionCard('entry_check', 'Check now', 'saves trader/entry.json', [sym, setup, level,
        { name: 'or_minutes', label: 'Range minutes', type: 'number', placeholder: '15' }]),
      actionCard('entry_watch', 'Watch bar by bar', 'until it triggers, expires or you stop it', [sym, setup, level,
        { name: 'every', label: 'Every (seconds)', type: 'number', def: '30' },
        { name: 'until', label: 'Give up at (ET)', placeholder: '11:30' }]));
  },
  results: () => {
    const e = doc('entry');
    if (!e) return empty('No entry check saved yet.');
    const cls = e.status === 'triggered' ? 'ok' : e.status === 'waiting' ? 'wait' : 'bad';
    const or = e.opening_range || {};
    return h('section', { class: 'card' },
      h('h2', null, e.symbol + ' ', h('span', { class: 'status-pill ' + cls }, String(e.status || '').toUpperCase()), fileNote('entry')),
      h('div', { class: 'kv' },
        kv('Date', e.date), kv('Trigger time', e.time || '-'), kv('Price', money(e.price)), kv('Level', money(e.level)),
        kv('Range high', money(or.high)), kv('Range low', money(or.low)), kv('Bars', e.interval), kv('Setup', e.setup)),
      e.reason ? h('p', null, e.reason) : null,
      e.status === 'triggered' ? h('p', { class: 'muted' }, 'Next: set the stop and target before you buy (Exit plan).') : null);
  },
};
function kv(k, v, cls) { return h('div', null, h('div', { class: 'k' }, k), h('div', { class: 'v ' + (cls || '') }, v === undefined || v === null ? '-' : v)); }

VIEWS.exit = {
  title: 'Exit Planner',
  lede: 'The stop and the target, set before the entry. Reads trader/entry.json and writes trader/plan.json.',
  forms: () => actionCard('exit_plan', 'Make the plan', '', [
    { name: 'stop', label: 'Stop', type: 'select', def: 'or-mid', options: [['or-mid', 'Opening-range midpoint'], ['or-low', 'Opening-range low'], ['pct:1', '1 % below entry'], ['atr:1', '1 x ATR']] },
    { name: 'target', label: 'Target', type: 'select', def: '1R', options: [['1R', '1R (1 x risk)'], ['1.5R', '1.5R'], ['2R', '2R'], ['3R', '3R']] },
    { name: 'flat_by', label: 'Flat by (ET)', placeholder: '15:55' },
  ]),
  results: () => {
    const p = doc('plan');
    if (!p) return empty('No plan yet. A triggered entry comes first.');
    return h('section', { class: 'card' },
      h('h2', null, p.symbol + ' ' + p.side + ', ' + p.date, fileNote('plan')),
      h('div', { class: 'kv' },
        kv('Entry', money(p.entry) + ' at ' + p.entry_time), kv('Stop', money(p.stop), 'neg'), kv('Target', money(p.target), 'pos'),
        kv('Risk a share', money(p.risk_per_share)), kv('Reward : risk', num(p.reward_risk, 1)), kv('Flat by', p.flat_by + ' ET')),
      h('p', { class: 'muted' }, 'Stop: ' + p.stop_label + (p.stop_detail ? ', ' + p.stop_detail : '') + '. Target: ' + p.target_label + '.'),
      ladder(p),
      h('p', { class: 'muted' }, p.note || ''));
  },
};

function ladder(p) {
  const or = p.opening_range || {};
  const lv = [['Target', p.target, 'var(--green)'], ['Range high', or.high, 'var(--muted)'], ['Entry', p.entry, 'var(--accent)'],
    ['Stop', p.stop, 'var(--red)'], ['Range low', or.low, 'var(--muted)']].filter((x) => typeof x[1] === 'number');
  const lo = Math.min(...lv.map((x) => x[1])), hi = Math.max(...lv.map((x) => x[1]));
  const W = 640, H = 180, pad = 16, y = (v) => pad + (hi - v) / ((hi - lo) || 1) * (H - 2 * pad);
  return s('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'chart', role: 'img', 'aria-label': 'price levels' },
    s('rect', { x: 120, y: y(p.target), width: 380, height: Math.max(1, y(p.entry) - y(p.target)), fill: 'rgba(63,185,127,.12)' }),
    s('rect', { x: 120, y: y(p.entry), width: 380, height: Math.max(1, y(p.stop) - y(p.entry)), fill: 'rgba(239,91,91,.12)' }),
    lv.map(([name, v, col]) => s('g', null,
      s('line', { x1: 120, x2: 500, y1: y(v), y2: y(v), stroke: col, 'stroke-width': name.startsWith('Range') ? 1 : 2, 'stroke-dasharray': name.startsWith('Range') ? '4 4' : null }),
      s('text', { x: 110, y: y(v) + 4, 'text-anchor': 'end' }, name),
      s('text', { x: 510, y: y(v) + 4 }, num(v)))));
}

VIEWS.tm = {
  title: 'Time Machine',
  lede: 'Replays the rest of the session 10,000 times from the stock\'s own recent 5-minute bars, and re-runs the same rule on every past session. A simulation, not a prediction.',
  forms: () => actionCard('timemachine', 'Replay the plan', 'reads trader/plan.json', [
    { name: 'replays', label: 'Replays', type: 'number', placeholder: '10000' },
    { name: 'seed', label: 'Seed', type: 'number', placeholder: '19' },
    { name: 'until', label: 'End at (ET)', placeholder: '16:00' },
  ]),
  results: () => {
    const d = doc('timemachine');
    if (!d) return empty('No replay yet. Make an exit plan first.');
    const m = d.mc, p = d.plan, hs = d.history;
    const plan = doc('plan');
    const box = h('div');
    if (plan && (plan.symbol !== p.symbol || plan.entry !== p.entry || plan.stop !== p.stop)) {
      box.append(h('div', { class: 'notice' }, 'This replay is for an older plan (' + p.symbol + ' at ' + money(p.entry) + '). Run it again for the current plan.'));
    }
    const segs = [['Target first', m.p_target, 'var(--green)'], ['Stop first', m.p_stop, 'var(--red)'], ['Neither by ' + (m.until || '16:00'), m.p_neither, '#6b7385']];
    box.append(h('section', { class: 'card' },
      h('h2', null, p.symbol + ': ' + d.verdict, fileNote('timemachine')),
      h('div', { class: 'outcomes' }, segs.map(([n, v, c]) => h('div', { style: { width: (v * 100) + '%', background: c }, title: n + ' ' + pct(v) }, v > 0.08 ? pct(v) : ''))),
      h('div', { class: 'legend' }, segs.map(([n, v, c]) => h('span', null, h('i', { style: { background: c } }), n + ' ' + pct(v)))),
      h('div', { class: 'kv', style: { marginTop: '12px' } },
        kv('Replays', num(m.replays, 0) + ' (seed ' + m.seed + ')'), kv('Green at the end', pct(m.p_green)),
        kv('Average R', signed(m.avg_R, 3), m.avg_R >= 0 ? 'pos' : 'neg'), kv('Median close', money(m.median_close)),
        kv('90 % of closes', num(m.p5_close) + ' to ' + num(m.p95_close)), kv('Drawn from', m.pool_sessions + ' sessions')),
      (d.verdict_notes || []).map((n) => h('p', { class: 'muted' }, n)),
      (d.warnings || []).map((n) => h('p', { class: 'warn' }, n))));
    box.append(h('section', { class: 'card' }, h('h2', null, 'Fan chart', h('span', { class: 'muted' }, '  5-95 % and 25-75 % of ' + num(m.band_paths, 0) + ' replays, median line')), fan(m, p)));
    if (m.hist && m.hist.bins) box.append(h('section', { class: 'card' }, h('h2', null, 'Where the price ends at ' + (m.until || '16:00')), histo(m.hist, p)));
    if (hs) {
      box.append(h('section', { class: 'card' },
        h('h2', null, 'History: the same rule on ' + hs.sessions + ' real sessions'),
        h('div', { class: 'kv' }, kv('Fired', hs.triggered), kv('Target', hs.target, 'pos'), kv('Stop', hs.stop, 'neg'), kv('Neither', hs.close),
          kv('Average R', signed(hs.avg_R, 3), hs.avg_R >= 0 ? 'pos' : 'neg')),
        h('details', { class: 'console' }, h('summary', null, 'Every past trade'),
          h('table', null, h('thead', null, h('tr', null, ['Date', 'Time', 'Entry', 'Stop', 'Target', 'Outcome', 'R'].map((x) => h('th', null, x)))),
            h('tbody', null, (hs.trades || []).map((t) => h('tr', null, h('td', null, t.date), h('td', null, t.time), h('td', null, num(t.entry)),
              h('td', null, num(t.stop)), h('td', null, num(t.target)), h('td', { class: t.outcome === 'target' ? 'pos' : t.outcome === 'stop' ? 'neg' : 'muted' }, t.outcome),
              h('td', { class: 'num' }, signed(t.R, 2)))))))));
    }
    box.append(h('p', { class: 'muted' }, d.note || ''));
    return box;
  },
};

function fan(m, p) {
  const b = m.bands || [], t = m.band_times || [];
  if (!b.length) return h('div', { class: 'muted' }, 'No bands.');
  const lo = Math.min(p.stop, ...b.map((x) => x[0])), hi = Math.max(p.target, ...b.map((x) => x[4]));
  const W = 760, H = 280, L = 54, R = 100, T = 12, B = 26;
  const x = (i) => L + i / Math.max(1, b.length - 1) * (W - L - R);
  const y = (v) => T + (hi - v) / ((hi - lo) || 1) * (H - T - B);
  const area = (a, c) => b.map((r, i) => x(i) + ',' + y(r[a])).concat(b.map((r, i) => [i, r]).reverse().map(([i, r]) => x(i) + ',' + y(r[c]))).join(' ');
  const line = (k) => b.map((r, i) => (i ? 'L' : 'M') + x(i) + ' ' + y(r[k])).join(' ');
  const ticks = [];
  for (let i = 0; i < 5; i++) ticks.push(lo + (hi - lo) * i / 4);
  const level = (v, col, name) => s('g', null,
    s('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: col, 'stroke-dasharray': '5 4', 'stroke-width': 1.5 }),
    s('text', { x: W - R + 6, y: y(v) + 4, fill: col }, name + ' ' + num(v)));
  const xt = [0, Math.floor(b.length / 3), Math.floor(2 * b.length / 3), b.length - 1];
  return s('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'chart', role: 'img', 'aria-label': 'fan chart of replayed prices' },
    ticks.map((v) => s('g', null, s('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: 'var(--line)' }),
      s('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }, num(v)))),
    s('polygon', { points: area(0, 4), fill: 'var(--band-outer)' }),
    s('polygon', { points: area(1, 3), fill: 'var(--band-inner)' }),
    s('path', { d: line(2), stroke: 'var(--accent)', 'stroke-width': 2, fill: 'none' }),
    level(p.target, 'var(--green)', 'target'), level(p.stop, 'var(--red)', 'stop'), level(p.entry, 'var(--text)', 'entry'),
    xt.map((i) => s('text', { x: x(i), y: H - 6, 'text-anchor': 'middle' }, t[i] || '')));
}

function histo(hs, p) {
  const bins = hs.bins, n = bins.length, W = 760, H = 160, L = 10, B = 24;
  const max = Math.max(...bins, 1), bw = (W - 2 * L) / n, step = (hs.hi - hs.lo) / n;
  const xv = (v) => L + (v - hs.lo) / ((hs.hi - hs.lo) || 1) * (W - 2 * L);
  return s('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'chart', role: 'img', 'aria-label': 'histogram of closing prices' },
    bins.map((c, i) => {
      const mid = hs.lo + step * (i + 0.5);
      const col = mid >= p.target ? 'var(--green)' : mid <= p.stop ? 'var(--red)' : 'var(--accent)';
      const bh = c / max * (H - B - 8);
      return s('rect', { x: L + i * bw + 1, y: H - B - bh, width: Math.max(1, bw - 2), height: bh, fill: col, opacity: 0.8 },
        s('title', null, num(hs.lo + step * i) + ' to ' + num(hs.lo + step * (i + 1)) + ': ' + c));
    }),
    [[p.stop, 'stop'], [p.entry, 'entry'], [p.target, 'target']].filter(([v]) => v >= hs.lo && v <= hs.hi).map(([v, name]) =>
      s('text', { x: xv(v), y: H - 6, 'text-anchor': 'middle' }, name + ' ' + num(v))));
}

VIEWS.budget = {
  title: 'Budget Manager',
  lede: 'Sizes the trade to your budget and your max loss per trade (Settings), and writes one proposed bracket order to trader/orders.json. Proposals only.',
  forms: () => actionCard('budget', 'Size it', 'reads trader/plan.json and trader/config.json', [
    { name: 'budget', label: 'Budget override $', type: 'number', placeholder: 'from config' },
  ]),
  results: () => {
    const o = doc('orders');
    if (!o) return empty('No proposed orders yet.');
    return h('section', { class: 'card' },
      h('h2', null, (o.orders || []).length + ' proposed order(s)', h('span', { class: 'muted' }, '  ' + (o.paper ? 'paper' : 'LIVE')), fileNote('orders')),
      (o.orders || []).map((x) => h('div', { class: 'ticket' },
        h('div', { class: 'plain' }, x.side.toUpperCase() + ' ' + x.qty + ' ' + x.symbol + ', ' + x.type + ', ' + x.time_in_force +
          (x.order_class === 'bracket' ? ', bracket' : '')),
        h('div', { class: 'kv' },
          kv('Stop-loss', money(x.stop_loss_stop_price), 'neg'), kv('Take-profit', money(x.take_profit_limit_price), 'pos'),
          x.plan ? kv('Entry (plan)', money(x.plan.entry)) : null, x.plan ? kv('Max loss at stop', money(x.plan.max_loss)) : null,
          x.plan ? kv('Value', money(Number(x.qty) * x.plan.entry)) : null),
        h('p', { class: 'muted' }, x.why || ''))),
      h('p', { class: 'muted' }, o.note || ''));
  },
};

VIEWS.risk = {
  title: 'Risk Manager',
  lede: 'Checks every proposed order against your limits: max loss, daily loss, trades per day, reward to risk, the entry window, position size and cash.',
  forms: () => actionCard('risk', 'Check the orders', 'reads trader/orders.json', []),
  results: () => {
    const r = doc('risk');
    if (!r) return empty('No risk check yet.');
    return h('section', { class: 'card' },
      h('h2', null, r.pass + ' passed, ' + r.block + ' blocked', h('span', { class: 'muted' }, '  at ' + r.now_new_york + ' New York'), fileNote('risk')),
      (r.results || []).map((x) => h('div', { class: 'ticket' },
        h('div', { class: 'actions' }, h('span', { class: 'status-pill ' + (x.verdict === 'PASS' ? 'ok' : 'bad') }, x.verdict),
          h('b', null, '#' + x.index + ' ' + x.side + ' ' + x.symbol + ' ' + x.amount), h('span', { class: 'muted' }, money(x.value_usd))),
        (x.reasons || []).map((t) => h('div', { class: 'neg' }, t)),
        (x.warnings || []).map((t) => h('div', { class: 'warn' }, t)),
        (x.info || []).map((t) => h('div', { class: 'muted' }, t)))),
      h('div', { class: 'kv' }, kv('Cash after', money(r.cash_after)), kv('Orders placed today', r.today ? r.today.orders_placed : '-'),
        kv('Loss at risk today', r.today ? money(r.today.loss_at_risk) : '-'), kv('Account', r.paper ? 'paper' : 'LIVE', r.paper ? 'pos' : 'neg')));
  },
};

VIEWS.broker = {
  title: 'Broker ticket',
  lede: 'The exact order, in plain words, as /trader-broker would show it in Claude.',
  onOpen: () => { startJob('tickets', {}).then(() => renderResults()); },
  results: () => {
    const t = ui.results.tickets;
    const box = h('div', null,
      h('div', { class: 'notice' }, 'This page cannot place an order, by design. To place a READY ticket, open Claude Code in this working folder and run ',
        h('b', { class: 'mono' }, '/trader-broker'), '. You type yes for that one order, and Claude\'s Allow once / Deny card asks again. Keep the brokerage tool on "Needs approval".',
        ' ', h('button', { class: 'ghost', type: 'button', onclick: () => copy('/trader-broker') }, 'Copy /trader-broker')));
    if (!t) { box.append(empty('Loading tickets...')); return box; }
    if (!t.length) { box.append(empty('No tickets: run the Budget and Risk steps first.')); return box; }
    for (const x of t) {
      box.append(h('div', { class: 'ticket' },
        h('div', { class: 'actions' }, h('span', { class: 'status-pill ' + (x.ready ? 'ok' : 'bad') }, x.ready ? 'READY' : 'NOT READY'),
          h('span', null, x.status), h('span', { class: 'muted' }, (x.paper ? 'paper' : 'LIVE') + ', ' + x.broker)),
        h('div', { class: 'plain' }, x.plain),
        h('p', { class: 'muted' }, x.why || ''),
        h('details', { class: 'console' }, h('summary', null, x.tool + ' arguments'), h('pre', { class: 'mono' }, JSON.stringify(x.tool_input, null, 2)))));
    }
    return box;
  },
};
function copy(text) {
  (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(() => toast('Copied ' + text), () => toast(text));
}

let alertTimer = null;
VIEWS.alerts = {
  title: 'Price Alerts',
  lede: 'Rules live in trader/alerts.json. "Check now" fetches delayed quotes and rings what hit, once per rule. Turn on auto-check to check every minute while this page is open.',
  forms: () => h('div', null,
    actionCard('alerts_from_plan', 'From the plan', 'stop, target and flat by the close', [], { button: 'Add 3 alerts' }),
    actionCard('alerts_add', 'Custom alert', 'give one of above, below, a time or the opening bell', [
      { name: 'symbol', label: 'Symbol', placeholder: 'TSLA' },
      { name: 'above', label: 'Above $', type: 'number' },
      { name: 'below', label: 'Below $', type: 'number' },
      { name: 'at', label: 'At time (ET)', placeholder: '15:55' },
      { name: 'opening_bell', label: 'Opening bell', type: 'checkbox' },
    ]),
    h('section', { class: 'card' }, h('h2', null, 'Check'),
      h('div', { class: 'actions' },
        h('button', { class: 'run', type: 'button', id: 'run-alerts_check', onclick: checkAlerts }, 'Check now'),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: ui.autoAlerts, onchange: (e) => setAuto(e.target.checked) }), ' Auto-check every 60 s (with a sound)')),
      h('div', { id: 'job-alerts_check' }))),
  results: () => {
    const a = doc('alerts'), c = ui.results.alerts_check;
    const box = h('div');
    if (c) {
      (c.rings || []).forEach((r) => box.append(h('div', { class: 'ring' }, '⏰ ' + r.message)));
      (c.errors || []).forEach((r) => box.append(h('div', { class: 'warn' }, typeof r === 'string' ? r : JSON.stringify(r))));
      if (c.quotes) box.append(h('section', { class: 'card' }, h('h2', null, 'Last quotes', h('span', { class: 'muted' }, '  ' + (c.market ? c.market.now_new_york + ' New York' : ''))),
        h('div', { class: 'kv' }, Object.entries(c.quotes).map(([k, v]) => kv(k, money(v))))));
    }
    const rules = (a && a.rules) || [];
    box.append(h('section', { class: 'card' }, h('h2', null, rules.length + ' rule(s)', fileNote('alerts')),
      rules.length ? h('table', null, h('thead', null, h('tr', null, ['Id', 'Symbol', 'Type', 'Price / time', 'Date', 'Note'].map((x) => h('th', null, x)))),
        h('tbody', null, rules.map((r) => h('tr', null, h('td', { class: 'mono' }, r.id), h('td', null, r.symbol || ''), h('td', null, r.type),
          h('td', null, r.price !== undefined ? money(r.price) : (r.at || '')), h('td', null, r.date || 'every day'), h('td', { class: 'muted' }, r.note || r.label || '')))))
        : h('div', { class: 'muted' }, 'No rules yet.')));
    return box;
  },
};
async function checkAlerts() {
  const j = await startJob('alerts_check', {});
  if (j && j.result && j.result.rings && j.result.rings.length) ringBell(j.result.rings);
  renderResults();
}
function setAuto(on) {
  ui.autoAlerts = on;
  clearInterval(alertTimer);
  if (on) {
    if (window.Notification && Notification.permission === 'default') Notification.requestPermission();
    checkAlerts();
    alertTimer = setInterval(checkAlerts, 60000);
  }
}
function ringBell(rings) {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [0, 0.25, 0.5].forEach((t) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880; g.gain.value = 0.15;
      o.connect(g); g.connect(ctx.destination);
      o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.15);
    });
  } catch (e) { /* no audio */ }
  if (window.Notification && Notification.permission === 'granted') {
    rings.forEach((r) => new Notification('Day Trader alert', { body: r.message }));
  }
  toast(rings.map((r) => r.message).join('  '), true);
}

VIEWS.analyst = {
  title: 'Earnings Analyst',
  lede: 'Quarterly revenue, income, EPS and margins from SEC XBRL filings, with the change from a year earlier.',
  forms: () => actionCard('analyst', 'Read the filings', '', [
    { name: 'tickers', label: 'Tickers', placeholder: 'AAPL KO', def: currentSymbol(), wide: true },
    { name: 'quarters', label: 'Quarters', type: 'number', def: '8' },
  ]),
  results: () => {
    const r = ui.results.analyst;
    if (!r) return empty(S.mode === 'demo' ? 'The demo has Apple and Coca-Cola: try "AAPL KO".' : 'Needs your SEC user agent (Settings).');
    return h('div', null, r.map((x) => {
      if (!x.result) return h('section', { class: 'card' }, h('h2', null, x.ticker), h('div', { class: 'neg' }, x.error || 'no data'));
      const rows = x.result.rows || [];
      return h('section', { class: 'card' }, h('h2', null, x.ticker + ': ' + x.result.entity, h('span', { class: 'muted' }, '  CIK ' + x.result.cik)),
        h('table', null, h('thead', null, h('tr', null, ['Quarter', 'Ended', 'Revenue', 'YoY', 'Net income', 'YoY', 'EPS', 'YoY', 'Gross', 'Operating', 'Net', 'Form'].map((c) => h('th', { class: 'num' }, c)))),
          h('tbody', null, rows.map((q) => h('tr', null, h('td', null, q.fiscal + (q.derived ? '*' : '')), h('td', { class: 'muted' }, q.end),
            h('td', { class: 'num' }, big(q.revenue)), yoy(q.revenue_yoy), h('td', { class: 'num' }, big(q.net_income)), yoy(q.net_income_yoy),
            h('td', { class: 'num' }, q.eps_diluted === undefined ? '-' : num(q.eps_diluted)), yoy(q.eps_yoy),
            h('td', { class: 'num' }, pctPlain(q.gross_margin)), h('td', { class: 'num' }, pctPlain(q.operating_margin)), h('td', { class: 'num' }, pctPlain(q.net_margin)),
            h('td', { class: 'muted' }, (q.form || '') + ' ' + (q.filed || '')))))),
        rows.some((q) => q.derived) ? h('p', { class: 'muted' }, '* derived: the year minus the three reported quarters.') : null);
    }));
  },
};
function yoy(v) { return h('td', { class: 'num ' + (v === null || v === undefined ? 'muted' : v >= 0 ? 'pos' : 'neg') }, v === null || v === undefined ? '-' : signed(v, 1) + '%'); }
function pctPlain(v) { return v === null || v === undefined ? '-' : num(v, 1) + '%'; }

VIEWS.pelosi = {
  title: 'Pelosi Tracker',
  lede: 'Periodic Transaction Reports from the House Clerk. Members must disclose trades within 45 days: public filings, not inside information.',
  forms: () => actionCard('pelosi', 'List filings', '', [
    { name: 'member', label: 'Member (last name)', def: 'pelosi' },
    { name: 'year', label: 'Year', type: 'number', placeholder: 'this year' },
    { name: 'limit', label: 'Max rows', type: 'number', def: '50' },
  ]),
  results: () => {
    const r = ui.results.pelosi;
    if (!r) return empty('Run it to list the filings.');
    return h('section', { class: 'card' }, h('h2', null, r.length + ' filing(s)'),
      h('table', null, h('thead', null, h('tr', null, ['Filed', 'Member', 'District', 'Report', 'Document'].map((c) => h('th', null, c)))),
        h('tbody', null, r.map((f) => h('tr', null, h('td', null, f.filed), h('td', null, f.name), h('td', null, f.district), h('td', null, f.type_name),
          h('td', null, safeHref(f.url) ? h('a', { href: safeHref(f.url), target: '_blank', rel: 'noopener noreferrer' }, f.doc_id + ' (PDF)') : f.doc_id))))),
      h('p', { class: 'muted' }, 'To read a PTR\'s trades, ask Claude: /trader-pelosi (it downloads the PDF and parses it).'));
  },
};

const CONFIG_HELP = {
  budget: 'Account money the sizer may use ($)', cash_buffer_pct: 'Cash kept aside (%)', max_position_pct: 'Max one position (% of budget)',
  max_order_usd: 'Max one order ($)', min_order_usd: 'Min one order ($)', max_loss_per_trade_usd: 'Max loss per trade ($)',
  max_daily_loss_usd: 'Max loss per day ($)', max_trades_per_day: 'Max trades per day', max_orders_per_day: 'Max orders per day',
  min_reward_risk: 'Min reward : risk', require_stop: 'Every entry needs a stop', no_entries_before: 'No entries before (ET)',
  no_entries_after: 'No entries after (ET)', flat_by: 'Flat by (ET)', fractional: 'Fractional shares', broker: 'Broker',
  paper: 'Paper account', blocked: 'Blocked tickers (comma separated)', allow_options: 'Allow options', allow_margin: 'Allow margin',
  allow_short: 'Allow short selling', pdt_guard: 'Pattern-day-trader guard', sec_user_agent: 'SEC user agent: "Your Name you@example.com"',
};
VIEWS.settings = {
  title: 'Settings',
  lede: 'Your limits, in trader/config.json. Every tool reads them: the sizer, the risk check, the broker ticket.',
  results: () => {
    const cfg = doc('config');
    if (!cfg) return empty('No config file.');
    const draft = JSON.parse(JSON.stringify(cfg));
    const rows = Object.entries(cfg).map(([k, v]) => {
      const label = CONFIG_HELP[k] || k;
      if (typeof v === 'boolean') {
        return h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: v, onchange: (e) => { draft[k] = e.target.checked; } }), label);
      }
      if (typeof v === 'number') {
        return h('label', null, label, h('input', { type: 'number', step: 'any', min: 0, value: v, oninput: (e) => { draft[k] = e.target.value === '' ? v : Number(e.target.value); } }));
      }
      if (Array.isArray(v)) {
        return h('label', null, label, h('input', { type: 'text', value: v.join(', '), oninput: (e) => { draft[k] = e.target.value.split(/[\s,]+/).filter(Boolean).map((x) => x.toUpperCase()); } }));
      }
      return h('label', null, label, h('input', { type: 'text', value: v === null ? '' : v, class: k === 'sec_user_agent' ? 'wide' : null, oninput: (e) => { draft[k] = e.target.value; } }));
    });
    const save = async () => {
      if (draft.paper === false && cfg.paper !== false && !window.confirm('Turn paper trading OFF? Tickets will then be for your real-money account.')) return;
      try { await api('/api/config', draft); toast('Saved trader/config.json'); await refresh(); } catch (e) { toast(e.message, true); }
    };
    return h('div', null,
      h('section', { class: 'card' }, h('h2', null, 'Limits and switches', fileNote('config')),
        h('div', { class: 'form' }, rows), h('div', { class: 'actions', style: { marginTop: '14px' } }, h('button', { class: 'run', type: 'button', onclick: save }, 'Save'))),
      h('section', { class: 'card' }, h('h2', null, 'Working folder'),
        h('p', null, 'Files: ', h('span', { class: 'mono' }, S.trader)),
        h('p', { class: 'muted' }, 'Start the server with --workdir to use another folder. Demo mode keeps its own folder so it never touches your files. To use the Claude skills on the same files, open Claude Code in ' + S.workdir + '.')));
  },
};

// ------------------------------------------------------------------ boot
document.querySelectorAll('.mode button').forEach((b) => b.addEventListener('click', async () => {
  try {
    S = await api('/api/mode', { mode: b.dataset.mode });
    ui.results = {}; ui.jobs = {}; ui.market = null;
    await refresh();
    renderMain();
    updateMarket();
  } catch (e) { toast(e.message, true); }
}));

(async function boot() {
  await refresh();
  renderMain();
  tickClock();
  setInterval(tickClock, 1000);
  updateMarket();
  setInterval(updateMarket, 60000);
  setInterval(() => { if (!document.hidden) refresh(false); }, 15000);
})();
