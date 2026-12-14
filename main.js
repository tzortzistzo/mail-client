'use strict';
const {
  app, BrowserWindow, ipcMain, safeStorage, shell, dialog, Notification,
  Menu, nativeTheme, nativeImage, screen
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { ImapFlow } = require('imapflow');
const nodemailer = require('nodemailer');
const MailComposer = require('nodemailer/lib/mail-composer');
const { simpleParser } = require('mailparser');
const iconv = require('iconv-lite');
const { convert: htmlToText } = require('html-to-text');

if (process.env.MAIL_USER_DATA) app.setPath('userData', process.env.MAIL_USER_DATA);
app.setAppUserModelId('gr.local.mail');
if (!app.requestSingleInstanceLock()) { app.quit(); }

const USER = app.getPath('userData');
const CACHE_DIR = path.join(USER, 'cache');
const CONFIG_FILE = path.join(USER, 'config.json');
const CONTACTS_FILE = path.join(USER, 'contacts.json');
fs.mkdirSync(CACHE_DIR, { recursive: true });

const ICON = path.join(__dirname, 'assets', 'icon.png');

/* ------------------------------------------------------------------ config */
const DEFAULT_SETTINGS = {
  signature: '',
  loadRemoteContent: false,
  saveSentCopy: true,
  notifications: true,
  markReadOnOpen: true,
  previewLines: 2,
  translucentSidebar: true
};
function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJSON(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}
let cfg = readJSON(CONFIG_FILE, {});
cfg.settings = { ...DEFAULT_SETTINGS, ...(cfg.settings || {}) };
function saveConfig() { writeJSON(CONFIG_FILE, cfg); }

function encryptPassword(pw) {
  if (safeStorage.isEncryptionAvailable()) {
    return { enc: true, data: safeStorage.encryptString(pw).toString('base64') };
  }
  return { enc: false, data: Buffer.from(pw, 'utf8').toString('base64') };
}
function getPassword() {
  const p = cfg.account && cfg.account.password;
  if (!p) return '';
  const buf = Buffer.from(p.data, 'base64');
  return p.enc ? safeStorage.decryptString(buf) : buf.toString('utf8');
}
function publicAccount() {
  if (!cfg.account) return null;
  const { password, ...rest } = cfg.account;
  return rest;
}

/* ---------------------------------------------------------------- contacts */
let contacts = readJSON(CONTACTS_FILE, {});
let contactsTimer = null;
function addContacts(list) {
  let changed = false;
  for (const a of list || []) {
    if (!a || !a.address) continue;
    const key = a.address.toLowerCase();
    const cur = contacts[key];
    if (!cur) { contacts[key] = { address: a.address, name: a.name || '', n: 1 }; changed = true; }
    else { cur.n++; if (!cur.name && a.name) cur.name = a.name; changed = true; }
  }
  if (changed && !contactsTimer) {
    contactsTimer = setTimeout(() => { contactsTimer = null; writeJSON(CONTACTS_FILE, contacts); }, 3000);
  }
}

/* ------------------------------------------------------------------ windows */
let mainWin = null;
const composeWins = new Map(); // webContents.id -> { win, init, dirty }

function isWin11() {
  if (process.platform !== 'win32') return false;
  const build = parseInt(os.release().split('.')[2] || '0', 10);
  return build >= 22621;
}

function createMainWindow() {
  const st = cfg.windowState || {};
  const useMaterial = isWin11() && cfg.settings.translucentSidebar;
  mainWin = new BrowserWindow({
    width: st.width || 1320,
    height: st.height || 840,
    x: st.x, y: st.y,
    minWidth: 900,
    minHeight: 560,
    frame: false,
    show: false,
    icon: ICON,
    title: 'Mail',
    backgroundColor: useMaterial ? '#00000000' : (nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#ffffff'),
    ...(useMaterial ? { backgroundMaterial: 'acrylic' } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });
  if (st.maximized) mainWin.maximize();
  hardenWebContents(mainWin.webContents);
  mainWin.loadFile(path.join(__dirname, 'renderer', 'index.html'), {
    query: { material: useMaterial ? '1' : '0' }
  });
  mainWin.once('ready-to-show', () => mainWin.show());
  const saveState = () => {
    if (!mainWin || mainWin.isDestroyed()) return;
    const maximized = mainWin.isMaximized();
    const b = maximized ? (cfg.windowState || {}) : mainWin.getBounds();
    cfg.windowState = { ...b, maximized };
    saveConfig();
  };
  mainWin.on('close', saveState);
  mainWin.on('maximize', () => send('win:state', { maximized: true }));
  mainWin.on('unmaximize', () => send('win:state', { maximized: false }));
  mainWin.on('focus', () => send('win:focus', true));
  mainWin.on('blur', () => send('win:focus', false));
  mainWin.on('closed', () => { mainWin = null; });
}

function hardenWebContents(wc) {
  wc.setWindowOpenHandler(({ url }) => { openExternalSafe(url); return { action: 'deny' }; });
  wc.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) { e.preventDefault(); openExternalSafe(url); }
  });
  wc.on('will-frame-navigate', (e) => {
    if (!e.isMainFrame) { e.preventDefault(); if (/^https?:|^mailto:/i.test(e.url)) openExternalSafe(e.url); }
  });
  wc.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') wc.toggleDevTools();
  });
}

function openExternalSafe(url) {
  if (/^mailto:/i.test(url)) { openCompose({ mode: 'mailto', url }); return; }
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
}

function send(channel, payload) {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(channel, payload);
}

function openCompose(init) {
  const parent = mainWin;
  let x, y;
  if (parent) {
    const b = parent.getBounds();
    x = b.x + Math.round(b.width / 2 - 360) + composeWins.size * 24;
    y = b.y + 70 + composeWins.size * 24;
  }
  const win = new BrowserWindow({
    width: 760, height: 640, x, y, minWidth: 520, minHeight: 380,
    frame: false, show: false, icon: ICON, title: 'Νέο μήνυμα',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: true
    }
  });
  const id = win.webContents.id;
  composeWins.set(id, { win, init, dirty: false, session: new Map() });
  hardenWebContents(win.webContents);
  win.loadFile(path.join(__dirname, 'renderer', 'compose.html'));
  win.once('ready-to-show', () => win.show());
  win.on('close', async (e) => {
    const c = composeWins.get(id);
    if (!c || !c.dirty || c.forceClose) return;
    e.preventDefault();
    const r = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: ['Αποθήκευση', 'Διαγραφή', 'Ακύρωση'],
      defaultId: 0, cancelId: 2,
      message: 'Θέλετε να αποθηκεύσετε αυτό το μήνυμα ως πρόχειρο;',
      detail: 'Αν δεν το αποθηκεύσετε, οι αλλαγές σας θα χαθούν.'
    });
    if (r.response === 0) win.webContents.send('compose:save-and-close');
    else if (r.response === 1) { c.forceClose = true; win.close(); }
  });
  win.on('closed', () => composeWins.delete(id));
  return win;
}

/* --------------------------------------------------------------------- IMAP */
let imap = null;
let imapConnecting = null;
let status = { state: 'idle', error: null };

function setStatus(state, error = null) {
  status = { state, error, at: Date.now() };
  send('conn:status', status);
}

function imapOptions() {
  const a = cfg.account;
  return {
    host: a.imap.host,
    port: Number(a.imap.port),
    secure: !!a.imap.secure,
    auth: { user: a.username || a.email, pass: getPassword() },
    logger: false,
    clientInfo: { name: 'Mail', version: app.getVersion() },
    connectionTimeout: 30000,
    greetingTimeout: 20000,
    socketTimeout: 10 * 60 * 1000,
    tls: { rejectUnauthorized: !a.imap.allowInsecure }
  };
}

async function getImap() {
  if (!cfg.account) throw new Error('Δεν έχει ρυθμιστεί λογαριασμός');
  if (imap && imap.usable) return imap;
  if (imapConnecting) return imapConnecting;
  imapConnecting = (async () => {
    setStatus('connecting');
    const c = new ImapFlow(imapOptions());
    c.on('error', (err) => console.error('imap error', err && err.message));
    c.on('close', () => { if (imap === c) { imap = null; } });
    try {
      await c.connect();
    } catch (err) {
      setStatus('error', friendlyError(err));
      throw err;
    }
    imap = c;
    setStatus('online');
    return c;
  })();
  try { return await imapConnecting; } finally { imapConnecting = null; }
}

function isConnErr(err) {
  const s = String((err && (err.code || '')) + ' ' + (err && err.message || ''));
  return /NoConnection|ETIMEDOUT|ECONNRESET|EPIPE|closed|Socket|not available|ECONNREFUSED|EHOSTUNREACH|ENOTFOUND/i.test(s);
}

async function withImap(fn) {
  try {
    return await fn(await getImap());
  } catch (err) {
    if (isConnErr(err)) {
      try { imap && imap.close(); } catch { }
      imap = null;
      return await fn(await getImap());
    }
    throw err;
  }
}

async function withMailbox(mbPath, fn, opts = {}) {
  return withImap(async (c) => {
    const lock = await c.getMailboxLock(mbPath, opts);
    try { return await fn(c, c.mailbox); } finally { lock.release(); }
  });
}

function friendlyError(err) {
  if (!err) return 'Άγνωστο σφάλμα';
  const msg = String(err.responseText || err.response || err.message || err);
  if (err.authenticationFailed || /auth|LOGIN failed|credentials|535/i.test(msg)) return 'Λάθος email ή κωδικός πρόσβασης.';
  if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) return 'Ο διακομιστής δεν βρέθηκε. Ελέγξτε τη σύνδεση στο διαδίκτυο.';
  if (/ETIMEDOUT|timeout/i.test(msg)) return 'Λήξη χρόνου σύνδεσης με τον διακομιστή.';
  if (/ECONNREFUSED/i.test(msg)) return 'Ο διακομιστής αρνήθηκε τη σύνδεση (ελέγξτε θύρα/ασφάλεια).';
  if (/certificate|self.signed|CERT/i.test(msg)) return 'Πρόβλημα με το πιστοποιητικό ασφαλείας του διακομιστή.';
  return msg.replace(/^Error:\s*/, '');
}

/* ------------------------------------------------------------------ folders */
const SPECIAL_NAMES = {
  '\\Inbox': 'Εισερχόμενα', '\\Sent': 'Σταλμένα', '\\Drafts': 'Πρόχειρα',
  '\\Junk': 'Ανεπιθύμητα', '\\Trash': 'Κάδος', '\\Archive': 'Αρχειοθέτηση', '\\All': 'Όλα τα μηνύματα'
};
const SPECIAL_ORDER = ['\\Inbox', '\\Drafts', '\\Sent', '\\Junk', '\\Trash', '\\Archive'];
let folderCache = [];

async function listFolders() {
  const list = await withImap((c) => c.list({ statusQuery: { messages: true, unseen: true } }));
  const folders = list.map((f) => {
    let special = f.specialUse || null;
    if (f.path.toUpperCase() === 'INBOX') special = '\\Inbox';
    return {
      path: f.path,
      name: special && SPECIAL_NAMES[special] ? SPECIAL_NAMES[special] : f.name,
      rawName: f.name,
      delimiter: f.delimiter,
      parent: f.parentPath || (f.parent && f.parent.length ? f.parent.join(f.delimiter) : ''),
      special,
      selectable: !(f.flags && (f.flags.has('\\Noselect') || f.flags.has('\\NonExistent'))),
      unseen: f.status ? (f.status.unseen || 0) : 0,
      messages: f.status ? (f.status.messages || 0) : 0
    };
  });
  // keep only first folder per special-use
  const seen = new Set();
  for (const f of folders) {
    if (f.special) { if (seen.has(f.special)) f.special = null, f.name = f.rawName; else seen.add(f.special); }
  }
  folders.sort((a, b) => {
    const ia = a.special ? SPECIAL_ORDER.indexOf(a.special) : 99;
    const ib = b.special ? SPECIAL_ORDER.indexOf(b.special) : 99;
    if (ia !== ib) return (ia < 0 ? 98 : ia) - (ib < 0 ? 98 : ib);
    return a.path.localeCompare(b.path, 'el');
  });
  folderCache = folders;
  return folders;
}

async function specialFolder(use, createName) {
  if (!folderCache.length) await listFolders();
  let f = folderCache.find((x) => x.special === use);
  if (f) return f.path;
  if (!createName) return null;
  const inbox = folderCache.find((x) => x.special === '\\Inbox');
  // some servers require folders under INBOX.
  let p = createName;
  try {
    await withImap((c) => c.mailboxCreate(p));
  } catch (err) {
    if (inbox && inbox.delimiter) {
      p = 'INBOX' + inbox.delimiter + createName;
      try { await withImap((c) => c.mailboxCreate(p)); } catch { }
    }
  }
  await listFolders();
  f = folderCache.find((x) => x.path === p || x.special === use);
  return f ? f.path : p;
}

/* ----------------------------------------------------------------- messages */
function cacheFile(mbPath) {
  const h = crypto.createHash('sha1').update((cfg.account ? cfg.account.email : '') + '|' + mbPath).digest('hex');
  return path.join(CACHE_DIR, h + '.json');
}
const memCache = new Map();
function loadCache(mbPath) {
  if (memCache.has(mbPath)) return memCache.get(mbPath);
  const c = readJSON(cacheFile(mbPath), { uidValidity: null, previews: {}, items: [] });
  memCache.set(mbPath, c);
  return c;
}
const cacheTimers = new Map();
function saveCache(mbPath) {
  if (cacheTimers.has(mbPath)) return;
  cacheTimers.set(mbPath, setTimeout(() => {
    cacheTimers.delete(mbPath);
    const c = memCache.get(mbPath);
    if (!c) return;
    // keep cache bounded
    const keys = Object.keys(c.previews);
    if (keys.length > 6000) {
      keys.map(Number).sort((a, b) => a - b).slice(0, keys.length - 5000).forEach((k) => delete c.previews[k]);
    }
    try { writeJSON(cacheFile(mbPath), c); } catch (e) { console.error(e); }
  }, 1500));
}

function findTextPart(node) {
  let plain = null, html = null;
  (function walk(n) {
    if (!n) return;
    if (n.childNodes && n.childNodes.length) { n.childNodes.forEach(walk); return; }
    const t = (n.type || '').toLowerCase();
    if (n.disposition === 'attachment') return;
    if (t === 'text/plain' && !plain) plain = n;
    else if (t === 'text/html' && !html) html = n;
  })(node);
  const n = plain || html;
  if (!n) return null;
  return {
    part: n.part || '1',
    html: !plain,
    encoding: (n.encoding || '7bit').toLowerCase(),
    charset: (n.parameters && n.parameters.charset) || 'utf-8'
  };
}

function hasAttachments(node) {
  let found = false;
  (function walk(n) {
    if (!n || found) return;
    if (n.childNodes && n.childNodes.length) { n.childNodes.forEach(walk); return; }
    const t = (n.type || '').toLowerCase();
    if (n.disposition === 'attachment') found = true;
    else if (/^application\//.test(t) && t !== 'application/pkcs7-signature' && t !== 'application/pgp-signature') found = true;
  })(node);
  return found;
}

function qpDecode(s) {
  s = s.replace(/=\r?\n/g, '');
  const out = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(s.substr(i + 1, 2))) { out.push(parseInt(s.substr(i + 1, 2), 16)); i += 2; }
    else out.push(s.charCodeAt(i) & 0xff);
  }
  return Buffer.from(out);
}

function decodePart(buf, enc, charset) {
  let b = buf;
  if (enc === 'base64') {
    let s = buf.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, '');
    s = s.slice(0, s.length - (s.length % 4));
    b = Buffer.from(s, 'base64');
  } else if (enc === 'quoted-printable') {
    b = qpDecode(buf.toString('latin1'));
  }
  let text;
  try { text = iconv.encodingExists(charset) ? iconv.decode(b, charset) : b.toString('utf8'); }
  catch { text = b.toString('utf8'); }
  return text.replace(/�+$/, '');
}

function makePreview(text, isHtml) {
  if (isHtml) {
    text = htmlToText(text.replace(/<(style|script|head)[\s\S]*?(<\/\1>|$)/gi, ''), {
      wordwrap: false,
      selectors: [
        { selector: 'a', options: { ignoreHref: true } },
        { selector: 'img', format: 'skip' },
        { selector: 'h1', options: { uppercase: false } },
        { selector: 'h2', options: { uppercase: false } },
        { selector: 'table', format: 'block' }
      ]
    });
  }
  const lines = text.split(/\r?\n/).filter((l) => !/^\s*>/.test(l));
  // stop at reply header
  const out = [];
  for (const l of lines) {
    if (/^(On .+wrote:|Στις .+έγραψε:|-----Original Message-----|-- $)/.test(l.trim())) break;
    out.push(l);
  }
  return out.join(' ').replace(/[​-‍﻿͏­]/g, '').replace(/\s+/g, ' ').trim().slice(0, 240);
}

function safeIso(d) {
  const x = d ? new Date(d) : new Date();
  return isNaN(x) ? new Date().toISOString() : x.toISOString();
}

function summarize(m, mbPath, preview, hasAtt) {
  const e = m.envelope || {};
  const flags = m.flags || new Set();
  return {
    uid: m.uid,
    path: mbPath,
    seen: flags.has('\\Seen'),
    flagged: flags.has('\\Flagged'),
    answered: flags.has('\\Answered'),
    forwarded: flags.has('$Forwarded'),
    draft: flags.has('\\Draft'),
    from: (e.from && e.from[0]) || (e.sender && e.sender[0]) || null,
    to: e.to || [],
    cc: e.cc || [],
    subject: e.subject || '',
    date: safeIso(e.date || m.internalDate),
    received: m.internalDate ? new Date(m.internalDate).toISOString() : null,
    messageId: e.messageId || '',
    size: m.size || 0,
    preview: preview || '',
    hasAtt: !!hasAtt
  };
}

async function fetchSummaries(c, mbPath, uids, uidValidity) {
  if (!uids.length) return [];
  const cache = loadCache(mbPath);
  if (String(cache.uidValidity) !== String(uidValidity)) {
    cache.uidValidity = String(uidValidity); cache.previews = {}; cache.items = [];
  }
  const raw = [];
  for await (const m of c.fetch(uids.join(','), {
    uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true, size: true
  }, { uid: true })) raw.push(m);

  const need = new Map(); // partKey -> [{uid, info}]
  for (const m of raw) {
    if (cache.previews[m.uid]) continue;
    const info = findTextPart(m.bodyStructure);
    const hasAtt = hasAttachments(m.bodyStructure);
    if (!info) { cache.previews[m.uid] = { p: '', a: hasAtt }; continue; }
    if (!need.has(info.part)) need.set(info.part, []);
    need.get(info.part).push({ uid: m.uid, info, hasAtt });
  }
  for (const [key, arr] of need) {
    const byUid = new Map(arr.map((x) => [x.uid, x]));
    try {
      for await (const m of c.fetch(arr.map((x) => x.uid).join(','), {
        uid: true, bodyParts: [{ key, maxLength: 3000 }]
      }, { uid: true })) {
        const x = byUid.get(m.uid);
        if (!x || !m.bodyParts) continue;
        let buf = null;
        for (const [, v] of m.bodyParts) { buf = v; break; }
        if (!buf) continue;
        let text = '';
        try { text = makePreview(decodePart(buf, x.info.encoding, x.info.charset), x.info.html); } catch { }
        cache.previews[m.uid] = { p: text, a: x.hasAtt };
      }
    } catch (err) { console.error('preview fetch', err.message); }
    for (const x of arr) if (!cache.previews[x.uid]) cache.previews[x.uid] = { p: '', a: x.hasAtt };
  }
  const items = raw.map((m) => {
    const pv = cache.previews[m.uid] || {};
    return summarize(m, mbPath, pv.p, pv.a);
  });
  items.sort((a, b) => b.uid - a.uid);
  for (const it of items) addContacts([it.from, ...(it.to || []), ...(it.cc || [])]);
  saveCache(mbPath);
  return items;
}

function buildSearch(q) {
  const crit = {};
  if (q.unseen) crit.seen = false;
  if (q.flagged) crit.flagged = true;
  if (q.text) {
    const t = q.text;
    crit.or = [{ subject: t }, { from: t }, { to: t }, { body: t }];
  }
  if (!Object.keys(crit).length) crit.all = true;
  return crit;
}

async function listMessages({ path: mbPath, beforeUid, limit = 60, query }) {
  return withMailbox(mbPath, async (c, mb) => {
    let crit = query ? buildSearch(query) : { all: true };
    if (beforeUid) crit = { ...crit, uid: `1:${Math.max(1, beforeUid - 1)}` };
    if (beforeUid === 1) return { items: [], hasMore: false, total: mb.exists };
    let uids = mb.exists ? (await c.search(crit, { uid: true })) || [] : [];
    uids = uids.filter((u) => !beforeUid || u < beforeUid).sort((a, b) => a - b);
    const page = uids.slice(-limit);
    const items = await fetchSummaries(c, mbPath, page, mb.uidValidity);
    if (!beforeUid && !query) {
      const cache = loadCache(mbPath);
      cache.items = items.slice(0, 80);
      cache.total = mb.exists;
      saveCache(mbPath);
    }
    return { items, hasMore: uids.length > limit, total: query ? uids.length : mb.exists, uidValidity: String(mb.uidValidity) };
  }, { readOnly: false });
}

async function listFlagged() {
  if (!folderCache.length) await listFolders();
  const paths = folderCache.filter((f) => f.selectable && !['\\Trash', '\\Junk'].includes(f.special)).map((f) => f.path);
  const all = [];
  for (const p of paths) {
    try {
      const r = await listMessages({ path: p, query: { flagged: true }, limit: 200 });
      all.push(...r.items);
    } catch (e) { console.error('flagged', p, e.message); }
  }
  all.sort((a, b) => new Date(b.date) - new Date(a.date));
  return { items: all, hasMore: false, total: all.length };
}

/* --------------------------------------------------------- message content */
const parsedCache = new Map(); // key path|uid -> parsed result
const attStore = new Map(); // key -> {filename, contentType, content}
let attBytes = 0;
function storeAttachment(key, a) {
  if (attStore.has(key)) return;
  attStore.set(key, a);
  attBytes += a.content.length;
  while (attBytes > 300 * 1024 * 1024 && attStore.size > 1) {
    const [k, v] = attStore.entries().next().value;
    attStore.delete(k); attBytes -= v.content.length;
  }
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function addrList(v) {
  if (!v) return [];
  const arr = Array.isArray(v) ? v : [v];
  const out = [];
  for (const x of arr) for (const a of (x.value || [])) {
    if (a.group) a.group.forEach((g) => out.push({ name: g.name || '', address: g.address || '' }));
    else out.push({ name: a.name || '', address: a.address || '' });
  }
  return out;
}

async function getMessage({ path: mbPath, uid, markSeen = true }) {
  const key = mbPath + '|' + uid;
  let res = parsedCache.get(key);
  if (!res) {
    const msg = await withMailbox(mbPath, async (c) => {
      const m = await c.fetchOne(String(uid), { uid: true, source: true, flags: true }, { uid: true });
      if (!m) throw new Error('Το μήνυμα δεν βρέθηκε (ίσως διαγράφηκε).');
      return m;
    });
    const parsed = await simpleParser(msg.source, { skipImageLinks: true, keepCidLinks: true });
    let html = parsed.html || '';
    const attachments = [];
    (parsed.attachments || []).forEach((a, i) => {
      const akey = key + '|' + i;
      storeAttachment(akey, { filename: a.filename || ('συνημμένο-' + (i + 1)), contentType: a.contentType, content: a.content });
      let usedInline = false;
      if (a.cid && html) {
        const re = new RegExp('cid:' + a.cid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
        if (re.test(html)) {
          usedInline = true;
          html = html.replace(re, `data:${a.contentType};base64,${a.content.toString('base64')}`);
        }
      }
      if (!usedInline) {
        attachments.push({ key: akey, filename: a.filename || ('συνημμένο-' + (i + 1)), size: a.size || a.content.length, contentType: a.contentType });
      }
    });
    const hasHtml = !!html;
    res = {
      path: mbPath, uid,
      subject: parsed.subject || '',
      from: addrList(parsed.from),
      to: addrList(parsed.to),
      cc: addrList(parsed.cc),
      bcc: addrList(parsed.bcc),
      replyTo: addrList(parsed.replyTo),
      date: (parsed.date || new Date()).toISOString(),
      messageId: parsed.messageId || '',
      inReplyTo: parsed.inReplyTo || '',
      references: Array.isArray(parsed.references) ? parsed.references : (parsed.references ? [parsed.references] : []),
      html: hasHtml ? html : (parsed.textAsHtml || ''),
      isPlain: !hasHtml,
      text: parsed.text || '',
      attachments,
      flags: [...(msg.flags || [])]
    };
    parsedCache.set(key, res);
    if (parsedCache.size > 40) parsedCache.delete(parsedCache.keys().next().value);
  }
  if (markSeen && cfg.settings.markReadOnOpen && !res.flags.includes('\\Seen')) {
    try {
      await withMailbox(mbPath, (c) => c.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true }));
      res.flags.push('\\Seen');
    } catch (e) { console.error(e); }
  }
  return res;
}

/* -------------------------------------------------------------- operations */
function uidSet(uids) { return uids.map((u) => (typeof u === 'string' && /[:*]/.test(u)) ? u : Number(u)).join(','); }

async function setFlags({ path: mbPath, uids, add = [], remove = [] }) {
  await withMailbox(mbPath, async (c) => {
    if (add.length) await c.messageFlagsAdd(uidSet(uids), add, { uid: true });
    if (remove.length) await c.messageFlagsRemove(uidSet(uids), remove, { uid: true });
  });
  for (const u of uids) {
    const p = parsedCache.get(mbPath + '|' + u);
    if (p) { p.flags = p.flags.filter((f) => !remove.includes(f)); add.forEach((f) => { if (!p.flags.includes(f)) p.flags.push(f); }); }
  }
  return true;
}

async function moveMessages({ path: mbPath, uids, dest }) {
  if (mbPath === dest) return true;
  await withMailbox(mbPath, (c) => c.messageMove(uidSet(uids), dest, { uid: true }));
  for (const u of uids) parsedCache.delete(mbPath + '|' + u);
  return true;
}

async function deleteMessages({ path: mbPath, uids }) {
  const trash = await specialFolder('\\Trash', 'Trash');
  if (!trash || trash === mbPath) {
    await withMailbox(mbPath, (c) => c.messageDelete(uidSet(uids), { uid: true }));
  } else {
    await moveMessages({ path: mbPath, uids, dest: trash });
  }
  return true;
}

async function archiveMessages({ path: mbPath, uids }) {
  const dest = await specialFolder('\\Archive', 'Archive');
  return moveMessages({ path: mbPath, uids, dest });
}

async function junkMessages({ path: mbPath, uids, notJunk }) {
  let dest;
  if (notJunk) dest = 'INBOX';
  else dest = await specialFolder('\\Junk', 'Junk');
  try { await setFlags({ path: mbPath, uids, add: [notJunk ? '$NotJunk' : '$Junk'], remove: [notJunk ? '$Junk' : '$NotJunk'] }); } catch { }
  return moveMessages({ path: mbPath, uids, dest });
}

async function emptyFolder({ path: mbPath }) {
  await withMailbox(mbPath, (c) => c.messageDelete('1:*'));
  return true;
}

/* --------------------------------------------------------------------- SMTP */
function smtpTransport(account = cfg.account, pass = getPassword()) {
  const s = account.smtp;
  const port = Number(s.port);
  return nodemailer.createTransport({
    host: s.host,
    port,
    secure: s.security === 'ssl',
    requireTLS: s.security === 'starttls',
    ignoreTLS: s.security === 'none',
    auth: { user: account.username || account.email, pass },
    connectionTimeout: 30000,
    tls: { rejectUnauthorized: !s.allowInsecure }
  });
}

function domainOf(email) { return (email.split('@')[1] || 'localhost').toLowerCase(); }

function buildMail(d, session) {
  const a = cfg.account;
  const attachments = [];
  for (const att of d.attachments || []) {
    if (att.kind === 'file') attachments.push({ filename: att.name, path: att.path });
    else if (att.kind === 'cached') {
      const s = (session && session.get(att.key)) || attStore.get(att.key);
      if (s) attachments.push({ filename: s.filename, content: s.content, contentType: s.contentType });
    }
  }
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="font-family: -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif; font-size: 14px; line-height: 1.45;">${d.html || ''}</body></html>`;
  const text = htmlToText(d.html || '', { wordwrap: 78, selectors: [{ selector: 'img', format: 'skip' }] });
  return {
    from: { name: a.name || '', address: a.email },
    to: d.to || '', cc: d.cc || '', bcc: d.bcc || '',
    subject: d.subject || '',
    html, text, attachments,
    inReplyTo: d.inReplyTo || undefined,
    references: d.references && d.references.length ? d.references : undefined,
    messageId: d.messageId || `<${crypto.randomUUID()}@${domainOf(a.email)}>`,
    date: new Date(),
    headers: { 'X-Mailer': 'Mail for Windows' }
  };
}

function compileRaw(mail, keepBcc) {
  const comp = new MailComposer(mail).compile();
  comp.keepBcc = !!keepBcc;
  return new Promise((res, rej) => comp.build((err, buf) => err ? rej(err) : res(buf)));
}

async function sendMessage(d, session) {
  const mail = buildMail(d, session);
  const tr = smtpTransport();
  await tr.sendMail(mail);
  tr.close();
  const tasks = [];
  if (cfg.settings.saveSentCopy) {
    tasks.push((async () => {
      const raw = await compileRaw(mail, true);
      const sent = await specialFolder('\\Sent', 'Sent');
      await withImap((c) => c.append(sent, raw, ['\\Seen']));
    })());
  }
  if (d.draftRef) tasks.push(withMailbox(d.draftRef.path, (c) => c.messageDelete(String(d.draftRef.uid), { uid: true })).catch(() => { }));
  if (d.replyRef) {
    const flag = d.replyRef.kind === 'forward' ? '$Forwarded' : '\\Answered';
    tasks.push(setFlags({ path: d.replyRef.path, uids: [d.replyRef.uid], add: [flag] }).catch(() => { }));
  }
  const results = await Promise.allSettled(tasks);
  addContacts(nodemailer_parseAll([d.to, d.cc, d.bcc]));
  const failed = results.find((r) => r.status === 'rejected');
  return { ok: true, warning: failed ? 'Το μήνυμα στάλθηκε, αλλά δεν αποθηκεύτηκε αντίγραφο στα Σταλμένα.' : null };
}

function nodemailer_parseAll(list) {
  const addressparser = require('nodemailer/lib/addressparser');
  const out = [];
  for (const s of list) if (s) addressparser(s).forEach((a) => { if (a.address) out.push(a); });
  return out;
}

async function saveDraft(d, session) {
  const mail = buildMail(d, session);
  const raw = await compileRaw(mail, true);
  const drafts = await specialFolder('\\Drafts', 'Drafts');
  const r = await withImap((c) => c.append(drafts, raw, ['\\Draft', '\\Seen']));
  if (d.draftRef) {
    await withMailbox(d.draftRef.path, (c) => c.messageDelete(String(d.draftRef.uid), { uid: true })).catch(() => { });
  }
  return { path: drafts, uid: r && r.uid ? r.uid : null };
}

/* ---------------------------------------------------------- compose helpers */
function fmtAddr(a) { return a.name ? `${a.name} <${a.address}>` : a.address; }
function fmtAddrHtml(a) { return escapeHtml(a.name ? `${a.name} <${a.address}>` : a.address); }
function greekDate(iso) {
  const d = new Date(iso);
  return d.toLocaleDateString('el-GR', { day: 'numeric', month: 'long', year: 'numeric' }) + ', στις ' +
    d.toLocaleTimeString('el-GR', { hour: '2-digit', minute: '2-digit', hour12: false });
}
function stripBody(html) {
  const m = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html);
  let b = m ? m[1] : html;
  return b.replace(/<script[\s\S]*?<\/script>/gi, '');
}

async function buildComposeInit(init) {
  const a = cfg.account || {};
  const me = (a.email || '').toLowerCase();
  const base = {
    mode: init.mode, to: '', cc: '', bcc: '', subject: '', html: '', attachments: [],
    from: { name: a.name, address: a.email }, signature: cfg.settings.signature || ''
  };
  if (init.mode === 'new') return { ...base, to: init.to || '' };
  if (init.mode === 'mailto') {
    try {
      const u = new URL(init.url);
      return { ...base, to: decodeURIComponent(u.pathname), subject: u.searchParams.get('subject') || '', cc: u.searchParams.get('cc') || '', html: escapeHtml(u.searchParams.get('body') || '').replace(/\n/g, '<br>') };
    } catch { return base; }
  }
  const m = await getMessage({ path: init.path, uid: init.uid, markSeen: false });
  const quoteHeader = `Στις ${greekDate(m.date)}, ο/η ${fmtAddrHtml(m.from[0] || { address: '' })} έγραψε:`;
  const bodyHtml = stripBody(m.html);
  if (init.mode === 'draft') {
    return {
      ...base, signature: '',
      to: m.to.map(fmtAddr).join(', '), cc: m.cc.map(fmtAddr).join(', '), bcc: m.bcc.map(fmtAddr).join(', '),
      subject: m.subject, html: bodyHtml,
      inReplyTo: m.inReplyTo, references: m.references,
      attachments: m.attachments.map((x) => ({ kind: 'cached', key: x.key, name: x.filename, size: x.size })),
      draftRef: { path: init.path, uid: init.uid }
    };
  }
  if (init.mode === 'reply' || init.mode === 'replyAll') {
    const primary = (m.replyTo.length ? m.replyTo : m.from);
    let to = [...primary];
    let cc = [];
    if (init.mode === 'replyAll') {
      to = [...to, ...m.to];
      cc = [...m.cc];
    }
    const uniq = (arr, exclude = new Set()) => {
      const s = new Set(exclude); const out = [];
      for (const x of arr) { const k = (x.address || '').toLowerCase(); if (!k || s.has(k)) continue; s.add(k); out.push(x); }
      return out;
    };
    // when replying to own sent message, keep original recipients
    let toList = uniq(to, new Set([me]));
    if (!toList.length) toList = uniq(m.to);
    const ccList = uniq(cc, new Set([me, ...toList.map((x) => x.address.toLowerCase())]));
    const subj = /^(re|απ|ΑΠ|Απ)\s*:/i.test(m.subject) ? m.subject : 'Re: ' + m.subject;
    return {
      ...base,
      to: toList.map(fmtAddr).join(', '), cc: ccList.map(fmtAddr).join(', '),
      subject: subj,
      inReplyTo: m.messageId,
      references: [...(m.references || []), m.messageId].filter(Boolean),
      quote: `<div><br></div><div class="quote-header">${quoteHeader}</div><br><blockquote type="cite">${bodyHtml}</blockquote>`,
      replyRef: { path: init.path, uid: init.uid, kind: 'reply' }
    };
  }
  if (init.mode === 'forward') {
    const subj = /^(fwd?|πρθ|ΠΡΘ)\s*:/i.test(m.subject) ? m.subject : 'Fwd: ' + m.subject;
    const hdr = [
      `<b>Από:</b> ${m.from.map(fmtAddrHtml).join(', ')}`,
      `<b>Θέμα:</b> ${escapeHtml(m.subject)}`,
      `<b>Ημερομηνία:</b> ${escapeHtml(greekDate(m.date))}`,
      `<b>Προς:</b> ${m.to.map(fmtAddrHtml).join(', ')}`,
      m.cc.length ? `<b>Κοιν.:</b> ${m.cc.map(fmtAddrHtml).join(', ')}` : ''
    ].filter(Boolean).join('<br>');
    return {
      ...base, subject: subj,
      attachments: m.attachments.map((x) => ({ kind: 'cached', key: x.key, name: x.filename, size: x.size })),
      quote: `<div><br></div><div class="quote-header">Αρχή προωθημένου μηνύματος:</div><br><blockquote type="cite"><div class="fwd-header">${hdr}</div><br>${bodyHtml}</blockquote>`,
      replyRef: { path: init.path, uid: init.uid, kind: 'forward' }
    };
  }
  return base;
}

/* -------------------------------------------------------------------- IDLE */
let idleClient = null;
let idleTimer = null;
let lastInboxUid = 0;
let idleStopped = false;

async function startIdle() {
  stopIdle();
  idleStopped = false;
  if (!cfg.account) return;
  const c = new ImapFlow(imapOptions());
  idleClient = c;
  let changeTimer = null;
  const changed = () => {
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => send('mailbox:changed', { path: 'INBOX' }), 700);
  };
  c.on('exists', (d) => { if (d.count > d.prevCount) checkNewMail(c); changed(); });
  c.on('expunge', changed);
  c.on('flags', changed);
  c.on('error', (e) => console.error('idle error', e && e.message));
  c.on('close', () => {
    if (idleClient === c) {
      idleClient = null;
      if (!idleStopped) idleTimer = setTimeout(startIdle, 20000);
    }
  });
  try {
    await c.connect();
    await c.mailboxOpen('INBOX');
    lastInboxUid = (c.mailbox.uidNext || 1) - 1;
  } catch (e) {
    console.error('idle connect', e.message);
    try { c.close(); } catch { }
  }
}

function stopIdle() {
  idleStopped = true;
  clearTimeout(idleTimer);
  if (idleClient) { try { idleClient.close(); } catch { } idleClient = null; }
}

let checking = false;
async function checkNewMail(c) {
  if (checking) return;
  checking = true;
  try {
    const items = [];
    for await (const m of c.fetch(`${lastInboxUid + 1}:*`, { uid: true, envelope: true, flags: true }, { uid: true })) {
      if (m.uid > lastInboxUid) items.push(m);
    }
    for (const m of items) lastInboxUid = Math.max(lastInboxUid, m.uid);
    const fresh = items.filter((m) => !(m.flags && m.flags.has('\\Seen')));
    if (cfg.settings.notifications && Notification.isSupported() && fresh.length) {
      if (fresh.length > 3) {
        const n = new Notification({ title: 'Mail', body: `${fresh.length} νέα μηνύματα`, icon: ICON });
        n.on('click', () => focusMain());
        n.show();
      } else {
        for (const m of fresh) {
          const f = m.envelope.from && m.envelope.from[0];
          const n = new Notification({
            title: f ? (f.name || f.address) : 'Νέο μήνυμα',
            body: m.envelope.subject || '(Χωρίς θέμα)',
            icon: ICON, silent: false
          });
          n.on('click', () => { focusMain(); send('select-message', { path: 'INBOX', uid: m.uid }); });
          n.show();
        }
      }
    }
    if (items.length) send('mail:new', { path: 'INBOX', count: fresh.length });
  } catch (e) { console.error('checkNewMail', e.message); }
  finally { checking = false; }
}

function focusMain() {
  if (!mainWin) createMainWindow();
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show(); mainWin.focus();
}

/* --------------------------------------------------------------------- IPC */
function handle(ch, fn) {
  ipcMain.handle(ch, async (e, arg) => {
    try { return { ok: true, data: await fn(arg, e) }; }
    catch (err) {
      console.error(ch, err);
      return { ok: false, error: friendlyError(err) };
    }
  });
}

handle('account:get', () => publicAccount());
handle('account:save', async (d) => {
  const account = {
    name: d.name.trim(),
    email: d.email.trim(),
    username: (d.username || d.email).trim(),
    imap: { host: d.imap.host.trim(), port: Number(d.imap.port), secure: !!d.imap.secure },
    smtp: { host: d.smtp.host.trim(), port: Number(d.smtp.port), security: d.smtp.security }
  };
  const pass = d.password || (cfg.account ? getPassword() : '');
  // test IMAP
  const test = new ImapFlow({
    host: account.imap.host, port: account.imap.port, secure: account.imap.secure,
    auth: { user: account.username, pass }, logger: false, connectionTimeout: 25000, greetingTimeout: 20000
  });
  try { await test.connect(); await test.logout(); }
  catch (err) { const e = new Error('IMAP: ' + friendlyError(err)); throw e; }
  // test SMTP
  const tr = smtpTransport(account, pass);
  try { await tr.verify(); }
  catch (err) { throw new Error('SMTP: ' + friendlyError(err)); }
  finally { tr.close(); }
  const changedAccount = !cfg.account || cfg.account.email !== account.email;
  cfg.account = { ...account, password: encryptPassword(pass) };
  if (changedAccount) { memCache.clear(); parsedCache.clear(); }
  saveConfig();
  try { imap && imap.close(); } catch { }
  imap = null; folderCache = [];
  startIdle();
  return publicAccount();
});
handle('account:remove', async () => {
  stopIdle();
  try { imap && imap.logout(); } catch { }
  imap = null; folderCache = [];
  delete cfg.account; saveConfig();
  memCache.clear(); parsedCache.clear();
  try { for (const f of fs.readdirSync(CACHE_DIR)) fs.unlinkSync(path.join(CACHE_DIR, f)); } catch { }
  return true;
});
handle('settings:get', () => cfg.settings);
handle('settings:set', (s) => { cfg.settings = { ...cfg.settings, ...s }; saveConfig(); return cfg.settings; });
handle('status:get', () => status);

handle('folders:list', () => listFolders());
handle('folders:create', async ({ name, parent }) => {
  const f = parent ? folderCache.find((x) => x.path === parent) : null;
  const p = f ? f.path + (f.delimiter || '/') + name : name;
  await withImap((c) => c.mailboxCreate(p));
  return listFolders();
});
handle('folders:rename', async ({ path: p, name }) => {
  const f = folderCache.find((x) => x.path === p);
  const np = f && f.parent ? f.parent + f.delimiter + name : name;
  await withImap((c) => c.mailboxRename(p, np));
  return listFolders();
});
handle('folders:delete', async ({ path: p }) => {
  const r = await dialog.showMessageBox(mainWin, {
    type: 'warning', buttons: ['Διαγραφή', 'Ακύρωση'], defaultId: 1, cancelId: 1,
    message: `Διαγραφή του φακέλου «${p}»;`, detail: 'Όλα τα μηνύματα του φακέλου θα διαγραφούν οριστικά.'
  });
  if (r.response !== 0) return null;
  await withImap((c) => c.mailboxDelete(p));
  return listFolders();
});
handle('folders:empty', async ({ path: p, name }) => {
  const r = await dialog.showMessageBox(mainWin, {
    type: 'warning', buttons: ['Διαγραφή', 'Ακύρωση'], defaultId: 1, cancelId: 1,
    message: `Οριστική διαγραφή όλων των μηνυμάτων από «${name}»;`, detail: 'Δεν μπορείτε να αναιρέσετε αυτή την ενέργεια.'
  });
  if (r.response !== 0) return false;
  await emptyFolder({ path: p });
  return true;
});

handle('messages:cached', ({ path: p }) => {
  const c = loadCache(p);
  return { items: c.items || [], total: c.total || 0 };
});
handle('messages:list', (q) => q.path === '__flagged__' ? listFlagged() : listMessages(q));
handle('message:get', (q) => getMessage(q));
handle('messages:flags', (q) => setFlags(q));
handle('messages:move', (q) => moveMessages(q));
handle('messages:delete', (q) => deleteMessages(q));
handle('messages:archive', (q) => archiveMessages(q));
handle('messages:junk', (q) => junkMessages(q));

handle('attachment:save', async ({ key }) => {
  const a = attStore.get(key);
  if (!a) throw new Error('Το συνημμένο δεν είναι πλέον διαθέσιμο. Ανοίξτε ξανά το μήνυμα.');
  const r = await dialog.showSaveDialog(mainWin, { defaultPath: path.join(app.getPath('downloads'), a.filename) });
  if (r.canceled || !r.filePath) return false;
  fs.writeFileSync(r.filePath, a.content);
  shell.showItemInFolder(r.filePath);
  return true;
});
handle('attachment:saveAll', async ({ keys }) => {
  const r = await dialog.showOpenDialog(mainWin, { properties: ['openDirectory', 'createDirectory'], defaultPath: app.getPath('downloads') });
  if (r.canceled || !r.filePaths[0]) return false;
  for (const k of keys) {
    const a = attStore.get(k);
    if (a) fs.writeFileSync(uniquePath(path.join(r.filePaths[0], safeName(a.filename))), a.content);
  }
  shell.openPath(r.filePaths[0]);
  return true;
});
function safeName(n) { return String(n).replace(/[\\/:*?"<>|]/g, '_'); }
function uniquePath(p) {
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(p), base = p.slice(0, -ext.length || undefined);
  for (let i = 2; ; i++) { const q = `${base} (${i})${ext}`; if (!fs.existsSync(q)) return q; }
}
handle('attachment:open', async ({ key }) => {
  const a = attStore.get(key);
  if (!a) throw new Error('Το συνημμένο δεν είναι πλέον διαθέσιμο.');
  const dir = path.join(app.getPath('temp'), 'mail-attachments', crypto.randomBytes(4).toString('hex'));
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, safeName(a.filename));
  fs.writeFileSync(f, a.content);
  const err = await shell.openPath(f);
  if (err) throw new Error(err);
  return true;
});

handle('compose:open', (init) => { openCompose(init); return true; });
handle('compose:init', async (_, e) => {
  const c = composeWins.get(e.sender.id);
  if (!c) return null;
  const data = await buildComposeInit(c.init || { mode: 'new' });
  // snapshot attachments for this compose session
  for (const a of data.attachments || []) {
    if (a.kind === 'cached' && attStore.has(a.key)) c.session.set(a.key, attStore.get(a.key));
  }
  return data;
});
handle('compose:dirty', (dirty, e) => { const c = composeWins.get(e.sender.id); if (c) c.dirty = !!dirty; return true; });
handle('compose:send', async (d, e) => {
  const c = composeWins.get(e.sender.id);
  const r = await sendMessage(d, c && c.session);
  if (c) { c.dirty = false; c.forceClose = true; }
  send('mailbox:changed', { path: '*' });
  return r;
});
handle('compose:saveDraft', async (d, e) => {
  const c = composeWins.get(e.sender.id);
  const r = await saveDraft(d, c && c.session);
  if (c) c.dirty = false;
  send('mailbox:changed', { path: r.path });
  return r;
});
handle('compose:pickFiles', async (_, e) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  const r = await dialog.showOpenDialog(w, { properties: ['openFile', 'multiSelections'] });
  if (r.canceled) return [];
  return r.filePaths.map(fileInfo);
});
handle('compose:fileInfo', (paths) => paths.map(fileInfo));
function fileInfo(p) {
  const st = fs.statSync(p);
  return { kind: 'file', path: p, name: path.basename(p), size: st.size };
}
handle('contacts:search', (q) => {
  q = String(q || '').toLowerCase();
  if (!q) return [];
  return Object.values(contacts)
    .filter((c) => c.address.toLowerCase().includes(q) || (c.name || '').toLowerCase().includes(q))
    .sort((a, b) => b.n - a.n).slice(0, 8);
});

handle('message:print', async ({ html }) => {
  const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false } });
  await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  return new Promise((res) => w.webContents.print({}, (ok) => { w.destroy(); res(ok); }));
});

handle('menu:popup', (items, e) => new Promise((resolve) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  let chosen = null;
  const build = (arr) => arr.map((it) => it.type === 'separator' ? { type: 'separator' } : ({
    label: it.label, enabled: it.enabled !== false, type: it.checked !== undefined ? 'checkbox' : 'normal', checked: !!it.checked,
    submenu: it.submenu ? build(it.submenu) : undefined,
    click: it.submenu ? undefined : () => { chosen = it.id; }
  }));
  const menu = Menu.buildFromTemplate(build(items));
  menu.popup({ window: w, callback: () => setTimeout(() => resolve(chosen), 0) });
}));

handle('win:action', (action, e) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w) return false;
  if (action === 'close') w.close();
  else if (action === 'minimize') w.minimize();
  else if (action === 'maximize') w.isMaximized() ? w.unmaximize() : w.maximize();
  return w.isMaximized();
});
handle('win:badge', ({ count, dataUrl }) => {
  if (!mainWin) return false;
  if (process.platform === 'win32') {
    if (count > 0 && dataUrl) mainWin.setOverlayIcon(nativeImage.createFromDataURL(dataUrl), `${count} μη αναγνωσμένα`);
    else mainWin.setOverlayIcon(null, '');
  } else app.setBadgeCount(count || 0);
  return true;
});
handle('open:external', (url) => { openExternalSafe(url); return true; });
handle('app:info', () => ({ version: app.getVersion(), platform: process.platform, dark: nativeTheme.shouldUseDarkColors }));
handle('app:relaunch', () => { app.relaunch(); app.exit(0); });

/* ------------------------------------------------------------ auto-update */
let updater = null;
let updateState = { state: 'idle' };
function setUpdate(s) { updateState = s; send('update:status', s); }
function initUpdater() {
  if (!app.isPackaged) { updateState = { state: 'dev' }; return; }
  try {
    updater = require('electron-updater').autoUpdater;
  } catch (e) { console.error('updater', e); return; }
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.on('checking-for-update', () => setUpdate({ state: 'checking' }));
  updater.on('update-not-available', () => setUpdate({ state: 'none' }));
  updater.on('update-available', (i) => setUpdate({ state: 'available', version: i.version }));
  updater.on('download-progress', (p) => setUpdate({ state: 'downloading', version: updateState.version, percent: p.percent }));
  updater.on('update-downloaded', (i) => {
    setUpdate({ state: 'ready', version: i.version });
    if (Notification.isSupported()) {
      const n = new Notification({ title: 'Mail', body: `Η έκδοση ${i.version} είναι έτοιμη. Κάντε επανεκκίνηση για εγκατάσταση.`, icon: ICON });
      n.on('click', () => updater.quitAndInstall());
      n.show();
    }
  });
  updater.on('error', (err) => setUpdate({ state: 'error', error: 'Αποτυχία ελέγχου ενημερώσεων: ' + ((err && err.message) || err).toString().split('\n')[0] }));
  setTimeout(() => updater.checkForUpdates().catch(() => { }), 8000);
  setInterval(() => updater.checkForUpdates().catch(() => { }), 4 * 60 * 60 * 1000);
}
handle('update:check', async () => {
  if (!updater) { setUpdate({ state: 'dev' }); return updateState; }
  if (updateState.state === 'ready' || updateState.state === 'downloading') { send('update:status', updateState); return updateState; }
  await updater.checkForUpdates();
  return updateState;
});
handle('update:install', () => { if (updater) setImmediate(() => updater.quitAndInstall(false, true)); return true; });
handle('update:state', () => updateState);

/* --------------------------------------------------------------- lifecycle */
app.on('second-instance', () => focusMain());
app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  createMainWindow();
  if (cfg.account) startIdle();
  initUpdater();
  mainWin.webContents.on('did-finish-load', () => send('update:status', updateState));
});
app.on('window-all-closed', () => {
  stopIdle();
  try { imap && imap.logout(); } catch { }
  app.quit();
});
