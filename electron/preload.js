const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sauceboxNative', {
  isElectron: true,
  platform: process.platform,
  arch: process.arch,
  fetchText: (url) => ipcRenderer.invoke('fetch-text', url),
  request: (opts) => ipcRenderer.invoke('http-request', opts),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  // Auto-update (electron-updater; Windows installer + Linux AppImage)
  updater: {
    check: () => ipcRenderer.invoke('updater:check'),
    install: () => ipcRenderer.invoke('updater:install'),
    onEvent: (cb) => ipcRenderer.on('updater:event', (_e, ev) => cb(ev)),
  },
});
