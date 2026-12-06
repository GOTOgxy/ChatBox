const sitesEl = document.getElementById('sites');
const buttons = new Map();
const unreadCounts = new Map();
let sites = [];
let hotkeys = { switcher: '', showApp: '', sites: {} };
let openedIds = new Set();
let currentActiveId = null;
let inactiveAppsFolded = false;
let alwaysShowFoldTriangle = false;
let droppedInSidebar = false;

function isBoxedConfig(site) {
  return !site.enabled || site.inSidebar === false;
}

function isMainSidebarSite(site) {
  return !isBoxedConfig(site) || openedIds.has(site.id);
}

function isBoxedSite(site) {
  return isBoxedConfig(site) && !openedIds.has(site.id);
}

function mainSiteOrderMatches() {
  const expected = sites.filter(isMainSidebarSite).map((site) => site.id);
  if (expected.length !== buttons.size) return false;
  let index = 0;
  for (const id of buttons.keys()) {
    if (id !== expected[index++]) return false;
  }
  return true;
}

function applyFoldState() {
  document.body.classList.toggle('inactive-folded', inactiveAppsFolded);
  document.body.classList.toggle('show-fold-triangle', inactiveAppsFolded || alwaysShowFoldTriangle);
  const foldBtn = document.getElementById('fold-inactive-btn');
  if (foldBtn) {
    foldBtn.title = inactiveAppsFolded ? '展开不活动应用(显示未打开应用)' : '收起不活动应用(隐藏未打开应用)';
  }
  for (const [siteId, button] of buttons) {
    const isOpened = openedIds.has(siteId) || siteId === currentActiveId;
    button.classList.toggle('inactive-folded', inactiveAppsFolded && !isOpened);
  }
}

function nearWhite(color) {
  const match = /^#([0-9a-f]{6})$/i.exec(color || '');
  if (!match) return false;
  const value = parseInt(match[1], 16);
  return ((value >> 16) & 255) > 235 && ((value >> 8) & 255) > 235 && (value & 255) > 235;
}

function displayAccel(accelerator) {
  const isMac = /mac/i.test(navigator.platform);
  return window.ChatBoxHotkeys.displayAccelerator(accelerator, isMac);
}

function render(list, activeId) {
  sites = list;
  currentActiveId = activeId || null;
  sitesEl.innerHTML = '';
  buttons.clear();
  list.filter(isMainSidebarSite).forEach((site, index) => {
    const button = document.createElement('button');
    button.className = 'site-btn' + (site.id === activeId ? ' active' : '');
    if (!openedIds.has(site.id)) button.classList.add('closed');
    button.title = site.name;
    button.innerHTML = '<span class="tile"><span class="badge"></span></span><span class="site-name"></span>';
    const tile = button.querySelector('.tile');
    const bg = site.color || '#ffffff';
    tile.style.background = bg;
    if (nearWhite(bg)) tile.classList.add('light-tile');
    if (site.icon) {
      tile.classList.add('has-icon');
      const img = document.createElement('img');
      img.src = site.icon;
      img.alt = '';
      tile.insertBefore(img, tile.firstChild);
    } else {
      tile.insertBefore(document.createTextNode(site.letter), tile.firstChild);
    }
    const unread = unreadCounts.get(site.id) || 0;
    if (unread > 0) {
      const badge = button.querySelector('.badge');
      badge.textContent = unread > 99 ? '99+' : String(unread);
      badge.classList.add('show');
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
      droppedInSidebar = false;
      event.dataTransfer.setData('text/plain', site.id);
      event.dataTransfer.effectAllowed = 'move';
      button.classList.add('dragging');
    });
    button.addEventListener('dragend', () => {
      button.classList.remove('dragging');
      document.querySelectorAll('.drop-target').forEach((el) => el.classList.remove('drop-target'));
      if (!droppedInSidebar) window.chatbox.siteDragEnd(site.id);
      droppedInSidebar = false;
    });
    button.addEventListener('dragover', (event) => {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      button.classList.add('drop-target');
    });
    button.addEventListener('dragleave', () => button.classList.remove('drop-target'));
    button.addEventListener('drop', (event) => {
      event.preventDefault();
      droppedInSidebar = true;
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
  applyFoldState();
  renderHiddenList();
  const activeBtn = currentActiveId ? buttons.get(currentActiveId) : null;
  if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
    activeBtn.scrollIntoView({ block: 'nearest' });
  }
}

// 盒子:收纳所有不在主列且未在本窗口打开的 APP。两种属性 —— 仅跳转(默认,可被地址栏命中)
// 与完全隐藏(右键设置,不被跳转);激活打开时临时移入左侧活跃列表,关闭后自动回到盒子。
function renderHiddenList() {
  const holder = document.getElementById('hidden-sites');
  const boxed = sites.filter(isBoxedSite);
  holder.innerHTML = '';
  const toggle = document.getElementById('hidden-toggle');
  toggle.style.display = boxed.length > 0 ? 'flex' : 'none';
  document.getElementById('hidden-count').textContent = String(boxed.length);
  if (boxed.length === 0) holder.classList.remove('expanded');
  for (const site of boxed) {
    const fullyHidden = !site.enabled;
    const button = document.createElement('button');
    button.className = 'site-btn hidden-site' + (fullyHidden ? ' fully' : '');
    button.dataset.id = site.id;
    const bg = site.color || '#ffffff';
    button.style.background = bg;
    if (nearWhite(bg)) button.classList.add('light-tile');
    button.title = fullyHidden
      ? `${site.name}(完全隐藏:单击跳转 · 右键恢复/设置)`
      : `${site.name}(仅跳转:单击跳转 · 右键恢复/设置)`;
    if (site.icon) {
      button.classList.add('has-icon');
      const img = document.createElement('img');
      img.src = site.icon;
      img.alt = '';
      button.appendChild(img);
    } else {
      const span = document.createElement('span');
      span.textContent = site.letter || '?';
      button.appendChild(span);
    }
    button.addEventListener('click', () => window.chatbox.jumpSite(site.id));
    button.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      window.chatbox.boxContextMenu(site.id);
    });
    holder.appendChild(button);
  }
}

// 滚轮减速:原生一格滚太多,按 0.4 倍细滚;滚动条隐藏但保留滚动能力。
function fineWheel(el) {
  el.addEventListener('wheel', (event) => {
    event.preventDefault();
    el.scrollTop += Math.max(-44, Math.min(44, event.deltaY * 0.4));
  }, { passive: false });
}
fineWheel(sitesEl);
fineWheel(document.getElementById('hidden-sites'));

document.getElementById('hidden-toggle').addEventListener('click', () => {
  document.getElementById('hidden-sites').classList.toggle('expanded');
});

const foldInactiveBtn = document.getElementById('fold-inactive-btn');
if (foldInactiveBtn) {
  foldInactiveBtn.addEventListener('click', () => window.chatbox.toggleFoldInactive());
}

function refreshTitles() {
  for (const site of sites.filter(isMainSidebarSite)) {
    const button = buttons.get(site.id);
    if (button) {
      const accel = displayAccel(hotkeys.sites[site.id]);
      button.title = isBoxedConfig(site)
        ? `${site.name} (临时显示 · 关闭后回隐藏 app)`
        : `${site.name} (${accel})`;
    }
  }
}

window.chatbox.onInit(({ sites: list, active, hotkeys: keys, opened, accentColor, theme, sidebarResizable, inactiveAppsFolded: folded, alwaysShowFoldTriangle: alwaysShow }) => {
  if (keys) hotkeys = keys;
  if (opened) openedIds = new Set(opened);
  inactiveAppsFolded = Boolean(folded);
  alwaysShowFoldTriangle = Boolean(alwaysShow);
  if (accentColor) document.documentElement.style.setProperty('--accent', accentColor);
  document.body.classList.toggle('can-resize', Boolean(sidebarResizable));
  applyTheme(theme);
  render(list, active);
});

window.chatbox.onFoldState(({ folded, alwaysShowTriangle }) => {
  if (folded !== undefined) inactiveAppsFolded = Boolean(folded);
  if (alwaysShowTriangle !== undefined) alwaysShowFoldTriangle = Boolean(alwaysShowTriangle);
  applyFoldState();
});

window.chatbox.onAccentUpdate(({ accentColor }) => {
  if (accentColor) document.documentElement.style.setProperty('--accent', accentColor);
});

window.chatbox.onThemeUpdate(({ theme }) => applyTheme(theme));

window.chatbox.onActive(({ id }) => {
  currentActiveId = id || null;
  for (const [siteId, button] of buttons) {
    button.classList.toggle('active', siteId === id);
  }
  const activeBtn = id ? buttons.get(id) : null;
  if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
    activeBtn.scrollIntoView({ block: 'nearest' });
  }
  applyFoldState();
});

window.chatbox.onUnread(({ id, unread }) => {
  unreadCounts.set(id, unread);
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
  if (!mainSiteOrderMatches()) {
    render(sites, currentActiveId);
    return;
  }
  for (const [siteId, button] of buttons) {
    button.classList.toggle('closed', !openedIds.has(siteId));
  }
  applyFoldState();
  renderHiddenList();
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

// 单击切换标题栏(延迟触发),双击执行设置里的动作(默认关闭/可改最大化);两者互不干扰。
let logoClickTimer = null;
function handleLogoClick() {
  if (logoClickTimer) {
    clearTimeout(logoClickTimer);
    logoClickTimer = null;
    window.chatbox.logoDoubleClick();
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

// 悬停齿轮向上展开导入/下载;竖条是 fold 的子节点,移进去不会触发 mouseleave。
// 收起留 150ms 宽限:掠过缝隙/圆角边缘再回来时不闪断。
const toolsFold = document.getElementById('tools-fold');
let foldTimer = 0;
toolsFold.addEventListener('mouseenter', () => {
  clearTimeout(foldTimer);
  toolsFold.classList.add('expanded');
});
toolsFold.addEventListener('mouseleave', () => {
  foldTimer = setTimeout(() => toolsFold.classList.remove('expanded'), 150);
});

window.chatbox.onDownloadsUpdate(({ downloads }) => {
  const active = downloads.filter((item) => item.state === 'progressing').length;
  const btn = document.getElementById('downloads-btn');
  const count = document.getElementById('downloads-count');
  btn.classList.toggle('has-downloads', downloads.length > 0);
  btn.classList.toggle('downloading', active > 0);
  count.textContent = active > 0 ? String(active) : '';
  count.classList.toggle('show', active > 0);
  const foldCount = document.getElementById('fold-count');
  foldCount.textContent = count.textContent;
  foldCount.classList.toggle('show', active > 0);
  document.getElementById('settings-btn').classList.toggle('downloading', active > 0);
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

resizeHandle.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  sidebarResizing = true;
  document.body.classList.add('resizing');
  try { resizeHandle.setPointerCapture(event.pointerId); } catch {}
  window.chatbox.sidebarResizeStart();
});

function endSidebarResize(event) {
  if (!sidebarResizing) return;
  sidebarResizing = false;
  document.body.classList.remove('resizing');
  if (event && event.pointerId !== undefined) {
    try {
      if (resizeHandle.hasPointerCapture(event.pointerId)) {
        resizeHandle.releasePointerCapture(event.pointerId);
      }
    } catch {}
  }
  window.chatbox.sidebarResizeEnd();
}
resizeHandle.addEventListener('pointerup', endSidebarResize);
resizeHandle.addEventListener('pointercancel', endSidebarResize);
window.addEventListener('mouseup', endSidebarResize);
window.addEventListener('blur', endSidebarResize);
