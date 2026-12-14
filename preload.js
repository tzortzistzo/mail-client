'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const call = async (ch, arg) => {
  const r = await ipcRenderer.invoke(ch, arg);
  if (!r || !r.ok) throw new Error((r && r.error) || 'Σφάλμα');
  return r.data;
};

contextBridge.exposeInMainWorld('api', {
  invoke: call,
  on: (ch, fn) => {
    const allowed = ['conn:status', 'mailbox:changed', 'mail:new', 'select-message', 'win:state', 'win:focus', 'compose:save-and-close', 'update:status', 'outbox:changed', 'send:queued', 'send:done', 'send:failed', 'sync:progress', 'flags:changed', 'folders:status', 'send:warning', 'findatt:progress'];
    if (!allowed.includes(ch)) return;
    ipcRenderer.on(ch, (_, d) => fn(d));
  },
  dragAttachment: (key) => ipcRenderer.send('attachment:drag', String(key)),
  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } }
});
