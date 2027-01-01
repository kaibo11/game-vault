const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('play', {
  listen: callback => { ipcRenderer.on('play:show', (_, data) => callback(data)); },
  navigate: callback => { ipcRenderer.on('play:navigate', (_, key) => callback(key)); },
  action: (action, pid) => ipcRenderer.invoke('play:action', action, pid)
});
