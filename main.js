'use strict';
const {
  app, BrowserWindow, ipcMain, safeStorage, shell, dialog, Notification,
  Menu, nativeTheme, nativeImage, screen, Tray, session, clipboard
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
const { parseTnef } = require('./tnef');

if (process.env.MAIL_USER_DATA) app.setPath('userData', process.env.MAIL_USER_DATA);
const log = require('electron-log/main');
log.initialize();
log.transports.file.maxSize = 5 * 1024 * 1024;
console.error = (...a) => log.error(...a);
console.warn = (...a) => log.warn(...a);
process.on('uncaughtException', (e) => log.error('uncaught', e));
process.on('unhandledRejection', (e) => log.error('unhandled', e));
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
  translucentSidebar: true,
  conversations: true,
  sendDelay: 5,
  runInBackground: true,
  startWithWindows: false,
  showAuthWarnings: true,
  offlineScope: 'smart',
  offlineSkipTrash: true,
  rules: []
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
if ((cfg.settingsVersion || 1) < 2) { if (cfg.settings.offlineScope === 'all') cfg.settings.offlineScope = 'smart'; cfg.settingsVersion = 2; }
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
  mainWin.on('close', (e) => {
    saveState();
    if (cfg.settings.runInBackground && cfg.account && !app.isQuitting && tray) {
      e.preventDefault();
      mainWin.hide();
      if (!cfg.trayHintShown && Notification.isSupported()) {
        cfg.trayHintShown = true; saveConfig();
        new Notification({ title: 'Mail', body: 'Το Mail συνεχίζει να λειτουργεί στο παρασκήνιο για να σας ειδοποιεί για νέα μηνύματα. Κλείσιμο από το εικονίδιο στη γραμμή εργασιών.', icon: ICON }).show();
      }
    }
  });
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
    if (input.type !== 'keyDown') return;
    if (input.key === 'F12') wc.toggleDevTools();
    if (input.control && (input.key === '=' || input.key === '+')) { wc.setZoomLevel(Math.min(4, wc.getZoomLevel() + 0.5)); e.preventDefault(); }
    if (input.control && input.key === '-') { wc.setZoomLevel(Math.max(-3, wc.getZoomLevel() - 0.5)); e.preventDefault(); }
    if (input.control && input.key === '0') { wc.setZoomLevel(0); e.preventDefault(); }
  });
  wc.on('context-menu', (e, p) => {
    const items = [];
    if (p.misspelledWord) {
      for (const sug of p.dictionarySuggestions.slice(0, 6)) items.push({ label: sug, click: () => wc.replaceMisspelling(sug) });
      if (!p.dictionarySuggestions.length) items.push({ label: 'Καμία πρόταση', enabled: false });
      items.push({ label: 'Προσθήκη στο λεξικό', click: () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord) });
      items.push({ type: 'separator' });
    }
    if (p.linkURL && /^(https?|mailto):/i.test(p.linkURL)) {
      items.push({ label: 'Άνοιγμα συνδέσμου', click: () => openExternalSafe(p.linkURL) });
      items.push({ label: 'Αντιγραφή συνδέσμου', click: () => clipboard.writeText(p.linkURL.replace(/^mailto:/i, '')) });
      items.push({ type: 'separator' });
    }
    if (p.isEditable) {
      items.push({ label: 'Αναίρεση', role: 'undo', enabled: p.editFlags.canUndo });
      items.push({ label: 'Επανάληψη', role: 'redo', enabled: p.editFlags.canRedo });
      items.push({ type: 'separator' });
      items.push({ label: 'Αποκοπή', role: 'cut', enabled: p.editFlags.canCut });
      items.push({ label: 'Αντιγραφή', role: 'copy', enabled: p.editFlags.canCopy });
      items.push({ label: 'Επικόλληση', role: 'paste', enabled: p.editFlags.canPaste });
      items.push({ label: 'Επικόλληση ως απλό κείμενο', role: 'pasteAndMatchStyle', enabled: p.editFlags.canPaste });
      items.push({ label: 'Επιλογή όλων', role: 'selectAll' });
    } else if (p.selectionText) {
      items.push({ label: 'Αντιγραφή', role: 'copy' });
      items.push({ label: `Αναζήτηση στο Google για «${p.selectionText.slice(0, 24)}${p.selectionText.length > 24 ? '…' : ''}»`, click: () => shell.openExternal('https://www.google.com/search?q=' + encodeURIComponent(p.selectionText)) });
    } else if (p.mediaType === 'image' && p.srcURL && p.srcURL.startsWith('data:')) {
      items.push({ label: 'Αντιγραφή εικόνας', click: () => wc.copyImageAt(p.x, p.y) });
    }
    if (!items.length) return;
    while (items.length && items[items.length - 1].type === 'separator') items.pop();
    Menu.buildFromTemplate(items).popup({ window: BrowserWindow.fromWebContents(wc) });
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

// Separate IMAP connections so that one slow task never blocks another:
//  ops  – lists, flags, moves, folders
//  body – opening the message the user clicked (highest priority)
//  sync – background download of messages for offline use
function makeConn(name, { reportStatus = false } = {}) {
  let client = null, connecting = null;
  const get = async () => {
    if (!cfg.account) throw new Error('Δεν έχει ρυθμιστεί λογαριασμός');
    if (client && client.usable) return client;
    if (connecting) return connecting;
    connecting = (async () => {
      if (reportStatus) setStatus('connecting');
      const c = new ImapFlow(imapOptions());
      c.on('error', (err) => console.error(`imap[${name}] error`, err && err.message));
      c.on('close', () => { if (client === c) client = null; });
      try { await c.connect(); }
      catch (err) { if (reportStatus) setStatus('error', friendlyError(err)); throw err; }
      client = c;
      if (reportStatus) setStatus('online');
      return c;
    })();
    try { return await connecting; } finally { connecting = null; }
  };
  const run = async (fn) => {
    try { return await fn(await get()); }
    catch (err) {
      if (isConnErr(err)) {
        try { client && client.close(); } catch { }
        client = null;
        return await fn(await get());
      }
      throw err;
    }
  };
  const withBox = (mbPath, fn, opts = {}) => run(async (c) => {
    const lock = await c.getMailboxLock(mbPath, opts);
    try { return await fn(c, c.mailbox); } finally { lock.release(); }
  });
  const close = () => { try { client && client.logout().catch(() => { }); } catch { } client = null; };
  return { get, run, withBox, close, get client() { return client; } };
}
const opsConn = makeConn('ops', { reportStatus: true });
const bodyConn = makeConn('body');
const syncConn = makeConn('sync');

function isConnErr(err) {
  const s = String((err && (err.code || '')) + ' ' + (err && err.message || ''));
  return /NoConnection|ETIMEDOUT|ECONNRESET|EPIPE|closed|Socket|not available|ECONNREFUSED|EHOSTUNREACH|ENOTFOUND|Connection not available/i.test(s);
}
const withImap = (fn) => opsConn.run(fn);
const withMailbox = (mbPath, fn, opts) => opsConn.withBox(mbPath, fn, opts);
function closeAllConns() { opsConn.close(); bodyConn.close(); syncConn.close(); }

function withTimeout(promise, ms, msg) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(msg)), ms); })]).finally(() => clearTimeout(t));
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

const folderStatus = readJSON(path.join(USER, 'folder-status.json'), {});
let folderStatusTimer = null;
function saveFolderStatus() {
  clearTimeout(folderStatusTimer);
  folderStatusTimer = setTimeout(() => { try { writeJSON(path.join(USER, 'folder-status.json'), folderStatus); } catch { } }, 2000);
}
function applyStatus(f) {
  const st = folderStatus[f.path];
  if (st) { f.unseen = st.unseen || 0; f.messages = st.messages || 0; }
  return f;
}

async function listFolders({ extra = [] } = {}) {
  const list = await withImap((c) => c.list());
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
      unseen: 0,
      messages: 0
    };
  });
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
  // live STATUS only for the folders that matter right now; the rest come from the background sync
  const live = new Set(folders.filter((f) => f.selectable && (f.special === '\\Inbox' || f.special === '\\Drafts' || extra.includes(f.path) || !folderStatus[f.path])).map((f) => f.path));
  const firstRun = !Object.keys(folderStatus).length;
  for (const p of live) {
    if (firstRun && live.size > 6 && !folders.find((f) => f.path === p && (f.special === '\\Inbox' || f.special === '\\Drafts' || extra.includes(p)))) continue;
    try {
      const st = await withImap((c) => c.status(p, { messages: true, unseen: true }));
      folderStatus[p] = { messages: st.messages || 0, unseen: st.unseen || 0 };
    } catch (e) { console.error('status', p, e.message); }
  }
  saveFolderStatus();
  folders.forEach(applyStatus);
  folderCache = folders;
  return folders;
}

async function refreshAllStatuses(conn) {
  const changed = {};
  for (const f of folderCache.filter((x) => x.selectable)) {
    try {
      const st = await conn.run((c) => c.status(f.path, { messages: true, unseen: true }));
      const v = { messages: st.messages || 0, unseen: st.unseen || 0 };
      const old = folderStatus[f.path];
      folderStatus[f.path] = v;
      applyStatus(f);
      if (!old || old.messages !== v.messages || old.unseen !== v.unseen) changed[f.path] = v;
    } catch (e) { console.error('status-all', f.path, e.message); }
  }
  saveFolderStatus();
  if (Object.keys(changed).length) send('folders:status', changed);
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
  if (!c.summaries || c.v !== 2) { c.summaries = {}; c.v = 2; }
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
    if (keys.length > 60000) {
      keys.map(Number).sort((a, b) => a - b).slice(0, keys.length - 50000).forEach((k) => delete c.previews[k]);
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

function attachmentNames(node) {
  const out = [];
  (function walk(n) {
    if (!n) return;
    if (n.childNodes && n.childNodes.length) { n.childNodes.forEach(walk); return; }
    const name = (n.dispositionParameters && n.dispositionParameters.filename) || (n.parameters && n.parameters.name);
    if (name && !/^image\d{3}\.(png|jpe?g|gif)$/i.test(name)) out.push(name);
  })(node);
  return out.slice(0, 20);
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
    inReplyTo: e.inReplyTo || '',
    size: m.size || 0,
    preview: preview || '',
    hasAtt: !!hasAtt,
    atts: attachmentNames(m.bodyStructure)
  };
}

function uidRanges(uids) {
  const a = [...new Set(uids.map(Number))].sort((x, y) => x - y);
  const out = [];
  for (let i = 0; i < a.length; i++) {
    let j = i;
    while (j + 1 < a.length && a[j + 1] === a[j] + 1) j++;
    out.push(j > i ? `${a[i]}:${a[j]}` : String(a[i]));
    i = j;
  }
  return out.join(',');
}

function cacheFor(mbPath, uidValidity) {
  const cache = loadCache(mbPath);
  if (uidValidity != null && String(cache.uidValidity) !== String(uidValidity)) {
    cache.uidValidity = String(uidValidity); cache.previews = {}; cache.items = []; cache.summaries = {};
  }
  return cache;
}

function applyFlags(sum, flags) {
  sum.seen = flags.has('\\Seen'); sum.flagged = flags.has('\\Flagged'); sum.answered = flags.has('\\Answered');
  sum.forwarded = flags.has('$Forwarded'); sum.draft = flags.has('\\Draft');
}

async function fetchSummaries(c, mbPath, uids, uidValidity) {
  if (!uids.length) return [];
  const cache = cacheFor(mbPath, uidValidity);
  const known = uids.filter((u) => cache.summaries[u]);
  const unknown = uids.filter((u) => !cache.summaries[u]);
  const gone = new Set();
  if (known.length) {
    const back = new Set();
    for await (const m of c.fetch(uidRanges(known), { uid: true, flags: true }, { uid: true })) {
      back.add(m.uid);
      const sum = cache.summaries[m.uid];
      if (sum && m.flags) applyFlags(sum, m.flags);
    }
    for (const u of known) if (!back.has(u)) { gone.add(u); delete cache.summaries[u]; }
  }
  if (unknown.length) {
    const raw = [];
    for await (const m of c.fetch(uidRanges(unknown), {
      uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true, size: true
    }, { uid: true })) raw.push(m);
    const need = new Map();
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
        for await (const m of c.fetch(uidRanges(arr.map((x) => x.uid)), { uid: true, bodyParts: [{ key, maxLength: 3000 }] }, { uid: true })) {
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
    for (const m of raw) {
      const pv = cache.previews[m.uid] || {};
      const sum = summarize(m, mbPath, pv.p, pv.a);
      cache.summaries[m.uid] = sum;
      addContacts([sum.from, ...(sum.to || []), ...(sum.cc || [])]);
    }
  }
  saveCache(mbPath);
  return uids.filter((u) => !gone.has(u)).map((u) => cache.summaries[u]).filter(Boolean).sort((a, b) => b.uid - a.uid);
}

function buildSearch(q, withBody) {
  const crit = {};
  if (q.unseen) crit.seen = false;
  if (q.flagged) crit.flagged = true;
  if (q.text) {
    const t = q.text;
    crit.or = withBody ? [{ subject: t }, { from: t }, { to: t }, { body: t }] : [{ subject: t }, { from: t }, { to: t }];
  }
  if (!Object.keys(crit).length) crit.all = true;
  return crit;
}

async function uidsBySeq(c, from, to) {
  if (to < from || to < 1) return [];
  const out = [];
  for await (const m of c.fetch(`${Math.max(1, from)}:${to}`, { uid: true })) out.push(m.uid);
  return out;
}

async function listMessages({ path: mbPath, beforeUid, limit = 60, query }) {
  if (beforeUid === 1) return { items: [], hasMore: false, total: 0 };
  return withMailbox(mbPath, async (c, mb) => {
    let uids, hasMore, total;
    if (query && query.text) {
      const idx = loadIndex(mbPath, String(mb.uidValidity));
      cacheFor(mbPath, mb.uidValidity);
      const local = searchLocal(mbPath, query.text);
      let server = [];
      if (!idx.complete && !query.localOnly) {
        // messages not stored locally: also ask the server (exact words)
        try { server = (await withTimeout(c.search(buildSearch({ text: query.text }, true), { uid: true }), 20000, 'timeout')) || []; }
        catch (e) { console.error('server search', e.message); }
      }
      uids = [...new Set([...local, ...server])].sort((a, b) => a - b);
      uids = uids.slice(-Math.max(limit, 300));
      total = uids.length; hasMore = false;
    } else if (query) {
      let crit = buildSearch(query, false);
      if (beforeUid) crit = { ...crit, uid: `1:${Math.max(1, beforeUid - 1)}` };
      const all = mb.exists ? ((await c.search(crit, { uid: true })) || []).sort((a, b) => a - b) : [];
      uids = all.slice(-limit); hasMore = all.length > limit; total = all.length;
    } else {
      // newest messages by sequence number: no need to ask the server for the whole list
      let end = mb.exists;
      if (beforeUid) {
        const seqs = (await c.search({ uid: String(beforeUid) })) || [];
        if (seqs.length) end = seqs[0] - 1;
        else {
          const lower = (await c.search({ uid: `1:${beforeUid - 1}` })) || [];
          end = lower.length ? Math.max(...lower) : 0;
        }
      }
      uids = await uidsBySeq(c, end - limit + 1, end);
      hasMore = end - limit > 0; total = mb.exists;
    }
    let items = await fetchSummaries(c, mbPath, uids, mb.uidValidity);
    if (query && query.text) {
      if (query.unseen) items = items.filter((m) => !m.seen);
      if (query.flagged) items = items.filter((m) => m.flagged);
      total = items.length;
    }
    if (!beforeUid && !query) {
      const cache = loadCache(mbPath);
      cache.items = items.slice(0, 80);
      cache.total = mb.exists;
      saveCache(mbPath);
      folderStatus[mbPath] = { ...(folderStatus[mbPath] || {}), messages: mb.exists };
    }
    return { items, hasMore, total, uidValidity: String(mb.uidValidity) };
  });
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

async function loadSource(mbPath, uid) {
  const cache = loadCache(mbPath);
  if (cache.uidValidity) {
    const f = bodyFile(mbPath, cache.uidValidity, uid);
    try {
      const source = await fs.promises.readFile(f);
      const sum = cache.summaries[uid];
      const flags = new Set();
      if (sum) { if (sum.seen) flags.add('\\Seen'); if (sum.flagged) flags.add('\\Flagged'); if (sum.answered) flags.add('\\Answered'); if (sum.draft) flags.add('\\Draft'); }
      else flags.add('\\Seen');
      return { source, flags, fromDisk: true };
    } catch { }
  }
  const m = await withTimeout(bodyConn.withBox(mbPath, async (c, mb) => {
    const r = await c.fetchOne(String(uid), { uid: true, source: true, flags: true }, { uid: true });
    if (!r) throw new Error('Το μήνυμα δεν βρέθηκε (ίσως διαγράφηκε ή μετακινήθηκε).');
    r.uidValidity = String(mb.uidValidity);
    return r;
  }), 120000, 'Ο διακομιστής αργεί να απαντήσει. Δοκιμάστε ξανά.');
  try {
    const f = bodyFile(mbPath, m.uidValidity, uid);
    await fs.promises.mkdir(path.dirname(f), { recursive: true });
    await fs.promises.writeFile(f, m.source);
  } catch (e) { console.error('body save', e.message); }
  return { source: m.source, flags: m.flags || new Set() };
}

async function getMessage({ path: mbPath, uid, markSeen = true }) {
  const key = mbPath + '|' + uid;
  let res = parsedCache.get(key);
  if (!res) {
    const msg = await loadSource(mbPath, uid);
    const parsed = await simpleParser(msg.source, { skipImageLinks: true, keepCidLinks: true });
    let html = parsed.html || '';
    const attachments = [];
    // Expand Outlook winmail.dat and forwarded messages so their files show up as normal attachments.
    const expanded = [];
    for (const a of parsed.attachments || []) {
      const ct = String(a.contentType || '').toLowerCase();
      if (ct === 'application/ms-tnef' || ct === 'application/vnd.ms-tnef' || /^winmail\.dat$/i.test(a.filename || '')) {
        const inner = parseTnef(a.content);
        if (inner.length) { inner.forEach((x) => expanded.push({ ...x, size: x.content.length, origin: 'winmail.dat' })); continue; }
      }
      expanded.push(a);
      if (ct === 'message/rfc822') {
        try {
          const fwd = await simpleParser(a.content, { skipImageLinks: true });
          if (!a.filename) a.filename = (fwd.subject || 'Προωθημένο μήνυμα').slice(0, 80) + '.eml';
          for (const x of fwd.attachments || []) if (!x.related) expanded.push({ ...x, origin: 'προωθημένο μήνυμα' });
        } catch { }
      }
    }
    expanded.forEach((a, i) => {
      const akey = key + '|' + i;
      const fname = a.filename || ('συνημμένο-' + (i + 1));
      storeAttachment(akey, { filename: fname, contentType: a.contentType, content: a.content });
      let usedInline = false;
      if (a.cid && html) {
        const re = new RegExp('cid:' + a.cid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
        if (re.test(html)) {
          usedInline = true;
          html = html.replace(re, `data:${a.contentType};base64,${a.content.toString('base64')}`);
        }
      }
      if (!usedInline) {
        const isImg = /^image\/(png|jpe?g|gif|webp|bmp)$/i.test(a.contentType || '') && a.content.length < 6 * 1024 * 1024;
        attachments.push({ key: akey, filename: fname, size: a.size || a.content.length, contentType: a.contentType, origin: a.origin || null,
          thumb: isImg ? `data:${a.contentType};base64,${a.content.toString('base64')}` : null, risky: RISKY_EXT.test(fname) });
      }
    });
    // Files mentioned in the text as <name.pdf> but not attached (removed by the sender's mail program on reply/forward)
    const have = new Set(attachments.map((x) => normText(x.filename)));
    const missingAtts = [];
    for (const m of String(parsed.text || '').matchAll(/<([^<>\r\n]{1,150}\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|csv|txt|jpe?g|png|heic|tiff?|msg|eml|odt|ods))>/gi)) {
      const name = m[1].trim().replace(/^.*[\\/]/, '');
      if (/^image\d{3}\.(png|jpe?g|gif)$/i.test(name)) continue;
      if (have.has(normText(name)) || missingAtts.some((x) => normText(x) === normText(name))) continue;
      missingAtts.push(name);
    }
    const hasHtml = !!html;
    const rawHeader = (k) => parsed.headerLines.filter((h) => h.key === k).map((h) => h.line.replace(/\r?\n[ \t]+/g, ' ').replace(/^[^:]+:\s*/, ''));
    const auth = parseAuth(rawHeader('authentication-results').join('\n'), addrList(parsed.from)[0]);
    let unsub = null;
    const lu = rawHeader('list-unsubscribe')[0];
    if (lu) {
      const links = [...lu.matchAll(/<([^>]+)>/g)].map((m) => m[1].trim());
      const post = /One-Click/i.test(rawHeader('list-unsubscribe-post')[0] || '');
      unsub = { http: links.find((l) => /^https:/i.test(l)) || links.find((l) => /^http:/i.test(l)) || null, mailto: links.find((l) => /^mailto:/i.test(l)) || null, oneClick: post };
      if (!unsub.http && !unsub.mailto) unsub = null;
    }
    const priority = parsed.priority || 'normal';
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
      auth, unsub, priority, missingAtts,
      list: rawHeader('list-id').length > 0,
      flags: [...(msg.flags || [])]
    };
    parsedCache.set(key, res);
    if (parsedCache.size > 40) parsedCache.delete(parsedCache.keys().next().value);
  }
  const sum = loadCache(mbPath).summaries[uid];
  if (markSeen && cfg.settings.markReadOnOpen && (!res.flags.includes('\\Seen') || (sum && !sum.seen))) {
    res.flags.includes('\\Seen') || res.flags.push('\\Seen');
    if (sum) { sum.seen = true; saveCache(mbPath); }
    bodyConn.withBox(mbPath, (c) => c.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true })).catch((e) => console.error('markSeen', e.message));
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
  const sc = loadCache(mbPath);
  for (const u of uids) {
    const sm = sc.summaries[u];
    if (sm) {
      const fl = new Set([...(sm.seen ? ['\\Seen'] : []), ...(sm.flagged ? ['\\Flagged'] : []), ...(sm.answered ? ['\\Answered'] : []), ...(sm.forwarded ? ['$Forwarded'] : []), ...(sm.draft ? ['\\Draft'] : [])]);
      add.forEach((f) => fl.add(f)); remove.forEach((f) => fl.delete(f));
      applyFlags(sm, fl);
    }
    const p = parsedCache.get(mbPath + '|' + u);
    if (p) { p.flags = p.flags.filter((f) => !remove.includes(f)); add.forEach((f) => { if (!p.flags.includes(f)) p.flags.push(f); }); }
  }
  return true;
}

async function moveMessages({ path: mbPath, uids, dest }) {
  if (mbPath === dest) return { dest, uids: [] };
  const r = await withMailbox(mbPath, (c) => c.messageMove(uidSet(uids), dest, { uid: true }));
  for (const u of uids) parsedCache.delete(mbPath + '|' + u);
  startSync(8000);
  let newUids = [];
  if (r && r.uidMap) newUids = uids.map((u) => r.uidMap.get(Number(u))).filter(Boolean);
  return { dest, uids: newUids };
}

async function deleteMessages({ path: mbPath, uids }) {
  const trash = await specialFolder('\\Trash', 'Trash');
  if (!trash || trash === mbPath) {
    await withMailbox(mbPath, (c) => c.messageDelete(uidSet(uids), { uid: true }));
    return { dest: null, uids: [] };
  }
  return moveMessages({ path: mbPath, uids, dest: trash });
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
  const inbox = folderCache.find((f) => f.special === '\\Inbox');
  return moveMessages({ path: mbPath, uids, dest: notJunk && inbox ? inbox.path : dest });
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
  let body = d.html || '';
  body = body.replace(/(<img\b[^>]*?\bsrc=["'])data:(image\/[a-z0-9.+-]+);base64,([^"']+)(["'])/gi, (m0, pre, type, b64, post) => {
    const cid = crypto.randomUUID() + '@mail';
    attachments.push({ cid, content: Buffer.from(b64, 'base64'), contentType: type, filename: 'image.' + (type.split('/')[1] || 'png').replace('jpeg', 'jpg'), contentDisposition: 'inline' });
    return pre + 'cid:' + cid + post;
  });
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="font-family: -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif; font-size: 14px; line-height: 1.45;">${body}</body></html>`;
  const text = htmlToText(d.html || '', { wordwrap: 78, selectors: [{ selector: 'img', format: 'skip' }] });
  const headers = { 'X-Mailer': 'Mail for Windows' };
  if (d.receipt) headers['Disposition-Notification-To'] = a.email;
  return {
    from: { name: a.name || '', address: a.email },
    to: d.to || '', cc: d.cc || '', bcc: d.bcc || '',
    subject: d.subject || '',
    html, text, attachments,
    inReplyTo: d.inReplyTo || undefined,
    references: d.references && d.references.length ? d.references : undefined,
    messageId: d.messageId || `<${crypto.randomUUID()}@${domainOf(a.email)}>`,
    date: new Date(),
    priority: d.priority === 'high' ? 'high' : (d.priority === 'low' ? 'low' : 'normal'),
    headers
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
  try { await tr.sendMail(mail); } finally { tr.close(); }
  addContacts(nodemailer_parseAll([d.to, d.cc, d.bcc]));
  // Housekeeping runs in the background so "sent" is reported the moment the server accepted the mail.
  (async () => {
    const tasks = [];
    if (cfg.settings.saveSentCopy) {
      tasks.push((async () => {
        const raw = await compileRaw(mail, true);
        const sent = await specialFolder('\\Sent', 'Sent');
        await bodyConn.run((c) => c.append(sent, raw, ['\\Seen']));
      })());
    }
    if (d.draftRef) tasks.push(bodyConn.withBox(d.draftRef.path, (c) => c.messageDelete(String(d.draftRef.uid), { uid: true })).catch(() => { }));
    if (d.replyRef) {
      const flag = d.replyRef.kind === 'forward' ? '$Forwarded' : '\\Answered';
      tasks.push(bodyConn.withBox(d.replyRef.path, (c) => c.messageFlagsAdd(String(d.replyRef.uid), [flag], { uid: true })).catch(() => { }));
    }
    const results = await Promise.allSettled(tasks);
    if (results.some((r) => r.status === 'rejected')) {
      console.error('post-send', results.filter((r) => r.status === 'rejected').map((r) => r.reason && r.reason.message));
      send('send:warning', { warning: 'Το μήνυμα στάλθηκε, αλλά δεν αποθηκεύτηκε αντίγραφο στα Σταλμένα.' });
    }
    send('mailbox:changed', { path: '*' });
  })();
  return { ok: true, warning: null };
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



/* ------------------------------------------------- offline store & index */
const BODY_DIR = path.join(USER, 'bodies');
const INDEX_DIR = path.join(USER, 'index');
fs.mkdirSync(INDEX_DIR, { recursive: true });
const sha = (x) => crypto.createHash('sha1').update(String(x)).digest('hex');
function acctKey() { return sha(cfg.account ? cfg.account.email : '').slice(0, 12); }
function bodyFile(mbPath, uidv, uid) { return path.join(BODY_DIR, acctKey(), sha(mbPath).slice(0, 16), String(uidv), uid + '.eml'); }

function normText(t) {
  return String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/ς/g, 'σ');
}
const indexMem = new Map();
function indexFile(mbPath) { return path.join(INDEX_DIR, acctKey() + '-' + sha(mbPath).slice(0, 16) + '.json'); }
function loadIndex(mbPath, uidv) {
  let idx = indexMem.get(mbPath);
  if (!idx) { idx = readJSON(indexFile(mbPath), { uidValidity: null, complete: false, docs: {} }); indexMem.set(mbPath, idx); }
  if (uidv != null && String(idx.uidValidity) !== String(uidv)) {
    idx.uidValidity = String(uidv); idx.docs = {}; idx.complete = false;
  }
  return idx;
}
const indexTimers = new Map();
function saveIndex(mbPath, now) {
  const write = () => { indexTimers.delete(mbPath); const idx = indexMem.get(mbPath); if (idx) try { writeJSON(indexFile(mbPath), idx); } catch (e) { console.error('index save', e.message); } };
  clearTimeout(indexTimers.get(mbPath));
  if (now) return write();
  indexTimers.set(mbPath, setTimeout(write, 4000));
}
const STOPWORDS = new Set(('και την τον το τα τη του της των τις σας μας σου μου για με σε στο στη στην στον στα στις στους απο ειναι να θα η ο οι ενα μια ενας που δεν μη ως αν οτι' +
  ' the and of to a an in for on at is are be with from by or this that').split(' '));
function tokenize(t) {
  const out = [];
  for (let w of normText(t).split(/[^\p{L}\p{N}@._-]+/u)) {
    w = w.replace(/^[._@-]+|[._@-]+$/g, '');
    if (w.length < 2) continue;
    out.push(w);
    // also index the parts of e-mail addresses, domains and dashed words: manos@athos.gr -> manos, athos, gr
    if (/[@._-]/.test(w)) for (const part of w.split(/[@._-]+/)) if (part.length > 1) out.push(part);
  }
  return out;
}
function editDist(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, k) => k);
  for (let x = 1; x <= a.length; x++) {
    const cur = [x];
    let rowMin = x;
    for (let y = 1; y <= b.length; y++) {
      cur[y] = Math.min(prev[y] + 1, cur[y - 1] + 1, prev[y - 1] + (a[x - 1] === b[y - 1] ? 0 : 1));
      if (x > 1 && y > 1 && a[x - 1] === b[y - 2] && a[x - 2] === b[y - 1]) cur[y] = Math.min(cur[y], prev[y - 2] + 1); // swapped letters
      if (cur[y] < rowMin) rowMin = cur[y];
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
const vocabMem = new Map(); // path -> { sig, vocab: Map(word -> Set(uid)) }
function getVocab(mbPath) {
  const idx = loadIndex(mbPath);
  const cache = loadCache(mbPath);
  const sameV = String(idx.uidValidity) === String(cache.uidValidity);
  const sig = Object.keys(idx.docs).length + ':' + Object.keys(cache.summaries).length + ':' + idx.uidValidity;
  const hit = vocabMem.get(mbPath);
  if (hit && hit.sig === sig) return hit.vocab;
  const vocab = new Map();
  const add = (uid, text) => { for (const w of tokenize(text)) { let set = vocab.get(w); if (!set) vocab.set(w, set = new Set()); set.add(uid); } };
  for (const [uid, d] of Object.entries(idx.docs)) add(Number(uid), `${d.f} ${d.t} ${d.s} ${d.a || ''} ${d.x}`);
  if (sameV || !idx.uidValidity) {
    for (const [uid, m] of Object.entries(cache.summaries)) {
      if (idx.docs[uid] && idx.docs[uid].x) { if (m.atts && m.atts.length && !idx.docs[uid].a) add(Number(uid), m.atts.join(' ')); continue; }
      add(Number(uid), `${addrText([m.from])} ${addrText([...(m.to || []), ...(m.cc || [])])} ${m.subject} ${(m.atts || []).join(' ')} ${m.preview}`);
    }
  }
  vocabMem.set(mbPath, { sig, vocab });
  return vocab;
}
// Accent/case-insensitive, typo-tolerant search over everything stored locally for a folder.
function searchLocal(mbPath, q) {
  let terms = [...new Set(tokenize(q))];
  const strong = terms.filter((t) => !STOPWORDS.has(t));
  if (strong.length) terms = strong;
  if (!terms.length) return [];
  const vocab = getVocab(mbPath);
  let result = null;
  for (const t of terms.sort((a, b) => b.length - a.length)) {
    const maxD = t.length >= 8 ? 2 : (t.length >= 5 ? 1 : 0);
    const hits = new Set();
    for (const [w, uids] of vocab) {
      const ok = t.length >= 3 ? w.includes(t) : w === t;
      if (ok || (maxD && Math.abs(w.length - t.length) <= maxD && editDist(w, t, maxD) <= maxD)) {
        for (const u of uids) if (!result || result.has(u)) hits.add(u);
      }
    }
    result = hits;
    if (!result.size) break;
  }
  return result ? [...result] : [];
}
function addrText(list) { return (list || []).filter(Boolean).map((a) => `${a.name || ''} ${a.address || ''}`).join(' '); }

/* ------------------------------------------------------ background sync */
const MAX_SYNC_SIZE = 30 * 1024 * 1024;
const sync = { state: 'idle', done: 0, total: 0, folder: '', paused: !!cfg.syncPaused, error: null, at: null };
let syncRunning = false, syncAgain = false, syncTimer = null, syncStop = false, syncEmitTimer = null;
function emitSync(force) {
  if (force) { clearTimeout(syncEmitTimer); syncEmitTimer = null; send('sync:progress', { ...sync }); return; }
  if (syncEmitTimer) return;
  syncEmitTimer = setTimeout(() => { syncEmitTimer = null; send('sync:progress', { ...sync }); }, 250);
}
function startSync(delay = 2000) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => runSync().catch((e) => console.error('sync', e)), delay);
}
function stopSync() { syncStop = true; clearTimeout(syncTimer); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function syncFolders() {
  const skip = cfg.settings.offlineSkipTrash !== false ? ['\\Trash', '\\Junk'] : [];
  const order = ['\\Inbox', '\\Sent', '\\Drafts', '\\Archive'];
  return folderCache.filter((f) => f.selectable && !skip.includes(f.special)).sort((a, b) => {
    const ia = order.indexOf(a.special), ib = order.indexOf(b.special);
    return (ia < 0 ? 9 : ia) - (ib < 0 ? 9 : ib);
  });
}

async function runSync() {
  if (syncRunning) { syncAgain = true; return; }
  if (!cfg.account) return;
  syncRunning = true; syncStop = false; syncAgain = false;
  const scope = cfg.settings.offlineScope || 'all';
  try {
    if (!folderCache.length) await listFolders();
    sync.error = null;
    if (scope === 'none' || sync.paused) { await refreshAllStatuses(syncConn); return; }
    const smart = scope === 'smart';
    const since = scope === 'all' || smart ? null : new Date(Date.now() - Number(scope) * 86400000);
    const folders = smart ? syncFolders().filter((f) => ['\\Inbox', '\\Sent', '\\Drafts'].includes(f.special)) : syncFolders();
    const smartLimit = (f) => (f.special === '\\Inbox' ? 150 : 40);
    // quick estimate from known folder sizes so the bar can show "remaining" right away
    const est = new Map();
    for (const f of folders) {
      const st = folderStatus[f.path];
      const idx = loadIndex(f.path);
      est.set(f.path, smart ? 0 : (st && !since ? Math.max(0, (st.messages || 0) - Object.keys(idx.docs).length) : 0));
    }
    sync.done = 0; sync.total = [...est.values()].reduce((a, b) => a + b, 0);
    sync.state = 'downloading'; sync.folder = folders[0] ? folders[0].name : ''; emitSync(true);
    for (const f of folders) {
      if (syncStop || sync.paused) return;
      sync.folder = f.name; emitSync();
      let r;
      try {
        r = await syncConn.withBox(f.path, async (c, mb) => {
          let uids;
          if (smart) uids = await uidsBySeq(c, mb.exists - smartLimit(f) + 1, mb.exists);
          else uids = mb.exists ? ((await c.search(since ? { since } : { all: true }, { uid: true })) || []) : [];
          return { uids, uidv: String(mb.uidValidity), exists: mb.exists };
        }, { readOnly: true });
      } catch (e) { console.error('sync plan', f.path, e.message); sync.total -= est.get(f.path); continue; }
      folderStatus[f.path] = { ...(folderStatus[f.path] || {}), messages: r.exists };
      const idx = loadIndex(f.path, r.uidv);
      const onServer = new Set(r.uids);
      let pruned = false;
      if (!since && !smart) for (const k of Object.keys(idx.docs)) {
        if (!onServer.has(Number(k))) { delete idx.docs[k]; pruned = true; fs.promises.unlink(bodyFile(f.path, r.uidv, k)).catch(() => { }); }
      }
      const missing = r.uids.filter((u) => !idx.docs[u]).sort((a, b) => b - a);
      sync.total += missing.length - est.get(f.path);
      emitSync();
      if (!missing.length) { idx.complete = !since && !smart; saveIndex(f.path, pruned); continue; }
      const cache = cacheFor(f.path, r.uidv);
      for (let i = 0; i < missing.length; i += 12) {
        if (syncStop || sync.paused) { saveIndex(f.path, true); return; }
        const batch = missing.slice(i, i + 12);
        const got = [];
        await syncConn.withBox(f.path, async (c) => {
          const big = new Set();
          for await (const m of c.fetch(uidRanges(batch), { uid: true, size: true }, { uid: true })) if (m.size > MAX_SYNC_SIZE) big.add(m.uid);
          const small = batch.filter((u) => !big.has(u));
          if (small.length) {
            for await (const m of c.fetch(uidRanges(small), { uid: true, source: true, envelope: true, flags: true, internalDate: true, bodyStructure: true, size: true }, { uid: true })) got.push(m);
          }
          if (big.size) {
            for await (const m of c.fetch(uidRanges([...big]), { uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true, size: true }, { uid: true })) got.push(m);
          }
        }, { readOnly: true });
        for (const m of got) {
          let text = '';
          if (m.source) {
            try {
              const fpath = bodyFile(f.path, r.uidv, m.uid);
              await fs.promises.mkdir(path.dirname(fpath), { recursive: true });
              await fs.promises.writeFile(fpath, m.source);
              const parsed = await simpleParser(m.source, { skipHtmlToText: false, skipImageLinks: true, skipTextToHtml: true });
              text = parsed.text || '';
            } catch (e) { console.error('sync store', e.message); }
          }
          const e = m.envelope || {};
          idx.docs[m.uid] = { f: addrText(e.from), t: addrText([...(e.to || []), ...(e.cc || [])]), s: e.subject || '', a: attachmentNames(m.bodyStructure).join(' '), x: text.replace(/\s+/g, ' ').slice(0, 4000) };
          if (!cache.summaries[m.uid]) {
            const hasAtt = hasAttachments(m.bodyStructure);
            const pv = cache.previews[m.uid] || { p: makePreview(text, false), a: hasAtt };
            cache.previews[m.uid] = pv;
            cache.summaries[m.uid] = summarize(m, f.path, pv.p, pv.a);
          } else if (m.flags) applyFlags(cache.summaries[m.uid], m.flags);
        }
        for (const u of batch) if (!idx.docs[u]) idx.docs[u] = { f: '', t: '', s: '', x: '' };
        sync.done += batch.length;
        emitSync();
        saveIndex(f.path); saveCache(f.path);
        await sleep(40);
      }
      idx.complete = !since && !smart;
      saveIndex(f.path, true);
    }
    sync.state = 'checking'; sync.folder = ''; emitSync(true);
    await refreshAllStatuses(syncConn);
  } catch (e) {
    console.error('sync failed', e);
    sync.error = friendlyError(e);
    syncAgain = false;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => runSync().catch(() => { }), 60000);
  } finally {
    syncRunning = false;
    if (!sync.error) { sync.state = 'idle'; sync.at = Date.now(); }
    sync.folder = '';
    emitSync(true);
    if (syncAgain) startSync(1500);
    else if (!sync.error) { clearTimeout(syncTimer); syncTimer = setTimeout(() => runSync().catch(() => { }), 10 * 60 * 1000); }
  }
}

function dirSize(dir) {
  let n = 0;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p2 = path.join(dir, e.name);
      if (e.isDirectory()) n += dirSize(p2); else { try { n += fs.statSync(p2).size; } catch { } }
    }
  } catch { }
  return n;
}

/* ------------------------------------------------------- authentication */
function parseAuth(raw, from) {
  if (!raw) return null;
  const first = raw.split('\n')[0];
  const get = (k) => { const m = new RegExp('\\b' + k + '\\s*=\\s*([a-z]+)', 'i').exec(first); return m ? m[1].toLowerCase() : null; };
  const spf = get('spf'), dkim = get('dkim'), dmarc = get('dmarc');
  let verdict = 'none';
  if (dmarc === 'pass' || dkim === 'pass' || spf === 'pass') verdict = 'pass';
  if (dmarc === 'fail' || (spf === 'fail' && dkim !== 'pass') || (dkim === 'fail' && spf !== 'pass' && dmarc !== 'pass')) verdict = 'fail';
  return { spf, dkim, dmarc, verdict };
}

/* --------------------------------------------------------------- outbox */
const OUTBOX_FILE = path.join(USER, 'outbox.json');
const OUTBOX_DIR = path.join(USER, 'outbox-files');
fs.mkdirSync(OUTBOX_DIR, { recursive: true });
let outbox = readJSON(OUTBOX_FILE, []).map((o) => ({ ...o, sending: false }));
let outboxTimer = null;
function publicOutbox() {
  return outbox.map((o) => ({ id: o.id, at: o.at, kind: o.kind, error: o.error || null, sending: !!o.sending,
    to: o.data.to, cc: o.data.cc, subject: o.data.subject, html: o.data.html, attachments: (o.data.attachments || []).map((a) => ({ name: a.name, size: a.size })) }));
}
function saveOutbox() { writeJSON(OUTBOX_FILE, outbox.map(({ sending, ...o }) => o)); send('outbox:changed', publicOutbox()); }
function cleanupOutboxFiles(o) {
  for (const a of o.data.attachments || []) if (a.temp) { try { fs.unlinkSync(a.path); } catch { } }
}
async function queueSend(d, sessionMap, at, kind) {
  const data = { ...d, attachments: [] };
  for (const a of d.attachments || []) {
    if (a.kind === 'cached') {
      const src = (sessionMap && sessionMap.get(a.key)) || attStore.get(a.key);
      if (!src) continue;
      const f = path.join(OUTBOX_DIR, crypto.randomUUID().slice(0, 8) + '-' + safeName(src.filename));
      fs.writeFileSync(f, src.content);
      data.attachments.push({ kind: 'file', path: f, name: src.filename, size: src.content.length, temp: true });
    } else data.attachments.push(a);
  }
  data.messageId = `<${crypto.randomUUID()}@${domainOf(cfg.account.email)}>`;
  const item = { id: crypto.randomUUID(), at, kind, data };
  outbox.push(item);
  saveOutbox();
  scheduleOutbox();
  send('send:queued', { id: item.id, at, kind, subject: d.subject || '' });
  return item;
}
function scheduleOutbox() {
  clearTimeout(outboxTimer);
  const pending = outbox.filter((o) => !o.sending && !o.error);
  if (!pending.length) return;
  const next = Math.min(...pending.map((o) => o.at));
  outboxTimer = setTimeout(processOutbox, Math.max(250, Math.min(next - Date.now(), 30000)));
}
let processing = false;
async function processOutbox() {
  if (processing) return;
  processing = true;
  try {
    const due = outbox.filter((o) => !o.sending && !o.error && o.at <= Date.now());
    for (const o of due) {
      o.sending = true; send('outbox:changed', publicOutbox());
      try {
        const r = await sendMessage(o.data, null);
        outbox = outbox.filter((x) => x.id !== o.id);
        cleanupOutboxFiles(o);
        send('send:done', { id: o.id, subject: o.data.subject, warning: r.warning });
        send('mailbox:changed', { path: '*' });
      } catch (err) {
        o.sending = false; o.error = friendlyError(err);
        notify('Αποτυχία αποστολής', `«${o.data.subject || '(Χωρίς θέμα)'}»: ${o.error}`);
        send('send:failed', { id: o.id, error: o.error });
      }
      saveOutbox();
    }
  } finally { processing = false; scheduleOutbox(); }
}
function notify(title, body, onClick) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: ICON });
  n.on('click', () => { focusMain(); if (onClick) onClick(); });
  n.show();
}

/* ---------------------------------------------------------------- rules */
function ruleCriteria(r) {
  const v = r.value;
  switch (r.field) {
    case 'from': return { from: v };
    case 'to': return { or: [{ to: v }, { cc: v }] };
    case 'subject': return { subject: v };
    case 'body': return { body: v };
    default: return { or: [{ from: v }, { subject: v }, { to: v }] };
  }
}
async function applyRules({ uidRange } = {}) {
  const rules = (cfg.settings.rules || []).filter((r) => r.enabled !== false && r.value && r.action);
  const result = new Map();
  if (!rules.length || !cfg.account) return result;
  if (!folderCache.length) await listFolders();
  const inbox = (folderCache.find((f) => f.special === '\\Inbox') || { path: 'INBOX' }).path;
  const dests = {};
  for (const r of rules) {
    if (r.action === 'trash') dests[r.id] = await specialFolder('\\Trash', 'Trash');
    else if (r.action === 'junk') dests[r.id] = await specialFolder('\\Junk', 'Junk');
    else if (r.action === 'archive') dests[r.id] = await specialFolder('\\Archive', 'Archive');
    else if (r.action === 'move') dests[r.id] = r.dest;
  }
  await withMailbox(inbox, async (c) => {
    for (const r of rules) {
      let crit = ruleCriteria(r);
      if (uidRange) crit = { ...crit, uid: uidRange };
      let uids = (await c.search(crit, { uid: true })) || [];
      uids = uids.filter((u) => !result.has(u) || !['move', 'trash', 'junk', 'archive'].includes(result.get(u)));
      if (!uids.length) continue;
      const set = uids.join(',');
      if (r.action === 'read') await c.messageFlagsAdd(set, ['\\Seen'], { uid: true });
      else if (r.action === 'flag') await c.messageFlagsAdd(set, ['\\Flagged'], { uid: true });
      else if (dests[r.id] && dests[r.id] !== inbox) await c.messageMove(set, dests[r.id], { uid: true });
      else continue;
      uids.forEach((u) => result.set(u, r.action));
    }
  });
  if (result.size) send('mailbox:changed', { path: '*' });
  return result;
}

/* ------------------------------------------------------- search & thread */
async function searchAll(query) {
  if (!folderCache.length) await listFolders();
  const all = [];
  for (const f of folderCache.filter((x) => x.selectable && !['\\Trash', '\\Junk'].includes(x.special))) {
    const idx = loadIndex(f.path);
    const cache = loadCache(f.path);
    const useServer = !idx.complete && (f.special === '\\Inbox' || f.special === '\\Sent');
    if (useServer) {
      try { all.push(...(await listMessages({ path: f.path, query: { ...query, scope: undefined }, limit: 200 })).items); }
      catch (e) { console.error('searchAll', f.path, e.message); }
      continue;
    }
    if (String(idx.uidValidity) !== String(cache.uidValidity)) continue;
    for (const u of searchLocal(f.path, query.text || '')) {
      const sm = cache.summaries[u];
      if (!sm) continue;
      if (query.unseen && sm.seen) continue;
      if (query.flagged && !sm.flagged) continue;
      all.push(sm);
    }
  }
  all.sort((a, b) => new Date(b.date) - new Date(a.date));
  const items = all.slice(0, 500);
  return { items, hasMore: false, total: all.length };
}
// Find the message that really carries a file that another message only mentions by name.
async function findOriginalAttachment({ name, from, exclude }) {
  if (!folderCache.length) await listFolders();
  const want = normText(name);
  const results = [];
  const folders = folderCache.filter((f) => f.selectable && f.special !== '\\Junk');
  const order = (f) => (f.special === '\\Inbox' ? 0 : f.special === '\\Archive' ? 1 : f.special === '\\Sent' ? 3 : f.special === '\\Trash' ? 4 : 2);
  folders.sort((a, b) => order(a) - order(b));
  const scan = async (crit, limitPerFolder) => {
    for (const f of folders) {
      try {
        send('findatt:progress', { name, items: [], folder: f.name, index: folders.indexOf(f) + 1, count: folders.length });
        const found = await withTimeout(syncConn.withBox(f.path, async (c, mb) => {
          if (!mb.exists) return [];
          let uids = ((await c.search(crit, { uid: true })) || []).sort((a, b) => b - a).slice(0, limitPerFolder);
          if (!uids.length) return [];
          const hits = [];
          for await (const m of c.fetch(uidRanges(uids), { uid: true, bodyStructure: true }, { uid: true })) {
            if (attachmentNames(m.bodyStructure).some((n) => normText(n) === want)) hits.push(m.uid);
          }
          hits.sort((a, b) => a - b);
          return hits.length ? fetchSummaries(c, f.path, hits, mb.uidValidity) : [];
        }, { readOnly: true }), 30000, 'timeout');
        const keep = found.filter((m) => m.path + '|' + m.uid !== exclude);
        results.push(...keep);
        send('findatt:progress', { name, items: keep, folder: f.name, index: folders.indexOf(f) + 1, count: folders.length });
      } catch (e) { console.error('findOriginal', f.path, e.message); }
    }
  };
  if (from) await scan({ from }, 400);
  if (!results.length) {
    const base = name.replace(/\.[^.]+$/, '');
    await scan({ or: [{ subject: base }, { body: name }] }, 200);
  }
  results.sort((a, b) => new Date(b.date) - new Date(a.date));
  send('findatt:progress', { name, items: [], folder: '', index: folders.length, count: folders.length, done: true });
  return { items: results, hasMore: false, total: results.length };
}

async function threadRelated({ messageIds = [], inReplyTo = [], exclude = [] }) {
  const sent = folderCache.find((f) => f.special === '\\Sent');
  if (!sent) return [];
  const ids = new Set(messageIds.filter(Boolean));
  const parents = new Set(inReplyTo.filter(Boolean));
  const ex = new Set(exclude.map(String));
  // 1) instant: look in what we already know about the Sent folder
  const cache = loadCache(sent.path);
  const local = Object.values(cache.summaries).filter((m) => !ex.has(sent.path + '|' + m.uid) &&
    ((m.inReplyTo && ids.has(m.inReplyTo)) || (m.messageId && parents.has(m.messageId))));
  if (local.length) return local.slice(-20);
  // 2) otherwise a quick server lookup on the background connection (never blocks the reader)
  const terms = [];
  for (const id of [...ids].slice(0, 8)) terms.push({ header: { 'In-Reply-To': id } });
  for (const id of [...parents].slice(0, 8)) terms.push({ header: { 'Message-ID': id } });
  if (!terms.length) return [];
  try {
    return await withTimeout(syncConn.withBox(sent.path, async (c, mb) => {
      if (!mb.exists) return [];
      const uids = (await c.search(terms.length === 1 ? terms[0] : { or: terms }, { uid: true })) || [];
      const page = uids.filter((u) => !ex.has(sent.path + '|' + u)).slice(-20);
      return fetchSummaries(c, sent.path, page, mb.uidValidity);
    }, { readOnly: true }), 10000, 'timeout');
  } catch (e) { console.error('threadRelated', e.message); return []; }
}

/* --------------------------------------------------------------- viewer */
function openViewer({ path: p, uid }) {
  const w = new BrowserWindow({
    width: 860, height: 760, frame: false, show: false, icon: ICON,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#ffffff',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  hardenWebContents(w.webContents);
  w.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { viewer: '1', path: p, uid: String(uid) } });
  w.once('ready-to-show', () => w.show());
}

/* ----------------------------------------------------------------- tray */
let tray = null;
function createTray() {
  if (tray) return;
  try {
    tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
  } catch (e) { console.error('tray', e); return; }
  tray.setToolTip('Mail');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Άνοιγμα Mail', click: () => focusMain() },
    { label: 'Νέο μήνυμα', click: () => openCompose({ mode: 'new' }) },
    { label: 'Λήψη νέων μηνυμάτων', click: () => send('mailbox:changed', { path: '*' }) },
    { type: 'separator' },
    { label: 'Έξοδος', click: () => { app.isQuitting = true; app.quit(); } }
  ]));
  tray.on('click', () => focusMain());
}

const RISKY_EXT = /\.(exe|com|bat|cmd|msi|msp|scr|pif|lnk|vbs|vbe|js|jse|wsf|wsh|ps1|psm1|hta|cpl|jar|reg|dll|iso|img|vhd|vhdx|appx|msix|application|gadget|scf|url|chm|docm|xlsm|pptm)$/i;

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
  if (init.mode === 'restore') {
    const x = init.data;
    return { ...base, signature: '', to: x.to, cc: x.cc, bcc: x.bcc, subject: x.subject, html: x.html, attachments: x.attachments || [],
      inReplyTo: x.inReplyTo, references: x.references, draftRef: x.draftRef, replyRef: x.replyRef, priority: x.priority, receipt: x.receipt, mode: 'draft' };
  }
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
  c.on('exists', (d) => { if (d.count > d.prevCount) { checkNewMail(c); startSync(4000); } changed(); });
  c.on('expunge', changed);
  let flagTimer = null;
  c.on('flags', (d) => {
    if (d && d.uid && d.flags) {
      const sm = loadCache('INBOX').summaries[d.uid];
      if (sm) applyFlags(sm, d.flags);
      send('flags:changed', { path: 'INBOX', uid: d.uid, flags: [...d.flags] });
    } else {
      clearTimeout(flagTimer);
      flagTimer = setTimeout(() => send('mailbox:changed', { path: 'INBOX', light: true }), 3000);
    }
  });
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
    let ruled = new Map();
    if (items.length) {
      try { ruled = await applyRules({ uidRange: `${Math.min(...items.map((m) => m.uid))}:${Math.max(...items.map((m) => m.uid))}` }); }
      catch (e) { console.error('rules', e.message); }
    }
    const fresh = items.filter((m) => !(m.flags && m.flags.has('\\Seen')) && (!ruled.has(m.uid) || ruled.get(m.uid) === 'flag'));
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
  closeAllConns(); folderCache = [];
  startIdle();
  startSync(3000);
  return publicAccount();
});
handle('account:remove', async () => {
  stopIdle(); stopSync();
  closeAllConns(); folderCache = [];
  delete cfg.account; saveConfig();
  memCache.clear(); parsedCache.clear();
  try { for (const f of fs.readdirSync(CACHE_DIR)) fs.unlinkSync(path.join(CACHE_DIR, f)); } catch { }
  return true;
});
handle('settings:get', () => cfg.settings);
handle('settings:set', (s) => {
  cfg.settings = { ...cfg.settings, ...s }; saveConfig();
  if ('startWithWindows' in s && app.isPackaged) app.setLoginItemSettings({ openAtLogin: !!s.startWithWindows, args: ['--hidden'] });
  if ('runInBackground' in s) { if (s.runInBackground) createTray(); }
  if ('offlineScope' in s || 'offlineSkipTrash' in s) startSync(500);
  return cfg.settings;
});
handle('status:get', () => status);

handle('folders:list', (q) => listFolders(q || {}));
handle('sync:state', () => ({ ...sync }));
let prefetching = Promise.resolve();
handle('messages:prefetch', ({ path: p, uids }) => {
  const cache = loadCache(p);
  if (!cache.uidValidity) return false;
  const need = uids.filter((u) => !fs.existsSync(bodyFile(p, cache.uidValidity, u))).slice(0, 6);
  if (!need.length) return true;
  prefetching = prefetching.then(() => syncConn.withBox(p, async (c, mb) => {
    const uidv = String(mb.uidValidity);
    for await (const m of c.fetch(uidRanges(need), { uid: true, source: true, size: true }, { uid: true })) {
      if (!m.source || m.size > 15 * 1024 * 1024) continue;
      const f = bodyFile(p, uidv, m.uid);
      await fs.promises.mkdir(path.dirname(f), { recursive: true });
      await fs.promises.writeFile(f, m.source);
    }
  }, { readOnly: true })).catch((e) => console.error('prefetch', e.message));
  return true;
});
handle('sync:control', ({ pause, now }) => {
  if (pause !== undefined) {
    sync.paused = !!pause; cfg.syncPaused = sync.paused; saveConfig();
    if (pause) { syncStop = true; } else startSync(200);
    emitSync(true);
  }
  if (now) startSync(100);
  return { ...sync };
});
handle('storage:info', () => ({ bytes: dirSize(path.join(BODY_DIR, cfg.account ? acctKey() : '_')) + dirSize(INDEX_DIR), logFile: log.transports.file.getFile().path }));
handle('storage:clear', async () => {
  stopSync();
  await sleep(300);
  try { fs.rmSync(path.join(BODY_DIR, acctKey()), { recursive: true, force: true }); } catch { }
  try { for (const f of fs.readdirSync(INDEX_DIR)) fs.unlinkSync(path.join(INDEX_DIR, f)); } catch { }
  indexMem.clear();
  startSync(1000);
  return true;
});
handle('log:open', () => { shell.showItemInFolder(log.transports.file.getFile().path); return true; });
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
handle('messages:list', (q) => {
  if (q.query && q.query.scope === 'all') return searchAll(q.query);
  return q.path === '__flagged__' ? listFlagged() : listMessages(q);
});
handle('messages:undoMove', async ({ moves }) => {
  for (const mv of moves) if (mv.dest && mv.uids.length) await moveMessages({ path: mv.dest, uids: mv.uids, dest: mv.back });
  return true;
});
handle('thread:related', (q) => threadRelated(q));
handle('attachments:findOriginal', (q) => findOriginalAttachment(q));
handle('viewer:open', (q) => { openViewer(q); return true; });
handle('rules:apply', async () => { const r = await applyRules(); return r.size; });
handle('outbox:list', () => publicOutbox());
handle('outbox:cancel', ({ id, reopen }) => {
  const o = outbox.find((x) => x.id === id);
  if (!o || o.sending) return false;
  outbox = outbox.filter((x) => x.id !== id);
  saveOutbox(); scheduleOutbox();
  if (reopen) openCompose({ mode: 'restore', data: o.data }); else cleanupOutboxFiles(o);
  return true;
});
handle('outbox:sendNow', ({ id }) => {
  const o = outbox.find((x) => x.id === id);
  if (o) { o.at = Date.now(); o.error = null; saveOutbox(); processOutbox(); }
  return true;
});
handle('message:source', async ({ path: p, uid }) => {
  const m = await withMailbox(p, (c) => c.fetchOne(String(uid), { uid: true, source: true }, { uid: true }));
  if (!m) throw new Error('Το μήνυμα δεν βρέθηκε.');
  const w = new BrowserWindow({ width: 900, height: 700, icon: ICON, title: 'Πηγή μηνύματος', autoHideMenuBar: true,
    webPreferences: { sandbox: true, javascript: false } });
  w.loadURL('data:text/plain;charset=utf-8,' + encodeURIComponent(m.source.toString('utf8')));
  return true;
});
handle('message:saveEml', async ({ path: p, uid, subject }) => {
  const m = await withMailbox(p, (c) => c.fetchOne(String(uid), { uid: true, source: true }, { uid: true }));
  if (!m) throw new Error('Το μήνυμα δεν βρέθηκε.');
  const r = await dialog.showSaveDialog(mainWin, { defaultPath: path.join(app.getPath('documents'), safeName(subject || 'μήνυμα').slice(0, 80) + '.eml'), filters: [{ name: 'Email', extensions: ['eml'] }] });
  if (r.canceled || !r.filePath) return false;
  fs.writeFileSync(r.filePath, m.source);
  return true;
});
handle('unsubscribe', async ({ http, mailto, oneClick }) => {
  if (http && oneClick) {
    const { net } = require('electron');
    const res = await net.fetch(http, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
    if (res.ok) return 'done';
  }
  if (mailto) {
    const u = new URL(mailto);
    await sendMessage({ to: decodeURIComponent(u.pathname), subject: u.searchParams.get('subject') || 'unsubscribe', html: escapeHtml(u.searchParams.get('body') || 'unsubscribe') }, null);
    return 'done';
  }
  if (http) { shell.openExternal(http); return 'browser'; }
  return false;
});
handle('message:get', (q) => getMessage(q));
handle('messages:flags', (q) => setFlags(q));
handle('messages:move', (q) => moveMessages(q));
handle('messages:delete', (q) => deleteMessages(q));
handle('messages:archive', (q) => archiveMessages(q));
handle('messages:junk', (q) => junkMessages(q));

// Attachments are kept in memory after a message is parsed; if one was evicted, parse the message again.
async function ensureAttachment(key) {
  let a = attStore.get(key);
  if (a) return a;
  const m = /^(.*)\|(\d+)\|(\d+)$/.exec(key);
  if (!m) return null;
  parsedCache.delete(m[1] + '|' + m[2]);
  await getMessage({ path: m[1], uid: Number(m[2]), markSeen: false });
  return attStore.get(key) || null;
}
const NOT_AVAILABLE = 'Το συνημμένο δεν βρέθηκε (ίσως το μήνυμα διαγράφηκε).';
function tempAttachmentFile(a) {
  const dir = path.join(app.getPath('temp'), 'mail-attachments', crypto.randomBytes(4).toString('hex'));
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, safeName(a.filename));
  fs.writeFileSync(f, a.content);
  return f;
}
async function confirmRisky(a) {
  if (!RISKY_EXT.test(a.filename)) return true;
  const r = await dialog.showMessageBox(mainWin, {
    type: 'warning', buttons: ['Ακύρωση', 'Άνοιγμα'], defaultId: 0, cancelId: 0,
    message: `Το «${a.filename}» μπορεί να εκτελέσει κώδικα στον υπολογιστή σας.`,
    detail: 'Ανοίξτε το μόνο αν το περιμένατε και εμπιστεύεστε τον αποστολέα. Τα εκτελέσιμα συνημμένα είναι συνηθισμένος τρόπος διάδοσης ιών.'
  });
  return r.response === 1;
}
const PREVIEWABLE = /^(application\/pdf|image\/(png|jpe?g|gif|webp|bmp|svg\+xml)|text\/plain)$/i;
handle('attachment:preview', async ({ key }) => {
  const a = await ensureAttachment(key);
  if (!a) throw new Error(NOT_AVAILABLE);
  const type = String(a.contentType || '').toLowerCase();
  const isPdf = type === 'application/pdf' || /\.pdf$/i.test(a.filename);
  if (!PREVIEWABLE.test(type) && !isPdf && !/\.(png|jpe?g|gif|webp|txt)$/i.test(a.filename)) {
    if (!(await confirmRisky(a))) return false;
    const err = await shell.openPath(tempAttachmentFile(a));
    if (err) throw new Error(err);
    return true;
  }
  const f = tempAttachmentFile(a);
  const w = new BrowserWindow({
    width: 900, height: 1000, icon: ICON, title: a.filename, autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#ffffff',
    webPreferences: { plugins: true, sandbox: true, javascript: isPdf, contextIsolation: true, nodeIntegration: false }
  });
  w.webContents.setWindowOpenHandler(({ url }) => { openExternalSafe(url); return { action: 'deny' }; });
  w.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file://') && !url.startsWith('chrome-extension://')) { e.preventDefault(); openExternalSafe(url); } });
  w.on('page-title-updated', (e) => e.preventDefault());
  await w.loadURL(require('url').pathToFileURL(f).href);
  return true;
});
handle('attachment:save', async ({ key }) => {
  const a = await ensureAttachment(key);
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
    const a = await ensureAttachment(k).catch(() => null);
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
ipcMain.on('attachment:drag', (e, key) => {
  const a = attStore.get(key);
  if (!a) return;
  const dir = path.join(app.getPath('temp'), 'mail-attachments', crypto.randomBytes(4).toString('hex'));
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, safeName(a.filename));
  fs.writeFileSync(f, a.content);
  e.sender.startDrag({ file: f, icon: nativeImage.createFromPath(ICON).resize({ width: 32, height: 32 }) });
});
handle('attachment:open', async ({ key }) => {
  const a = await ensureAttachment(key);
  if (!a) throw new Error('Το συνημμένο δεν είναι πλέον διαθέσιμο.');
  if (RISKY_EXT.test(a.filename)) {
    const r = await dialog.showMessageBox(mainWin, {
      type: 'warning', buttons: ['Ακύρωση', 'Άνοιγμα'], defaultId: 0, cancelId: 0,
      message: `Το «${a.filename}» μπορεί να εκτελέσει κώδικα στον υπολογιστή σας.`,
      detail: 'Ανοίξτε το μόνο αν το περιμένατε και εμπιστεύεστε τον αποστολέα. Τα εκτελέσιμα συνημμένα είναι συνηθισμένος τρόπος διάδοσης ιών.'
    });
    if (r.response !== 1) return false;
  }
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
  const delay = Number(cfg.settings.sendDelay) || 0;
  if (d.sendAt || delay > 0) {
    const at = d.sendAt ? Number(d.sendAt) : Date.now() + delay * 1000;
    await queueSend(d, c && c.session, at, d.sendAt ? 'scheduled' : 'delay');
    if (c) { c.dirty = false; c.forceClose = true; }
    return { queued: true };
  }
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
  if (tray) tray.setToolTip(count > 0 ? `Mail — ${count} μη αναγνωσμένα` : 'Mail');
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
  updater.logger = log;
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
      n.on('click', () => installUpdate());
      n.show();
    }
  });
  updater.on('error', (err) => { log.error('updater', err); setUpdate({ state: 'error', error: 'Αποτυχία ενημέρωσης: ' + ((err && err.message) || err).toString().split('\n')[0] }); });
  setTimeout(() => updater.checkForUpdates().catch(() => { }), 8000);
  setInterval(() => updater.checkForUpdates().catch(() => { }), 4 * 60 * 60 * 1000);
}
handle('update:check', async () => {
  if (!updater) { setUpdate({ state: 'dev' }); return updateState; }
  if (updateState.state === 'ready' || updateState.state === 'downloading') { send('update:status', updateState); return updateState; }
  await updater.checkForUpdates();
  return updateState;
});
// Silent install: no installer wizard, the app closes, updates in the background and reopens by itself.
function installUpdate() {
  if (!updater) return false;
  log.info('installUpdate requested', updateState);
  setUpdate({ ...updateState, state: 'installing' });
  app.isQuitting = true;
  // nothing may veto the quit: no hide-to-tray, no "save draft?" prompts, no open connections
  for (const c of composeWins.values()) { c.dirty = false; c.forceClose = true; }
  for (const w of BrowserWindow.getAllWindows()) w.removeAllListeners('close');
  try { stopIdle(); stopSync(); closeAllConns(); } catch { }
  if (tray) { try { tray.destroy(); } catch { } tray = null; }
  updater.quitAndInstallCalled = false; // allow a retry if an earlier attempt was blocked
  setTimeout(() => {
    try { updater.quitAndInstall(true, true); }
    catch (e) { log.error('quitAndInstall', e); }
    // safety net: if the app is still alive, exit so the installer can replace the files
    setTimeout(() => { log.warn('app still running after quitAndInstall, forcing exit'); app.exit(0); }, 5000);
  }, 300);
  return true;
}
handle('update:install', () => installUpdate());
handle('update:manual', () => { shell.openExternal('https://github.com/tzortzistzo/mail-client/releases/latest'); return true; });
handle('update:state', () => updateState);

/* --------------------------------------------------------------- lifecycle */
app.on('second-instance', () => focusMain());
app.on('before-quit', (e) => {
  app.isQuitting = true;
  const pendingDelay = outbox.filter((o) => o.kind === 'delay' && !o.error);
  if (pendingDelay.length && !app.flushing) {
    e.preventDefault();
    app.flushing = true;
    pendingDelay.forEach((o) => { o.at = 0; });
    processOutbox().finally(() => app.quit());
  }
});
app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wc, perm, cb) => cb(['clipboard-sanitized-write', 'notifications'].includes(perm)));
  ses.setPermissionCheckHandler((wc, perm) => ['clipboard-sanitized-write', 'notifications'].includes(perm));
  try { if (process.platform !== 'darwin') ses.setSpellCheckerLanguages(['el', 'en-US']); } catch { }
  app.on('web-contents-created', (_, wc) => {
    wc.on('will-attach-webview', (ev) => ev.preventDefault());
  });
  createMainWindow();
  if (process.argv.includes('--hidden') && cfg.settings.runInBackground) mainWin.once('ready-to-show', () => setImmediate(() => mainWin.hide()));
  if (cfg.settings.runInBackground) createTray();
  scheduleOutbox();
  if (cfg.account) { startIdle(); startSync(5000); }
  initUpdater();
  mainWin.webContents.on('did-finish-load', () => send('update:status', updateState));
});
app.on('window-all-closed', () => {
  stopIdle(); stopSync();
  closeAllConns();
  app.quit();
});
