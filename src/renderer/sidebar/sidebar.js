const sitesEl = document.getElementById('sites');
const buttons = new Map();
let sites = [];
let hotkeys = { switcher: '', showApp: '', sites: {} };
let openedIds = new Set();

function nearWhite(color) {
  const match = /^#([0-9a-f]{6})$/i.exec(color || '');
  if (!match) return false;
  const value = parseInt(match[1], 16);
  return ((value >> 16) & 255) > 235 && ((value >> 8) & 255) > 235 && (value & 255) > 235;
}

function displayAccel(accelerator) {
  if (!accelerator) return '未设置';
  const isMac = /mac/i.test(navigator.platform);
  return accelerator
    .replace(/CommandOrControl/g, isMac ? 'Cmd' : 'Ctrl')
    .replace(/Command/g, 'Cmd')
    .replace(/Control/g, 'Ctrl')
    .replace(/Super/g, isMac ? 'Cmd' : 'Win');
}

function render(list, activeId) {
  sites = list;
  sitesEl.innerHTML = '';
  buttons.clear();
  list.filter((site) => site.enabled).forEach((site, index) => {
    const button = document.createElement('button');
    button.className = 'site-btn' + (site.id === activeId ? ' active' : '');
    if (!openedIds.has(site.id)) button.classList.add('closed');
    button.title = site.name;
    button.innerHTML = '<span class="tile"><span class="badge"></span></span><span class="site-name"></span>';
    const tile = button.querySelector('.tile');
    tile.style.background = site.color;
    if (site.icon) {
      tile.classList.add('has-icon');
      if (nearWhite(site.color)) tile.classList.add('light-tile');
      const img = document.createElement('img');
      img.src = site.icon;
      img.alt = '';
      tile.insertBefore(img, tile.firstChild);
    } else {
      tile.insertBefore(document.createTextNode(site.letter), tile.firstChild);
    }
    button.querySelector('.site-name').textContent = site.name;
    button.addEventListener('click', () => window.chatbox.activate(site.id));
    button.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      window.chatbox.contextMenu(site.id);
    });
    button.draggable = true;
    button.dataset.id = site.id;
    button.addEventListener('dragstart', (event) => {
      event.dataTransfer.setData('text/plain', site.id);
      event.dataTransfer.effectAllowed = 'move';
      button.classList.add('dragging');
    });
    button.addEventListener('dragend', () => {
      button.classList.remove('dragging');
      document.querySelectorAll('.drop-target').forEach((el) => el.classList.remove('drop-target'));
    });
    button.addEventListener('dragover', (event) => {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      button.classList.add('drop-target');
    });
    button.addEventListener('dragleave', () => button.classList.remove('drop-target'));
    button.addEventListener('drop', (event) => {
      event.preventDefault();
      button.classList.remove('drop-target');
      const draggedId = event.dataTransfer.getData('text/plain');
      if (!draggedId || draggedId === site.id) return;
      const order = sites.map((item) => item.id);
      const fromIndex = order.indexOf(draggedId);
      const toIndex = order.indexOf(site.id);
      if (fromIndex === -1 || toIndex === -1) return;
      order.splice(fromIndex, 1);
      order.splice(toIndex, 0, draggedId);
      window.chatbox.reorderSites(order);
    });
    sitesEl.appendChild(button);
    buttons.set(site.id, button);
  });
  refreshTitles();
  renderHiddenList();
}

function renderHiddenList() {
  const holder = document.getElementById('hidden-sites');
  const hidden = sites.filter((site) => !site.enabled);
  holder.innerHTML = '';
  const toggle = document.getElementById('hidden-toggle');
  toggle.style.display = hidden.length > 0 ? 'flex' : 'none';
  document.getElementById('hidden-count').textContent = String(hidden.length);
  if (hidden.length === 0) holder.classList.remove('expanded');
  for (const site of hidden) {
    const button = document.createElement('button');
    button.className = 'site-btn hidden-site';
    button.style.background = site.color;
    button.title = `${site.name}(已隐藏,点击恢复显示)`;
    if (site.icon) {
      button.classList.add('has-icon');
      button.style.background = site.color;
      if (nearWhite(site.color)) button.classList.add('light-tile');
      button.innerHTML = `<img src="${site.icon}" alt="" />`;
    } else {
      button.innerHTML = `<span>${site.letter}</span>`;
    }
    button.addEventListener('click', () => window.chatbox.restoreSite(site.id));
    holder.appendChild(button);
  }
}

document.getElementById('hidden-toggle').addEventListener('click', () => {
  document.getElementById('hidden-sites').classList.toggle('expanded');
});

function refreshTitles() {
  for (const site of sites.filter((item) => item.enabled)) {
    const button = buttons.get(site.id);
    if (button) {
      button.title = `${site.name} (${displayAccel(hotkeys.sites[site.id])})`;
    }
  }
}

window.chatbox.onInit(({ sites: list, active, hotkeys: keys, opened, accentColor, theme, sidebarResizable }) => {
  if (keys) hotkeys = keys;
  if (opened) openedIds = new Set(opened);
  if (accentColor) document.documentElement.style.setProperty('--accent', accentColor);
  document.body.classList.toggle('can-resize', Boolean(sidebarResizable));
  applyTheme(theme);
  render(list, active);
});

window.chatbox.onAccentUpdate(({ accentColor }) => {
  if (accentColor) document.documentElement.style.setProperty('--accent', accentColor);
});

window.chatbox.onThemeUpdate(({ theme }) => applyTheme(theme));

window.chatbox.onActive(({ id }) => {
  for (const [siteId, button] of buttons) {
    button.classList.toggle('active', siteId === id);
  }
});

window.chatbox.onUnread(({ id, unread }) => {
  const button = buttons.get(id);
  if (!button) return;
  const badge = button.querySelector('.badge');
  badge.textContent = unread > 99 ? '99+' : String(unread);
  badge.classList.toggle('show', unread > 0);
});

window.chatbox.onHotkeysUpdate((keys) => {
  hotkeys = keys;
  refreshTitles();
});

window.chatbox.onSitesUpdate(({ sites: list, active, hotkeys: keys, opened }) => {
  if (keys) hotkeys = keys;
  if (opened) openedIds = new Set(opened);
  render(list, active);
});

window.chatbox.onOpened(({ opened }) => {
  openedIds = new Set(opened);
  for (const [siteId, button] of buttons) {
    button.classList.toggle('closed', !openedIds.has(siteId));
  }
});

const logoBtn = document.getElementById('logo-btn');
let logoPress = null;
let logoDragMoved = false;

logoBtn.addEventListener('mousedown', (event) => {
  if (event.button !== 0) return;
  logoPress = { x: event.screenX, y: event.screenY };
  logoDragMoved = false;
});

window.addEventListener('mousemove', (event) => {
  if (!logoPress || logoDragMoved) return;
  if (Math.hypot(event.screenX - logoPress.x, event.screenY - logoPress.y) < 5) return;
  logoDragMoved = true;
  window.chatbox.dockedDragStart(logoPress.x, logoPress.y);
});

window.addEventListener('mouseup', () => {
  if (!logoPress) return;
  if (logoDragMoved) window.chatbox.dockedDragEnd();
  else handleLogoClick();
  logoPress = null;
});

// 单击切换标题栏(延迟触发),双击最大化/还原;两者互不干扰。
let logoClickTimer = null;
function handleLogoClick() {
  if (logoClickTimer) {
    clearTimeout(logoClickTimer);
    logoClickTimer = null;
    window.chatbox.toggleMaximize();
    return;
  }
  logoClickTimer = setTimeout(() => {
    logoClickTimer = null;
    window.chatbox.toggleTitlebar();
  }, 250);
}

logoBtn.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  window.chatbox.logoContextMenu();
});

window.addEventListener('blur', () => {
  if (logoPress && logoDragMoved) window.chatbox.dockedDragEnd();
  logoPress = null;
});

document.getElementById('add-btn').addEventListener('click', () => {
  window.chatbox.openPanel('site-add');
});

document.getElementById('settings-btn').addEventListener('click', () => {
  window.chatbox.openPanel('settings');
});
document.getElementById('import-btn').addEventListener('click', () => {
  window.chatbox.openPanel('import');
});
document.getElementById('downloads-btn').addEventListener('click', () => {
  window.chatbox.openPanel('downloads');
});

window.chatbox.onDownloadsUpdate(({ downloads }) => {
  const active = downloads.filter((item) => item.state === 'progressing').length;
  const btn = document.getElementById('downloads-btn');
  const count = document.getElementById('downloads-count');
  btn.classList.toggle('has-downloads', downloads.length > 0);
  btn.classList.toggle('downloading', active > 0);
  count.textContent = active > 0 ? String(active) : '';
  count.classList.toggle('show', active > 0);
});

// 侧边栏右缘拖拽调宽;宽度变化时切换紧凑/宽布局。
const resizeHandle = document.getElementById('resize-handle');
let sidebarResizing = false;

window.chatbox.onSidebarResizable(({ enabled }) => {
  document.body.classList.toggle('can-resize', Boolean(enabled));
});

function updateWidthClass() {
  const w = window.innerWidth;
  document.body.classList.toggle('wide', w >= 140);
  // 窄栏区间图标随宽度连续缩放:64px→44px 图标,40px→28px 图标。
  const tile = Math.max(28, Math.min(44, Math.round(28 + (Math.min(w, 64) - 40) * 2 / 3)));
  const style = document.body.style;
  style.setProperty('--tile', `${tile}px`);
  style.setProperty('--logo', `${tile - 4}px`);
  style.setProperty('--tile-img', `${Math.round(tile * 0.6)}px`);
}
window.addEventListener('resize', updateWidthClass);
updateWidthClass();

resizeHandle.addEventListener('mousedown', (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  sidebarResizing = true;
  document.body.classList.add('resizing');
  window.chatbox.sidebarResizeStart();
});

function endSidebarResize() {
  if (!sidebarResizing) return;
  sidebarResizing = false;
  document.body.classList.remove('resizing');
  window.chatbox.sidebarResizeEnd();
}
window.addEventListener('mouseup', endSidebarResize);
window.addEventListener('blur', endSidebarResize);
