const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sauceboxNative', {
  isElectron: true,
  fetchText: (url) => ipcRenderer.invoke('fetch-text', url),
});
