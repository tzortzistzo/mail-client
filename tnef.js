'use strict';
// Minimal TNEF (winmail.dat) reader: extracts the attachments Outlook packs into
// application/ms-tnef parts when a message is sent in "Rich Text" format.
const iconv = require('iconv-lite');

const SIGNATURE = 0x223e9f78;
const LVL_ATTACHMENT = 0x02;
const ATT_ATTACH_DATA = 0x800f;
const ATT_ATTACH_TITLE = 0x8010;
const ATT_ATTACH_REND_DATA = 0x9002;
const ATT_ATTACHMENT = 0x9005; // MAPI properties of the attachment
const PR_ATTACH_LONG_FILENAME = 0x3707;
const PR_ATTACH_FILENAME = 0x3704;
const PR_ATTACH_MIME_TAG = 0x370e;
const PR_ATTACH_DATA_BIN = 0x3701;

function cstr(buf) {
  let end = buf.indexOf(0);
  if (end < 0) end = buf.length;
  return iconv.decode(buf.subarray(0, end), 'win1253').trim();
}

const FIXED = { 0x0001: 4, 0x0002: 4, 0x0003: 4, 0x0004: 4, 0x0005: 8, 0x0006: 8, 0x0007: 8, 0x000a: 4, 0x000b: 4, 0x0014: 8, 0x0040: 8, 0x0048: 16 };

function readMapiProps(buf) {
  const props = {};
  let o = 0;
  const u16 = () => { const v = buf.readUInt16LE(o); o += 2; return v; };
  const u32 = () => { const v = buf.readUInt32LE(o); o += 4; return v; };
  const pad = (n) => (4 - (n % 4)) % 4;
  const count = u32();
  for (let i = 0; i < count && o < buf.length; i++) {
    let type = u16();
    const id = u16();
    if (id >= 0x8000) { // named property
      o += 16;
      const kind = u32();
      if (kind === 0) o += 4; else { const n = u32(); o += n + pad(n); }
    }
    const multi = (type & 0x1000) !== 0;
    type &= ~0x1000;
    const values = [];
    const n = multi ? u32() : 1;
    for (let k = 0; k < n; k++) {
      if (FIXED[type]) { values.push(buf.subarray(o, o + FIXED[type])); o += FIXED[type]; }
      else if (type === 0x001e || type === 0x001f || type === 0x0102 || type === 0x000d) {
        const cnt = multi ? 1 : u32();
        for (let c = 0; c < cnt; c++) {
          const len = u32();
          values.push(buf.subarray(o, o + len));
          o += len + pad(len);
        }
      } else return props; // unknown type: stop safely
    }
    const v = values[0];
    if (!v) continue;
    if (type === 0x001f) props[id] = v.toString('utf16le').replace(/\0+$/, '');
    else if (type === 0x001e) props[id] = cstr(v);
    else props[id] = v;
  }
  return props;
}

function parseTnef(buf) {
  if (!buf || buf.length < 6 || buf.readUInt32LE(0) !== SIGNATURE) return [];
  const out = [];
  let cur = null;
  let o = 6;
  while (o + 9 <= buf.length) {
    const level = buf[o];
    const id = buf.readUInt32LE(o + 1) & 0xffff;
    const len = buf.readUInt32LE(o + 5);
    const data = buf.subarray(o + 9, o + 9 + len);
    o += 9 + len + 2; // + checksum
    if (level !== LVL_ATTACHMENT) continue;
    if (id === ATT_ATTACH_REND_DATA) { cur = { filename: '', content: null, contentType: 'application/octet-stream' }; out.push(cur); continue; }
    if (!cur) { cur = { filename: '', content: null, contentType: 'application/octet-stream' }; out.push(cur); }
    if (id === ATT_ATTACH_TITLE) cur.filename = cur.filename || cstr(data);
    else if (id === ATT_ATTACH_DATA) cur.content = Buffer.from(data);
    else if (id === ATT_ATTACHMENT) {
      try {
        const p = readMapiProps(data);
        if (typeof p[PR_ATTACH_LONG_FILENAME] === 'string' && p[PR_ATTACH_LONG_FILENAME]) cur.filename = p[PR_ATTACH_LONG_FILENAME];
        else if (!cur.filename && typeof p[PR_ATTACH_FILENAME] === 'string') cur.filename = p[PR_ATTACH_FILENAME];
        if (typeof p[PR_ATTACH_MIME_TAG] === 'string' && p[PR_ATTACH_MIME_TAG]) cur.contentType = p[PR_ATTACH_MIME_TAG];
        if (!cur.content && Buffer.isBuffer(p[PR_ATTACH_DATA_BIN])) cur.content = Buffer.from(p[PR_ATTACH_DATA_BIN]);
      } catch { /* keep what we have */ }
    }
  }
  return out.filter((a) => a.content && a.content.length).map((a, i) => ({
    ...a,
    filename: a.filename || `συνημμένο-${i + 1}`,
    contentType: a.contentType !== 'application/octet-stream' ? a.contentType : guessType(a.filename)
  }));
}

function guessType(name) {
  const ext = String(name || '').toLowerCase().split('.').pop();
  return ({ pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', txt: 'text/plain',
    doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    zip: 'application/zip' })[ext] || 'application/octet-stream';
}

// Build a TNEF blob (used only by tests)
function buildTnef(files) {
  const parts = [];
  const head = Buffer.alloc(6); head.writeUInt32LE(SIGNATURE, 0); head.writeUInt16LE(1, 4); parts.push(head);
  const attr = (level, id, type, data) => {
    const h = Buffer.alloc(9); h[0] = level; h.writeUInt32LE(((type << 16) | id) >>> 0, 1); h.writeUInt32LE(data.length, 5);
    let sum = 0; for (const b of data) sum = (sum + b) & 0xffff;
    const c = Buffer.alloc(2); c.writeUInt16LE(sum, 0);
    parts.push(h, data, c);
  };
  for (const f of files) {
    attr(2, ATT_ATTACH_REND_DATA, 0x0002, Buffer.alloc(14));
    attr(2, ATT_ATTACH_TITLE, 0x0001, Buffer.from(f.shortName + '\0', 'latin1'));
    attr(2, ATT_ATTACH_DATA, 0x0006, f.content);
    const name = Buffer.from(f.filename + '\0', 'utf16le');
    const pad = Buffer.alloc((4 - (name.length % 4)) % 4);
    const props = Buffer.concat([u32(1), u16(0x001f), u16(PR_ATTACH_LONG_FILENAME), u32(1), u32(name.length), name, pad]);
    attr(2, ATT_ATTACHMENT, 0x0006, props);
  }
  return Buffer.concat(parts);
  function u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v, 0); return b; }
  function u16(v) { const b = Buffer.alloc(2); b.writeUInt16LE(v, 0); return b; }
}

module.exports = { parseTnef, buildTnef };
