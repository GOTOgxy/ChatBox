const { ipcRenderer } = require('electron');

const PREFIX = '--chatbox-site-id=';
const arg = process.argv.find((entry) => entry.startsWith(PREFIX));
const siteId = arg ? arg.slice(PREFIX.length) : '';

// Ctrl + 滚轮缩放整个网页:捕获阶段拦截,阻止页面自身与原生缩放,交由主进程按站点调节。
window.addEventListener('wheel', (event) => {
  if (!event.ctrlKey) return;
  event.preventDefault();
  event.stopPropagation();
  ipcRenderer.send('site:zoom-wheel', { id: siteId, direction: event.deltaY < 0 ? 'in' : 'out' });
}, { passive: false, capture: true });