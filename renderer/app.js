'use strict';
/* global ICONS, $, $$, esc, api, listDate, longDate, initials, displayName, fmtSize, plural, toast, safe, debounce, setupTraffic, promptSheet */

const FLAGGED = '__flagged__';
const OUTBOX = '__outbox__';
const params = new URLSearchParams(location.search);
const VIEWER = params.get('viewer') === '1';

const S = {
  account: null,
  settings: {},
  folders: [],
  expanded: JSON.parse(localStorage.getItem('expanded') || '{}'),
  collapsedSections: JSON.parse(localStorage.getItem('collapsedSections') || '{}'),
  current: null,
  items: [],          // raw message summaries
  rows: [],           // threads / single messages shown in the list
  rowOf: new Map(),   // member key -> row
  selected: new Set(),// row keys
  anchor: null,
  hasMore: false,
  total: 0,
  loading: false,
  loadingMore: false,
  filter: JSON.parse(localStorage.getItem('filter') || '{}'), // unread, flagged, attachments, toMe
  sort: JSON.parse(localStorage.getItem('sort') || '{"by":"date","dir":"desc"}'),
  query: '',
  scope: 'folder',
  shownKey: null,
  allowRemote: new Set(JSON.parse(localStorage.getItem('remoteSenders') || '[]')),
  status: { state: 'idle' },
  lastSync: null,
  listToken: 0,
  outbox: [],
  undo: null,
  sync: null,
  loadingSig: null
};
const key = (m) => m.path + '|' + m.uid;

/* ------------------------------------------------------------------ boot */
async function boot() {
  if (params.get('material') === '1') document.body.classList.add('material');
  if (VIEWER) document.body.classList.add('viewer');
  setupTraffic();
  paintIcons();
  setupSplitters();
  setupEvents();
  if (localStorage.getItem('sbHidden') === '1') document.body.classList.add('sb-hidden');
  S.settings = await safe(() => api.invoke('settings:get')) || {};
  applySettings();
  S.account = await safe(() => api.invoke('account:get'));
  if (VIEWER) return bootViewer();
  if (!S.account) { renderSidebar(); showSetup(); return; }
  start();
}

async function start() {
  S.current = localStorage.getItem('lastFolder') || 'INBOX';
  S.outbox = await safe(() => api.invoke('outbox:list')) || [];
  renderSidebar();
  await openFolder(S.current, { initial: true });
  refreshFolders();
  api.invoke('update:state').then(renderUpdate).catch(() => { });
  api.invoke('sync:state').then(renderSync).catch(() => { });
  setInterval(() => { refreshFolders(); if (S.current !== 'INBOX' && S.current !== OUTBOX) reloadCurrent(true); }, 3 * 60 * 1000);
  setInterval(renderFooter, 30 * 1000);
}

async function bootViewer() {
  const path = params.get('path'), uid = Number(params.get('uid'));
  S.current = path;
  S.folders = await safe(() => api.invoke('folders:list')) || [];
  try {
    const msg = await api.invoke('message:get', { path, uid, markSeen: false });
    const sum = { uid, path, seen: true, flagged: msg.flags.includes('\\Flagged'), from: msg.from[0], to: msg.to, cc: msg.cc, subject: msg.subject, date: msg.date, messageId: msg.messageId, inReplyTo: msg.inReplyTo, preview: '', hasAtt: msg.attachments.length > 0 };
    S.items = [sum]; buildRows();
    S.selected = new Set([key(sum)]); S.anchor = key(sum);
    document.title = msg.subject || 'Μήνυμα';
    syncSelection(false);
  } catch (e) { $('#reader').innerHTML = `<div class="reader-empty" style="font-size:13px">${esc(e.message)}</div>`; }
}

function applySettings() {
  document.documentElement.style.setProperty('--preview-lines', S.settings.previewLines ?? 2);
}

function paintIcons() {
  $('#btn-sidebar').innerHTML = ICONS.sidebar;
  $('#btn-compose').innerHTML = ICONS.compose;
  $('#btn-getmail').innerHTML = ICONS.getMail;
  $('#btn-filter').innerHTML = ICONS.filter;
  $('#search-ic').innerHTML = ICONS.search;
  $('#search-clear').innerHTML = ICONS.close;
  const map = { archive: 'archive', trash: 'trash', junk: 'junk', reply: 'reply', replyAll: 'replyAll', forward: 'forward', flag: 'flag', unread: 'unread', move: 'folder', more: 'more' };
  $$('#content-toolbar [data-cmd]').forEach((b) => { b.innerHTML = ICONS[map[b.dataset.cmd]]; });
}

/* --------------------------------------------------------------- folders */
let foldersInFlight = null, foldersAgain = false;
async function refreshFolders() {
  if (foldersInFlight) { foldersAgain = true; return foldersInFlight; }
  foldersInFlight = (async () => {
    const extra = S.current && ![FLAGGED, OUTBOX].includes(S.current) ? [S.current] : [];
    const f = await safe(() => api.invoke('folders:list', { extra }));
    if (f) { S.folders = f; S.lastSync = new Date(); renderSidebar(); updateTitle(); updateBadge(); }
  })();
  try { await foldersInFlight; } finally {
    foldersInFlight = null;
    if (foldersAgain) { foldersAgain = false; setTimeout(refreshFolders, 500); }
  }
}

function folderByPath(p) { return S.folders.find((f) => f.path === p); }
function folderBySpecial(s) { return S.folders.find((f) => f.special === s); }
function folderIcon(f) {
  switch (f && f.special) {
    case '\\Inbox': return ICONS.inbox; case '\\Sent': return ICONS.sent; case '\\Drafts': return ICONS.drafts;
    case '\\Junk': return ICONS.junkBox; case '\\Trash': return ICONS.trash; case '\\Archive': return ICONS.archive;
    default: return ICONS.folder;
  }
}
function folderName(p) {
  if (p === FLAGGED) return 'Με σημαία';
  if (p === OUTBOX) return 'Εξερχόμενα';
  const f = folderByPath(p);
  return f ? f.name : (p === 'INBOX' ? 'Εισερχόμενα' : String(p).split(/[./]/).pop());
}

function renderSidebar() {
  const sc = $('#sb-scroll');
  if (!sc) return;
  if (!S.account) { sc.innerHTML = ''; renderFooter(); return; }
  const inbox = folderBySpecial('\\Inbox') || { path: 'INBOX', name: 'Εισερχόμενα', special: '\\Inbox', unseen: 0 };
  const sent = folderBySpecial('\\Sent');
  const drafts = folderBySpecial('\\Drafts');
  const favs = [
    { path: inbox.path, name: 'Εισερχόμενα', icon: ICONS.inbox, count: inbox.unseen },
    { path: FLAGGED, name: 'Με σημαία', icon: ICONS.flag, cls: 'flag' },
    drafts && { path: drafts.path, name: 'Πρόχειρα', icon: ICONS.drafts, count: drafts.messages },
    sent && { path: sent.path, name: 'Σταλμένα', icon: ICONS.sent },
    S.outbox.length && { path: OUTBOX, name: 'Εξερχόμενα', icon: ICONS.outbox, count: S.outbox.length, cls: S.outbox.some((o) => o.error) ? 'warn' : '' }
  ].filter(Boolean);

  const item = (it, depth = 0, twisty = '') => `
    <div class="sb-item ${S.current === it.path ? 'selected' : ''}" data-path="${esc(it.path)}" style="padding-left:${8 + depth * 14}px">
      ${twisty}<span class="ic ${it.cls || ''}">${it.icon}</span><span class="name">${esc(it.name)}</span>
      ${it.count ? `<span class="count">${it.count.toLocaleString('el-GR')}</span>` : ''}
    </div>`;

  let html = section('favs', 'Αγαπημένα', favs.map((x) => item(x)).join(''));
  const byParent = new Map();
  for (const f of S.folders) {
    const parentKey = f.parent && S.folders.some((x) => x.path === f.parent) ? f.parent : '';
    if (!byParent.has(parentKey)) byParent.set(parentKey, []);
    byParent.get(parentKey).push(f);
  }
  const walk = (parent, depth) => (byParent.get(parent) || []).map((f) => {
    const kids = byParent.get(f.path);
    const open = S.expanded[f.path] !== false;
    const tw = `<span class="twisty ${kids ? (open ? 'open' : '') : 'empty'}" data-twisty="${esc(f.path)}">${ICONS.chevron}</span>`;
    const count = f.special === '\\Drafts' ? f.messages : (['\\Sent', '\\Trash', '\\Junk'].includes(f.special) ? 0 : f.unseen);
    const row = f.selectable
      ? item({ path: f.path, name: f.name, icon: folderIcon(f), count }, depth, tw)
      : `<div class="sb-item" style="padding-left:${8 + depth * 14}px;opacity:.7">${tw}<span class="ic">${ICONS.folder}</span><span class="name">${esc(f.name)}</span></div>`;
    return row + (kids && open ? walk(f.path, depth + 1) : '');
  }).join('');
  html += section('acct', esc(S.account.email), walk('', 0));
  sc.innerHTML = html;
  renderFooter();
}

function section(id, title, body) {
  return `<div class="sb-section ${S.collapsedSections[id] ? 'collapsed' : ''}" data-sec="${id}">
    <div class="sb-section-title" data-sec-toggle="${id}">${title}<span class="chev">${ICONS.chevronDown}</span></div>
    <div class="sb-items">${body}</div></div>`;
}

function renderFooter() {
  const ft = $('#sb-footer');
  if (!ft) return;
  const st = S.status || {};
  ft.className = 'sb-footer';
  let inner = '';
  if (!S.account) inner = '';
  else if (st.state === 'connecting') inner = `<span class="st-ic">${ICONS.spinner}</span>Σύνδεση…`;
  else if (st.state === 'error') { ft.classList.add('error'); inner = `<span class="st-ic">${ICONS.warn}</span><span>${esc(st.error || 'Εκτός σύνδεσης')}</span> <button class="retry" id="retry">Επανάληψη</button>`; }
  else if (S.loading) inner = `<span class="st-ic">${ICONS.spinner}</span>Ενημέρωση…`;
  else if (S.lastSync) {
    const mins = Math.round((Date.now() - S.lastSync) / 60000);
    inner = mins < 1 ? 'Ενημερώθηκε μόλις τώρα' : `Ενημερώθηκε πριν από ${mins} λεπτ${mins === 1 ? 'ό' : 'ά'}`;
  }
  ft.innerHTML = `${inner}<button class="tbtn gear" id="btn-prefs" title="Ρυθμίσεις (Ctrl+,)">${ICONS.gear}</button>`;
}

/* --------------------------------------------------------------- listing */
async function openFolder(path, opts = {}) {
  if (S.current !== path) { S.query = ''; S.scope = 'folder'; $('#search-input').value = ''; $('#search').classList.remove('has-text'); }
  S.current = path;
  if (path !== FLAGGED && path !== OUTBOX) localStorage.setItem('lastFolder', path);
  S.selected.clear(); S.anchor = null;
  renderSidebar();
  showReaderEmpty();
  S.items = []; S.rows = []; S.hasMore = false; S.total = 0;
  updateTitle();
  renderScopeBar();
  if (path === OUTBOX) { renderOutboxList(); return; }
  if (!S.query && !S.filter.unread && !S.filter.flagged && path !== FLAGGED) {
    const c = await safe(() => api.invoke('messages:cached', { path }));
    if (c && c.items.length && S.current === path && !S.items.length) {
      S.items = c.items; S.total = c.total; buildRows(); renderList(); updateTitle();
    }
  }
  if (!S.items.length) $('#list').innerHTML = `<div class="loading-center" style="position:relative;padding:60px">${ICONS.spinner}</div>`;
  await reloadCurrent(false, opts);
}

function currentQuery() {
  const q = {};
  if (S.query) { q.text = S.query; if (S.scope === 'all') q.scope = 'all'; }
  if (S.filter.unread) q.unseen = true;
  if (S.filter.flagged) q.flagged = true;
  return Object.keys(q).length ? q : undefined;
}

async function reloadCurrent(silent, opts = {}) {
  if (S.current === OUTBOX) { S.outbox = await safe(() => api.invoke('outbox:list')) || []; renderOutboxList(); return; }
  const token = ++S.listToken;
  const path = S.current;
  S.loading = true; renderFooter();
  const limit = Math.min(Math.max(60, S.items.length), 400);
  try {
    const finding = S.findAttachment && S.query === S.findAttachment.name;
    if (finding) $('#list').innerHTML = `<div class="list-empty">${ICONS.spinner ? `<span class="st-ic" style="display:inline-block;width:16px;height:16px;vertical-align:middle">${ICONS.spinner}</span>` : ''} Αναζήτηση του αρχικού μηνύματος με «${esc(S.findAttachment.name)}» σε όλους τους φακέλους…</div>`;
    const r = finding
      ? await api.invoke('attachments:findOriginal', { name: S.findAttachment.name, from: S.findAttachment.from, exclude: S.findAttachment.exclude })
      : await api.invoke('messages:list', { path, limit, query: currentQuery() });
    if (token !== S.listToken) return;
    if (finding) S.findProgress = null;
    S.items = r.items; S.hasMore = r.hasMore; S.total = r.total; S.lastSync = new Date();
    buildRows(); renderList(); updateTitle();
    if (finding) {
      if (!S.rows.length) $('#list').innerHTML = `<div class="list-empty">Δεν βρέθηκε μήνυμα με συνημμένο «${esc(S.findAttachment.name)}». Ίσως το αρχικό διαγράφηκε ή στάλθηκε σε άλλο λογαριασμό.</div>`;
      else selectRow(S.rows[0]);
    }
    if (opts.selectUid) {
      const m = S.items.find((x) => x.uid === opts.selectUid && x.path === path);
      if (m) selectRow(S.rowOf.get(key(m)));
    } else syncSelection(false, true);
  } catch (e) {
    if (token !== S.listToken) return;
    if (!S.items.length) $('#list').innerHTML = `<div class="list-empty">${esc(e.message)}</div>`;
    if (!silent) toast(e.message);
  } finally {
    if (token === S.listToken) { S.loading = false; renderFooter(); }
  }
}

async function loadMore() {
  if (!S.hasMore || S.loadingMore || S.current === FLAGGED || S.current === OUTBOX || S.scope === 'all') return;
  S.loadingMore = true;
  const minUid = Math.min(...S.items.map((m) => m.uid));
  const path = S.current, token = S.listToken;
  try {
    const r = await api.invoke('messages:list', { path, beforeUid: minUid, limit: 80, query: currentQuery() });
    if (token !== S.listToken || path !== S.current) return;
    const have = new Set(S.items.map(key));
    S.items.push(...r.items.filter((m) => !have.has(key(m))));
    S.hasMore = r.hasMore;
    buildRows(); renderList();
  } catch (e) { toast(e.message); }
  finally { S.loadingMore = false; }
}

/* ------------------------------------------------------- threads & sort */
function isSentLike(path) {
  const f = folderByPath(path);
  return !!(f && (f.special === '\\Sent' || f.special === '\\Drafts'));
}
function threadingOn() { return S.settings.conversations !== false && !isSentLike(S.current) && S.current !== OUTBOX; }
function normSubj(s) { return String(s || '').replace(/^\s*((re|fwd?|fw|απ|σχετ|πρθ|aw|wg|tr)\s*(\[\d+\])?\s*:\s*)+/i, '').replace(/\s+/g, ' ').trim().toLowerCase(); }
const isReplySubj = (s) => /^\s*(re|απ|σχετ|aw)\s*(\[\d+\])?\s*:/i.test(s || '');

function sortValue(m) {
  switch (S.sort.by) {
    case 'from': return displayName(m.from).toLowerCase();
    case 'subject': return normSubj(m.subject);
    case 'size': return m.size || 0;
    default: return new Date(m.date).getTime() || 0;
  }
}

function buildRows() {
  const me = (S.account && S.account.email || '').toLowerCase();
  let items = S.items.slice();
  if (S.filter.attachments) items = items.filter((m) => m.hasAtt);
  if (S.filter.toMe) items = items.filter((m) => [...(m.to || []), ...(m.cc || [])].some((a) => (a.address || '').toLowerCase() === me));
  let groups;
  if (!threadingOn()) groups = items.map((m) => [m]);
  else {
    const parent = new Map();
    const find = (k) => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
    const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent.set(a, b); };
    const byId = new Map();
    items.forEach((m) => { parent.set(key(m), key(m)); if (m.messageId) byId.set(m.messageId, m); });
    items.forEach((m) => { if (m.inReplyTo && byId.has(m.inReplyTo)) union(key(m), key(byId.get(m.inReplyTo))); });
    const bySubj = new Map();
    items.forEach((m) => { const n = normSubj(m.subject); if (!n) return; if (!bySubj.has(n)) bySubj.set(n, []); bySubj.get(n).push(m); });
    for (const arr of bySubj.values()) {
      if (arr.length > 1 && arr.some((m) => isReplySubj(m.subject))) for (let i = 1; i < arr.length; i++) union(key(arr[0]), key(arr[i]));
    }
    const g = new Map();
    items.forEach((m) => { const r = find(key(m)); if (!g.has(r)) g.set(r, []); g.get(r).push(m); });
    groups = [...g.values()];
  }
  const rows = groups.map((members) => {
    members.sort((a, b) => new Date(b.date) - new Date(a.date));
    const latest = members[0];
    return { key: key(latest), latest, members };
  });
  const dir = S.sort.dir === 'asc' ? 1 : -1;
  rows.sort((a, b) => {
    const va = sortValue(a.latest), vb = sortValue(b.latest);
    if (va < vb) return -dir; if (va > vb) return dir;
    return new Date(b.latest.date) - new Date(a.latest.date);
  });
  // carry selection across rebuilds
  const prevSel = [...S.selected];
  S.rows = rows;
  S.rowOf = new Map();
  rows.forEach((r) => r.members.forEach((m) => S.rowOf.set(key(m), r)));
  S.selected = new Set();
  for (const k of prevSel) { const r = S.rowOf.get(k) || rows.find((x) => x.key === k); if (r) S.selected.add(r.key); }
  if (S.anchor && S.rowOf.get(S.anchor)) S.anchor = S.rowOf.get(S.anchor).key;
}

function updateTitle() {
  const isSearch = !!S.query;
  const t = $('#list-title');
  if (!t) return;
  t.textContent = isSearch ? 'Αποτελέσματα αναζήτησης' : folderName(S.current);
  let sub = '';
  if (isSearch) sub = `${plural(S.total, 'αποτέλεσμα', 'αποτελέσματα')} ${S.scope === 'all' ? 'σε όλους τους φακέλους' : `σε «${folderName(S.current)}»`}`;
  else if (S.current === FLAGGED) sub = plural(S.items.length, 'μήνυμα', 'μηνύματα');
  else if (S.current === OUTBOX) sub = plural(S.outbox.length, 'μήνυμα σε αναμονή', 'μηνύματα σε αναμονή');
  else {
    const f = folderByPath(S.current);
    const total = f ? f.messages : S.total;
    const unseen = f ? f.unseen : 0;
    sub = plural(total || 0, 'μήνυμα', 'μηνύματα') + (unseen ? `, ${unseen.toLocaleString('el-GR')} μη αναγνωσμέν${unseen === 1 ? 'ο' : 'α'}` : '');
  }
  const active = filterLabels();
  if (active.length) sub = 'Φίλτρο: ' + active.join(', ') + ' · ' + sub;
  $('#list-sub').textContent = sub;
  document.title = `${folderName(S.current)} — Mail`;
  const on = active.length > 0;
  $('#btn-filter').innerHTML = on ? ICONS.filterOn : ICONS.filter;
  $('#btn-filter').classList.toggle('on', on);
}
function filterLabels() {
  const out = [];
  if (S.filter.unread) out.push('Μη αναγνωσμένα');
  if (S.filter.flagged) out.push('Με σημαία');
  if (S.filter.attachments) out.push('Με συνημμένα');
  if (S.filter.toMe) out.push('Προς εμένα');
  return out;
}

function renderScopeBar() {
  const bar = $('#scope-bar');
  if (!bar) return;
  if (!S.query) { bar.style.display = 'none'; return; }
  bar.style.display = '';
  bar.innerHTML = `Αναζήτηση σε: <button class="${S.scope === 'all' ? 'on' : ''}" data-scope="all">Όλοι οι φάκελοι</button><button class="${S.scope === 'folder' ? 'on' : ''}" data-scope="folder">${esc(folderName(S.current))}</button>`;
}

function rowHtml(r) {
  const m = r.latest;
  const n = r.members.length;
  const sentLike = isSentLike(m.path);
  let who;
  if (sentLike) who = 'Προς: ' + (m.to || []).map(displayName).join(', ');
  else if (n > 1) {
    const names = [];
    for (const x of r.members) { const d = isSentLike(x.path) ? 'Εγώ' : (x.from && (x.from.name || x.from.address) || ''); const first = d.split(/\s+/)[0]; if (first && !names.includes(first)) names.push(first); }
    who = names.slice(0, 3).join(', ') + (names.length > 3 ? '…' : '');
  } else who = displayName(m.from) || '(Άγνωστος αποστολέας)';
  const unread = r.members.some((x) => !x.seen);
  const flagged = r.members.some((x) => x.flagged);
  const att = r.members.some((x) => x.hasAtt);
  const cls = ['row', unread ? 'unread' : '', S.selected.has(r.key) ? 'selected' : ''].join(' ');
  let gut = '';
  if (m.answered) gut = `<span class="gut-ic">${ICONS.repliedArrow}</span>`;
  else if (m.forwarded) gut = `<span class="gut-ic">${ICONS.forwardedArrow}</span>`;
  return `<div class="${cls}" data-key="${esc(r.key)}" draggable="true">
    <div class="row-gutter"><span class="dot"></span>${gut}</div>
    <div class="row-main">
      <div class="row-top"><span class="sender">${esc(who)}</span>${att ? `<span class="row-att">${ICONS.clip}</span>` : ''}${n > 1 ? `<span class="row-count">${n}</span>` : ''}<span class="row-date">${esc(listDate(m.date))}</span></div>
      <div class="row-sub-line"><span class="row-subject">${esc(m.subject || '(Χωρίς θέμα)')}</span>${flagged ? `<span class="row-flag">${ICONS.flagFill}</span>` : ''}</div>
      <div class="row-preview">${esc(m.preview || '')}</div>
      ${S.current === FLAGGED || S.scope === 'all' ? `<div class="row-folder">${esc(folderName(m.path))}</div>` : ''}
    </div></div>`;
}

function renderList() {
  const list = $('#list');
  if (!list) return;
  if (!S.rows.length) {
    list.innerHTML = `<div class="list-empty">${S.loading ? '' : (S.query ? 'Δεν βρέθηκαν αποτελέσματα' : (filterLabels().length ? 'Κανένα μήνυμα δεν ταιριάζει στο φίλτρο' : 'Δεν υπάρχουν μηνύματα'))}</div>`;
    return;
  }
  const st = list.scrollTop;
  list.innerHTML = S.rows.map(rowHtml).join('') + (S.hasMore && S.scope !== 'all' ? `<div class="list-more" id="list-more">${ICONS.spinner}</div>` : '');
  list.scrollTop = st;
}

function updateRowFor(m) {
  const r = S.rowOf.get(key(m));
  if (!r) return;
  const el = $(`#list .row[data-key="${CSS.escape(r.key)}"]`);
  if (el) el.outerHTML = rowHtml(r);
}

function selectedRows() { return S.rows.filter((r) => S.selected.has(r.key)); }
function selectedItems() { return selectedRows().flatMap((r) => r.members); }
function latestSelected() { const r = selectedRows(); return r.length === 1 ? r[0].latest : null; }

/* ------------------------------------------------------------- selection */
function selectRow(r, { scroll = true } = {}) {
  S.selected.clear();
  if (r) { S.selected.add(r.key); S.anchor = r.key; }
  syncSelection(scroll);
}

function syncSelection(scroll, quiet) {
  $$('#list .row').forEach((el) => el.classList.toggle('selected', S.selected.has(el.dataset.key)));
  if (scroll) { const el = $('#list .row.selected'); if (el) el.scrollIntoView({ block: 'nearest' }); }
  const rows = selectedRows();
  updateToolbar();
  if (rows.length === 1) showRow(rows[0], quiet);
  else if (rows.length > 1) showMulti(selectedItems().length);
  else if (!quiet || S.shownKey) showReaderEmpty();
}

function updateToolbar() {
  const sel = selectedItems();
  const none = !sel.length;
  const outbox = S.current === OUTBOX;
  $$('#content-toolbar [data-cmd]').forEach((b) => { b.disabled = none || (outbox && b.dataset.cmd !== 'trash'); });
  if (selectedRows().length > 1) ['reply', 'replyAll', 'forward', 'more'].forEach((c) => { const b = $(`[data-cmd="${c}"]`); if (b) b.disabled = true; });
  const f = folderByPath(S.current);
  const inJunk = f && f.special === '\\Junk';
  $('[data-cmd="junk"]').title = inJunk ? 'Δεν είναι ανεπιθύμητο' : 'Μεταφορά στα Ανεπιθύμητα (Ctrl+Shift+J)';
  const flagged = sel.length && sel.some((m) => m.flagged);
  $('[data-cmd="flag"]').innerHTML = flagged ? ICONS.flagFill : ICONS.flag;
  $('[data-cmd="flag"]').style.color = flagged ? 'var(--flag)' : '';
  const unread = sel.length && sel.some((m) => !m.seen);
  $('[data-cmd="unread"]').title = unread ? 'Σήμανση ως αναγνωσμένο (Ctrl+Shift+U)' : 'Σήμανση ως μη αναγνωσμένο (Ctrl+Shift+U)';
}

function moveCursor(delta, extend) {
  if (!S.rows.length) return;
  let idx = S.rows.findIndex((r) => r.key === S.anchor);
  if (idx < 0) idx = delta > 0 ? -1 : S.rows.length;
  const next = Math.max(0, Math.min(S.rows.length - 1, idx + delta));
  const r = S.rows[next];
  if (extend) { S.selected.add(r.key); S.anchor = r.key; syncSelection(true); }
  else selectRow(r);
  if (next > S.rows.length - 10) loadMore();
}

/* ---------------------------------------------------------------- reader */
function showReaderEmpty() { S.shownKey = null; S.loadingSig = null; $('#reader').innerHTML = '<div class="reader-empty">Δεν επιλέχθηκε μήνυμα</div>'; updateToolbar(); }
function showMulti(n) {
  S.shownKey = null;
  $('#reader').innerHTML = `<div class="multi"><div class="stack"><div></div><div></div><div></div></div><div class="n">${plural(n, 'μήνυμα', 'μηνύματα')}</div><div>επιλέχθηκαν</div></div>`;
}

let showToken = 0;
const showRow = debounce(async (r, quiet) => {
  if (S.current === OUTBOX) return showOutboxItem(r.latest);
  const sig = r.key + '#' + r.members.length;
  if (S.shownKey === sig || S.loadingSig === sig) return;
  S.loadingSig = sig;
  const token = ++showToken;
  const reader = $('#reader');
  if (!quiet || !S.shownKey) reader.innerHTML = `<div class="loading-center">${ICONS.spinner}</div>`;
  const members = r.members.slice(); // newest first
  let msgs;
  try {
    msgs = await Promise.all(members.slice(0, 12).map((m) => api.invoke('message:get', { path: m.path, uid: m.uid })));
  } catch (e) {
    if (S.loadingSig === sig) S.loadingSig = null;
    if (token === showToken) {
      reader.innerHTML = `<div class="reader-empty" style="font-size:13px;flex-direction:column;gap:10px"><div>${esc(e.message)}</div><button class="btn" id="retry-msg">Δοκιμή ξανά</button></div>`;
      $('#retry-msg').onclick = () => showRow(r);
    }
    return;
  }
  if (S.loadingSig === sig) S.loadingSig = null;
  if (token !== showToken) return;
  S.shownKey = sig;
  let changed = false;
  for (const m of members.slice(0, 12)) {
    if (!m.seen && S.settings.markReadOnOpen !== false) { m.seen = true; bumpUnseen(m.path, -1); changed = true; }
  }
  if (changed) { updateRowFor(r.latest); $(`#list .row[data-key="${CSS.escape(r.key)}"]`)?.classList.add('selected'); updateToolbar(); }
  prefetchAround(r);
  let entries = msgs.map((msg, i) => ({ msg, sum: members[i] }));
  const draw = () => {
    reader.innerHTML = '';
    if (entries.length > 1) {
      const head = document.createElement('div');
      head.className = 'thread-head';
      head.innerHTML = `<div class="t-subj">${esc(normSubjDisplay(r.latest.subject))}</div><div class="t-count">${plural(entries.length, 'μήνυμα', 'μηνύματα')}</div>`;
      reader.appendChild(head);
      const all = [];
      for (const e of entries) for (const a of e.msg.attachments) all.push({ a, who: e.mine ? 'Εγώ' : displayName(e.msg.from[0]), when: listDate(e.msg.date) });
      if (all.length) {
        const box = document.createElement('div');
        box.className = 'attachments thread-atts';
        box.innerHTML = `<div class="att-summary">Συνημμένα της συζήτησης: ${plural(all.length, 'αρχείο', 'αρχεία')}${all.length > 1 ? ' <button data-saveall-thread>Αποθήκευση όλων</button>' : ''}</div>` +
          all.map((x) => attChip(x.a, `${x.who}, ${x.when}`)).join('');
        reader.appendChild(box);
        wireAttachments(box);
        const sa = $('[data-saveall-thread]', box);
        if (sa) sa.onclick = () => safe(() => api.invoke('attachment:saveAll', { keys: all.map((x) => x.a.key) }));
      }
    }
    entries.forEach((e, i) => {
      const card = document.createElement('div');
      card.className = 'msg-card' + (entries.length > 1 ? ' in-thread' : '');
      reader.appendChild(card);
      renderCard(card, e.msg, e.sum, { collapsed: entries.length > 1 && i > 0 && e.sum.seen !== false && i >= 3, mine: e.mine, thread: entries.length > 1 });
    });
    if (members.length > 12) {
      const more = document.createElement('div');
      more.className = 'list-more';
      more.textContent = `+ ${members.length - 12} παλαιότερα μηνύματα στη συζήτηση`;
      reader.appendChild(more);
    }
  };
  draw(); // show the message right away
  // then, in the background, add my own replies from Sent (if any)
  if (threadingOn() && !isSentLike(r.latest.path)) {
    try {
      const rel = await api.invoke('thread:related', {
        messageIds: members.map((m) => m.messageId), inReplyTo: members.map((m) => m.inReplyTo),
        exclude: members.map(key)
      });
      if (token !== showToken || !rel || !rel.length) return;
      const relMsgs = await Promise.all(rel.map((m) => api.invoke('message:get', { path: m.path, uid: m.uid, markSeen: false })));
      if (token !== showToken) return;
      const scroll = reader.scrollTop;
      entries = entries.concat(relMsgs.map((msg, i) => ({ msg, sum: rel[i], mine: true })));
      entries.sort((a, b) => new Date(b.msg.date) - new Date(a.msg.date));
      draw();
      reader.scrollTop = scroll;
    } catch { }
  }
}, 60);

function prefetchAround(r) {
  const i = S.rows.indexOf(r);
  if (i < 0) return;
  const near = [S.rows[i + 1], S.rows[i + 2], S.rows[i + 3], S.rows[i - 1]].filter(Boolean).map((x) => x.latest).filter((m) => m.path === r.latest.path);
  if (near.length) api.invoke('messages:prefetch', { path: r.latest.path, uids: near.map((m) => m.uid) }).catch(() => { });
}

function normSubjDisplay(s) { return String(s || '(Χωρίς θέμα)').replace(/^\s*((re|fwd?|fw|απ|σχετ|πρθ)\s*:\s*)+/i, ''); }

function hasRemote(html) {
  return /<img[^>]+src\s*=\s*["']?\s*(https?:)?\/\/|url\(\s*["']?(https?:)?\/\/|<link[^>]+href\s*=\s*["']?https?:|background\s*=\s*["']?https?:|srcset\s*=\s*["'][^"']*https?:/i.test(html);
}

function spoofedName(from) {
  if (!from || !from.name) return false;
  const m = /[\w.+-]+@[\w-]+\.[\w.-]+/.exec(from.name);
  return !!(m && m[0].toLowerCase() !== (from.address || '').toLowerCase());
}

function renderCard(card, msg, sum, opts = {}) {
  const from = msg.from[0] || { name: '', address: '' };
  const k = key(sum);
  const allow = S.settings.loadRemoteContent || S.allowRemote.has((from.address || '').toLowerCase()) || S.allowRemote.has(k);
  const remote = hasRemote(msg.html);
  const addrs = (arr) => arr.map((a) => `<span class="addr-chip" data-addr="${esc(a.address)}" title="${esc(a.address)}">${esc(a.name || a.address)}</span>`).join(', ');
  const att = msg.attachments;
  const files = att.filter((a) => !a.thumb);
  const images = att.filter((a) => a.thumb);
  const authFail = S.settings.showAuthWarnings !== false && msg.auth && msg.auth.verdict === 'fail';
  const authPass = msg.auth && msg.auth.verdict === 'pass';
  const spoof = spoofedName(from);
  const draftFolder = folderByPath(sum.path) && folderByPath(sum.path).special === '\\Drafts';
  card.innerHTML = `
    <div class="msg-header" data-toggle>
      <div class="avatar ${opts.mine ? 'me' : ''}">${esc(initials(from))}</div>
      <div class="hdr-main">
        <div class="hdr-from"><span class="addr-chip" data-addr="${esc(from.address)}">${esc(from.name || from.address)}</span>${from.name ? `<span class="addr">${esc(from.address)}</span>` : ''}${authPass ? `<span class="verified" title="Ο αποστολέας επαληθεύτηκε (SPF/DKIM/DMARC)">${ICONS.check}</span>` : ''}${msg.priority === 'high' ? '<span class="prio" title="Υψηλή προτεραιότητα">!</span>' : ''}</div>
        ${opts.thread ? '' : `<div class="hdr-subject">${esc(msg.subject || '(Χωρίς θέμα)')}</div>`}
        <div class="hdr-collapsible">
        ${msg.to.length ? `<div class="hdr-line"><span class="lbl">Προς:</span> ${addrs(msg.to)}</div>` : ''}
        ${msg.cc.length ? `<div class="hdr-line"><span class="lbl">Κοιν.:</span> ${addrs(msg.cc)}</div>` : ''}
        ${msg.bcc.length ? `<div class="hdr-line"><span class="lbl">Κρυφή κοιν.:</span> ${addrs(msg.bcc)}</div>` : ''}
        ${msg.replyTo.length && msg.replyTo[0].address !== from.address ? `<div class="hdr-line"><span class="lbl">Απάντηση σε:</span> ${addrs(msg.replyTo)}</div>` : ''}
        ${opts.mine ? `<div class="hdr-line"><span class="lbl">Από τα Σταλμένα</span></div>` : ''}
        </div>
        <div class="hdr-snippet">${esc((msg.text || '').replace(/\s+/g, ' ').slice(0, 140))}</div>
      </div>
      <div class="hdr-right">
        <div class="hdr-date">${esc(longDate(msg.date))}</div>
        <div class="hdr-actions">
          ${sum.flagged ? `<span class="hdr-flag">${ICONS.flagFill}</span>` : ''}
          ${draftFolder ? `<button class="pill-btn" data-a="editdraft">Επεξεργασία</button>` : ''}
          <button class="tbtn mini" data-a="reply" title="Απάντηση">${ICONS.reply}</button>
          <button class="tbtn mini" data-a="more" title="Περισσότερα">${ICONS.more}</button>
        </div>
      </div>
    </div>
    <div class="card-body">
    ${authFail || spoof ? `<div class="banner danger"><span class="b-ic">${ICONS.warn}</span><span style="flex:1">${authFail ? 'Προσοχή: Η ταυτότητα του αποστολέα δεν επαληθεύτηκε (απέτυχε ο έλεγχος SPF/DKIM/DMARC). Το μήνυμα μπορεί να είναι πλαστό, μην ανοίγετε συνδέσμους ή συνημμένα.' : 'Προσοχή: Το εμφανιζόμενο όνομα περιέχει διαφορετική διεύθυνση email από τον πραγματικό αποστολέα.'}</span></div>` : ''}
    ${remote && !allow ? `<div class="banner"><span style="flex:1">Το απομακρυσμένο περιεχόμενο αυτού του μηνύματος έχει αποκλειστεί για την προστασία του απορρήτου σας.</span><button data-a="loadremote">Φόρτωση περιεχομένου</button><button data-a="alwaysremote">Πάντα από αυτόν τον αποστολέα</button></div>` : ''}
    ${(msg.missingAtts || []).length ? `<div class="banner info"><span class="b-ic">${ICONS.clip}</span><span style="flex:1">Το κείμενο αναφέρει ${msg.missingAtts.map((n) => `«${esc(n)}»`).join(', ')}, αλλά ${msg.missingAtts.length > 1 ? 'τα αρχεία δεν περιέχονται' : 'το αρχείο δεν περιέχεται'} σε αυτό το μήνυμα. Συνήθως αφαιρούνται όταν κάποιος απαντά ή προωθεί. Το αρχείο βρίσκεται στο αρχικό μήνυμα.</span>${msg.missingAtts.map((n) => `<button data-findatt="${esc(n)}">Βρες το αρχικό${msg.missingAtts.length > 1 ? ': ' + esc(n) : ''}</button>`).join('')}</div>` : ''}
    ${msg.unsub ? `<div class="banner"><span style="flex:1">Αυτό το μήνυμα προέρχεται από λίστα αλληλογραφίας.</span><button data-a="unsub">Απεγγραφή</button></div>` : ''}
    ${att.length ? `<div class="attachments">
        <div class="att-summary">${plural(att.length, 'συνημμένο', 'συνημμένα')}, ${fmtSize(att.reduce((s, a) => s + a.size, 0))}${att.length > 1 ? ' <button data-a="saveall">Αποθήκευση όλων</button>' : ''}</div>
        ${att.map((a) => attChip(a)).join('')}
      </div>` : ''}
    <div class="msg-body"><iframe sandbox="allow-same-origin" referrerpolicy="no-referrer"></iframe></div>
    ${images.length ? `<div class="att-images">${images.map((a) => `<figure data-att="${esc(a.key)}" draggable="true"><img src="${a.thumb}" alt=""><figcaption>${esc(a.filename)} · ${fmtSize(a.size)} <button data-save="${esc(a.key)}">Αποθήκευση</button></figcaption></figure>`).join('')}</div>` : ''}
    </div>`;
  if (opts.collapsed) card.classList.add('collapsed');

  const frame = $('iframe', card);
  frame.srcdoc = buildDoc(msg, allow);
  frame.onload = () => wireFrame(frame);

  const act = async (a, btn) => {
    if (a === 'loadremote') { S.allowRemote.add(k); renderCard(card, msg, sum, { ...opts, collapsed: false }); }
    else if (a === 'alwaysremote') {
      const list = JSON.parse(localStorage.getItem('remoteSenders') || '[]');
      list.push(from.address.toLowerCase()); localStorage.setItem('remoteSenders', JSON.stringify(list));
      S.allowRemote.add(from.address.toLowerCase()); renderCard(card, msg, sum, { ...opts, collapsed: false });
    } else if (a === 'unsub') unsubscribe(msg, from);
    else if (a === 'saveall') safe(() => api.invoke('attachment:saveAll', { keys: att.map((x) => x.key) }));
    else if (a === 'reply') api.invoke('compose:open', { mode: 'reply', path: sum.path, uid: sum.uid });
    else if (a === 'editdraft') api.invoke('compose:open', { mode: 'draft', path: sum.path, uid: sum.uid });
    else if (a === 'more') messageMoreMenu(msg, sum, from);
  };
  $$('[data-a]', card).forEach((b) => b.onclick = (e) => { e.stopPropagation(); act(b.dataset.a, b); });
  $$('[data-save]', card).forEach((b) => b.onclick = (e) => { e.stopPropagation(); safe(() => api.invoke('attachment:save', { key: b.dataset.save })); });
  wireAttachments(card);
  $$('[data-findatt]', card).forEach((b) => b.onclick = (e) => { e.stopPropagation(); findOriginal(b.dataset.findatt, sum); });
  $$('.addr-chip', card).forEach((el) => el.onclick = async (e) => {
    e.stopPropagation();
    const r = await api.invoke('menu:popup', [
      { id: 'mail', label: `Νέο μήνυμα προς ${el.dataset.addr}` },
      { id: 'copy', label: 'Αντιγραφή διεύθυνσης' },
      { type: 'separator' },
      { id: 'search', label: 'Αναζήτηση μηνυμάτων από αυτόν' },
      { id: 'block', label: 'Αποκλεισμός αποστολέα (στα Ανεπιθύμητα)' }
    ]);
    if (r === 'mail') api.invoke('compose:open', { mode: 'new', to: el.dataset.addr });
    if (r === 'copy') { navigator.clipboard.writeText(el.dataset.addr); toast('Η διεύθυνση αντιγράφηκε'); }
    if (r === 'search') { $('#search-input').value = el.dataset.addr; $('#search').classList.add('has-text'); S.query = el.dataset.addr; S.scope = 'all'; openFolderKeepSearch(); }
    if (r === 'block') blockSender(el.dataset.addr);
  });
  $('[data-toggle]', card).addEventListener('click', (e) => {
    if (!opts.thread || e.target.closest('button, .addr-chip')) return;
    card.classList.toggle('collapsed');
    if (!card.classList.contains('collapsed')) wireFrame(frame);
  });
}

function findOriginal(name, sum) {
  // search all folders for the file name (attachment names are indexed), keep the current message out of the way
  $('#search-input').value = name;
  $('#search').classList.add('has-text');
  S.query = name; S.scope = 'all';
  S.findAttachment = { name, exclude: key(sum), from: sum.from && sum.from.address };
  openFolderKeepSearch();
}

function attIcon(a) {
  if (a.risky) return ICONS.warn;
  if (a.thumb) return `<img class="att-thumb" src="${a.thumb}" alt="">`;
  if (/pdf/i.test(a.contentType || '') || /\.pdf$/i.test(a.filename)) return ICONS.pdf;
  return ICONS.doc;
}
function attChip(a, extra) {
  if (a.origin && !extra) extra = 'από ' + a.origin;
  return `<div class="att ${a.risky ? 'risky' : ''}" data-att="${esc(a.key)}" draggable="true" title="${a.risky ? 'Προσοχή: εκτελέσιμο αρχείο. ' : ''}Κλικ για προβολή · διπλό κλικ για άνοιγμα με την προεπιλεγμένη εφαρμογή · σύρετε για αποθήκευση">
    <span class="ic">${attIcon(a)}</span><div class="meta"><div class="fn">${esc(a.filename)}</div><div class="sz">${fmtSize(a.size)}${extra ? ' · ' + esc(extra) : ''}</div></div>
    <button class="dl" data-save="${esc(a.key)}" title="Αποθήκευση">${ICONS.download}</button></div>`;
}
function wireAttachments(root) {
  $$('[data-save]', root).forEach((b) => b.onclick = (e) => { e.stopPropagation(); safe(() => api.invoke('attachment:save', { key: b.dataset.save })); });
  $$('[data-att]', root).forEach((el) => {
    let clickTimer = null;
    el.onclick = (e) => {
      if (e.target.closest('[data-save]')) return;
      clearTimeout(clickTimer);
      clickTimer = setTimeout(() => safe(() => api.invoke('attachment:preview', { key: el.dataset.att })), 250);
    };
    el.ondblclick = () => { clearTimeout(clickTimer); safe(() => api.invoke('attachment:open', { key: el.dataset.att })); };
    el.ondragstart = (e) => { e.preventDefault(); api.dragAttachment(el.dataset.att); };
    el.oncontextmenu = async (e) => {
      e.preventDefault();
      const r = await api.invoke('menu:popup', [{ id: 'preview', label: 'Προβολή' }, { id: 'open', label: 'Άνοιγμα με την προεπιλεγμένη εφαρμογή' }, { id: 'save', label: 'Αποθήκευση ως…' }]);
      if (r === 'preview') safe(() => api.invoke('attachment:preview', { key: el.dataset.att }));
      if (r === 'open') safe(() => api.invoke('attachment:open', { key: el.dataset.att }));
      if (r === 'save') safe(() => api.invoke('attachment:save', { key: el.dataset.att }));
    };
  });
}

function buildDoc(msg, allowRemote) {
  const dark = matchMedia('(prefers-color-scheme: dark)').matches;
  const remoteSrc = allowRemote ? ' https: http:' : '';
  let html = msg.html || '';
  html = html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<meta[^>]+http-equiv[^>]*>/gi, '').replace(/<base[^>]*>/gi, '');
  const plainDark = msg.isPlain && dark;
  const csp = `default-src 'none'; img-src data: blob:${remoteSrc}; style-src 'unsafe-inline'${remoteSrc}; font-src data:${allowRemote ? ' https:' : ''}; media-src data:; form-action 'none'`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="referrer" content="no-referrer">
<style>
  html { ${plainDark ? 'color-scheme: dark;' : 'color-scheme: light;'} }
  body { margin: 0; padding: 16px 24px 24px; font: 14px/1.5 -apple-system, "Segoe UI Variable Text", "Segoe UI", sans-serif;
    color: ${plainDark ? '#ececf0' : '#1d1d1f'}; background: ${plainDark ? '#1e1e20' : '#ffffff'};
    word-wrap: break-word; overflow-wrap: anywhere; overflow-x: auto; }
  img { max-width: 100%; height: auto; }
  table { max-width: 100%; }
  a { color: ${plainDark ? '#4aa3ff' : '#0a64d8'}; }
  pre { white-space: pre-wrap; }
  blockquote[type=cite] { margin: 6px 0; padding-left: 12px; border-left: 2px solid ${plainDark ? '#4aa3ff' : '#1a73e8'}; color: ${plainDark ? '#9ec9ff' : '#1a5fb4'}; }
  blockquote[type=cite] blockquote[type=cite] { border-color: #34c759; color: #23843f; }
</style></head><body>${html}</body></html>`;
}

function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } }
function linkLooksLikeOther(text, href) {
  const t = (text || '').trim();
  const m = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/:?#].*)?$/i.exec(t);
  if (!m) return null;
  const shown = m[1].replace(/^www\./, '').toLowerCase();
  const real = hostOf(href);
  if (!real || real === shown || real.endsWith('.' + shown) || shown.endsWith('.' + real)) return null;
  return { shown, real };
}

function wireFrame(frame) {
  const doc = frame.contentDocument;
  if (!doc || !doc.body) return;
  const fit = () => { frame.style.height = Math.max(60, doc.documentElement.scrollHeight) + 'px'; };
  fit();
  if (!frame._wired) {
    frame._wired = true;
    try { new ResizeObserver(fit).observe(doc.body); } catch { }
    $$('img', doc).forEach((img) => img.addEventListener('load', fit));
    $$('form', doc).forEach((f) => f.addEventListener('submit', (e) => e.preventDefault()));
    const status = $('#link-status');
    doc.addEventListener('mouseover', (e) => {
      const a = e.target.closest && e.target.closest('a[href]');
      if (a && status) { status.textContent = a.getAttribute('href'); status.classList.add('show'); }
    });
    doc.addEventListener('mouseout', (e) => { if (status && e.target.closest && e.target.closest('a[href]')) status.classList.remove('show'); });
    doc.addEventListener('click', async (e) => {
      const a = e.target.closest && e.target.closest('a[href]');
      if (!a) return;
      e.preventDefault();
      const href = a.getAttribute('href') || '';
      if (!/^(https?:|mailto:)/i.test(href)) return;
      const mismatch = /^https?:/i.test(href) && linkLooksLikeOther(a.textContent, href);
      if (mismatch) {
        const go = await confirmSheet('Πιθανός παραπλανητικός σύνδεσμος',
          `Ο σύνδεσμος εμφανίζεται ως «${mismatch.shown}» αλλά στην πραγματικότητα οδηγεί στο «${mismatch.real}». Αυτό είναι συνηθισμένο σε απάτες phishing.`,
          'Άνοιγμα ούτως ή άλλως', true);
        if (!go) return;
      }
      api.invoke('open:external', href);
    });
    doc.addEventListener('keydown', (e) => handleKey(e));
  }
}

function confirmSheet(title, text, okLabel, danger) {
  return new Promise((resolve) => {
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `<div class="sheet" style="width:420px"><div class="sheet-warn">${ICONS.warn}</div><h2>${esc(title)}</h2><div class="lead" style="margin-bottom:6px">${esc(text)}</div>
      <div class="sheet-actions"><button class="btn" id="c-cancel">Ακύρωση</button><button class="btn ${danger ? 'danger' : 'primary'}" id="c-ok">${esc(okLabel)}</button></div></div>`;
    document.body.appendChild(ov);
    const done = (v) => { ov.remove(); resolve(v); };
    $('#c-cancel', ov).onclick = () => done(false);
    $('#c-ok', ov).onclick = () => done(true);
    $('#c-cancel', ov).focus();
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') done(false); });
  });
}

async function unsubscribe(msg, from) {
  const u = msg.unsub;
  const how = u.oneClick && u.http ? 'αυτόματα' : (u.mailto ? 'στέλνοντας ένα email απεγγραφής' : 'ανοίγοντας τη σελίδα απεγγραφής στον browser');
  const ok = await confirmSheet('Απεγγραφή από τη λίστα', `Θα γίνει απεγγραφή από τα μηνύματα του «${from.name || from.address}» ${how}.`, 'Απεγγραφή');
  if (!ok) return;
  const r = await safe(() => api.invoke('unsubscribe', u));
  if (r === 'done') toast('Η απεγγραφή ολοκληρώθηκε');
  else if (r === 'browser') toast('Ολοκληρώστε την απεγγραφή στον browser');
}

async function blockSender(address) {
  const ok = await confirmSheet('Αποκλεισμός αποστολέα', `Τα μηνύματα από ${address} θα μεταφέρονται αυτόματα στα Ανεπιθύμητα. Μπορείτε να το αλλάξετε από Ρυθμίσεις → Κανόνες.`, 'Αποκλεισμός');
  if (!ok) return;
  const rules = (S.settings.rules || []).concat([{ id: 'r' + Date.now(), enabled: true, field: 'from', value: address, action: 'junk' }]);
  S.settings = await api.invoke('settings:set', { rules });
  const n = await safe(() => api.invoke('rules:apply'));
  toast(`Ο αποστολέας αποκλείστηκε${n ? ` (${n} μηνύματα μεταφέρθηκαν)` : ''}`);
  reloadCurrent(true); refreshFoldersSoon();
}

async function messageMoreMenu(msg, sum, from) {
  const r = await api.invoke('menu:popup', [
    { id: 'replyAll', label: 'Απάντηση σε όλους' },
    { id: 'forward', label: 'Προώθηση' },
    { type: 'separator' },
    { id: 'window', label: 'Άνοιγμα σε νέο παράθυρο' },
    { id: 'print', label: 'Εκτύπωση…' },
    { id: 'eml', label: 'Αποθήκευση ως αρχείο .eml…' },
    { id: 'source', label: 'Προβολή πηγής μηνύματος' },
    { type: 'separator' },
    { id: 'block', label: `Αποκλεισμός ${from.address}` },
    { id: 'rule', label: 'Δημιουργία κανόνα από αυτό το μήνυμα…' }
  ]);
  if (!r) return;
  if (r === 'replyAll' || r === 'forward') api.invoke('compose:open', { mode: r, path: sum.path, uid: sum.uid });
  else if (r === 'window') api.invoke('viewer:open', { path: sum.path, uid: sum.uid });
  else if (r === 'print') printMessage(msg);
  else if (r === 'eml') safe(() => api.invoke('message:saveEml', { path: sum.path, uid: sum.uid, subject: msg.subject }));
  else if (r === 'source') safe(() => api.invoke('message:source', { path: sum.path, uid: sum.uid }));
  else if (r === 'block') blockSender(from.address);
  else if (r === 'rule') showPrefs('rules', { field: 'from', value: from.address, action: 'move' });
}

/* --------------------------------------------------------------- outbox */
function outboxSummary(o) {
  const tmp = document.createElement('div'); tmp.innerHTML = o.html || '';
  return { uid: o.id, path: OUTBOX, seen: true, from: null, to: (o.to || '').split(',').map((x) => ({ name: x.trim().replace(/<.*>/, '').replace(/"/g, '').trim(), address: x.trim() })), subject: o.subject, date: new Date(o.at).toISOString(), preview: (o.error ? '⚠ ' + o.error + ' · ' : '') + tmp.textContent.slice(0, 200), hasAtt: o.attachments.length > 0, _o: o };
}
function renderOutboxList() {
  S.items = S.outbox.map(outboxSummary);
  S.rows = S.items.map((m) => ({ key: key(m), latest: m, members: [m] }));
  S.rowOf = new Map(S.rows.map((r) => [r.key, r]));
  const list = $('#list');
  updateTitle();
  if (!S.rows.length) { list.innerHTML = '<div class="list-empty">Δεν υπάρχουν μηνύματα σε αναμονή</div>'; showReaderEmpty(); return; }
  list.innerHTML = S.rows.map((r) => {
    const m = r.latest, o = m._o;
    return `<div class="row ${S.selected.has(r.key) ? 'selected' : ''}" data-key="${esc(r.key)}">
      <div class="row-gutter">${o.error ? `<span class="gut-ic" style="color:var(--danger)">${ICONS.warn}</span>` : ''}</div>
      <div class="row-main"><div class="row-top"><span class="sender">Προς: ${esc(o.to)}</span><span class="row-date">${o.sending ? 'Αποστολή…' : esc(/^\d/.test(listDate(m.date)) && listDate(m.date).includes(':') ? listDate(m.date) : listDate(m.date) + ' ' + new Date(o.at).toLocaleTimeString('el-GR', { hour: '2-digit', minute: '2-digit', hour12: false }))}</span></div>
      <div class="row-sub-line"><span class="row-subject">${esc(o.subject || '(Χωρίς θέμα)')}</span></div>
      <div class="row-preview">${esc(m.preview)}</div></div></div>`;
  }).join('');
}
function showOutboxItem(m) {
  const o = m._o;
  S.shownKey = 'outbox|' + o.id;
  const reader = $('#reader');
  reader.innerHTML = `
    <div class="msg-header"><div class="avatar">${ICONS.outbox}</div><div class="hdr-main">
      <div class="hdr-from">Προς: ${esc(o.to)}</div>
      <div class="hdr-subject">${esc(o.subject || '(Χωρίς θέμα)')}</div>
      ${o.cc ? `<div class="hdr-line"><span class="lbl">Κοιν.:</span> ${esc(o.cc)}</div>` : ''}
    </div><div class="hdr-right"><div class="hdr-date">${o.kind === 'scheduled' ? 'Προγραμματισμένο για' : 'Αποστολή στις'}<br><b>${esc(longDate(new Date(o.at).toISOString()))}</b></div></div></div>
    ${o.error ? `<div class="banner danger"><span class="b-ic">${ICONS.warn}</span><span style="flex:1">Η αποστολή απέτυχε: ${esc(o.error)}</span></div>` : ''}
    <div class="banner"><span style="flex:1">${o.attachments.length ? plural(o.attachments.length, 'συνημμένο', 'συνημμένα') : 'Χωρίς συνημμένα'}</span>
      <button data-o="send">Αποστολή τώρα</button><button data-o="edit">Επεξεργασία</button><button data-o="cancel">Διαγραφή</button></div>
    <div class="msg-body"><iframe sandbox="allow-same-origin"></iframe></div>`;
  const f = $('iframe', reader);
  f.srcdoc = buildDoc({ html: o.html, isPlain: false }, false);
  f.onload = () => wireFrame(f);
  $$('[data-o]', reader).forEach((b) => b.onclick = async () => {
    if (b.dataset.o === 'send') await safe(() => api.invoke('outbox:sendNow', { id: o.id }));
    if (b.dataset.o === 'edit') await safe(() => api.invoke('outbox:cancel', { id: o.id, reopen: true }));
    if (b.dataset.o === 'cancel') { if (await confirmSheet('Διαγραφή μηνύματος', 'Το μήνυμα δεν θα σταλεί και θα διαγραφεί.', 'Διαγραφή', true)) await safe(() => api.invoke('outbox:cancel', { id: o.id })); }
  });
}

/* --------------------------------------------------------------- actions */
function bumpUnseen(path, delta) {
  const f = folderByPath(path);
  if (f) { f.unseen = Math.max(0, (f.unseen || 0) + delta); renderSidebar(); updateTitle(); updateBadge(); }
}

function groupByPath(items) {
  const g = new Map();
  for (const m of items) { if (!g.has(m.path)) g.set(m.path, []); g.get(m.path).push(m.uid); }
  return g;
}

function removeItems(items) {
  const keys = new Set(items.map(key));
  const rowIdx = S.rows.findIndex((r) => r.members.some((m) => keys.has(key(m))));
  const lastSelIdx = Math.max(...S.rows.map((r, i) => S.selected.has(r.key) ? i : -1));
  S.items = S.items.filter((m) => !keys.has(key(m)));
  S.total = Math.max(0, S.total - items.length);
  for (const m of items) if (!m.seen) bumpUnseen(m.path, -1);
  for (const m of items) { const f = folderByPath(m.path); if (f) f.messages = Math.max(0, f.messages - 1); }
  const oldRows = S.rows;
  S.selected.clear();
  buildRows();
  // pick the row that followed the removed selection
  let next = null;
  for (let i = Math.max(lastSelIdx, rowIdx) + 1; i < oldRows.length; i++) { const r = S.rowOf.get(oldRows[i].key); if (r) { next = r; break; } }
  if (!next) for (let i = Math.min(lastSelIdx, rowIdx) - 1; i >= 0; i--) { const r = S.rowOf.get(oldRows[i].key); if (r) { next = r; break; } }
  renderList();
  if (VIEWER) { api.invoke('win:action', 'close'); return; }
  if (next) selectRow(next); else showReaderEmpty();
  updateTitle();
}

async function runMove(kind, items, dest) {
  if (!items.length) return;
  if (S.current === OUTBOX) {
    for (const m of items) await safe(() => api.invoke('outbox:cancel', { id: m._o.id }));
    return;
  }
  removeItems(items);
  const moves = [];
  try {
    for (const [path, uids] of groupByPath(items)) {
      let r;
      if (kind === 'trash') r = await api.invoke('messages:delete', { path, uids });
      else if (kind === 'archive') r = await api.invoke('messages:archive', { path, uids });
      else if (kind === 'junk') r = await api.invoke('messages:junk', { path, uids, notJunk: folderByPath(path)?.special === '\\Junk' });
      else if (kind === 'move') r = await api.invoke('messages:move', { path, uids, dest });
      if (r && r.dest && r.uids && r.uids.length) moves.push({ dest: r.dest, uids: r.uids, back: path });
    }
    const label = { trash: 'Μεταφέρθηκε στον Κάδο', archive: 'Αρχειοθετήθηκε', junk: 'Μεταφέρθηκε', move: `Μεταφέρθηκε στο «${folderName(dest)}»` }[kind];
    const permanent = kind === 'trash' && !moves.length;
    S.undo = moves.length ? { moves } : null;
    toast(permanent ? 'Διαγράφηκε οριστικά' : (items.length > 1 ? `${label} (${items.length})` : label), S.undo ? { label: 'Αναίρεση', fn: undo } : null);
  } catch (e) {
    toast(e.message);
    reloadCurrent(true);
  }
  refreshFoldersSoon();
}
const refreshFoldersSoon = debounce(refreshFolders, 1200);

async function undo() {
  const u = S.undo;
  if (!u) return;
  S.undo = null;
  try {
    await api.invoke('messages:undoMove', { moves: u.moves });
    toast('Αναιρέθηκε');
  } catch (e) { toast(e.message); }
  reloadCurrent(true); refreshFolders();
}

async function toggleFlag(items) {
  if (!items.length) return;
  const on = !items.some((m) => m.flagged);
  const target = on ? items.slice(0, 1).concat(items.length > 1 && selectedRows().length > 1 ? items.slice(1) : []) : items.filter((m) => m.flagged);
  const list = on && selectedRows().length === 1 ? [selectedRows()[0].latest] : target;
  list.forEach((m) => { m.flagged = on; });
  list.forEach(updateRowFor);
  syncSelectionClassesOnly();
  $$('#reader .hdr-actions').forEach(() => { });
  try { for (const [path, uids] of groupByPath(list)) await api.invoke('messages:flags', { path, uids, [on ? 'add' : 'remove']: ['\\Flagged'] }); }
  catch (e) { toast(e.message); reloadCurrent(true); }
  S.shownKey = null; const r = selectedRows(); if (r.length === 1) showRow(r[0], true);
}

async function toggleRead(items, forceSeen) {
  if (!items.length) return;
  const seen = forceSeen !== undefined ? forceSeen : items.every((m) => !m.seen);
  const changed = items.filter((m) => m.seen !== seen);
  changed.forEach((m) => { m.seen = seen; bumpUnseen(m.path, seen ? -1 : 1); });
  changed.forEach(updateRowFor);
  syncSelectionClassesOnly();
  try { for (const [path, uids] of groupByPath(changed)) await api.invoke('messages:flags', { path, uids, [seen ? 'add' : 'remove']: ['\\Seen'] }); }
  catch (e) { toast(e.message); reloadCurrent(true); }
}
function syncSelectionClassesOnly() {
  $$('#list .row').forEach((r) => r.classList.toggle('selected', S.selected.has(r.dataset.key)));
  updateToolbar();
}

async function pickFolder(title) {
  const items = S.folders.filter((f) => f.selectable && f.path !== S.current).map((f) => ({ id: f.path, label: (f.parent ? '   ' : '') + f.name }));
  return api.invoke('menu:popup', [{ label: title, enabled: false }, { type: 'separator' }, ...items]);
}

async function command(cmd) {
  const sel = selectedItems();
  const latest = latestSelected();
  switch (cmd) {
    case 'archive': return runMove('archive', sel);
    case 'trash': return runMove('trash', sel);
    case 'junk': return runMove('junk', sel);
    case 'flag': return toggleFlag(sel);
    case 'unread': return toggleRead(sel);
    case 'move': { if (!sel.length) return; const d = await pickFolder('Μετακίνηση σε:'); if (d) runMove('move', sel, d); return; }
    case 'reply': case 'replyAll': case 'forward':
      if (latest && S.current !== OUTBOX) {
        // reply to the latest message that is not mine
        const r = selectedRows()[0];
        const target = r.members.find((m) => !isSentLike(m.path)) || latest;
        api.invoke('compose:open', { mode: cmd, path: target.path, uid: target.uid });
      }
      return;
    case 'more': {
      if (!latest) return;
      const msg = await safe(() => api.invoke('message:get', { path: latest.path, uid: latest.uid, markSeen: false }));
      if (msg) messageMoreMenu(msg, latest, msg.from[0] || { address: '' });
      return;
    }
    case 'compose': return api.invoke('compose:open', { mode: 'new' });
    case 'getmail': refreshFolders(); return reloadCurrent(false);
    case 'print': {
      if (!latest) return;
      const msg = await safe(() => api.invoke('message:get', { path: latest.path, uid: latest.uid, markSeen: false }));
      if (msg) printMessage(msg);
      return;
    }
    case 'undo': return undo();
  }
}

function printMessage(m) {
  const hdr = `<div style="font:13px sans-serif;border-bottom:1px solid #ccc;padding-bottom:8px;margin-bottom:12px">
    <b>Από:</b> ${esc(m.from.map((a) => a.name ? `${a.name} <${a.address}>` : a.address).join(', '))}<br>
    <b>Θέμα:</b> ${esc(m.subject)}<br><b>Ημερομηνία:</b> ${esc(longDate(m.date))}<br>
    <b>Προς:</b> ${esc(m.to.map((a) => a.address).join(', '))}${m.cc.length ? `<br><b>Κοιν.:</b> ${esc(m.cc.map((a) => a.address).join(', '))}` : ''}</div>`;
  const body = String(m.html || '').replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<img[^>]+src=["']?https?:[^>]*>/gi, '');
  api.invoke('message:print', { html: `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>${hdr}${body}</body></html>` });
}

/* ------------------------------------------------------- context menus */
async function rowContextMenu(e, rowEl) {
  e.preventDefault();
  const k = rowEl.dataset.key;
  if (!S.selected.has(k)) selectRow(S.rows.find((r) => r.key === k), { scroll: false });
  if (S.current === OUTBOX) return;
  const sel = selectedItems();
  const anyFlag = sel.some((m) => m.flagged), anyUnread = sel.some((m) => !m.seen);
  const one = selectedRows().length === 1;
  const folders = S.folders.filter((f) => f.selectable && f.path !== S.current).map((f) => ({ id: 'move:' + f.path, label: f.name }));
  const r = await api.invoke('menu:popup', [
    { id: 'reply', label: 'Απάντηση', enabled: one },
    { id: 'replyAll', label: 'Απάντηση σε όλους', enabled: one },
    { id: 'forward', label: 'Προώθηση', enabled: one },
    { id: 'window', label: 'Άνοιγμα σε νέο παράθυρο', enabled: one },
    { type: 'separator' },
    { id: 'read', label: anyUnread ? 'Σήμανση ως αναγνωσμένο' : 'Σήμανση ως μη αναγνωσμένο' },
    { id: 'flag', label: anyFlag ? 'Αφαίρεση σημαίας' : 'Σημαία' },
    { type: 'separator' },
    { id: 'archive', label: 'Αρχειοθέτηση' },
    { id: 'junk', label: folderByPath(S.current)?.special === '\\Junk' ? 'Δεν είναι ανεπιθύμητο' : 'Μεταφορά στα Ανεπιθύμητα' },
    { label: 'Μετακίνηση σε', submenu: folders.length ? folders : [{ label: '—', enabled: false }] },
    { type: 'separator' },
    { id: 'trash', label: 'Διαγραφή' }
  ]);
  if (!r) return;
  if (r.startsWith('move:')) runMove('move', sel, r.slice(5));
  else if (r === 'read') toggleRead(sel, anyUnread);
  else if (r === 'window') { const l = latestSelected(); api.invoke('viewer:open', { path: l.path, uid: l.uid }); }
  else command(r);
}

async function folderContextMenu(e, el) {
  e.preventDefault();
  const path = el.dataset.path;
  if (path === FLAGGED || path === OUTBOX) return;
  const f = folderByPath(path);
  const special = f && f.special;
  const r = await api.invoke('menu:popup', [
    { id: 'markRead', label: 'Σήμανση όλων ως αναγνωσμένα', enabled: !!(f && f.unseen) },
    ...(special === '\\Inbox' ? [{ id: 'rules', label: 'Εφαρμογή κανόνων τώρα', enabled: !!(S.settings.rules || []).length }] : []),
    ...(special === '\\Trash' || special === '\\Junk' ? [{ id: 'empty', label: special === '\\Trash' ? 'Άδειασμα Κάδου' : 'Διαγραφή όλων των ανεπιθύμητων' }] : []),
    { type: 'separator' },
    { id: 'new', label: 'Νέος φάκελος…' },
    { id: 'newSub', label: `Νέος υποφάκελος στο «${f ? f.name : path}»…` },
    { id: 'rename', label: 'Μετονομασία…', enabled: !special },
    { id: 'delete', label: 'Διαγραφή φακέλου', enabled: !special }
  ]);
  if (!r) return;
  if (r === 'markRead') {
    if (S.current === path) S.items.forEach((m) => { m.seen = true; });
    await safe(() => api.invoke('messages:flags', { path, uids: ['1:*'], add: ['\\Seen'] }));
    if (S.current === path) { buildRows(); renderList(); }
    refreshFolders();
  } else if (r === 'rules') {
    const n = await safe(() => api.invoke('rules:apply'));
    toast(n ? `Οι κανόνες εφαρμόστηκαν σε ${n} μηνύματα` : 'Κανένα μήνυμα δεν ταίριαξε στους κανόνες');
    reloadCurrent(true); refreshFolders();
  } else if (r === 'empty') {
    const ok = await safe(() => api.invoke('folders:empty', { path, name: f.name }));
    if (ok) { if (S.current === path) { S.items = []; buildRows(); renderList(); showReaderEmpty(); } refreshFolders(); }
  } else if (r === 'new' || r === 'newSub') {
    const name = await promptSheet(r === 'new' ? 'Νέος φάκελος' : 'Νέος υποφάκελος', 'Όνομα φακέλου', '');
    if (name) { const fl = await safe(() => api.invoke('folders:create', { name, parent: r === 'newSub' ? path : '' })); if (fl) { S.folders = fl; renderSidebar(); } }
  } else if (r === 'rename') {
    const name = await promptSheet('Μετονομασία φακέλου', 'Νέο όνομα', f.rawName);
    if (name && name !== f.rawName) { const fl = await safe(() => api.invoke('folders:rename', { path, name })); if (fl) { S.folders = fl; if (S.current === path) openFolder('INBOX'); else renderSidebar(); } }
  } else if (r === 'delete') {
    const fl = await safe(() => api.invoke('folders:delete', { path }));
    if (fl) { S.folders = fl; if (S.current === path) openFolder('INBOX'); else renderSidebar(); }
  }
}

async function filterMenu() {
  const F = S.filter;
  const r = await api.invoke('menu:popup', [
    { label: 'Φίλτρο', enabled: false },
    { id: 'f:unread', label: 'Μη αναγνωσμένα', checked: !!F.unread },
    { id: 'f:flagged', label: 'Με σημαία', checked: !!F.flagged },
    { id: 'f:attachments', label: 'Με συνημμένα', checked: !!F.attachments },
    { id: 'f:toMe', label: 'Προς εμένα', checked: !!F.toMe },
    { id: 'f:clear', label: 'Κατάργηση φίλτρων', enabled: filterLabels().length > 0 },
    { type: 'separator' },
    { label: 'Ταξινόμηση κατά', enabled: false },
    { id: 's:date', label: 'Ημερομηνία', checked: S.sort.by === 'date' },
    { id: 's:from', label: 'Αποστολέα', checked: S.sort.by === 'from' },
    { id: 's:subject', label: 'Θέμα', checked: S.sort.by === 'subject' },
    { id: 's:size', label: 'Μέγεθος', checked: S.sort.by === 'size' },
    { type: 'separator' },
    { id: 'd:desc', label: S.sort.by === 'date' ? 'Νεότερα πρώτα' : 'Φθίνουσα', checked: S.sort.dir === 'desc' },
    { id: 'd:asc', label: S.sort.by === 'date' ? 'Παλαιότερα πρώτα' : 'Αύξουσα', checked: S.sort.dir === 'asc' },
    { type: 'separator' },
    { id: 'conv', label: 'Οργάνωση σε συζητήσεις', checked: S.settings.conversations !== false }
  ]);
  if (!r) return;
  const [t, v] = r.split(':');
  let serverSide = false;
  if (t === 'f') {
    if (v === 'clear') { serverSide = F.unread || F.flagged; S.filter = {}; }
    else { S.filter[v] = !S.filter[v]; serverSide = v === 'unread' || v === 'flagged'; }
    localStorage.setItem('filter', JSON.stringify(S.filter));
  } else if (t === 's') { S.sort.by = v; S.sort.dir = v === 'date' || v === 'size' ? 'desc' : 'asc'; localStorage.setItem('sort', JSON.stringify(S.sort)); }
  else if (t === 'd') { S.sort.dir = v; localStorage.setItem('sort', JSON.stringify(S.sort)); }
  else if (r === 'conv') { S.settings = await api.invoke('settings:set', { conversations: S.settings.conversations === false }); }
  updateTitle();
  if (serverSide) openFolder(S.current);
  else { S.shownKey = null; buildRows(); renderList(); syncSelection(false, true); }
}

/* ---------------------------------------------------------------- events */
function openFolderKeepSearch() {
  if (S.findAttachment && S.query !== S.findAttachment.name) S.findAttachment = null;
  const q = S.query, sc = S.scope;
  S.selected.clear(); showReaderEmpty();
  S.query = q; S.scope = sc;
  updateTitle(); renderScopeBar();
  $('#list').innerHTML = `<div class="loading-center" style="position:relative;padding:60px">${ICONS.spinner}</div>`;
  S.items = []; S.rows = [];
  reloadCurrent(false);
}

function setupEvents() {
  $('#btn-sidebar').onclick = () => { document.body.classList.toggle('sb-hidden'); localStorage.setItem('sbHidden', document.body.classList.contains('sb-hidden') ? '1' : '0'); };
  $('#btn-compose').onclick = () => command('compose');
  $('#btn-getmail').onclick = () => command('getmail');
  $('#btn-filter').onclick = () => filterMenu();
  $$('#content-toolbar [data-cmd]').forEach((b) => b.onclick = () => command(b.dataset.cmd));
  $$('.drag').forEach((d) => d.addEventListener('dblclick', (e) => { if (e.target === d || e.target.closest('.list-title')) api.invoke('win:action', 'maximize'); }));

  const sb = $('#sb-scroll');
  sb.addEventListener('click', (e) => {
    const tw = e.target.closest('[data-twisty]');
    if (tw && !tw.classList.contains('empty')) {
      S.expanded[tw.dataset.twisty] = !tw.classList.contains('open');
      localStorage.setItem('expanded', JSON.stringify(S.expanded));
      renderSidebar(); return;
    }
    const st = e.target.closest('[data-sec-toggle]');
    if (st) {
      const id = st.dataset.secToggle; S.collapsedSections[id] = !S.collapsedSections[id];
      localStorage.setItem('collapsedSections', JSON.stringify(S.collapsedSections)); renderSidebar(); return;
    }
    const it = e.target.closest('.sb-item[data-path]');
    if (it && (it.dataset.path !== S.current || S.query)) openFolder(it.dataset.path);
  });
  sb.addEventListener('contextmenu', (e) => { const it = e.target.closest('.sb-item[data-path]'); if (it) folderContextMenu(e, it); });
  sb.addEventListener('dragover', (e) => {
    const it = e.target.closest('.sb-item[data-path]');
    if (!it || [FLAGGED, OUTBOX, S.current].includes(it.dataset.path)) return;
    e.preventDefault(); e.dataTransfer.dropEffect = 'move';
    $$('.sb-item.drop-target').forEach((x) => x !== it && x.classList.remove('drop-target'));
    it.classList.add('drop-target');
  });
  sb.addEventListener('dragleave', (e) => { const it = e.target.closest('.sb-item'); if (it && !it.contains(e.relatedTarget)) it.classList.remove('drop-target'); });
  sb.addEventListener('drop', (e) => {
    const it = e.target.closest('.sb-item[data-path]');
    $$('.sb-item.drop-target').forEach((x) => x.classList.remove('drop-target'));
    if (!it) return;
    e.preventDefault();
    const sel = selectedItems();
    if (sel.length) runMove('move', sel, it.dataset.path);
  });

  $('#sb-footer').addEventListener('click', (e) => {
    if (e.target.closest('#retry')) { refreshFolders(); reloadCurrent(false); }
    if (e.target.closest('#btn-prefs')) showPrefs();
  });
  $('#scope-bar').addEventListener('click', (e) => {
    const b = e.target.closest('[data-scope]');
    if (!b || b.dataset.scope === S.scope) return;
    S.scope = b.dataset.scope; openFolderKeepSearch();
  });

  const list = $('#list');
  list.addEventListener('mousedown', (e) => {
    const row = e.target.closest('.row');
    if (!row || e.button !== 0) return;
    const k = row.dataset.key;
    if (e.ctrlKey || e.metaKey) {
      if (S.selected.has(k)) S.selected.delete(k); else S.selected.add(k);
      S.anchor = k; syncSelection(false);
    } else if (e.shiftKey && S.anchor) {
      const a = S.rows.findIndex((r) => r.key === S.anchor), b = S.rows.findIndex((r) => r.key === k);
      S.selected.clear();
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) S.selected.add(S.rows[i].key);
      syncSelection(false);
    } else if (!S.selected.has(k) || S.selected.size > 1) {
      selectRow(S.rows.find((r) => r.key === k), { scroll: false });
    }
  });
  list.addEventListener('dblclick', (e) => {
    const row = e.target.closest('.row'); if (!row || S.current === OUTBOX) return;
    const r = S.rows.find((x) => x.key === row.dataset.key); if (!r) return;
    const m = r.latest;
    if (m.draft || folderByPath(m.path)?.special === '\\Drafts') api.invoke('compose:open', { mode: 'draft', path: m.path, uid: m.uid });
    else api.invoke('viewer:open', { path: m.path, uid: m.uid });
  });
  list.addEventListener('contextmenu', (e) => { const row = e.target.closest('.row'); if (row) rowContextMenu(e, row); });
  list.addEventListener('scroll', () => { if (list.scrollTop + list.clientHeight > list.scrollHeight - 400) loadMore(); });
  list.addEventListener('dragstart', (e) => {
    const row = e.target.closest('.row'); if (!row) return;
    if (!S.selected.has(row.dataset.key)) selectRow(S.rows.find((r) => r.key === row.dataset.key), { scroll: false });
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', `${selectedItems().length} μηνύματα`);
  });

  const si = $('#search-input');
  const doSearch = debounce(() => { S.query = si.value.trim(); if (!S.query) S.scope = 'folder'; openFolderKeepSearch(); }, 450);
  si.addEventListener('input', () => { $('#search').classList.toggle('has-text', !!si.value); doSearch(); });
  si.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { si.value = ''; $('#search').classList.remove('has-text'); if (S.query) { S.query = ''; S.scope = 'folder'; openFolderKeepSearch(); } list.focus(); }
    if (e.key === 'Enter') { S.query = si.value.trim(); openFolderKeepSearch(); }
  });
  $('#search-clear').onclick = () => { si.value = ''; $('#search').classList.remove('has-text'); S.query = ''; S.scope = 'folder'; openFolderKeepSearch(); };

  document.addEventListener('keydown', handleKey);

  api.on('conn:status', (st) => { S.status = st; renderFooter(); });
  api.on('mailbox:changed', debounce(({ path, light }) => {
    if (VIEWER) return;
    if (!light) refreshFolders();
    if (path === '*' || path === S.current || (!light && (S.current === FLAGGED || S.scope === 'all'))) reloadCurrent(true);
  }, 600));
  api.on('flags:changed', ({ path, uid, flags }) => {
    if (VIEWER) return;
    const m = S.items.find((x) => x.path === path && x.uid === uid);
    if (!m) return;
    const seen = flags.includes('\\Seen');
    if (m.seen !== seen) bumpUnseen(path, seen ? -1 : 1);
    m.seen = seen; m.flagged = flags.includes('\\Flagged'); m.answered = flags.includes('\\Answered'); m.forwarded = flags.includes('$Forwarded');
    updateRowFor(m); syncSelectionClassesOnly();
  });
  api.on('folders:status', (changed) => {
    let any = false;
    for (const f of S.folders) if (changed[f.path]) { f.unseen = changed[f.path].unseen; f.messages = changed[f.path].messages; any = true; }
    if (any) { renderSidebar(); updateTitle(); updateBadge(); }
  });
  api.on('sync:progress', renderSync);
  api.on('findatt:progress', (p) => {
    if (!S.findAttachment || S.query !== S.findAttachment.name || p.name !== S.findAttachment.name) return;
    const have = new Set(S.items.map(key));
    const fresh = p.items.filter((m) => !have.has(key(m)));
    const first = !S.items.length && fresh.length;
    if (fresh.length) { S.items.push(...fresh); S.total = S.items.length; buildRows(); renderList(); updateTitle(); }
    const st = $('#scope-bar');
    if (st && !p.done) st.innerHTML = `<span class="st-ic" style="display:inline-block;width:12px;height:12px">${ICONS.spinner}</span> Αναζήτηση σε «${esc(p.folder)}» (${p.index}/${p.count})…`;
    else if (p.done) renderScopeBar();
    if (!S.rows.length && !p.done) $('#list').innerHTML = `<div class="list-empty">Αναζήτηση του αρχικού μηνύματος με «${esc(p.name)}»…<br><small>${esc(p.folder)} (${p.index}/${p.count})</small></div>`;
    if (first) selectRow(S.rows[0]);
  });
  api.on('mail:new', () => { if (!VIEWER) refreshFolders(); });
  api.on('select-message', async ({ path, uid }) => {
    if (VIEWER) return;
    if (S.current !== path) await openFolder(path);
    const m = S.items.find((x) => x.uid === uid && x.path === path);
    if (m) selectRow(S.rowOf.get(key(m))); else reloadCurrent(true, { selectUid: uid });
  });
  api.on('update:status', (u) => renderUpdate(u));
  api.on('outbox:changed', (ob) => {
    S.outbox = ob; renderSidebar();
    if (S.current === OUTBOX) { renderOutboxList(); syncSelection(false, true); }
  });
  api.on('send:queued', (q) => {
    if (VIEWER) return;
    if (q.kind === 'scheduled') toast(`Το μήνυμα θα σταλεί ${longDate(new Date(q.at).toISOString())}`, { label: 'Αναίρεση', fn: () => api.invoke('outbox:cancel', { id: q.id, reopen: true }) });
    else sendCountdown(q);
  });
  api.on('send:done', (d) => { if (!VIEWER) toast(d.warning || 'Το μήνυμα στάλθηκε'); });
  api.on('send:warning', (d) => { if (!VIEWER) toast(d.warning); });
  api.on('send:failed', (d) => { if (!VIEWER) toast('Αποτυχία αποστολής: ' + d.error, { label: 'Εξερχόμενα', fn: () => openFolder(OUTBOX) }); });
  window.addEventListener('focus', () => document.body.classList.remove('blurred'));
}

function sendCountdown(q) {
  const t = $('#toast');
  let undone = false;
  const tick = () => {
    if (undone) return;
    const s = Math.ceil((q.at - Date.now()) / 1000);
    if (s <= 0) { t.innerHTML = 'Αποστολή…'; return; }
    t.innerHTML = `Αποστολή σε ${s}″ <button>Αναίρεση αποστολής</button>`;
    t.querySelector('button').onclick = () => { undone = true; t.classList.remove('show'); api.invoke('outbox:cancel', { id: q.id, reopen: true }).then((ok) => { if (!ok) toast('Το μήνυμα έχει ήδη σταλεί'); }); };
    t.classList.add('show');
    setTimeout(tick, 250);
  };
  tick();
}

function handleKey(e) {
  if (document.querySelector('.overlay')) return;
  const inField = e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable);
  const ctrl = e.ctrlKey || e.metaKey;
  const k = (e.key || '').toLowerCase();
  if (ctrl && !e.shiftKey && k === 'n') { e.preventDefault(); return command('compose'); }
  if (ctrl && e.shiftKey && k === 'n') { e.preventDefault(); return command('getmail'); }
  if (ctrl && !e.shiftKey && k === 'r') { e.preventDefault(); return command('reply'); }
  if (ctrl && e.shiftKey && k === 'r') { e.preventDefault(); return command('replyAll'); }
  if (ctrl && e.shiftKey && k === 'f') { e.preventDefault(); return command('forward'); }
  if (ctrl && e.shiftKey && k === 'l') { e.preventDefault(); return command('flag'); }
  if (ctrl && e.shiftKey && k === 'u') { e.preventDefault(); return command('unread'); }
  if (ctrl && e.shiftKey && k === 'j') { e.preventDefault(); return command('junk'); }
  if (ctrl && e.shiftKey && k === 'a') { e.preventDefault(); return command('archive'); }
  if (ctrl && e.shiftKey && k === 'm') { e.preventDefault(); return command('move'); }
  if (ctrl && !e.shiftKey && k === 'p') { e.preventDefault(); return command('print'); }
  if (ctrl && !e.shiftKey && k === 'z' && !inField) { e.preventDefault(); return command('undo'); }
  if (ctrl && !e.shiftKey && (k === 'f' || k === 'e')) { e.preventDefault(); if (!VIEWER) $('#search-input').focus(); return; }
  if (ctrl && k === ',') { e.preventDefault(); return showPrefs(); }
  if (ctrl && k === 'w' && VIEWER) { e.preventDefault(); return api.invoke('win:action', 'close'); }
  if (ctrl && e.altKey && k === 's') { e.preventDefault(); return $('#btn-sidebar').click(); }
  if (inField) return;
  if (ctrl && k === 'a') { e.preventDefault(); S.rows.forEach((r) => S.selected.add(r.key)); syncSelection(false); return; }
  if (e.key === 'ArrowDown') { e.preventDefault(); $('#list').focus(); moveCursor(1, e.shiftKey); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); $('#list').focus(); moveCursor(-1, e.shiftKey); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); command('trash'); }
  else if (e.key === 'Enter') {
    const m = latestSelected();
    if (!m || S.current === OUTBOX) return;
    if (m.draft || folderByPath(m.path)?.special === '\\Drafts') api.invoke('compose:open', { mode: 'draft', path: m.path, uid: m.uid });
    else api.invoke('viewer:open', { path: m.path, uid: m.uid });
  } else if (e.key === ' ' && S.shownKey) {
    e.preventDefault(); $('#reader').scrollBy({ top: (e.shiftKey ? -1 : 1) * ($('#reader').clientHeight - 60), behavior: 'smooth' });
  }
}

/* ------------------------------------------------------------ splitters */
function setupSplitters() {
  const root = document.documentElement;
  const sbw = localStorage.getItem('sbw'), lw = localStorage.getItem('lw');
  if (sbw) root.style.setProperty('--sb-w', sbw + 'px');
  if (lw) root.style.setProperty('--list-w', lw + 'px');
  const drag = (el, varName, store, getStart) => {
    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const start = e.clientX, w0 = getStart();
      const mv = (ev) => { const w = Math.max(160, Math.min(680, w0 + ev.clientX - start)); root.style.setProperty(varName, w + 'px'); localStorage.setItem(store, w); };
      const up = () => { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); document.body.style.cursor = ''; };
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
      document.body.style.cursor = 'col-resize';
    });
  };
  drag($('#split-1'), '--sb-w', 'sbw', () => $('#sidebar').offsetWidth);
  drag($('#split-2'), '--list-w', 'lw', () => $('#list-col').offsetWidth);
}

/* --------------------------------------------------------------- badge */
function updateBadge() {
  if (VIEWER) return;
  const inbox = folderBySpecial('\\Inbox');
  const n = inbox ? inbox.unseen : 0;
  if (n === updateBadge.last) return;
  updateBadge.last = n;
  let dataUrl = null;
  if (n > 0) {
    const c = document.createElement('canvas'); c.width = c.height = 32;
    const g = c.getContext('2d');
    g.fillStyle = '#ff3b30'; g.beginPath(); g.arc(16, 16, 16, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#fff'; g.font = `bold ${n > 99 ? 13 : 18}px Segoe UI, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(n > 99 ? '99+' : String(n), 16, 17);
    dataUrl = c.toDataURL();
  }
  api.invoke('win:badge', { count: n, dataUrl }).catch(() => { });
}

/* --------------------------------------------------------- setup sheet */
const COSMOTE = {
  imap: { host: 'imap.cosmotemail.gr', port: 993, secure: true },
  smtp: { host: 'mailgate.cosmotemail.gr', port: 587, security: 'starttls' }
};
function accountForm(a, { setup }) {
  const imap = (a && a.imap) || COSMOTE.imap, smtp = (a && a.smtp) || COSMOTE.smtp;
  return `
    <div class="form-grid">
      <label>Όνομα:</label><input class="field" id="f-name" value="${esc(a ? a.name : '')}" placeholder="Το όνομά σας">
      <label>Email:</label><input class="field" id="f-email" value="${esc(a ? a.email : '')}" placeholder="onoma@otenet.gr">
      <label>Κωδικός:</label><input class="field" id="f-pass" type="password" placeholder="${setup ? 'Απαιτείται' : '(αμετάβλητος)'}">
    </div>
    <button class="disclosure" id="f-adv-t">${ICONS.chevron}Ρυθμίσεις διακομιστή</button>
    <div id="f-adv" style="display:none">
      <div class="form-grid">
        <label>Όνομα χρήστη:</label><input class="field" id="f-user" value="${esc(a ? a.username : '')}" placeholder="(ίδιο με το email)">
        <label>Εισερχόμενα (IMAP):</label><div class="row-inline"><input class="field" id="f-ihost" value="${esc(imap.host)}"><input class="field port" id="f-iport" value="${esc(imap.port)}"></div>
        <label></label><label class="check" style="text-align:left"><input type="checkbox" id="f-isec" ${imap.secure ? 'checked' : ''}> Χρήση SSL/TLS</label>
        <label>Εξερχόμενα (SMTP):</label><div class="row-inline"><input class="field" id="f-shost" value="${esc(smtp.host)}"><input class="field port" id="f-sport" value="${esc(smtp.port)}"></div>
        <label>Ασφάλεια SMTP:</label><select class="field" id="f-ssec">
          <option value="starttls" ${smtp.security === 'starttls' ? 'selected' : ''}>STARTTLS (θύρα 587)</option>
          <option value="ssl" ${smtp.security === 'ssl' ? 'selected' : ''}>SSL/TLS (θύρα 465)</option>
          <option value="none" ${smtp.security === 'none' ? 'selected' : ''}>Καμία (μη ασφαλές)</option></select>
      </div>
    </div>`;
}
function wireAccountForm(root) {
  const t = $('#f-adv-t', root);
  t.onclick = () => { const a = $('#f-adv', root); const open = a.style.display === 'none'; a.style.display = open ? 'block' : 'none'; t.classList.toggle('open', open); };
  $('#f-ssec', root).onchange = (e) => { $('#f-sport', root).value = e.target.value === 'ssl' ? 465 : (e.target.value === 'starttls' ? 587 : 25); };
  $('#f-isec', root).onchange = (e) => { $('#f-iport', root).value = e.target.checked ? 993 : 143; };
}
function readAccountForm(root) {
  return {
    name: $('#f-name', root).value, email: $('#f-email', root).value, password: $('#f-pass', root).value,
    username: $('#f-user', root).value || $('#f-email', root).value,
    imap: { host: $('#f-ihost', root).value, port: $('#f-iport', root).value, secure: $('#f-isec', root).checked },
    smtp: { host: $('#f-shost', root).value, port: $('#f-sport', root).value, security: $('#f-ssec', root).value }
  };
}

function showSetup() {
  const ov = document.createElement('div');
  ov.className = 'overlay center';
  ov.innerHTML = `<div class="sheet" style="width:480px">
    <img class="app-ic" src="../assets/icon.png" alt="">
    <h2>Προσθήκη λογαριασμού email</h2>
    <div class="lead">Συνδέστε τον λογαριασμό σας Cosmote (otenet.gr, cosmotemail.gr κ.λπ.).<br>Οι ρυθμίσεις IMAP/SMTP της Cosmote είναι ήδη συμπληρωμένες.</div>
    ${accountForm(null, { setup: true })}
    <div class="sheet-actions"><div class="grow" id="f-err"></div><button class="btn primary" id="f-ok">Σύνδεση</button></div>
  </div>`;
  document.body.appendChild(ov);
  wireAccountForm(ov);
  $('#f-name', ov).focus();
  const submit = async () => {
    const d = readAccountForm(ov);
    if (!d.email.includes('@') || !d.password) { $('#f-err', ov).textContent = 'Συμπληρώστε email και κωδικό.'; return; }
    const btn = $('#f-ok', ov);
    btn.disabled = true; btn.innerHTML = `${ICONS.spinner} Έλεγχος…`; $('#f-err', ov).textContent = '';
    try {
      S.account = await api.invoke('account:save', d);
      ov.remove();
      start();
    } catch (e) {
      $('#f-err', ov).textContent = e.message;
      btn.disabled = false; btn.textContent = 'Σύνδεση';
    }
  };
  $('#f-ok', ov).onclick = submit;
  ov.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
}

/* ---------------------------------------------------------- preferences */
let lastUpdate = { state: 'idle' };
function showPrefs(tab = 'general', ruleDraft) {
  if ($('.overlay')) return;
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const tabs = [
    ['general', 'Γενικά', ICONS.gear], ['account', 'Λογαριασμός', ICONS.person],
    ['compose', 'Σύνταξη', ICONS.compose], ['rules', 'Κανόνες', ICONS.rules],
    ['updates', 'Ενημερώσεις', ICONS.download]
  ];
  ov.innerHTML = `<div class="sheet prefs">
    <div class="prefs-tabs">${tabs.map(([id, l, ic]) => `<button class="prefs-tab" data-tab="${id}">${ic}${l}</button>`).join('')}</div>
    <div class="prefs-body" id="pb"></div>
    <div class="prefs-foot"><button class="btn primary" id="p-close">Τέλος</button></div></div>`;
  document.body.appendChild(ov);
  const save = (patch, rerender) => safe(async () => { S.settings = await api.invoke('settings:set', patch); applySettings(); if (rerender) { buildRows(); renderList(); } });
  const setTab = (id) => {
    const st = S.settings;
    $$('.prefs-tab', ov).forEach((b) => b.classList.toggle('active', b.dataset.tab === id));
    const pb = $('#pb', ov);
    if (id === 'general') {
      pb.innerHTML = `<div class="form-grid">
        <label>Λίστα μηνυμάτων:</label><label class="check"><input type="checkbox" id="s-conv" ${st.conversations !== false ? 'checked' : ''}> Οργάνωση σε συζητήσεις</label>
        <label>Προεπισκόπηση:</label><select class="field" id="s-lines" style="width:160px">
          ${[0, 1, 2, 3, 4].map((n) => `<option value="${n}" ${Number(st.previewLines) === n ? 'selected' : ''}>${n === 0 ? 'Καμία' : n + (n === 1 ? ' γραμμή' : ' γραμμές')}</option>`).join('')}</select>
        <label>Ανάγνωση:</label><label class="check"><input type="checkbox" id="s-mark" ${st.markReadOnOpen ? 'checked' : ''}> Σήμανση ως αναγνωσμένο όταν ανοίγει</label>
        <label>Απόρρητο:</label><label class="check"><input type="checkbox" id="s-remote" ${st.loadRemoteContent ? 'checked' : ''}> Φόρτωση απομακρυσμένου περιεχομένου</label>
        <label></label><div class="hint">Όταν είναι απενεργοποιημένο, οι εικόνες από το διαδίκτυο δεν φορτώνονται αυτόματα, ώστε οι αποστολείς να μη βλέπουν πότε ανοίξατε το μήνυμα.</div>
        <label>Ασφάλεια:</label><label class="check"><input type="checkbox" id="s-auth" ${st.showAuthWarnings !== false ? 'checked' : ''}> Προειδοποίηση για μη επαληθευμένους αποστολείς</label>
        <label>Ειδοποιήσεις:</label><label class="check"><input type="checkbox" id="s-notif" ${st.notifications ? 'checked' : ''}> Ειδοποίηση για νέα μηνύματα</label>
        <label>Παρασκήνιο:</label><label class="check"><input type="checkbox" id="s-bg" ${st.runInBackground ? 'checked' : ''}> Συνέχιση στο system tray όταν κλείνει το παράθυρο</label>
        <label>Εκκίνηση:</label><label class="check"><input type="checkbox" id="s-login" ${st.startWithWindows ? 'checked' : ''}> Άνοιγμα με την εκκίνηση των Windows</label>
        <label>Εμφάνιση:</label><label class="check"><input type="checkbox" id="s-mat" ${st.translucentSidebar ? 'checked' : ''}> Ημιδιαφανής πλαϊνή στήλη (Windows 11)</label>
        <label>Λήψη για χρήση<br>εκτός σύνδεσης:</label><select class="field" id="s-off" style="width:220px">
          ${[['smart', 'Μόνο τα πιο πρόσφατα (προτείνεται)'], ['none', 'Μόνο όταν ανοίγω ένα μήνυμα'], ['30', 'Τελευταίες 30 ημέρες'], ['90', 'Τελευταίοι 3 μήνες'], ['365', 'Τελευταίο έτος'], ['all', 'Όλα τα μηνύματα']].map(([v, l]) => `<option value="${v}" ${String(st.offlineScope || 'smart') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
        <label></label><label class="check"><input type="checkbox" id="s-skipt" ${st.offlineSkipTrash !== false ? 'checked' : ''}> Παράλειψη Κάδου και Ανεπιθύμητων</label>
        <label>Τοπικά δεδομένα:</label><div class="row-inline"><span id="s-size" class="hint">…</span><button class="btn" id="s-clear">Διαγραφή</button><button class="btn" id="s-log">Αρχείο καταγραφής</button></div>
      </div>`;
      $('#s-off', pb).onchange = (e) => save({ offlineScope: e.target.value });
      $('#s-skipt', pb).onchange = (e) => save({ offlineSkipTrash: e.target.checked });
      api.invoke('storage:info').then((i) => { const el = $('#s-size', pb); if (el) el.textContent = fmtSize(i.bytes) + ' στον δίσκο'; }).catch(() => { });
      $('#s-clear', pb).onclick = async () => {
        if (!await confirmSheet('Διαγραφή τοπικών δεδομένων', 'Θα διαγραφούν τα μηνύματα που έχουν κατέβει στον υπολογιστή (όχι από τον διακομιστή) και θα ξεκινήσει νέα λήψη.', 'Διαγραφή', true)) return;
        await safe(() => api.invoke('storage:clear')); toast('Τα τοπικά δεδομένα διαγράφηκαν'); ov.remove();
      };
      $('#s-log', pb).onclick = () => api.invoke('log:open');
      $('#s-conv', pb).onchange = (e) => { save({ conversations: e.target.checked }, true); S.shownKey = null; };
      $('#s-remote', pb).onchange = (e) => save({ loadRemoteContent: e.target.checked });
      $('#s-auth', pb).onchange = (e) => save({ showAuthWarnings: e.target.checked });
      $('#s-notif', pb).onchange = (e) => save({ notifications: e.target.checked });
      $('#s-mark', pb).onchange = (e) => save({ markReadOnOpen: e.target.checked });
      $('#s-bg', pb).onchange = (e) => save({ runInBackground: e.target.checked });
      $('#s-login', pb).onchange = (e) => save({ startWithWindows: e.target.checked });
      $('#s-lines', pb).onchange = (e) => save({ previewLines: Number(e.target.value) }, true);
      $('#s-mat', pb).onchange = (e) => { save({ translucentSidebar: e.target.checked }); toast('Η αλλαγή θα εφαρμοστεί στην επόμενη εκκίνηση', { label: 'Επανεκκίνηση τώρα', fn: () => api.invoke('app:relaunch') }); };
    } else if (id === 'account') {
      pb.innerHTML = `${accountForm(S.account, { setup: false })}
        <div class="sheet-actions"><div class="grow" id="f-err"></div><button class="btn danger" id="a-remove">Αφαίρεση λογαριασμού</button><button class="btn primary" id="a-save">Αποθήκευση</button></div>`;
      wireAccountForm(pb);
      $('#a-save', pb).onclick = async () => {
        const b = $('#a-save', pb); b.disabled = true; b.innerHTML = `${ICONS.spinner} Έλεγχος…`;
        try { S.account = await api.invoke('account:save', readAccountForm(pb)); $('#f-err', pb).className = 'grow ok'; $('#f-err', pb).textContent = 'Αποθηκεύτηκε. Η σύνδεση λειτουργεί.'; refreshFolders(); reloadCurrent(true); }
        catch (e) { $('#f-err', pb).className = 'grow'; $('#f-err', pb).textContent = e.message; }
        b.disabled = false; b.textContent = 'Αποθήκευση';
      };
      $('#a-remove', pb).onclick = async () => {
        if (!await confirmSheet('Αφαίρεση λογαριασμού', 'Ο λογαριασμός και τα τοπικά δεδομένα θα αφαιρεθούν από αυτόν τον υπολογιστή. Τα μηνύματα παραμένουν στον διακομιστή.', 'Αφαίρεση', true)) return;
        await safe(() => api.invoke('account:remove'));
        location.reload();
      };
    } else if (id === 'compose') {
      pb.innerHTML = `<div class="form-grid">
        <label style="align-self:start;padding-top:5px">Υπογραφή:</label><textarea class="field" id="s-sig" placeholder="π.χ. Με εκτίμηση,\nΓιώργος">${esc(st.signature || '')}</textarea>
        <label>Αναίρεση αποστολής:</label><select class="field" id="s-delay" style="width:200px">
          ${[0, 5, 10, 20, 30].map((n) => `<option value="${n}" ${Number(st.sendDelay) === n ? 'selected' : ''}>${n ? `Καθυστέρηση ${n} δευτερολέπτων` : 'Απενεργοποιημένη'}</option>`).join('')}</select>
        <label></label><div class="hint">Μετά το πάτημα «Αποστολή» έχετε αυτό το χρονικό περιθώριο για να ακυρώσετε το μήνυμα.</div>
        <label>Σταλμένα:</label><label class="check"><input type="checkbox" id="s-sent" ${st.saveSentCopy ? 'checked' : ''}> Αποθήκευση αντιγράφου στα Σταλμένα</label>
      </div>`;
      $('#s-sig', pb).oninput = debounce((e) => save({ signature: e.target.value }), 400);
      $('#s-delay', pb).onchange = (e) => save({ sendDelay: Number(e.target.value) });
      $('#s-sent', pb).onchange = (e) => save({ saveSentCopy: e.target.checked });
    } else if (id === 'rules') {
      renderRulesTab(pb, ruleDraft); ruleDraft = null;
    } else if (id === 'updates') {
      renderUpdatesTab(pb);
    }
  };
  $$('.prefs-tab', ov).forEach((b) => b.onclick = () => setTab(b.dataset.tab));
  $('#p-close', ov).onclick = () => ov.remove();
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) ov.remove(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') ov.remove(); });
  setTab(tab);
}

const RULE_FIELDS = { from: 'Αποστολέας', to: 'Παραλήπτης', subject: 'Θέμα', body: 'Κείμενο', any: 'Οποιοδήποτε πεδίο' };
const RULE_ACTIONS = { move: 'Μετακίνηση σε φάκελο', read: 'Σήμανση ως αναγνωσμένο', flag: 'Σημαία', archive: 'Αρχειοθέτηση', junk: 'Ανεπιθύμητα', trash: 'Διαγραφή' };
function renderRulesTab(pb, draft) {
  const rules = (S.settings.rules || []).map((r) => ({ ...r }));
  if (draft) rules.push({ id: 'r' + Date.now(), enabled: true, ...draft, dest: draft.dest || '' });
  const folderOpts = (sel) => S.folders.filter((f) => f.selectable).map((f) => `<option value="${esc(f.path)}" ${f.path === sel ? 'selected' : ''}>${esc(f.name)}</option>`).join('');
  const draw = () => {
    pb.innerHTML = `<div class="hint" style="margin-bottom:10px">Οι κανόνες εφαρμόζονται αυτόματα στα νέα μηνύματα των Εισερχομένων όσο το Mail λειτουργεί.</div>
      <div class="rules">${rules.map((r, i) => `
        <div class="rule" data-i="${i}">
          <input type="checkbox" data-k="enabled" ${r.enabled !== false ? 'checked' : ''} title="Ενεργός">
          <span>Αν</span><select class="field" data-k="field">${Object.entries(RULE_FIELDS).map(([k, v]) => `<option value="${k}" ${r.field === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
          <span>περιέχει</span><input class="field" data-k="value" value="${esc(r.value || '')}" placeholder="π.χ. newsletter@">
          <span>→</span><select class="field" data-k="action">${Object.entries(RULE_ACTIONS).map(([k, v]) => `<option value="${k}" ${r.action === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
          ${r.action === 'move' ? `<select class="field" data-k="dest"><option value="">Επιλέξτε φάκελο…</option>${folderOpts(r.dest)}</select>` : ''}
          <button class="tbtn" data-del="${i}" title="Διαγραφή κανόνα">${ICONS.trash}</button>
        </div>`).join('') || '<div class="hint" style="padding:20px;text-align:center">Δεν υπάρχουν κανόνες.</div>'}</div>
      <div class="sheet-actions"><div class="grow ok" id="r-msg"></div><button class="btn" id="r-add">${ICONS.plus} Νέος κανόνας</button><button class="btn" id="r-apply">Εφαρμογή τώρα</button><button class="btn primary" id="r-save">Αποθήκευση</button></div>`;
    $$('.rule', pb).forEach((row) => {
      const i = Number(row.dataset.i);
      $$('[data-k]', row).forEach((el) => el.onchange = el.oninput = () => {
        rules[i][el.dataset.k] = el.type === 'checkbox' ? el.checked : el.value;
        if (el.dataset.k === 'action') draw();
      });
    });
    $$('[data-del]', pb).forEach((b) => b.onclick = () => { rules.splice(Number(b.dataset.del), 1); draw(); });
    $('#r-add', pb).onclick = () => { rules.push({ id: 'r' + Date.now(), enabled: true, field: 'from', value: '', action: 'move', dest: '' }); draw(); };
    const persist = async () => {
      const bad = rules.find((r) => r.value && r.action === 'move' && !r.dest);
      if (bad) { $('#r-msg', pb).className = 'grow'; $('#r-msg', pb).textContent = 'Επιλέξτε φάκελο για κάθε κανόνα μετακίνησης.'; return false; }
      S.settings = await api.invoke('settings:set', { rules: rules.filter((r) => r.value) });
      $('#r-msg', pb).className = 'grow ok'; $('#r-msg', pb).textContent = 'Αποθηκεύτηκε.';
      return true;
    };
    $('#r-save', pb).onclick = () => safe(persist);
    $('#r-apply', pb).onclick = () => safe(async () => {
      if (!await persist()) return;
      $('#r-msg', pb).textContent = 'Εφαρμογή…';
      const n = await api.invoke('rules:apply');
      $('#r-msg', pb).textContent = n ? `Εφαρμόστηκαν σε ${n} μηνύματα.` : 'Κανένα μήνυμα δεν ταίριαξε.';
      reloadCurrent(true); refreshFolders();
    });
  };
  draw();
}

async function renderUpdatesTab(pb) {
  const info = await safe(() => api.invoke('app:info')) || {};
  const u = lastUpdate;
  let state = '';
  if (u.state === 'checking') state = `${ICONS.spinner} Έλεγχος…`;
  else if (u.state === 'none') state = 'Έχετε την πιο πρόσφατη έκδοση.';
  else if (u.state === 'available') state = `Βρέθηκε η έκδοση ${esc(u.version)}. Γίνεται λήψη…`;
  else if (u.state === 'downloading') state = `Λήψη έκδοσης ${esc(u.version || '')}: ${Math.round(u.percent || 0)}%`;
  else if (u.state === 'ready') state = `Η έκδοση ${esc(u.version)} είναι έτοιμη για εγκατάσταση.`;
  else if (u.state === 'installing') state = `${ICONS.spinner} Εγκατάσταση… Η εφαρμογή θα κλείσει και θα ανοίξει ξανά.`;
  else if (u.state === 'error') state = `<span style="color:var(--danger)">${esc(u.error)}</span>`;
  else if (u.state === 'dev') state = 'Οι ενημερώσεις λειτουργούν μόνο στην εγκατεστημένη έκδοση.';
  pb.innerHTML = `<div class="form-grid">
    <label>Τρέχουσα έκδοση:</label><div><b>${esc(info.version || '')}</b></div>
    <label>Κατάσταση:</label><div class="row-inline" style="min-height:26px"><span style="display:inline-flex;gap:6px;align-items:center" class="upd-state">${state || '—'}</span></div>
    <label></label><div class="row-inline">
      ${u.state === 'ready' ? '<button class="btn primary" id="u-install">Επανεκκίνηση και εγκατάσταση</button>' : '<button class="btn" id="u-check">Έλεγχος για ενημερώσεις</button>'}
    </div>
    ${u.state === 'downloading' ? `<label></label><div class="progress"><div style="width:${u.percent || 0}%"></div></div>` : ''}
    <label></label><div class="hint">Αν η αυτόματη εγκατάσταση δεν ολοκληρωθεί, <a href="#" id="u-manual">κατεβάστε τη νέα έκδοση χειροκίνητα</a> και τρέξτε την. Οι ρυθμίσεις και ο λογαριασμός διατηρούνται.</div>
    <label></label><div class="hint">Η εφαρμογή ελέγχει αυτόματα για νέα έκδοση κατά την εκκίνηση και κάθε 4 ώρες. Κατεβαίνουν μόνο οι αλλαγές και η εγκατάσταση γίνεται αθόρυβα: η εφαρμογή κλείνει και ξανανοίγει μόνη της σε λίγα δευτερόλεπτα. Ρυθμίσεις, λογαριασμός και μηνύματα διατηρούνται.</div>
  </div>`;
  const c = $('#u-check', pb);
  if (c) c.onclick = () => api.invoke('update:check').catch((e) => toast(e.message));
  const i = $('#u-install', pb);
  if (i) i.onclick = () => { i.disabled = true; api.invoke('update:install').catch((e) => toast(e.message)); };
  const man = $('#u-manual', pb);
  if (man) man.onclick = (e) => { e.preventDefault(); api.invoke('update:manual'); };
}

function renderSync(st) {
  S.sync = st;
  const slot = $('#sync-slot');
  if (!slot || !st) return;
  const n = (x) => Number(x || 0).toLocaleString('el-GR');
  if (st.state === 'downloading' && st.total > 0) {
    const pct = Math.min(100, Math.round((st.done / st.total) * 100));
    slot.innerHTML = `<div class="sync-bar">
      <div class="sync-top"><span class="sync-title">${st.paused ? 'Η λήψη σε παύση' : 'Λήψη μηνυμάτων…'}</span>
        <button class="sync-btn" id="sync-toggle" title="${st.paused ? 'Συνέχιση' : 'Παύση'}">${st.paused ? ICONS.play : ICONS.pause}</button></div>
      <div class="progress"><div style="width:${pct}%"></div></div>
      <div class="sync-sub">${n(st.done)} από ${n(st.total)} · απομένουν ${n(st.total - st.done)}${st.folder ? ` · ${esc(st.folder)}` : ''}</div></div>`;
  } else if (st.state === 'checking') {
    slot.innerHTML = `<div class="sync-bar"><div class="sync-top"><span class="sync-title"><span class="st-ic">${ICONS.spinner}</span> Ενημέρωση φακέλων…</span></div>${st.folder ? `<div class="sync-sub">${esc(st.folder)}</div>` : ''}</div>`;
  } else if (st.paused) {
    slot.innerHTML = `<div class="sync-bar"><div class="sync-top"><span class="sync-title">Η λήψη μηνυμάτων είναι σε παύση</span><button class="sync-btn" id="sync-toggle" title="Συνέχιση">${ICONS.play}</button></div></div>`;
  } else if (st.error) {
    slot.innerHTML = `<div class="sync-bar err"><div class="sync-top"><span class="sync-title">Η λήψη διακόπηκε</span><button class="sync-btn" id="sync-retry" title="Δοκιμή ξανά">${ICONS.getMail}</button></div><div class="sync-sub">${esc(st.error)}</div></div>`;
  } else slot.innerHTML = '';
  const t = $('#sync-toggle');
  if (t) t.onclick = () => api.invoke('sync:control', { pause: !st.paused }).then(renderSync);
  const r = $('#sync-retry');
  if (r) r.onclick = () => api.invoke('sync:control', { now: true });
  if (st.state === 'idle' && st.at) { S.lastSync = new Date(st.at); renderFooter(); }
}

function renderUpdate(u) {
  if (!u) return;
  lastUpdate = u;
  const slot = $('#update-slot');
  if (!slot) return;
  if (u.state === 'ready') {
    slot.innerHTML = `<div class="update-pill"><b>Νέα έκδοση ${esc(u.version)}</b>Είναι έτοιμη για εγκατάσταση.<br><button id="upd-now">Επανεκκίνηση τώρα</button></div>`;
    $('#upd-now').onclick = (e) => { e.target.disabled = true; e.target.textContent = 'Εγκατάσταση…'; api.invoke('update:install').catch((er) => toast(er.message)); };
  } else if (u.state === 'downloading') {
    slot.innerHTML = `<div class="update-pill"><b>Λήψη ενημέρωσης ${esc(u.version || '')}</b><div class="progress"><div style="width:${u.percent || 0}%"></div></div></div>`;
  } else slot.innerHTML = '';
  const pb = $('.prefs-tab.active[data-tab="updates"]') && $('#pb');
  if (pb) renderUpdatesTab(pb);
}

boot();
