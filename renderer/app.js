'use strict';
/* global ICONS, $, $$, esc, api, listDate, longDate, initials, displayName, fmtSize, plural, toast, safe, debounce, setupTraffic */

const S = {
  account: null,
  settings: {},
  folders: [],
  expanded: JSON.parse(localStorage.getItem('expanded') || '{}'),
  collapsedSections: JSON.parse(localStorage.getItem('collapsedSections') || '{}'),
  current: null, // folder path or '__flagged__'
  items: [],
  selected: new Set(), // keys "path|uid"
  anchor: null,
  hasMore: false,
  total: 0,
  loading: false,
  loadingMore: false,
  filterUnread: false,
  query: '',
  shown: null, // currently displayed message object
  allowRemote: new Set(),
  status: { state: 'idle' },
  lastSync: null,
  listToken: 0
};
const key = (m) => m.path + '|' + m.uid;
const FLAGGED = '__flagged__';

/* ------------------------------------------------------------------ boot */
async function boot() {
  if (new URLSearchParams(location.search).get('material') === '1') document.body.classList.add('material');
  setupTraffic();
  paintIcons();
  setupSplitters();
  setupEvents();
  if (localStorage.getItem('sbHidden') === '1') document.body.classList.add('sb-hidden');
  S.settings = await safe(() => api.invoke('settings:get')) || {};
  applySettings();
  S.account = await safe(() => api.invoke('account:get'));
  if (!S.account) { renderSidebar(); showSetup(); return; }
  start();
}

async function start() {
  S.current = localStorage.getItem('lastFolder') || 'INBOX';
  renderSidebar();
  await openFolder(S.current, { initial: true });
  refreshFolders();
  setInterval(() => { refreshFolders(); if (S.current !== 'INBOX') reloadCurrent(true); }, 3 * 60 * 1000);
  setInterval(renderFooter, 30 * 1000);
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
  const map = { archive: 'archive', trash: 'trash', junk: 'junk', reply: 'reply', replyAll: 'replyAll', forward: 'forward', flag: 'flag', unread: 'unread', move: 'folder' };
  $$('#content-toolbar [data-cmd]').forEach((b) => { b.innerHTML = ICONS[map[b.dataset.cmd]]; });
}

/* --------------------------------------------------------------- folders */
async function refreshFolders() {
  const f = await safe(() => api.invoke('folders:list'));
  if (f) { S.folders = f; S.lastSync = new Date(); renderSidebar(); updateTitle(); updateBadge(); }
}

function folderByPath(p) { return S.folders.find((f) => f.path === p); }
function folderBySpecial(s) { return S.folders.find((f) => f.special === s); }
function folderIcon(f) {
  switch (f && f.special) {
    case '\\Inbox': return ICONS.inbox; case '\\Sent': return ICONS.sent; case '\\Drafts': return ICONS.drafts;
    case '\\Junk': return ICONS.junk; case '\\Trash': return ICONS.trash; case '\\Archive': return ICONS.archive;
    default: return ICONS.folder;
  }
}
function folderName(p) {
  if (p === FLAGGED) return 'Με σημαία';
  const f = folderByPath(p);
  return f ? f.name : (p === 'INBOX' ? 'Εισερχόμενα' : p.split(/[./]/).pop());
}

function renderSidebar() {
  const sc = $('#sb-scroll');
  if (!S.account) { sc.innerHTML = ''; renderFooter(); return; }
  const inbox = folderBySpecial('\\Inbox') || { path: 'INBOX', name: 'Εισερχόμενα', special: '\\Inbox', unseen: 0 };
  const sent = folderBySpecial('\\Sent');
  const drafts = folderBySpecial('\\Drafts');
  const favs = [
    { path: inbox.path, name: 'Εισερχόμενα', icon: ICONS.inbox, count: inbox.unseen },
    { path: FLAGGED, name: 'Με σημαία', icon: ICONS.flag, cls: 'flag' },
    drafts && { path: drafts.path, name: 'Πρόχειρα', icon: ICONS.drafts, count: drafts.messages },
    sent && { path: sent.path, name: 'Σταλμένα', icon: ICONS.sent }
  ].filter(Boolean);

  const item = (it, depth = 0, twisty = '') => `
    <div class="sb-item ${S.current === it.path ? 'selected' : ''}" data-path="${esc(it.path)}" style="padding-left:${8 + depth * 14}px">
      ${twisty}<span class="ic ${it.cls || ''}">${it.icon}</span><span class="name">${esc(it.name)}</span>
      ${it.count ? `<span class="count">${it.count.toLocaleString('el-GR')}</span>` : ''}
    </div>`;

  let html = section('favs', 'Αγαπημένα', favs.map((x) => item(x)).join(''));

  // hierarchical folders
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
  if (S.current !== path) { S.query = ''; $('#search-input').value = ''; $('#search').classList.remove('has-text'); }
  S.current = path;
  if (path !== FLAGGED) localStorage.setItem('lastFolder', path);
  S.selected.clear(); S.anchor = null;
  renderSidebar();
  showReaderEmpty();
  S.items = []; S.hasMore = false; S.total = 0;
  updateTitle();
  // instant paint from cache
  if (!S.query && !S.filterUnread && path !== FLAGGED) {
    const c = await safe(() => api.invoke('messages:cached', { path }));
    if (c && c.items.length && S.current === path && !S.items.length) {
      S.items = c.items; S.total = c.total; renderList(); updateTitle();
    }
  }
  if (!S.items.length) $('#list').innerHTML = `<div class="loading-center" style="position:relative;padding:60px">${ICONS.spinner}</div>`;
  await reloadCurrent(false, opts);
}

function currentQuery() {
  const q = {};
  if (S.query) q.text = S.query;
  if (S.filterUnread) q.unseen = true;
  return Object.keys(q).length ? q : undefined;
}

async function reloadCurrent(silent, opts = {}) {
  const token = ++S.listToken;
  const path = S.current;
  S.loading = true; renderFooter();
  const limit = Math.min(Math.max(60, S.items.length), 400);
  try {
    const r = await api.invoke('messages:list', { path, limit, query: currentQuery() });
    if (token !== S.listToken) return;
    S.items = r.items; S.hasMore = r.hasMore; S.total = r.total; S.lastSync = new Date();
    // drop selections that vanished
    const keys = new Set(S.items.map(key));
    for (const k of [...S.selected]) if (!keys.has(k)) S.selected.delete(k);
    renderList(); updateTitle();
    if (opts.selectUid) selectOnly(S.items.find((m) => m.uid === opts.selectUid && m.path === path));
  } catch (e) {
    if (token !== S.listToken) return;
    if (!S.items.length) $('#list').innerHTML = `<div class="list-empty">${esc(e.message)}</div>`;
    if (!silent) toast(e.message);
  } finally {
    if (token === S.listToken) { S.loading = false; renderFooter(); }
  }
}

async function loadMore() {
  if (!S.hasMore || S.loadingMore || S.current === FLAGGED) return;
  S.loadingMore = true;
  const minUid = Math.min(...S.items.map((m) => m.uid));
  const path = S.current, token = S.listToken;
  try {
    const r = await api.invoke('messages:list', { path, beforeUid: minUid, limit: 80, query: currentQuery() });
    if (token !== S.listToken || path !== S.current) return;
    const have = new Set(S.items.map(key));
    S.items.push(...r.items.filter((m) => !have.has(key(m))));
    S.hasMore = r.hasMore;
    renderList();
  } catch (e) { toast(e.message); }
  finally { S.loadingMore = false; }
}

function updateTitle() {
  const isSearch = !!S.query;
  $('#list-title').textContent = isSearch ? 'Αποτελέσματα αναζήτησης' : folderName(S.current);
  let sub = '';
  if (isSearch) sub = `${plural(S.total, 'αποτέλεσμα', 'αποτελέσματα')} σε «${folderName(S.current)}»`;
  else if (S.current === FLAGGED) sub = plural(S.items.length, 'μήνυμα', 'μηνύματα');
  else {
    const f = folderByPath(S.current);
    const total = f ? f.messages : S.total;
    const unseen = f ? f.unseen : 0;
    sub = plural(total || 0, 'μήνυμα', 'μηνύματα') + (unseen ? `, ${unseen.toLocaleString('el-GR')} μη αναγνωσμέν${unseen === 1 ? 'ο' : 'α'}` : '');
  }
  if (S.filterUnread) sub = 'Φίλτρο: Μη αναγνωσμένα · ' + sub;
  $('#list-sub').textContent = sub;
  document.title = `${folderName(S.current)} — Mail`;
  $('#btn-filter').innerHTML = S.filterUnread ? ICONS.filterOn : ICONS.filter;
  $('#btn-filter').classList.toggle('on', S.filterUnread);
}

function isSentLike(path) {
  const f = folderByPath(path);
  return f && (f.special === '\\Sent' || f.special === '\\Drafts');
}

function rowHtml(m) {
  const sentLike = isSentLike(m.path);
  const who = sentLike ? ('Προς: ' + (m.to || []).map(displayName).join(', ')) : displayName(m.from) || '(Άγνωστος αποστολέας)';
  const cls = ['row', m.seen ? '' : 'unread', S.selected.has(key(m)) ? 'selected' : ''].join(' ');
  let gut = '';
  if (m.answered) gut = `<span class="gut-ic">${ICONS.repliedArrow}</span>`;
  else if (m.forwarded) gut = `<span class="gut-ic">${ICONS.forwardedArrow}</span>`;
  return `<div class="${cls}" data-key="${esc(key(m))}" draggable="true">
    <div class="row-gutter"><span class="dot"></span>${gut}</div>
    <div class="row-main">
      <div class="row-top"><span class="sender">${esc(who)}</span>${m.hasAtt ? `<span class="row-att">${ICONS.clip}</span>` : ''}<span class="row-date">${esc(listDate(m.date))}</span></div>
      <div class="row-sub-line"><span class="row-subject">${esc(m.subject || '(Χωρίς θέμα)')}</span>${m.flagged ? `<span class="row-flag">${ICONS.flagFill}</span>` : ''}</div>
      <div class="row-preview">${esc(m.preview || '')}</div>
      ${S.current === FLAGGED ? `<div class="row-folder">${esc(folderName(m.path))}</div>` : ''}
    </div></div>`;
}

function renderList() {
  const list = $('#list');
  if (!S.items.length) {
    list.innerHTML = `<div class="list-empty">${S.loading ? '' : (S.query ? 'Δεν βρέθηκαν αποτελέσματα' : 'Δεν υπάρχουν μηνύματα')}</div>`;
    return;
  }
  const st = list.scrollTop;
  list.innerHTML = S.items.map(rowHtml).join('') + (S.hasMore ? `<div class="list-more" id="list-more">${ICONS.spinner}</div>` : '');
  list.scrollTop = st;
}

function updateRow(m) {
  const el = $(`#list .row[data-key="${CSS.escape(key(m))}"]`);
  if (el) el.outerHTML = rowHtml(m);
}

function findItem(k) { return S.items.find((m) => key(m) === k); }
function selectedItems() { return S.items.filter((m) => S.selected.has(key(m))); }

/* ------------------------------------------------------------- selection */
function selectOnly(m, { scroll = true } = {}) {
  S.selected.clear();
  if (m) { S.selected.add(key(m)); S.anchor = key(m); }
  syncSelection(scroll);
}

function syncSelection(scroll) {
  $$('#list .row').forEach((r) => r.classList.toggle('selected', S.selected.has(r.dataset.key)));
  if (scroll) {
    const el = $(`#list .row.selected`);
    if (el) el.scrollIntoView({ block: 'nearest' });
  }
  const sel = selectedItems();
  updateToolbar(sel);
  if (sel.length === 1) showMessage(sel[0]);
  else if (sel.length > 1) showMulti(sel.length);
  else showReaderEmpty();
}

function updateToolbar(sel) {
  const none = !sel.length;
  $$('#content-toolbar [data-cmd]').forEach((b) => { b.disabled = none; });
  if (sel.length > 1) ['reply', 'replyAll', 'forward'].forEach((c) => { $(`[data-cmd="${c}"]`).disabled = true; });
  const f = folderByPath(S.current);
  const inJunk = f && f.special === '\\Junk';
  $('[data-cmd="junk"]').title = inJunk ? 'Δεν είναι ανεπιθύμητο' : 'Μεταφορά στα Ανεπιθύμητα';
  const flagged = sel.length && sel.every((m) => m.flagged);
  $('[data-cmd="flag"]').innerHTML = flagged ? ICONS.flagFill : ICONS.flag;
  $('[data-cmd="flag"]').style.color = flagged ? 'var(--flag)' : '';
  const unread = sel.length && sel.every((m) => !m.seen);
  $('[data-cmd="unread"]').title = unread ? 'Σήμανση ως αναγνωσμένο' : 'Σήμανση ως μη αναγνωσμένο (Ctrl+Shift+U)';
}

function moveCursor(delta, extend) {
  if (!S.items.length) return;
  let idx = S.items.findIndex((m) => key(m) === S.anchor);
  if (idx < 0) idx = delta > 0 ? -1 : S.items.length;
  const next = Math.max(0, Math.min(S.items.length - 1, idx + delta));
  const m = S.items[next];
  if (extend) { S.selected.add(key(m)); S.anchor = key(m); syncSelection(true); }
  else selectOnly(m);
  if (next > S.items.length - 10) loadMore();
}

/* ---------------------------------------------------------------- reader */
function showReaderEmpty() { S.shown = null; $('#reader').innerHTML = '<div class="reader-empty">Δεν επιλέχθηκε μήνυμα</div>'; updateToolbar(selectedItems()); }
function showMulti(n) {
  S.shown = null;
  $('#reader').innerHTML = `<div class="multi"><div class="stack"><div></div><div></div><div></div></div><div class="n">${plural(n, 'μήνυμα', 'μηνύματα')}</div><div>επιλέχθηκαν</div></div>`;
}

let showToken = 0;
const showMessage = debounce(async (m) => {
  const token = ++showToken;
  const reader = $('#reader');
  if (S.shown && S.shown.path === m.path && S.shown.uid === m.uid) return;
  reader.innerHTML = `<div class="loading-center">${ICONS.spinner}</div>`;
  let msg;
  try { msg = await api.invoke('message:get', { path: m.path, uid: m.uid }); }
  catch (e) { if (token === showToken) reader.innerHTML = `<div class="reader-empty" style="font-size:13px">${esc(e.message)}</div>`; return; }
  if (token !== showToken) return;
  S.shown = msg;
  if (!m.seen && S.settings.markReadOnOpen !== false) {
    m.seen = true; updateRow(m); bumpUnseen(m.path, -1);
    $(`#list .row[data-key="${CSS.escape(key(m))}"]`)?.classList.add('selected');
  }
  renderMessage(msg, m);
}, 60);

function hasRemote(html) {
  return /<img[^>]+src\s*=\s*["']?\s*https?:|url\(\s*["']?https?:|<link[^>]+href\s*=\s*["']?https?:|background\s*=\s*["']?https?:/i.test(html);
}

function renderMessage(msg, m) {
  const reader = $('#reader');
  const from = msg.from[0] || { name: '', address: '' };
  const allow = S.settings.loadRemoteContent || S.allowRemote.has(from.address.toLowerCase()) || S.allowRemote.has(key(m));
  const remote = hasRemote(msg.html);
  const addrs = (arr) => arr.map((a) => `<span class="addr-chip" data-addr="${esc(a.address)}" title="${esc(a.address)}">${esc(a.name || a.address)}</span>`).join(', ');
  const att = msg.attachments;
  reader.innerHTML = `
    <div class="msg-header">
      <div class="avatar">${esc(initials(from))}</div>
      <div class="hdr-main">
        <div class="hdr-from"><span class="addr-chip" data-addr="${esc(from.address)}">${esc(from.name || from.address)}</span>${from.name ? `<span class="addr">${esc(from.address)}</span>` : ''}</div>
        <div class="hdr-subject">${esc(msg.subject || '(Χωρίς θέμα)')}</div>
        ${msg.to.length ? `<div class="hdr-line"><span class="lbl">Προς:</span> ${addrs(msg.to)}</div>` : ''}
        ${msg.cc.length ? `<div class="hdr-line"><span class="lbl">Κοιν.:</span> ${addrs(msg.cc)}</div>` : ''}
        ${msg.bcc.length ? `<div class="hdr-line"><span class="lbl">Κρυφή κοιν.:</span> ${addrs(msg.bcc)}</div>` : ''}
        ${msg.replyTo.length && msg.replyTo[0].address !== from.address ? `<div class="hdr-line"><span class="lbl">Απάντηση σε:</span> ${addrs(msg.replyTo)}</div>` : ''}
      </div>
      <div class="hdr-right"><div class="hdr-date">${esc(longDate(msg.date))}</div>${m.flagged ? `<span class="hdr-flag">${ICONS.flagFill}</span>` : ''}</div>
    </div>
    ${remote && !allow ? `<div class="banner"><span style="flex:1">Το απομακρυσμένο περιεχόμενο αυτού του μηνύματος έχει αποκλειστεί για την προστασία του απορρήτου σας.</span><button id="load-remote">Φόρτωση περιεχομένου</button><button id="always-remote">Πάντα από αυτόν τον αποστολέα</button></div>` : ''}
    ${att.length ? `<div class="attachments">
        <div class="att-summary">${plural(att.length, 'συνημμένο', 'συνημμένα')}, ${fmtSize(att.reduce((s, a) => s + a.size, 0))}${att.length > 1 ? ' <button id="save-all">Αποθήκευση όλων</button>' : ''}</div>
        ${att.map((a) => `<div class="att" data-att="${esc(a.key)}" title="Διπλό κλικ για άνοιγμα">
            <span class="ic">${ICONS.doc}</span><div class="meta"><div class="fn">${esc(a.filename)}</div><div class="sz">${fmtSize(a.size)}</div></div>
            <button class="dl" data-save="${esc(a.key)}" title="Αποθήκευση">${ICONS.download}</button></div>`).join('')}
      </div>` : ''}
    <div class="msg-body"><iframe id="msg-frame" sandbox="allow-same-origin" referrerpolicy="no-referrer"></iframe></div>`;

  const frame = $('#msg-frame');
  frame.srcdoc = buildDoc(msg, allow);
  frame.onload = () => wireFrame(frame);

  const lr = $('#load-remote');
  if (lr) lr.onclick = () => { S.allowRemote.add(key(m)); S.shown = null; renderMessage(msg, m); S.shown = msg; };
  const ar = $('#always-remote');
  if (ar) ar.onclick = () => {
    const list = JSON.parse(localStorage.getItem('remoteSenders') || '[]');
    list.push(from.address.toLowerCase()); localStorage.setItem('remoteSenders', JSON.stringify(list));
    S.allowRemote.add(from.address.toLowerCase()); renderMessage(msg, m);
  };
  $$('[data-save]', reader).forEach((b) => b.onclick = (e) => { e.stopPropagation(); safe(() => api.invoke('attachment:save', { key: b.dataset.save })); });
  $$('[data-att]', reader).forEach((el) => {
    el.ondblclick = () => safe(() => api.invoke('attachment:open', { key: el.dataset.att }));
    el.oncontextmenu = async (e) => {
      e.preventDefault();
      const r = await api.invoke('menu:popup', [{ id: 'open', label: 'Άνοιγμα' }, { id: 'save', label: 'Αποθήκευση ως…' }]);
      if (r === 'open') safe(() => api.invoke('attachment:open', { key: el.dataset.att }));
      if (r === 'save') safe(() => api.invoke('attachment:save', { key: el.dataset.att }));
    };
  });
  const sa = $('#save-all');
  if (sa) sa.onclick = () => safe(() => api.invoke('attachment:saveAll', { keys: att.map((a) => a.key) }));
  $$('.addr-chip', reader).forEach((el) => el.onclick = async () => {
    const r = await api.invoke('menu:popup', [
      { id: 'mail', label: `Νέο μήνυμα προς ${el.dataset.addr}` },
      { id: 'copy', label: 'Αντιγραφή διεύθυνσης' }
    ]);
    if (r === 'mail') api.invoke('compose:open', { mode: 'new', to: el.dataset.addr });
    if (r === 'copy') { navigator.clipboard.writeText(el.dataset.addr); toast('Η διεύθυνση αντιγράφηκε'); }
  });
}

function buildDoc(msg, allowRemote) {
  const dark = matchMedia('(prefers-color-scheme: dark)').matches;
  const remoteSrc = allowRemote ? ' https: http:' : '';
  let html = msg.html || '';
  html = html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<meta[^>]+http-equiv[^>]*>/gi, '');
  const plainDark = msg.isPlain && dark;
  const csp = `default-src 'none'; img-src data: blob:${remoteSrc}; style-src 'unsafe-inline'${remoteSrc}; font-src data:${allowRemote ? ' https:' : ''}; media-src data:`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  html { ${plainDark ? 'color-scheme: dark;' : 'color-scheme: light;'} }
  body { margin: 0; padding: 18px 24px 28px; font: 14px/1.5 -apple-system, "Segoe UI Variable Text", "Segoe UI", sans-serif;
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

function wireFrame(frame) {
  const doc = frame.contentDocument;
  if (!doc) return;
  const fit = () => { frame.style.height = Math.max(120, doc.documentElement.scrollHeight) + 'px'; };
  fit();
  try { new ResizeObserver(fit).observe(doc.body); } catch { }
  $$('img', doc).forEach((img) => img.addEventListener('load', fit));
  doc.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') || '';
    if (/^(https?:|mailto:)/i.test(href)) api.invoke('open:external', href);
  });
  doc.addEventListener('keydown', (e) => handleKey(e));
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
  const idxs = S.items.map((m, i) => keys.has(key(m)) ? i : -1).filter((i) => i >= 0);
  const lastIdx = Math.max(...idxs);
  const firstIdx = Math.min(...idxs);
  S.items = S.items.filter((m) => !keys.has(key(m)));
  S.total = Math.max(0, S.total - items.length);
  for (const m of items) if (!m.seen) bumpUnseen(m.path, -1);
  for (const m of items) { const f = folderByPath(m.path); if (f) f.messages = Math.max(0, f.messages - 1); }
  S.selected.clear();
  const next = S.items[lastIdx - items.length + 1] || S.items[firstIdx - 1] || null;
  renderList();
  if (next) selectOnly(next); else showReaderEmpty();
  updateTitle();
}

async function runMove(kind, items, dest) {
  if (!items.length) return;
  removeItems(items);
  try {
    for (const [path, uids] of groupByPath(items)) {
      if (kind === 'trash') await api.invoke('messages:delete', { path, uids });
      else if (kind === 'archive') await api.invoke('messages:archive', { path, uids });
      else if (kind === 'junk') await api.invoke('messages:junk', { path, uids, notJunk: folderByPath(path)?.special === '\\Junk' });
      else if (kind === 'move') await api.invoke('messages:move', { path, uids, dest });
    }
    const label = { trash: 'Μεταφέρθηκε στον Κάδο', archive: 'Αρχειοθετήθηκε', junk: 'Μεταφέρθηκε', move: `Μεταφέρθηκε στο «${folderName(dest)}»` }[kind];
    toast(items.length > 1 ? `${label} (${items.length})` : label);
  } catch (e) {
    toast(e.message);
    reloadCurrent(true);
  }
  refreshFoldersSoon();
}
const refreshFoldersSoon = debounce(refreshFolders, 1200);

async function toggleFlag(items) {
  if (!items.length) return;
  const on = !items.every((m) => m.flagged);
  items.forEach((m) => { m.flagged = on; updateRow(m); });
  syncSelection(false);
  if (S.shown) rerenderShownFlag();
  try { for (const [path, uids] of groupByPath(items)) await api.invoke('messages:flags', { path, uids, [on ? 'add' : 'remove']: ['\\Flagged'] }); }
  catch (e) { toast(e.message); reloadCurrent(true); }
}
function rerenderShownFlag() {
  const m = selectedItems()[0];
  const right = $('.hdr-right');
  if (m && right) right.innerHTML = `<div class="hdr-date">${esc(longDate(S.shown.date))}</div>${m.flagged ? `<span class="hdr-flag">${ICONS.flagFill}</span>` : ''}`;
}

async function toggleRead(items, forceSeen) {
  if (!items.length) return;
  const seen = forceSeen !== undefined ? forceSeen : items.every((m) => !m.seen);
  const changed = items.filter((m) => m.seen !== seen);
  changed.forEach((m) => { m.seen = seen; updateRow(m); bumpUnseen(m.path, seen ? -1 : 1); });
  syncSelectionClassesOnly();
  try { for (const [path, uids] of groupByPath(changed)) await api.invoke('messages:flags', { path, uids, [seen ? 'add' : 'remove']: ['\\Seen'] }); }
  catch (e) { toast(e.message); reloadCurrent(true); }
}
function syncSelectionClassesOnly() {
  $$('#list .row').forEach((r) => r.classList.toggle('selected', S.selected.has(r.dataset.key)));
  updateToolbar(selectedItems());
}

async function pickFolder(title) {
  const items = S.folders.filter((f) => f.selectable && f.path !== S.current).map((f) => ({ id: f.path, label: (f.parent ? '   ' : '') + f.name }));
  return api.invoke('menu:popup', [{ label: title, enabled: false }, { type: 'separator' }, ...items]);
}

async function command(cmd) {
  const sel = selectedItems();
  switch (cmd) {
    case 'archive': return runMove('archive', sel);
    case 'trash': return runMove('trash', sel);
    case 'junk': return runMove('junk', sel);
    case 'flag': return toggleFlag(sel);
    case 'unread': return toggleRead(sel);
    case 'move': { if (!sel.length) return; const d = await pickFolder('Μετακίνηση σε:'); if (d) runMove('move', sel, d); return; }
    case 'reply': case 'replyAll': case 'forward':
      if (sel.length === 1) api.invoke('compose:open', { mode: cmd, path: sel[0].path, uid: sel[0].uid });
      return;
    case 'compose': return api.invoke('compose:open', { mode: 'new' });
    case 'getmail': refreshFolders(); return reloadCurrent(false);
    case 'print': return printMessage();
  }
}

async function printMessage() {
  if (!S.shown) return;
  const m = S.shown;
  const hdr = `<div style="font:13px sans-serif;border-bottom:1px solid #ccc;padding-bottom:8px;margin-bottom:12px">
    <b>Από:</b> ${esc(m.from.map((a) => a.name ? `${a.name} <${a.address}>` : a.address).join(', '))}<br>
    <b>Θέμα:</b> ${esc(m.subject)}<br><b>Ημερομηνία:</b> ${esc(longDate(m.date))}<br>
    <b>Προς:</b> ${esc(m.to.map((a) => a.address).join(', '))}</div>`;
  api.invoke('message:print', { html: `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>${hdr}${m.html}</body></html>` });
}

/* ------------------------------------------------------- context menus */
async function rowContextMenu(e, row) {
  e.preventDefault();
  const k = row.dataset.key;
  if (!S.selected.has(k)) { selectOnly(findItem(k), { scroll: false }); }
  const sel = selectedItems();
  const allFlag = sel.every((m) => m.flagged), allRead = sel.every((m) => m.seen);
  const one = sel.length === 1;
  const folders = S.folders.filter((f) => f.selectable && f.path !== S.current).map((f) => ({ id: 'move:' + f.path, label: f.name }));
  const r = await api.invoke('menu:popup', [
    { id: 'reply', label: 'Απάντηση', enabled: one },
    { id: 'replyAll', label: 'Απάντηση σε όλους', enabled: one },
    { id: 'forward', label: 'Προώθηση', enabled: one },
    { type: 'separator' },
    { id: 'unread', label: allRead ? 'Σήμανση ως μη αναγνωσμένο' : 'Σήμανση ως αναγνωσμένο' },
    { id: 'flag', label: allFlag ? 'Αφαίρεση σημαίας' : 'Σημαία' },
    { type: 'separator' },
    { id: 'archive', label: 'Αρχειοθέτηση' },
    { id: 'junk', label: folderByPath(S.current)?.special === '\\Junk' ? 'Δεν είναι ανεπιθύμητο' : 'Μεταφορά στα Ανεπιθύμητα' },
    { label: 'Μετακίνηση σε', submenu: folders.length ? folders : [{ label: '—', enabled: false }] },
    { type: 'separator' },
    { id: 'trash', label: 'Διαγραφή' }
  ]);
  if (!r) return;
  if (r.startsWith('move:')) runMove('move', sel, r.slice(5));
  else command(r);
}

async function folderContextMenu(e, el) {
  e.preventDefault();
  const path = el.dataset.path;
  if (path === FLAGGED) return;
  const f = folderByPath(path);
  const special = f && f.special;
  const r = await api.invoke('menu:popup', [
    { id: 'markRead', label: 'Σήμανση όλων ως αναγνωσμένα', enabled: !!(f && f.unseen) },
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
    if (S.current === path) renderList();
    refreshFolders();
  } else if (r === 'empty') {
    const ok = await safe(() => api.invoke('folders:empty', { path, name: f.name }));
    if (ok) { if (S.current === path) { S.items = []; renderList(); showReaderEmpty(); } refreshFolders(); }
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

/* ---------------------------------------------------------------- events */
function setupEvents() {
  $('#btn-sidebar').onclick = () => { document.body.classList.toggle('sb-hidden'); localStorage.setItem('sbHidden', document.body.classList.contains('sb-hidden') ? '1' : '0'); };
  $('#btn-compose').onclick = () => command('compose');
  $('#btn-getmail').onclick = () => command('getmail');
  $('#btn-filter').onclick = () => { S.filterUnread = !S.filterUnread; updateTitle(); openFolder(S.current); };
  $$('#content-toolbar [data-cmd]').forEach((b) => b.onclick = () => command(b.dataset.cmd));
  $$('.drag').forEach((d) => d.addEventListener('dblclick', (e) => { if (e.target === d || e.target.closest('.list-title')) api.invoke('win:action', 'maximize'); }));

  const sb = $('#sb-scroll');
  sb.addEventListener('click', (e) => {
    const tw = e.target.closest('[data-twisty]');
    if (tw && !tw.classList.contains('empty')) {
      const p = tw.dataset.twisty;
      S.expanded[p] = !tw.classList.contains('open');
      localStorage.setItem('expanded', JSON.stringify(S.expanded));
      renderSidebar(); return;
    }
    const st = e.target.closest('[data-sec-toggle]');
    if (st) {
      const id = st.dataset.secToggle; S.collapsedSections[id] = !S.collapsedSections[id];
      localStorage.setItem('collapsedSections', JSON.stringify(S.collapsedSections)); renderSidebar(); return;
    }
    const it = e.target.closest('.sb-item[data-path]');
    if (it && it.dataset.path !== S.current) openFolder(it.dataset.path);
  });
  sb.addEventListener('contextmenu', (e) => { const it = e.target.closest('.sb-item[data-path]'); if (it) folderContextMenu(e, it); });
  // drag & drop to folders
  sb.addEventListener('dragover', (e) => {
    const it = e.target.closest('.sb-item[data-path]');
    if (!it || it.dataset.path === FLAGGED || it.dataset.path === S.current) return;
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

  const list = $('#list');
  list.addEventListener('mousedown', (e) => {
    const row = e.target.closest('.row');
    if (!row || e.button !== 0) return;
    const k = row.dataset.key;
    if (e.ctrlKey || e.metaKey) {
      if (S.selected.has(k)) S.selected.delete(k); else S.selected.add(k);
      S.anchor = k; syncSelection(false);
    } else if (e.shiftKey && S.anchor) {
      const a = S.items.findIndex((m) => key(m) === S.anchor), b = S.items.findIndex((m) => key(m) === k);
      S.selected.clear();
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) S.selected.add(key(S.items[i]));
      syncSelection(false);
    } else if (!S.selected.has(k) || S.selected.size > 1) {
      selectOnly(findItem(k), { scroll: false });
    }
  });
  list.addEventListener('dblclick', (e) => {
    const row = e.target.closest('.row'); if (!row) return;
    const m = findItem(row.dataset.key);
    if (m && (m.draft || folderByPath(m.path)?.special === '\\Drafts')) api.invoke('compose:open', { mode: 'draft', path: m.path, uid: m.uid });
  });
  list.addEventListener('contextmenu', (e) => { const row = e.target.closest('.row'); if (row) rowContextMenu(e, row); });
  list.addEventListener('scroll', () => { if (list.scrollTop + list.clientHeight > list.scrollHeight - 400) loadMore(); });
  list.addEventListener('dragstart', (e) => {
    const row = e.target.closest('.row'); if (!row) return;
    if (!S.selected.has(row.dataset.key)) selectOnly(findItem(row.dataset.key), { scroll: false });
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', `${S.selected.size} μηνύματα`);
  });

  const si = $('#search-input');
  const doSearch = debounce(() => { S.query = si.value.trim(); openFolder(S.current); }, 450);
  si.addEventListener('input', () => { $('#search').classList.toggle('has-text', !!si.value); doSearch(); });
  si.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { si.value = ''; $('#search').classList.remove('has-text'); if (S.query) { S.query = ''; openFolder(S.current); } list.focus(); }
    if (e.key === 'Enter') { S.query = si.value.trim(); openFolder(S.current); }
  });
  $('#search-clear').onclick = () => { si.value = ''; $('#search').classList.remove('has-text'); S.query = ''; openFolder(S.current); };

  document.addEventListener('keydown', handleKey);

  api.on('conn:status', (st) => { S.status = st; renderFooter(); });
  api.on('mailbox:changed', debounce(({ path }) => {
    refreshFolders();
    if (path === '*' || path === S.current || (S.current === FLAGGED)) reloadCurrent(true);
  }, 400));
  api.on('mail:new', () => { refreshFolders(); });
  api.on('select-message', async ({ path, uid }) => {
    if (S.current !== path) { await openFolder(path); }
    const m = S.items.find((x) => x.uid === uid && x.path === path);
    if (m) selectOnly(m); else reloadCurrent(true, { selectUid: uid });
  });
  api.on('update:status', (u) => renderUpdate(u));
  JSON.parse(localStorage.getItem('remoteSenders') || '[]').forEach((a) => S.allowRemote.add(a));
}

function handleKey(e) {
  if (document.querySelector('.overlay')) return;
  const inField = e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable);
  const ctrl = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (ctrl && !e.shiftKey && k === 'n') { e.preventDefault(); return command('compose'); }
  if (ctrl && e.shiftKey && k === 'n') { e.preventDefault(); return command('getmail'); }
  if (ctrl && !e.shiftKey && k === 'r') { e.preventDefault(); return command('reply'); }
  if (ctrl && e.shiftKey && k === 'r') { e.preventDefault(); return command('replyAll'); }
  if (ctrl && e.shiftKey && k === 'f') { e.preventDefault(); return command('forward'); }
  if (ctrl && e.shiftKey && k === 'l') { e.preventDefault(); return command('flag'); }
  if (ctrl && e.shiftKey && k === 'u') { e.preventDefault(); return command('unread'); }
  if (ctrl && e.shiftKey && k === 'j') { e.preventDefault(); return command('junk'); }
  if (ctrl && e.shiftKey && k === 'a') { e.preventDefault(); return command('archive'); }
  if (ctrl && !e.shiftKey && k === 'p') { e.preventDefault(); return command('print'); }
  if (ctrl && !e.shiftKey && (k === 'f' || k === 'e')) { e.preventDefault(); $('#search-input').focus(); return; }
  if (ctrl && k === ',') { e.preventDefault(); return showPrefs(); }
  if (ctrl && e.altKey && k === 's') { e.preventDefault(); return $('#btn-sidebar').click(); }
  if (inField) return;
  if (ctrl && k === 'a') { e.preventDefault(); S.items.forEach((m) => S.selected.add(key(m))); syncSelection(false); return; }
  if (e.key === 'ArrowDown') { e.preventDefault(); $('#list').focus(); moveCursor(1, e.shiftKey); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); $('#list').focus(); moveCursor(-1, e.shiftKey); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); command('trash'); }
  else if (e.key === 'Enter') {
    const sel = selectedItems();
    if (sel.length === 1 && (sel[0].draft || folderByPath(sel[0].path)?.special === '\\Drafts')) api.invoke('compose:open', { mode: 'draft', path: sel[0].path, uid: sel[0].uid });
  } else if (e.key === ' ' && S.shown) {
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
          <option value="none" ${smtp.security === 'none' ? 'selected' : ''}>Καμία</option></select>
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
function showPrefs(tab = 'general') {
  if ($('.overlay')) return;
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const st = S.settings;
  const tabs = [
    ['general', 'Γενικά', ICONS.gear], ['account', 'Λογαριασμός', ICONS.person],
    ['compose', 'Σύνταξη', ICONS.compose], ['updates', 'Ενημερώσεις', ICONS.download]
  ];
  ov.innerHTML = `<div class="sheet prefs">
    <div class="prefs-tabs">${tabs.map(([id, l, ic]) => `<button class="prefs-tab" data-tab="${id}">${ic}${l}</button>`).join('')}</div>
    <div class="prefs-body" id="pb"></div>
    <div class="prefs-foot"><button class="btn primary" id="p-close">Τέλος</button></div></div>`;
  document.body.appendChild(ov);
  const setTab = (id) => {
    $$('.prefs-tab', ov).forEach((b) => b.classList.toggle('active', b.dataset.tab === id));
    const pb = $('#pb', ov);
    if (id === 'general') {
      pb.innerHTML = `<div class="form-grid">
        <label>Απόρρητο:</label><label class="check"><input type="checkbox" id="s-remote" ${st.loadRemoteContent ? 'checked' : ''}> Φόρτωση απομακρυσμένου περιεχομένου</label>
        <label></label><div class="hint">Όταν είναι απενεργοποιημένο, οι εικόνες από το διαδίκτυο δεν φορτώνονται αυτόματα, ώστε οι αποστολείς να μη βλέπουν πότε ανοίξατε το μήνυμα.</div>
        <label>Ειδοποιήσεις:</label><label class="check"><input type="checkbox" id="s-notif" ${st.notifications ? 'checked' : ''}> Ειδοποίηση για νέα μηνύματα</label>
        <label>Ανάγνωση:</label><label class="check"><input type="checkbox" id="s-mark" ${st.markReadOnOpen ? 'checked' : ''}> Σήμανση ως αναγνωσμένο όταν ανοίγει</label>
        <label>Προεπισκόπηση:</label><select class="field" id="s-lines" style="width:160px">
          ${[0, 1, 2, 3, 4].map((n) => `<option value="${n}" ${Number(st.previewLines) === n ? 'selected' : ''}>${n === 0 ? 'Καμία' : n + (n === 1 ? ' γραμμή' : ' γραμμές')}</option>`).join('')}</select>
        <label>Εμφάνιση:</label><label class="check"><input type="checkbox" id="s-mat" ${st.translucentSidebar ? 'checked' : ''}> Ημιδιαφανής πλαϊνή στήλη (Windows 11)</label>
      </div>`;
      const save = (patch) => safe(async () => { S.settings = await api.invoke('settings:set', patch); applySettings(); renderList(); });
      $('#s-remote', pb).onchange = (e) => save({ loadRemoteContent: e.target.checked });
      $('#s-notif', pb).onchange = (e) => save({ notifications: e.target.checked });
      $('#s-mark', pb).onchange = (e) => save({ markReadOnOpen: e.target.checked });
      $('#s-lines', pb).onchange = (e) => save({ previewLines: Number(e.target.value) });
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
        if (!confirm('Αφαίρεση του λογαριασμού από αυτόν τον υπολογιστή; Τα μηνύματα παραμένουν στον διακομιστή.')) return;
        await safe(() => api.invoke('account:remove'));
        location.reload();
      };
    } else if (id === 'compose') {
      pb.innerHTML = `<div class="form-grid">
        <label style="align-self:start;padding-top:5px">Υπογραφή:</label><textarea class="field" id="s-sig" placeholder="π.χ. Με εκτίμηση,\nΓιώργος">${esc(st.signature || '')}</textarea>
        <label>Σταλμένα:</label><label class="check"><input type="checkbox" id="s-sent" ${st.saveSentCopy ? 'checked' : ''}> Αποθήκευση αντιγράφου στα Σταλμένα</label>
      </div>`;
      $('#s-sig', pb).oninput = debounce((e) => safe(async () => { S.settings = await api.invoke('settings:set', { signature: e.target.value }); }), 400);
      $('#s-sent', pb).onchange = (e) => safe(async () => { S.settings = await api.invoke('settings:set', { saveSentCopy: e.target.checked }); });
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

async function renderUpdatesTab(pb) {
  const info = await safe(() => api.invoke('app:info')) || {};
  const u = lastUpdate;
  let state = '';
  if (u.state === 'checking') state = `${ICONS.spinner} Έλεγχος…`;
  else if (u.state === 'none') state = 'Έχετε την πιο πρόσφατη έκδοση.';
  else if (u.state === 'available') state = `Βρέθηκε η έκδοση ${esc(u.version)}. Γίνεται λήψη…`;
  else if (u.state === 'downloading') state = `Λήψη έκδοσης ${esc(u.version || '')}: ${Math.round(u.percent || 0)}%`;
  else if (u.state === 'ready') state = `Η έκδοση ${esc(u.version)} είναι έτοιμη για εγκατάσταση.`;
  else if (u.state === 'error') state = `<span style="color:var(--danger)">${esc(u.error)}</span>`;
  else if (u.state === 'dev') state = 'Οι ενημερώσεις λειτουργούν μόνο στην εγκατεστημένη έκδοση.';
  pb.innerHTML = `<div class="form-grid">
    <label>Τρέχουσα έκδοση:</label><div><b>${esc(info.version || '')}</b></div>
    <label>Κατάσταση:</label><div class="row-inline" style="min-height:26px"><span style="display:inline-flex;gap:6px;align-items:center" class="upd-state">${state || '—'}</span></div>
    <label></label><div class="row-inline">
      ${u.state === 'ready' ? '<button class="btn primary" id="u-install">Επανεκκίνηση και εγκατάσταση</button>' : '<button class="btn" id="u-check">Έλεγχος για ενημερώσεις</button>'}
    </div>
    ${u.state === 'downloading' ? `<label></label><div class="progress"><div style="width:${u.percent || 0}%"></div></div>` : ''}
    <label></label><div class="hint">Η εφαρμογή ελέγχει αυτόματα για νέα έκδοση κατά την εκκίνηση και κάθε 4 ώρες. Οι ενημερώσεις κατεβαίνουν από το GitHub και εγκαθίστανται στην επόμενη επανεκκίνηση.</div>
  </div>`;
  const c = $('#u-check', pb);
  if (c) c.onclick = () => api.invoke('update:check').catch((e) => toast(e.message));
  const i = $('#u-install', pb);
  if (i) i.onclick = () => api.invoke('update:install');
}

function renderUpdate(u) {
  lastUpdate = u;
  const slot = $('#update-slot');
  if (u.state === 'ready') {
    slot.innerHTML = `<div class="update-pill"><b>Νέα έκδοση ${esc(u.version)}</b>Είναι έτοιμη για εγκατάσταση.<br><button id="upd-now">Επανεκκίνηση τώρα</button></div>`;
    $('#upd-now').onclick = () => api.invoke('update:install');
  } else if (u.state === 'downloading') {
    slot.innerHTML = `<div class="update-pill"><b>Λήψη ενημέρωσης ${esc(u.version || '')}</b><div class="progress"><div style="width:${u.percent || 0}%"></div></div></div>`;
  } else slot.innerHTML = '';
  const pb = $('.prefs-tab.active[data-tab="updates"]') && $('#pb');
  if (pb) renderUpdatesTab(pb);
}

boot();
