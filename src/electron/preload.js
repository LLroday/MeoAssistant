'use strict';

const { contextBridge, ipcRenderer } = require('electron');

let cachedApiToken = '';
function getApiTokenSync() {
  if (cachedApiToken) return cachedApiToken;
  try {
    cachedApiToken = String(ipcRenderer.sendSync('meo:getApiToken') || '');
  } catch {
    cachedApiToken = '';
  }
  return cachedApiToken;
}

contextBridge.exposeInMainWorld('meoDesktop', {
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
  },
  getApiToken: () => getApiTokenSync(),
  getDesktopPrefs: () => ipcRenderer.invoke('meo:getDesktopPrefs'),
  setDesktopPrefs: (patch) => ipcRenderer.invoke('meo:setDesktopPrefs', patch || {}),
  openDataDir: () => ipcRenderer.invoke('meo:openDataDir'),
  openExternal: (url) => ipcRenderer.invoke('meo:openExternal', url),
  getBackendInfo: () => ipcRenderer.invoke('meo:getBackendInfo'),
  relaunchAsAdmin: () => ipcRenderer.invoke('meo:relaunchAsAdmin'),
  openCollectorWindow: (opts) => ipcRenderer.invoke('meo:openCollectorWindow', opts || {}),
  setCollectorAlwaysOnTop: (flag) => ipcRenderer.invoke('meo:setCollectorAlwaysOnTop', Boolean(flag)),
  onCollectorFocus: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_ev, payload) => cb(payload || {});
    ipcRenderer.on('meo:collectorFocus', handler);
    return () => ipcRenderer.removeListener('meo:collectorFocus', handler);
  },
  openUiGraphWindow: (opts) => ipcRenderer.invoke('meo:openUiGraphWindow', opts || {}),
  setUiGraphAlwaysOnTop: (flag) => ipcRenderer.invoke('meo:setUiGraphAlwaysOnTop', Boolean(flag)),
  onUiGraphFocus: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_ev, payload) => cb(payload || {});
    ipcRenderer.on('meo:uiGraphFocus', handler);
    return () => ipcRenderer.removeListener('meo:uiGraphFocus', handler);
  },
  openAgentWindow: (opts) => ipcRenderer.invoke('meo:openAgentWindow', opts || {}),
  setAgentAlwaysOnTop: (flag) => ipcRenderer.invoke('meo:setAgentAlwaysOnTop', Boolean(flag)),
  onAgentFocus: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_ev, payload) => cb(payload || {});
    ipcRenderer.on('meo:agentFocus', handler);
    return () => ipcRenderer.removeListener('meo:agentFocus', handler);
  },
  openFlowInMain: (flowId) => ipcRenderer.invoke('meo:openFlowInMain', flowId || ''),
  onOpenGuide: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('meo:openGuide', handler);
    return () => ipcRenderer.removeListener('meo:openGuide', handler);
  },
  onOpenFlowInMain: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_ev, payload) => cb(payload || {});
    ipcRenderer.on('meo:openFlowInMain', handler);
    return () => ipcRenderer.removeListener('meo:openFlowInMain', handler);
  },
  openKnowledgeInMain: (opts) => ipcRenderer.invoke('meo:openKnowledgeInMain', opts || {}),
  onKnowledgeFocus: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_ev, payload) => cb(payload || {});
    ipcRenderer.on('meo:knowledgeFocus', handler);
    return () => ipcRenderer.removeListener('meo:knowledgeFocus', handler);
  },
  getUpdateState: () => ipcRenderer.invoke('meo:getUpdateState'),
  checkForUpdates: (opts) => ipcRenderer.invoke('meo:checkForUpdates', opts || {}),
  downloadUpdate: () => ipcRenderer.invoke('meo:downloadUpdate'),
  installUpdate: () => ipcRenderer.invoke('meo:installUpdate'),
  onUpdateState: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_ev, payload) => cb(payload || {});
    ipcRenderer.on('meo:updateState', handler);
    return () => ipcRenderer.removeListener('meo:updateState', handler);
  },
});
