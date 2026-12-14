'use strict';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function sameDay(a, b) { return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate(); }

function listDate(iso) {
  const d = new Date(iso), now = new Date();
  if (isNaN(d)) return '';
  if (sameDay(d, now)) return d.toLocaleTimeString('el-GR', { hour: '2-digit', minute: '2-digit', hour12: false });
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (sameDay(d, y)) return 'Χθες';
  const diff = (now - d) / 86400000;
  if (diff < 6 && diff > 0) {
    const s = d.toLocaleDateString('el-GR', { weekday: 'long' });
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  return d.toLocaleDateString('el-GR', { day: 'numeric', month: 'numeric', year: '2-digit' });
}

function longDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return d.toLocaleDateString('el-GR', { day: 'numeric', month: 'long', year: 'numeric' }) + ' στις ' +
    d.toLocaleTimeString('el-GR', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function initials(a) {
  const n = (a && (a.name || a.address)) || '?';
  const clean = n.replace(/["'<>()]/g, '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (a && a.name) {
    const parts = clean.split(/\s+/).filter((p) => /\p{L}/u.test(p));
    if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    return (parts[0] || '?')[0].toUpperCase();
  }
  return clean.slice(0, 1).toUpperCase();
}

function displayName(a) { return a ? (a.name || a.address || '') : ''; }

function fmtSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0).replace('.', ',') + ' KB';
  return (n / 1048576).toFixed(1).replace('.', ',') + ' MB';
}

function plural(n, one, many) { return n === 1 ? `1 ${one}` : `${n.toLocaleString('el-GR')} ${many}`; }

let toastTimer = null;
function toast(msg, action) {
  const t = $('#toast');
  t.innerHTML = esc(msg) + (action ? `<button>${esc(action.label)}</button>` : '');
  if (action) t.querySelector('button').onclick = () => { t.classList.remove('show'); action.fn(); };
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), action ? 6000 : 3500);
}

async function safe(fn, label) {
  try { return await fn(); }
  catch (e) { toast((label ? label + ': ' : '') + e.message); return undefined; }
}

function debounce(fn, ms) {
  let t = null;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

function setupTraffic() {
  $$('#traffic button').forEach((b) => b.addEventListener('click', () => api.invoke('win:action', b.dataset.act)));
  api.on('win:focus', (f) => document.body.classList.toggle('blurred', !f));
}

function promptSheet(title, label, value) {
  return new Promise((resolve) => {
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `<div class="sheet" style="width:380px"><h2>${esc(title)}</h2><div style="margin:14px 0 4px"><input class="field" id="pr-in" placeholder="${esc(label)}" value="${esc(value)}"></div>
      <div class="sheet-actions"><button class="btn" id="pr-cancel">Ακύρωση</button><button class="btn primary" id="pr-ok">OK</button></div></div>`;
    document.body.appendChild(ov);
    const inp = $('#pr-in', ov); inp.focus(); inp.select();
    const done = (v) => { ov.remove(); resolve(v); };
    $('#pr-cancel', ov).onclick = () => done(null);
    $('#pr-ok', ov).onclick = () => done(inp.value.trim() || null);
    inp.onkeydown = (e) => { if (e.key === 'Enter') done(inp.value.trim() || null); if (e.key === 'Escape') done(null); };
  });
}

