applyTheme('dark');
window.chatbox.onThemeUpdate(({ theme }) => applyTheme(theme));

const strip = document.getElementById('corner-strip');
const appsEl = document.getElementById('corner-apps');
const cornerBtn = document.getElementById('corner-btn');
const LONG_PRESS_MS = 200;
let sites = [];
let activeId = null;
let longPressTimer = null;
let pressInfo = null;
let isDragging = false;
let suppressClick = false;

function nearWhite(color) {
  const match = /^#([0-9a-f]{6})$/i.exec(color || '');
  if (!match) return false;
  const value = parseInt(match[1], 16);
  return ((value >> 16) & 255) > 235 && ((value >> 8) & 255) > 235 && (value & 255) > 235;
}

function render() {
  appsEl.innerHTML = '';
  for (const site of sites) {
    const button = document.createElement('button');
    button.className = 'corner-tile' + (site.id === activeId ? ' active' : '');
    button.dataset.id = site.id;
    button.style.background = site.color;
    button.title = site.name;
    if (site.icon) {
      const img = document.createElement('img');
      img.src = site.icon;
      img.alt = '';
      button.appendChild(img);
    } else {
      button.textContent = site.letter;
      if (nearWhite(site.color)) button.classList.add('light');
    }
    button.addEventListener('click', () => window.chatbox.activateSite(site.id));
    // 右键与侧边栏同一份菜单(主进程统一构建)。
    button.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      window.chatbox.contextMenu(site.id);
    });
    appsEl.appendChild(button);
  }
  // 展开期间名册变化(收进盒子/放回)时先清空限高再重测,竖条跟着增减。
  if (strip.classList.contains('expanded')) {
    appsEl.style.maxHeight = '';
    window.chatbox.hover({ expanded: true, height: strip.offsetHeight + 6 + 34 });
  }
}

window.chatbox.onSites((data) => {
  sites = data.sites || [];
  activeId = data.active || null;
  render();
});
window.chatbox.onActive(({ id }) => {
  activeId = id;
  render();
});

window.chatbox.onDirection(({ direction }) => {
  document.body.classList.toggle('expand-down', direction === 'down');
});

function endLongPress(event) {
  if (longPressTimer) {
    clearTimeout(longPressTimer);
    longPressTimer = null;
  }
  pressInfo = null;
  if (!isDragging) return;
  isDragging = false;
  cornerBtn.classList.remove('dragging');
  if (event && event.pointerId !== undefined) {
    try {
      if (cornerBtn.hasPointerCapture(event.pointerId)) {
        cornerBtn.releasePointerCapture(event.pointerId);
      }
    } catch {
    }
  }
  window.chatbox.dragEnd();
  setTimeout(() => {
    suppressClick = false;
  }, 0);
}

cornerBtn.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  pressInfo = { x: event.screenX, y: event.screenY, pointerId: event.pointerId };
  if (longPressTimer) clearTimeout(longPressTimer);
  longPressTimer = setTimeout(() => {
    longPressTimer = null;
    if (!pressInfo) return;
    isDragging = true;
    suppressClick = true;
    cornerBtn.classList.add('dragging');
    strip.classList.remove('expanded');
    window.chatbox.hover({ expanded: false });
    try { cornerBtn.setPointerCapture(pressInfo.pointerId); } catch {}
    window.chatbox.dragStart({ screenX: pressInfo.x, screenY: pressInfo.y });
  }, LONG_PRESS_MS);
});

cornerBtn.addEventListener('pointerup', endLongPress);
cornerBtn.addEventListener('pointercancel', endLongPress);
window.addEventListener('blur', endLongPress);

cornerBtn.addEventListener('click', () => {
  if (suppressClick) {
    suppressClick = false;
    return;
  }
  window.chatbox.openSettings();
});
// 竖条里不再放设置(与横杠单击重复);这个位置改为标题栏开关,悬浮/固定模式各走各的动作。
document.getElementById('corner-titlebar').addEventListener('click', () => window.chatbox.toggleTitlebar());
document.getElementById('corner-sidebar').addEventListener('click', () => window.chatbox.toggleSidebar());

// 悬停展开:先量出竖条高度报给主进程,把透明视图向上/向下长高;移出即收起。
// 图标列限高不能用 vh:量高度时视图还只有 34px 高,vh 会把列压成 0;
// 改为视图长高后按实际 innerHeight 像素限高,超出部分列内滚动。
function capApps() {
  appsEl.style.maxHeight = `${Math.max(60, window.innerHeight - 137)}px`;
}
window.addEventListener('resize', capApps);
document.body.addEventListener('mouseenter', () => {
  if (isDragging) return;
  strip.classList.add('expanded');
  appsEl.style.maxHeight = '';
  window.chatbox.hover({ expanded: true, height: strip.offsetHeight + 6 + 34 });
});
document.body.addEventListener('mouseleave', () => {
  if (isDragging) return;
  strip.classList.remove('expanded');
  window.chatbox.hover({ expanded: false });
});