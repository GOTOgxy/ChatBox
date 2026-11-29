const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('chatbox', {
  openSettings: () => ipcRenderer.send('panel:open', 'settings'),
  onThemeUpdate: (callback) => ipcRenderer.on('theme:update', (_event, data) => callback(data))
});