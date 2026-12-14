'use strict';
/* global ICONS, $, $$, esc, api, fmtSize, toast, debounce, setupTraffic, promptSheet */

const C = { init: null, attachments: [], draftRef: null, dirty: false, sending: false, fields: {}, priority: 'normal', receipt: false };
const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

function parseAddrs(str) {
  const out = []; let cur = '', q = false, ang = 0;
  for (const ch of String(str || '')) {
    if (ch === '"') q = !q;
    if (ch === '<') ang++;
    if (ch === '>') ang = Math.max(0, ang - 1);
    if ((ch === ',' || ch === ';') && !q && !ang) { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.map((s) => {
    const m = /^(.*)<([^>]+)>\s*$/.exec(s);
    if (m) return { name: m[1].trim().replace(/^"|"$/g, ''), address: m[2].trim() };
    return { name: '', address: s.replace(/^"|"$/g, '') };
  });
}
const fmtAddr = (a) => a.name ? `"${a.name.replace(/"/g, '')}" <${a.address}>` : a.address;

/* -------------------------------------------------------- address field */
class AddrField {
  constructor(el, name) {
    this.el = el; this.name = name; this.list = []; this.selIdx = -1; this.sug = []; this.act = 0;
    el.innerHTML = '<input class="plain" spellcheck="false"><div class="suggest"></div>';
    this.input = $('input', el); this.box = $('.suggest', el);
    this.input.addEventListener('keydown', (e) => this.key(e));
    this.input.addEventListener('input', () => { this.lookup(); markDirty(); });
    this.input.addEventListener('blur', () => setTimeout(() => { this.commit(); this.hide(); }, 120));
    this.input.addEventListener('paste', (e) => {
      const t = e.clipboardData.getData('text');
      if (/[,;\n]/.test(t)) { e.preventDefault(); this.addMany(t.replace(/\n/g, ',')); }
    });
    el.addEventListener('mousedown', (e) => { if (e.target === el) { e.preventDefault(); this.input.focus(); } });
  }
  set(str) { this.list = parseAddrs(str); this.render(); }
  addMany(str) { parseAddrs(str).forEach((a) => this.list.push(a)); this.input.value = ''; this.render(); markDirty(); }
  commit() { const v = this.input.value.trim(); if (v) this.addMany(v); }
  value() { this.commit(); return this.list.map(fmtAddr).join(', '); }
  invalid() { this.commit(); return this.list.filter((a) => !EMAIL_RE.test(a.address)); }
  render() {
    $$('.chip', this.el).forEach((c) => c.remove());
    this.list.forEach((a, i) => {
      const c = document.createElement('span');
      c.className = 'chip' + (EMAIL_RE.test(a.address) ? '' : ' invalid') + (i === this.selIdx ? ' sel' : '');
      c.textContent = a.name || a.address; c.title = a.address;
      c.onmousedown = (e) => { e.preventDefault(); this.selIdx = i; this.render(); this.input.focus(); };
      c.ondblclick = () => { this.list.splice(i, 1); this.input.value = fmtAddr(a); this.selIdx = -1; this.render(); this.input.focus(); };
      this.el.insertBefore(c, this.input);
    });
  }
  async lookup() {
    const q = this.input.value.trim();
    if (q.length < 1) return this.hide();
    const r = await api.invoke('contacts:search', q).catch(() => []);
    if (this.input.value.trim() !== q) return;
    this.sug = r; this.act = 0;
    if (!r.length) return this.hide();
    this.box.innerHTML = r.map((c, i) => `<div data-i="${i}" class="${i === 0 ? 'act' : ''}">${esc(c.name || c.address)}${c.name ? `<small>${esc(c.address)}</small>` : ''}</div>`).join('');
    this.box.style.display = 'block';
    $$('div', this.box).forEach((d) => d.onmousedown = (e) => { e.preventDefault(); this.pick(Number(d.dataset.i)); });
  }
  hide() { this.box.style.display = 'none'; this.sug = []; }
  pick(i) { const c = this.sug[i]; if (!c) return; this.list.push({ name: c.name, address: c.address }); this.input.value = ''; this.hide(); this.render(); markDirty(); }
  key(e) {
    const open = this.box.style.display === 'block' && this.sug.length;
    if (open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault(); this.act = (this.act + (e.key === 'ArrowDown' ? 1 : -1) + this.sug.length) % this.sug.length;
      $$('div', this.box).forEach((d, i) => d.classList.toggle('act', i === this.act)); return;
    }
    if (open && (e.key === 'Enter' || e.key === 'Tab')) { e.preventDefault(); this.pick(this.act); return; }
    if (e.key === 'Escape' && open) { e.preventDefault(); this.hide(); return; }
    if ((e.key === 'Enter' || e.key === ',' || e.key === ';') && this.input.value.trim()) { e.preventDefault(); this.commit(); return; }
    if (e.key === 'Backspace' && !this.input.value) {
      if (this.selIdx >= 0) { this.list.splice(this.selIdx, 1); this.selIdx = -1; }
      else if (this.list.length) this.selIdx = this.list.length - 1;
      this.render(); markDirty();
    } else this.selIdx = -1;
  }
}

/* ------------------------------------------------------------------ boot */
async function boot() {
  setupTraffic();
  $('#btn-send').innerHTML = ICONS.send;
  $('#btn-send-more').innerHTML = ICONS.chevronDown;
  $('#btn-fmt').innerHTML = ICONS.format;
  $('#btn-attach').innerHTML = ICONS.clip;
  $('#btn-draft').innerHTML = ICONS.drafts;
  const ex = { bold: ICONS.bold, italic: ICONS.italic, underline: ICONS.underline, strikeThrough: ICONS.strike, insertUnorderedList: ICONS.listBullet, insertOrderedList: ICONS.listNumber, indent: ICONS.quoteIn, outdent: ICONS.quoteOut };
  $$('[data-exec]').forEach((b) => { b.innerHTML = ex[b.dataset.exec]; b.onmousedown = (e) => { e.preventDefault(); document.execCommand(b.dataset.exec); markDirty(); }; });
  $('#fmt-link').innerHTML = ICONS.link;

  for (const el of $$('[data-field]')) C.fields[el.dataset.field] = new AddrField(el, el.dataset.field);

  let d;
  try { d = await api.invoke('compose:init'); } catch (e) { toast(e.message); d = { mode: 'new', from: {} }; }
  C.init = d;
  C.fields.to.set(d.to); C.fields.cc.set(d.cc); C.fields.bcc.set(d.bcc);
  if (d.cc || d.bcc) $$('.cc-row').forEach((r) => r.style.display = '');
  $('#subject').value = d.subject || '';
  $('#from').textContent = d.from && d.from.address ? (d.from.name ? `${d.from.name} <${d.from.address}>` : d.from.address) : '';
  C.attachments = d.attachments || [];
  C.draftRef = d.draftRef || null;
  C.priority = d.priority || 'normal'; C.receipt = !!d.receipt; renderOpts();
  const sig = d.signature ? `<div><br></div><div class="signature">${esc(d.signature).replace(/\n/g, '<br>')}</div>` : '';
  let html;
  if (d.mode === 'draft') html = d.html || '<div><br></div>';
  else html = (d.html || '<div><br></div>') + sig + (d.quote || '');
  $('#editor').innerHTML = html;
  renderAtt(); updateTitle();
  document.addEventListener('selectionchange', () => { });
  wire();
  if (d.mode === 'reply' || d.mode === 'replyAll' || d.mode === 'draft' && d.to) focusEditorStart();
  else if (!d.to) C.fields.to.input.focus();
  else $('#subject').focus();
}

function focusEditorStart() {
  const ed = $('#editor'); ed.focus();
  const r = document.createRange(); r.setStart(ed, 0); r.collapse(true);
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
}

function updateTitle() {
  const s = $('#subject').value.trim();
  $('#win-title').textContent = s || 'Νέο μήνυμα';
  document.title = s || 'Νέο μήνυμα';
}

function markDirty() {
  if (!C.dirty) { C.dirty = true; api.invoke('compose:dirty', true).catch(() => { }); }
  autosave();
}
const autosave = debounce(() => { if (C.dirty && !C.sending) saveDraft(true); }, 45000);

function renderAtt() {
  const bar = $('#att-bar');
  bar.innerHTML = C.attachments.map((a, i) => `<div class="att"><span class="ic">${ICONS.doc}</span><div class="meta"><div class="fn">${esc(a.name)}</div><div class="sz">${fmtSize(a.size || 0)}</div></div><button class="x" data-rm="${i}" title="Αφαίρεση">${ICONS.close}</button></div>`).join('');
  $$('[data-rm]', bar).forEach((b) => b.onclick = () => { C.attachments.splice(Number(b.dataset.rm), 1); renderAtt(); markDirty(); });
}

function collect() {
  return {
    to: C.fields.to.value(), cc: C.fields.cc.value(), bcc: C.fields.bcc.value(),
    subject: $('#subject').value,
    html: $('#editor').innerHTML,
    attachments: C.attachments,
    inReplyTo: C.init.inReplyTo, references: C.init.references,
    draftRef: C.draftRef, replyRef: C.init.replyRef,
    priority: C.priority, receipt: C.receipt
  };
}

function renderOpts() {
  const b = [];
  if (C.priority === 'high') b.push('Υψηλή προτεραιότητα');
  if (C.receipt) b.push('Απόδειξη ανάγνωσης');
  $('#opt-badges').innerHTML = b.map((x) => `<span class="opt-badge">${esc(x)}</span>`).join('');
}

function at(daysAhead, h, m) { const d = new Date(); d.setDate(d.getDate() + daysAhead); d.setHours(h, m, 0, 0); return d; }
async function sendMoreMenu() {
  const inHour = new Date(Date.now() + 3600e3);
  const tonight = at(0, 21, 0);
  const tomorrow = at(1, 8, 0);
  const monday = (() => { const d = at(1, 8, 0); while (d.getDay() !== 1) d.setDate(d.getDate() + 1); return d; })();
  const fmt = (d) => d.toLocaleString('el-GR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
  const opts = [['h', 'Σε 1 ώρα', inHour], ...(tonight > Date.now() + 600e3 ? [['t', 'Απόψε, ' + fmt(tonight), tonight]] : []), ['m', 'Αύριο, ' + fmt(tomorrow), tomorrow], ['w', 'Δευτέρα, ' + fmt(monday), monday]];
  const r = await api.invoke('menu:popup', [
    { label: 'Αποστολή αργότερα', submenu: [...opts.map(([id, label]) => ({ id: 'later:' + id, label })), { type: 'separator' }, { id: 'later:custom', label: 'Επιλογή ημερομηνίας και ώρας…' }] },
    { type: 'separator' },
    { id: 'prio', label: 'Υψηλή προτεραιότητα', checked: C.priority === 'high' },
    { id: 'receipt', label: 'Ζήτηση απόδειξης ανάγνωσης', checked: C.receipt }
  ]);
  if (!r) return;
  if (r === 'prio') { C.priority = C.priority === 'high' ? 'normal' : 'high'; renderOpts(); markDirty(); }
  else if (r === 'receipt') { C.receipt = !C.receipt; renderOpts(); markDirty(); }
  else if (r === 'later:custom') { const d = await pickDateTime(); if (d) send(d.getTime()); }
  else if (r.startsWith('later:')) { const o = opts.find((x) => 'later:' + x[0] === r); if (o) send(o[2].getTime()); }
}

function pickDateTime() {
  return new Promise((resolve) => {
    const ov = document.createElement('div');
    ov.className = 'overlay';
    const d = new Date(Date.now() + 3600e3); d.setMinutes(0, 0, 0);
    const pad = (n) => String(n).padStart(2, '0');
    const val = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    ov.innerHTML = `<div class="sheet" style="width:360px"><h2>Αποστολή αργότερα</h2><div class="lead">Το Mail πρέπει να είναι ανοιχτό (ή στο system tray) τη στιγμή της αποστολής.</div>
      <input class="field" type="datetime-local" id="dt" value="${val}">
      <div class="sheet-actions"><div class="grow" id="dt-err"></div><button class="btn" id="dt-c">Ακύρωση</button><button class="btn primary" id="dt-ok">Προγραμματισμός</button></div></div>`;
    document.body.appendChild(ov);
    const done = (v) => { ov.remove(); resolve(v); };
    $('#dt-c', ov).onclick = () => done(null);
    $('#dt-ok', ov).onclick = () => {
      const t = new Date($('#dt', ov).value);
      if (isNaN(t) || t < Date.now() + 30e3) { $('#dt-err', ov).textContent = 'Επιλέξτε μελλοντική ώρα.'; return; }
      done(t);
    };
  });
}

async function send(sendAt) {
  if (C.sending) return;
  if (typeof sendAt !== 'number') sendAt = null;
  const bad = [...C.fields.to.invalid(), ...C.fields.cc.invalid(), ...C.fields.bcc.invalid()];
  if (bad.length) return toast(`Μη έγκυρη διεύθυνση: ${bad[0].address}`);
  const d = collect();
  if (sendAt) d.sendAt = sendAt;
  if (!d.to && !d.cc && !d.bcc) { toast('Προσθέστε τουλάχιστον έναν παραλήπτη.'); C.fields.to.input.focus(); return; }
  if (!d.subject.trim() && !confirm('Το μήνυμα δεν έχει θέμα. Αποστολή ούτως ή άλλως;')) return;
  const total = C.attachments.reduce((s, a) => s + (a.size || 0), 0);
  if (total > 20 * 1024 * 1024 && !confirm(`Τα συνημμένα είναι ${fmtSize(total)}. Ο διακομιστής ίσως απορρίψει μεγάλα μηνύματα. Συνέχεια;`)) return;
  C.sending = true;
  const b = $('#btn-send'); b.disabled = true; b.innerHTML = ICONS.spinner;
  try {
    const r = await api.invoke('compose:send', d);
    C.dirty = false;
    if (r && r.warning) alert(r.warning);
    C.dirty = false;
    api.invoke('win:action', 'close');
  } catch (e) {
    C.sending = false; b.disabled = false; b.innerHTML = ICONS.send;
    alert('Δεν ήταν δυνατή η αποστολή του μηνύματος.\n\n' + e.message);
  }
}

async function saveDraft(silent, thenClose) {
  try {
    const r = await api.invoke('compose:saveDraft', collect());
    C.draftRef = r && r.uid ? { path: r.path, uid: r.uid } : null;
    C.dirty = false;
    if (!silent) toast('Αποθηκεύτηκε στα Πρόχειρα');
    if (thenClose) api.invoke('win:action', 'close');
  } catch (e) { if (!silent || thenClose) alert('Δεν ήταν δυνατή η αποθήκευση του πρόχειρου.\n\n' + e.message); }
}

function wire() {
  $('#btn-send').onclick = () => send();
  $('#btn-send-more').onclick = sendMoreMenu;
  $('#btn-draft').onclick = () => saveDraft(false);
  $('#btn-fmt').onclick = () => document.body.classList.toggle('show-fmt');
  $('#toggle-cc').onclick = () => { $$('.cc-row').forEach((r) => r.style.display = r.style.display === 'none' ? '' : 'none'); };
  $('#btn-attach').onclick = async () => {
    const files = await api.invoke('compose:pickFiles').catch(() => []);
    if (files.length) { C.attachments.push(...files); renderAtt(); markDirty(); }
  };
  $('#subject').addEventListener('input', () => { updateTitle(); markDirty(); });
  $('#subject').addEventListener('keydown', (e) => { if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey)) { e.preventDefault(); focusEditorStart(); } });
  $('#editor').addEventListener('input', markDirty);
  $('#fmt-font').onchange = (e) => { document.execCommand('fontName', false, e.target.value || 'Segoe UI'); $('#editor').focus(); markDirty(); };
  $('#fmt-size').onchange = (e) => { document.execCommand('fontSize', false, e.target.value); $('#editor').focus(); markDirty(); };
  $('#fmt-color').oninput = (e) => { document.execCommand('foreColor', false, e.target.value); markDirty(); };
  $('#fmt-link').onmousedown = (e) => { e.preventDefault(); insertLink(); };

  // drag & drop files
  let dragDepth = 0;
  document.addEventListener('dragenter', (e) => { if (e.dataTransfer.types.includes('Files')) { dragDepth++; document.body.classList.add('dragging'); } });
  document.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove('dragging'); });
  document.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); });
  document.addEventListener('drop', async (e) => {
    dragDepth = 0; document.body.classList.remove('dragging');
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
    const info = await api.invoke('compose:fileInfo', paths).catch(() => []);
    C.attachments.push(...info); renderAtt(); markDirty();
  });
  // pasted images -> inline data URLs
  $('#editor').addEventListener('paste', (e) => {
    const items = [...(e.clipboardData.items || [])].filter((i) => i.type.startsWith('image/'));
    if (!items.length) return;
    e.preventDefault();
    items.forEach((it) => {
      const r = new FileReader();
      r.onload = () => { document.execCommand('insertImage', false, r.result); markDirty(); };
      r.readAsDataURL(it.getAsFile());
    });
  });

  document.addEventListener('keydown', (e) => {
    const ctrl = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if (ctrl && (e.key === 'Enter' || (e.shiftKey && k === 'd'))) { e.preventDefault(); send(); }
    else if (ctrl && k === 's') { e.preventDefault(); saveDraft(false); }
    else if (ctrl && k === 'k') { e.preventDefault(); insertLink(); }
    else if (ctrl && e.shiftKey && k === 'a') { e.preventDefault(); $('#btn-attach').click(); }
    else if (ctrl && k === 'w') { e.preventDefault(); api.invoke('win:action', 'close'); }
  });
  api.on('compose:save-and-close', () => saveDraft(false, true));
}

async function insertLink() {
  const sel = getSelection();
  const range = sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
  const url = await promptSheet('Εισαγωγή συνδέσμου', 'https://…', 'https://');
  if (!url || url === 'https://') return;
  $('#editor').focus();
  if (range) { sel.removeAllRanges(); sel.addRange(range); }
  if (range && !range.collapsed) document.execCommand('createLink', false, url);
  else document.execCommand('insertHTML', false, `<a href="${esc(url)}">${esc(url)}</a>`);
  markDirty();
}

boot();
