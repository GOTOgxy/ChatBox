const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('chatbox', {
  openSettings: () => ipcRenderer.send('panel:open', 'settings'),
  activateSite: (id) => ipcRenderer.send('corner:activate', id),
  contextMenu: (id) => ipcRenderer.send('site:context-menu', id),
  toggleSidebar: () => ipcRenderer.send('corner:toggle-sidebar'),
  toggleTitlebar: () => ipcRenderer.send('titlebar:toggle'),
  hover: (payload) => ipcRenderer.send('corner:hover', payload),
  dragStart: (payload) => ipcRenderer.send('corner:drag-start', payload),
  dragEnd: () => ipcRenderer.send('corner:drag-end'),
  onDirection: (callback) => ipcRenderer.on('corner:direction', (_event, data) => callback(data)),
  onSites: (callback) => ipcRenderer.on('corner:sites', (_event, data) => callback(data)),
  onActive: (callback) => ipcRenderer.on('corner:active', (_event, data) => callback(data)),
  onThemeUpdate: (callback) => ipcRenderer.on('theme:update', (_event, data) => callback(data))
});