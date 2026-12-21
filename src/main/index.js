const path = require('path');
const fs = require('fs');
const http = require('http');
const {
  app,
  BaseWindow,
  WebContentsView,
  globalShortcut,
  ipcMain,
  session,
  shell,
  Tray,
  Menu,
  nativeImage,
  nativeTheme,
  safeStorage,
  screen,
  dialog
} = require('electron');
const uaHints = require('../shared/ua-hints');
const hotkeyUtil = require('../shared/hotkeys');
const configStore = require('./config');
const sitesStore = require('./sites-store');
const nativeHost = require('./native-host');
const mechanisms = require('./mechanisms');
const sync = require('./sync');
const updater = require('./updater');
const downloads = require('./downloads');
const iconFetch = require('./mechanisms/icon-fetch');
require('./mechanisms/login-import');

let startHidden = process.argv.includes('--hidden');

const RENDER_PREF_FILE = 'render-mode.json';
function renderPrefPath() {
  return path.join(app.getPath('appData'), 'ChatBox', RENDER_PREF_FILE);
}
function readRenderPref() {
  try {
    return JSON.parse(fs.readFileSync(renderPrefPath(), 'utf8')) || {};
  } catch {
    return {};
  }
}
function writeRenderPref(patch) {
  try {
    const next = { ...readRenderPref(), ...patch };
    fs.mkdirSync(path.dirname(renderPrefPath()), { recursive: true });
    fs.writeFileSync(renderPrefPath(), JSON.stringify(next));
  } catch {
  }
}
const renderPref = readRenderPref();
let forceSoftware = Boolean(renderPref.software) || process.argv.includes('--software-render');
if (forceSoftware) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu-compositing');
}

// 从引擎层面去掉 navigator.webdriver 自动化标记(比 JS 覆盖更干净)
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
// 关闭 Windows 原生窗口遮挡检测:避免 show:false / hide() 后 Chromium 挂起合成器并回收子视图 GPU 表面,引发打开或复现黑屏
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

const SIDEBAR_WIDTH = 64;
const SIDEBAR_MIN = 40;
const SIDEBAR_MAX = 300;
const TITLEBAR_HEIGHT = 42;
const ROOT = path.join(__dirname, '..', '..');
const APP_ICON_ICO = path.join(ROOT, 'assets', 'icon.ico');
const APP_ICON_PNG = path.join(ROOT, 'assets', 'icon.png');

// 显式 --user-data-dir = 开发/隔离实例:换应用名与单例锁,避免与已安装本体互斥,
// 且目录不被 ChatAI→ChatBox 迁移逻辑覆盖。
const isolatedProfile = process.argv.some((arg) => arg.startsWith('--user-data-dir='));
app.setName(isolatedProfile ? 'ChatBoxDev' : 'ChatBox');
try {
  const appDataBase = app.getPath('appData');
  const newUserData = path.join(appDataBase, 'ChatBox');
  const oldUserData = path.join(appDataBase, 'ChatAI');
  if (!isolatedProfile) {
    app.setPath('userData', newUserData);
    if (fs.existsSync(oldUserData) && oldUserData !== newUserData) {
      fs.mkdirSync(newUserData, { recursive: true });
      for (const entry of fs.readdirSync(oldUserData)) {
        const from = path.join(oldUserData, entry);
        const to = path.join(newUserData, entry);
        if (fs.existsSync(to)) continue;
        fs.renameSync(from, to);
      }
    }
  }
} catch {
}

if (process.platform === 'win32') {
  app.setAppUserModelId('com.chatbox.app');
}

const windows = new Map();
let nextWindowId = 1;
let defaultWindowId = null;
let lastFocusedWindowId = null;
let switcherWindow = null;
let switcherReady = false;
let pendingSwitcherPayload = null;
let switcherOwnerId = null;
let panelWindow = null;
let panelView = null;
let panelReady = false;
let pendingPanelPayload = null;
let panelOwnerId = null;
let panelModalDepth = 0;
let panelBlurIgnoreUntil = 0;
let tray = null;
let config = null;
let sites = [];
let quitting = false;
let edgeTimer = null;
let lastWheelZoom = 0;

function getDefaultWindow() {
  return windows.get(defaultWindowId) || null;
}

function isWindowFocused(ctx) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return false;
  if (ctx.win.isFocused()) return true;
  return Boolean(ctx.titlebarWindow && !ctx.titlebarWindow.isDestroyed() && ctx.titlebarWindow.isFocused());
}

function getFocusedWindow() {
  for (const ctx of windows.values()) {
    if (isWindowFocused(ctx)) return ctx;
  }
  return null;
}

function getActiveOrDefaultWindow() {
  return getFocusedWindow() || windows.get(lastFocusedWindowId) || getDefaultWindow() || windows.values().next().value || null;
}

function findWindowByView(view) {
  if (!view) return null;
  for (const ctx of windows.values()) {
    for (const candidate of ctx.siteViews.values()) {
      if (candidate === view) return ctx;
    }
    if (ctx.sidebarView === view || ctx.cornerView === view || ctx.titlebarView === view) return ctx;
  }
  return null;
}

function windowByWebContents(wc) {
  if (!wc) return null;
  for (const ctx of windows.values()) {
    if (ctx.sidebarView && ctx.sidebarView.webContents === wc) return ctx;
    if (ctx.cornerView && ctx.cornerView.webContents === wc) return ctx;
    if (ctx.titlebarView && ctx.titlebarView.webContents === wc) return ctx;
    for (const view of ctx.siteViews.values()) {
      if (view.webContents === wc) return ctx;
    }
  }
  return null;
}

function resolveTargetWindow(event) {
  const sender = event && event.sender;
  if (sender) {
    if (panelView && !panelView.webContents.isDestroyed() && sender === panelView.webContents) {
      return windows.get(panelOwnerId) || getActiveOrDefaultWindow();
    }
    if (switcherWindow && !switcherWindow.isDestroyed()) {
      const sv = switcherWindow.contentView.children[0];
      if (sv && !sv.webContents.isDestroyed() && sender === sv.webContents) {
        return windows.get(switcherOwnerId) || getActiveOrDefaultWindow();
      }
    }
    const direct = windowByWebContents(sender);
    if (direct) return direct;
  }
  return getActiveOrDefaultWindow();
}

function findAnySiteView(id) {
  const def = getDefaultWindow();
  if (def && def.siteViews.has(id)) return def.siteViews.get(id);
  for (const ctx of windows.values()) {
    if (ctx.siteViews.has(id)) return ctx.siteViews.get(id);
  }
  return null;
}

function siteById(id) {
  return sites.find((site) => site.id === id);
}

function enabledSites() {
  return sites.filter((site) => site.enabled);
}

function persistSites() {
  sitesStore.save(sites);
  sync.schedulePush();
}

function hotkeysForWindow(ctx) {
  return {
    switcher: config.switcherHotkey,
    showApp: ctx && !ctx.isDefault ? (ctx.showAppHotkey || '') : config.showAppHotkey,
    sidebar: config.sidebarHotkey,
    foldInactive: config.foldInactiveHotkey,
    sites: { ...config.siteHotkeys },
    isDefaultWindow: !ctx || ctx.isDefault
  };
}

function broadcastHotkeys() {
  for (const ctx of windows.values()) {
    sendToSidebar(ctx, 'hotkeys:update', hotkeysForWindow(ctx));
  }
}

function broadcastSites() {
  for (const ctx of windows.values()) {
    sendToSidebar(ctx, 'sites:update', {
      sites,
      active: ctx.activeSiteId,
      hotkeys: hotkeysForWindow(ctx),
      opened: Array.from(ctx.siteViews.keys())
    });
    sendToCorner(ctx, 'corner:sites', cornerSitesPayload(ctx));
  }
  if (switcherWindow && !switcherWindow.isDestroyed()) {
    const owner = windows.get(switcherOwnerId) || getActiveOrDefaultWindow();
    const payload = { sites: switcherData(owner) };
    if (switcherReady) {
      const switcherView = switcherWindow.contentView.children[0];
      if (switcherView && !switcherView.webContents.isDestroyed()) {
        switcherView.webContents.send('switcher:sites', payload);
      }
    } else if (pendingSwitcherPayload) {
      pendingSwitcherPayload.sites = payload.sites;
    }
  }
}

function broadcastUnread(siteId, title = '') {
  let maxUnread = 0;
  for (const ctx of windows.values()) {
    const view = ctx.siteViews.get(siteId);
    if (view && !view.webContents.isDestroyed() && Number(view.__chatboxUnread) > maxUnread) {
      maxUnread = Number(view.__chatboxUnread);
    }
  }
  for (const ctx of windows.values()) {
    sendToSidebar(ctx, 'site:unread', { id: siteId, unread: maxUnread, title });
  }
  if (switcherWindow && !switcherWindow.isDestroyed()) {
    const switcherView = switcherWindow.contentView.children[0];
    if (switcherView && !switcherView.webContents.isDestroyed()) {
      switcherView.webContents.send('site:unread', { id: siteId, unread: maxUnread });
    }
  }
}

function chromeUserAgent() {
  const engineChrome = process.versions.chrome || '140.0.0.0';
  const chromeMajor = engineChrome.split('.')[0];
  // 自定义 UA 也统一为真实 Chrome 形态:UA 里只出现 major.0.0.0(UA Reduction 政策),
  // 完整 build 号只经由高熵 client hints 暴露(见 chromeClientHints),两处不混用。
  if (config.userAgent) return String(config.userAgent).replace(/Chrome\/[\d.]+/, `Chrome/${chromeMajor}.0.0.0`);
  const platform =
    process.platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : process.platform === 'darwin'
        ? 'Macintosh; Intel Mac OS X 10_15_7'
        : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.0.0 Safari/537.36`;
}

function firefoxUserAgent() {
  const platform =
    process.platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : process.platform === 'darwin'
        ? 'Macintosh; Intel Mac OS X 10.15'
        : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${platform}; rv:133.0) Gecko/20100101 Firefox/133.0`;
}

function siteSession(site) {
  return session.fromPartition(`persist:${site.id}`);
}

const proxyConfiguredPartitions = new Set();

async function applyPartitionProxy(ses, partitionKey) {
  if (config.proxyMode === 'custom' && config.proxyRules) {
    await ses.setProxy({ mode: 'fixed_servers', proxyRules: effectiveProxyRules() });
  } else if (config.proxyMode === 'direct') {
    await ses.setProxy({ mode: 'direct' });
  } else {
    await ses.setProxy({ mode: 'system' });
  }
  proxyConfiguredPartitions.add(partitionKey);
}

async function applyProxy() {
  proxyConfiguredPartitions.clear();
  const partitions = ['', ...sites.map((site) => `persist:${site.id}`)];
  for (const partition of partitions) {
    const ses = partition ? session.fromPartition(partition) : session.defaultSession;
    await applyPartitionProxy(ses, partition);
  }
}

function encodeProxyPass(plain) {
  if (safeStorage.isEncryptionAvailable()) {
    return 'enc:' + safeStorage.encryptString(String(plain)).toString('base64');
  }
  return 'plain:' + Buffer.from(String(plain), 'utf8').toString('base64');
}

function proxyPassword() {
  if (!config.proxyPassEnc) return '';
  const stored = String(config.proxyPassEnc);
  if (stored.startsWith('plain:')) {
    return Buffer.from(stored.slice(6), 'base64').toString('utf8');
  }
  const raw = stored.startsWith('enc:') ? stored.slice(4) : stored;
  try {
    return safeStorage.decryptString(Buffer.from(raw, 'base64'));
  } catch {
    if (!stored.startsWith('enc:') && !safeStorage.isEncryptionAvailable()) {
      try {
        return Buffer.from(raw, 'base64').toString('utf8');
      } catch {
        return '';
      }
    }
    return '';
  }
}

function buildProxyRules(type, host, port) {
  if (type === 'socks5') return `socks5=${host}:${port}`;
  return `http=${host}:${port};https=${host}:${port}`;
}

function effectiveProxyRules() {
  const rules = String(config.proxyRules || '').trim();
  const match = /^http=([^:;]+):(\d+)$/i.exec(rules);
  if (match) return `http=${match[1]}:${match[2]};https=${match[1]}:${match[2]}`;
  return rules;
}

function parseProxyRules(rules) {
  const match = /^(socks5|http)=([^:;]+):(\d+)/i.exec(String(rules || '').trim());
  if (!match) return { type: 'http', host: '', port: '' };
  return { type: match[1].toLowerCase(), host: match[2], port: match[3] };
}

function attachProxyAuth() {
  if (app.__chatboxProxyAuth) return;
  app.__chatboxProxyAuth = true;
  app.on('login', (event, _webContents, _details, authInfo, callback) => {
    if (authInfo && authInfo.isProxy && config.proxyMode === 'custom' && config.proxyUser) {
      event.preventDefault();
      callback(config.proxyUser, proxyPassword());
    }
  });
}

// 引擎 UA-CH 元数据快照:启动早期用隐藏探针页读一次。Electron 自身的品牌列表
// (GNAP 品牌 + Chromium + 真实 build 号 + 平台信息)是货真价实的 Chromium 140 值。
// 请求头原样以此为底(不再补 "Google Chrome"),页面 JS 也不覆写 userAgentData,
// 两头天然一致、零篡改;Electron 大版本升级(GNAP 轮转变化)后自动跟随。
let engineUAData = null;

async function probeEngineUAData() {
  // navigator.userAgentData 只在安全上下文存在(data: URL 读不到),这里起一个
  // 仅本机可达、用完即关的一次性 http 服务作为探针页。
  let server = null;
  let probe = null;
  try {
    server = http.createServer((_request, response) => {
      response.setHeader('content-type', 'text/html');
      response.end('<title>ua-probe</title>');
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    // 项目惯例只有 BaseWindow+WebContentsView:探针用游离视图(不挂任何窗口)即可跑 JS
    probe = new WebContentsView({
      webPreferences: { sandbox: true, partition: 'persist:ua-probe' }
    });
    // 探针页是本机回环地址,显式直连,避免系统代理劫持 localhost 导致读不到引擎值
    await session.fromPartition('persist:ua-probe').setProxy({ mode: 'direct' });
    // 探针只用于取更精确的引擎真值;任何异常/超时都不阻塞启动,回退值顶上
    const read = (async () => {
      await probe.webContents.loadURL(`http://127.0.0.1:${server.address().port}/`);
      return probe.webContents.executeJavaScript(`(async () => {
        try {
          const d = navigator.userAgentData;
          if (!d) return null;
          const hev = await d.getHighEntropyValues(['platformVersion','architecture','model','uaFullVersion','fullVersionList','bitness']);
          return {
            brands: d.brands || [], fullVersionList: hev.fullVersionList || [],
            platform: d.platform || '', mobile: Boolean(d.mobile),
            platformVersion: hev.platformVersion || '', architecture: hev.architecture || '',
            bitness: hev.bitness || '', model: hev.model || '', uaFullVersion: hev.uaFullVersion || ''
          };
        } catch (e) { return null; }
      })()`);
    })();
    read.catch(() => null);
    engineUAData = await Promise.race([read, new Promise((resolve) => setTimeout(() => resolve(null), 6000))]);
    console.log('[ua] engine UA-CH:', engineUAData ? '探针 OK ' + JSON.stringify(engineUAData.brands) : '探针失败/超时,使用回退值');
    // 同页顺带自检 WebGPU/Turnstile 关注特征:真实浏览器有 adapter,null 会被风控重点扣分
    if (engineUAData && probe && !probe.webContents.isDestroyed()) {
      try {
        const selfCheck = probe.webContents.executeJavaScript(`(async () => {
          const r = {};
          try { const a = await navigator.gpu.requestAdapter(); r.adapter = a ? 'OK' : 'null'; } catch (e) { r.adapter = 'err'; }
          try {
            const c = document.createElement('canvas');
            const gl = c.getContext('webgl2');
            const ex = gl && gl.getExtension('WEBGL_debug_renderer_info');
            r.webgl = ex ? String(gl.getParameter(ex.UNMASKED_RENDERER_WEBGL)).slice(0, 90) : (gl ? 'masked' : 'none');
          } catch (e) {}
          return JSON.stringify(r);
        })()`);
        selfCheck.catch(() => null);
        const gpu = await Promise.race([selfCheck, new Promise((resolve) => setTimeout(() => resolve('timeout'), 2000))]);
        console.log('[ua] selfcheck:', gpu);
      } catch (e) {}
    }
  } catch (e) {
    console.log('[ua] probe error:', (e && e.message) || e);
  } finally {
    if (probe && !probe.webContents.isDestroyed()) probe.webContents.close();
    if (server) server.close();
  }
}

function engineUADataForHints() {
  if (engineUAData) return engineUAData;
  // 探针未就绪/失败:先用按当前引擎实测的回退值顶上(不拖慢启动),稍后重试一次
  if (!engineUADataRetry) {
    engineUADataRetry = true;
    setTimeout(() => { probeEngineUAData(); }, 30000);
  }
  return uaHints.fallbackEngineUAData();
}
let engineUADataRetry = false;

function chromeClientHints() {
  // 保险丝:hints 构造绝不允许把异常抛进 webRequest 回调(会炸掉全站请求并弹主进程错误框)
  try {
    return uaHints.buildHints(engineUADataForHints());
  } catch (e) {
    console.error('[ua] buildHints failed:', e && e.message);
    return {
      'Sec-CH-UA': '"Chromium";v="' + String(process.versions.chrome || '140').split('.')[0] + '"',
      'Sec-CH-UA-Mobile': '?0',
      'Sec-CH-UA-Platform': '"Windows"'
    };
  }
}

function attachClientHints(ses) {
  if (ses.__chatboxClientHints) return;
  ses.__chatboxClientHints = true;
  ses.webRequest.onBeforeSendHeaders({ urls: ['*://*/*'] }, (details, callback) => {
    let headers;
    try {
      headers = { ...details.requestHeaders };
      let host = '';
      try { host = new URL(details.url).hostname; } catch (e) {}
      // Google 登录页伪装 Firefox:Firefox 不发送 Chromium client hints,
      // Google 据此跳过对 Chrome/Electron 内嵌环境的深度校验。
      if (/(^|\.)accounts\.google\.com$/.test(host)) {
        for (const key of Object.keys(headers)) {
          const lower = key.toLowerCase();
          if (lower.startsWith('sec-ch-ua') || lower === 'user-agent') delete headers[key];
        }
        headers['User-Agent'] = firefoxUserAgent();
        return callback({ requestHeaders: headers });
      }
      // 站点可能自行带上了引擎原始 hints,按大小写不敏感先删后写,保证覆盖唯一
      const hints = chromeClientHints();
      const hintNames = new Set(Object.keys(hints).map((name) => name.toLowerCase()));
      for (const key of Object.keys(headers)) {
        if (hintNames.has(key.toLowerCase())) delete headers[key];
      }
      for (const [name, value] of Object.entries(hints)) headers[name] = value;
      // OOPIF(挑战 iframe)的请求头也会落到 Electron 默认 UA;统一改写成纯 Chrome,
      // 与 stealth.js 逐 frame 清洗后的 navigator.userAgent 保持一致,避免头/JS 矛盾。
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'user-agent') delete headers[key];
      }
      headers['User-Agent'] = chromeUserAgent();
      callback({ requestHeaders: headers });
    } catch (e) {
      // 任何意外都放行原请求,绝不阻断页面加载
      console.error('[ua] client-hints hook failed:', e && e.message);
      callback({});
    }
  });
}

const DRAG_STRIP_ID = '__chatbox_drag_strip__';

function dragStripInjectCode() {
  const stripHeight = Math.max(4, Math.min(60, Number(config.webDragStripHeight) || 16));
  const enabled = config.webDragStrip ? 'true' : 'false';
  return `(() => {
    let strip = document.getElementById('${DRAG_STRIP_ID}');
    if (!strip) {
      strip = document.createElement('div');
      strip.id = '${DRAG_STRIP_ID}';
      document.documentElement.appendChild(strip);
    }
    // 用持久节点切换 app-region(而非反复增删节点):样式变化能可靠触发 Chromium
    // 重算可拖动区域,避免「关闭后仍可拖动」(删除节点有时不触发区域重算)。
    strip.style.cssText = ${enabled}
      ? 'position:fixed;top:0;left:0;right:0;height:${stripHeight}px;z-index:2147483647;-webkit-app-region:drag;cursor:grab;background:transparent;'
      : 'position:fixed;top:0;left:0;right:0;height:0;z-index:2147483647;-webkit-app-region:no-drag;pointer-events:none;';
  })()`;
}

function applyDragStripToView(view) {
  if (!view || view.webContents.isDestroyed()) return;
  view.webContents.executeJavaScript(dragStripInjectCode(), true)
    .then(() => { if (!view.webContents.isDestroyed()) view.webContents.invalidate(); })
    .catch(() => {});
}

function applyDragStripToAll() {
  for (const ctx of windows.values()) {
    for (const view of ctx.siteViews.values()) applyDragStripToView(view);
  }
}

function isGoogleSite(site) {
  try {
    if (/(^|\.)google\.com$/.test(new URL(site.url).hostname)) return true;
  } catch (e) {}
  return (site.domains || []).some((domain) => {
    const clean = String(domain).replace(/^\./, '');
    return clean === 'google.com' || clean.endsWith('.google.com');
  });
}

// 主世界补丁:必须走 MAIN world 注入。registerPreloadScript 的预加载脚本运行在
// 隔离世界,对页面主世界不可见(实测 navigator.plugins 等改动页面脚本完全读不到),
// 因此 stealth.js 打包为 stealth-ext 扩展(content_scripts world=MAIN),
// 每个站点会话 loadExtension 一次;document_start、全 frame(含挑战 iframe)、不受页面 CSP 限制。
// 注意:Chrome 分支刻意不做指纹覆写(裸引擎已原生一致),只兜底 languages / Firefox 伪装。
function stealthExtDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'stealth-ext')
    : path.join(__dirname, 'stealth-ext');
}

function attachStealth(ses) {
  if (ses.__chatboxStealth) return;
  ses.__chatboxStealth = true;
  try {
    (ses.extensions || ses).loadExtension(stealthExtDir())
      .catch((e) => console.log('[ua] stealth-ext load failed:', (e && e.message) || e));
  } catch (e) {
    console.log('[ua] stealth-ext load threw:', (e && e.message) || e);
  }
}

let stealthSourceCache = null;
function stealthSource() {
  if (stealthSourceCache === null) {
    try { stealthSourceCache = fs.readFileSync(path.join(stealthExtDir(), 'stealth.js'), 'utf8'); }
    catch (e) { stealthSourceCache = ''; }
  }
  return stealthSourceCache;
}

// 兜底:扩展装载是异步的,若站点首屏导航早于装载完成,该文档没赶上 document_start,
// 这里用主世界 executeJavaScript 补打一次(后续文档由扩展在 document_start 覆盖)。
function applyStealthLate(view) {
  if (view.webContents.isDestroyed()) return;
  const code = stealthSource();
  if (code) view.webContents.executeJavaScript(code, true).catch(() => {});
}

// 开/关站点 DevTools(独立窗口,不动无边框主窗布局)。F12 用。
function toggleSiteDevTools(id, ctx = getActiveOrDefaultWindow()) {
  if (!ctx) return;
  const target = id && siteById(id) ? id : ctx.activeSiteId;
  const view = ctx.siteViews.get(target);
  if (!view || view.webContents.isDestroyed()) return;
  if (view.webContents.isDevToolsOpened()) view.webContents.closeDevTools();
  else view.webContents.openDevTools({ mode: 'detach' });
}

// 打开(已开则聚焦)站点 DevTools。托盘 / 左上角图标右键菜单用;无站点时返回 false。
function openSiteDevTools(id, ctx = getActiveOrDefaultWindow()) {
  if (!ctx) return false;
  const target = id && siteById(id) ? id : ctx.activeSiteId;
  const view = ctx.siteViews.get(target);
  if (!view || view.webContents.isDestroyed()) return false;
  if (view.webContents.isDevToolsOpened()) {
    if (view.webContents.devToolsWebContents) view.webContents.devToolsWebContents.focus();
  } else {
    view.webContents.openDevTools({ mode: 'detach' });
  }
  return true;
}

function createSiteView(ctx, site) {
  const partitionKey = `persist:${site.id}`;
  const partition = siteSession(site);
  partition.setUserAgent(chromeUserAgent());
  attachClientHints(partition);
  attachStealth(partition);
  attachProxyAuth();
  downloads.attach(partition);
  const view = new WebContentsView({
    webPreferences: {
      partition: `persist:${site.id}`,
      // Keep inactive site views in Chromium's background budget.  Site views
      // are removed from the window while another site is active, so disabling
      // throttling here made every open ChatGPT/AI page keep running timers,
      // layout work, and React updates at full speed.
      backgroundThrottling: true,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, '..', 'preload', 'site.js'),
      additionalArguments: [`--chatbox-site-id=${site.id}`]
    }
  });
  view.setBackgroundColor('#ffffff');
  view.webContents.setAudioMuted(Boolean(ctx.muted));
  attachInWindowHotkeys(view.webContents);
  // 主 frame UA 再保一道。跨站 OOPIF(挑战 iframe)拿不到 session/webContents 级覆盖,
  // 仍会落到 Electron 默认 UA —— 那部分由 stealth.js 在 MAIN world 逐 frame 清洗,
  // 并由 attachClientHints 统一改写请求头 User-Agent,保证 JS 与请求头两头一致。
  view.webContents.setUserAgent(chromeUserAgent());
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) {
      const owner = findWindowByView(view) || getActiveOrDefaultWindow();
      // 页内新窗口指向别的已注册 APP:切过去用它的登录态,不在本分区开未登录副本。
      const matched = matchSiteForUrl(url);
      if (matched && matched.id !== site.id) {
        if (owner) jumpToMatched(owner, matched, url);
        return { action: 'deny' };
      }
      const current = siteById(site.id);
      if (current && current.openInApp) {
        view.webContents.loadURL(url);
      } else {
        shell.openExternal(url);
      }
    }
    return { action: 'deny' };
  });
  // 拦截自定义协议(bitbrowser:// 等)的主框架跳转,避免弹出系统「选择应用」对话框。
  view.webContents.on('will-navigate', (event, url) => {
    const owner = findWindowByView(view) || getActiveOrDefaultWindow();
    const matched = matchSiteForUrl(url);
    if (matched && matched.id !== site.id) {
      event.preventDefault();
      if (owner) jumpToMatched(owner, matched, url);
      return;
    }
    if (!/^https?:/i.test(url) && !/^about:/i.test(url)) {
      event.preventDefault();
    }
  });
  // 302 等服务器重定向不经过 will-navigate:落地后发现是别家 APP 再切过去,
  // 并把误入的页面退回本 APP,避免历史里留下别家登录页。
  view.webContents.on('did-navigate', (_event, url) => {
    const owner = findWindowByView(view) || getActiveOrDefaultWindow();
    const matched = matchSiteForUrl(url);
    if (!matched || matched.id === site.id) return;
    if (owner) jumpToMatched(owner, matched, url);
    if (view.webContents.navigationHistory.canGoBack()) {
      view.webContents.navigationHistory.goBack();
    } else {
      const now = Date.now();
      if (!view.__lastRedirectBackAt || now - view.__lastRedirectBackAt > 5000) {
        view.__lastRedirectBackAt = now;
        view.webContents.loadURL(site.url);
      } else {
        view.webContents.loadURL('about:blank');
      }
    }
  });
  view.webContents.on('did-finish-load', () => {
    view.__failRetries = 0;
    const current = siteById(site.id);
    if (current && !current.icon) tryFetchFavicon(site.id);
    applyDragStripToView(view);
    applyStealthLate(view);
    view.webContents.setZoomFactor(getSiteZoom(site.id));
    const owner = findWindowByView(view);
    if (owner) view.webContents.setAudioMuted(Boolean(owner.muted));
    if (owner && owner.activeSiteId === site.id && owner.win && !owner.win.isDestroyed() && owner.win.isVisible()) {
      view.webContents.invalidate();
    }
  });
  view.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    const retries = (view.__failRetries || 0) + 1;
    view.__failRetries = retries;
    if (retries > 3) return;
    setTimeout(() => {
      if (!view.webContents.isDestroyed() && view.webContents.getURL() === validatedURL) {
        view.webContents.reload();
      }
    }, 1500 * retries);
  });
  view.webContents.on('page-title-updated', (_event, title) => {
    const match = title.match(/^\((\d+)\)/);
    view.__chatboxUnread = match ? Number(match[1]) : 0;
    broadcastUnread(site.id, title);
  });
  const syncUrl = () => {
    const owner = findWindowByView(view);
    const titlebarVisible = owner && (owner.titlebarMode === 'docked'
      ? owner.dockedTitlebarVisible
      : (owner.titlebarWindow && !owner.titlebarWindow.isDestroyed() && owner.titlebarWindow.isVisible()));
    if (owner && titlebarVisible && owner.titlebarView && !owner.titlebarView.webContents.isDestroyed() && owner.activeSiteId === site.id) {
      owner.titlebarView.webContents.send('titlebar:url', { url: view.webContents.getURL() });
    }
  };
  view.webContents.on('did-navigate', syncUrl);
  view.webContents.on('did-navigate-in-page', syncUrl);
  view.webContents.on('enter-html-full-screen', () => {
    const owner = findWindowByView(view);
    if (owner && owner.siteViews.get(owner.activeSiteId) === view) {
      enterHtmlFullscreen(owner, view);
    }
  });
  view.webContents.on('leave-html-full-screen', () => {
    const owner = findWindowByView(view);
    if (owner && (!owner.fullscreenView || owner.fullscreenView === view)) {
      exitHtmlFullscreen(owner, { syncWindow: false });
    }
  });
  view.webContents.on('render-process-gone', (_event, details) => {
    const owner = findWindowByView(view);
    if (owner && owner.fullscreenView === view) {
      exitHtmlFullscreen(owner, { syncWindow: true });
    }
    if (details.reason !== 'clean-exit' && !view.webContents.isDestroyed()) {
      setTimeout(() => {
        if (!view.webContents.isDestroyed()) view.webContents.reload();
      }, 1000);
    }
  });
  view.webContents.on('context-menu', (_event, params) => {
    const stripHeight = Math.max(4, Math.min(60, Number(config.webDragStripHeight) || 16));
    if (config.webDragStrip && params.y < stripHeight) return; // 拖动条区域不弹菜单
    const wc = view.webContents;
    if (wc.isDestroyed()) return;
    const owner = findWindowByView(view) || getActiveOrDefaultWindow();
    const menu = Menu.buildFromTemplate([
      { label: '复制', enabled: Boolean(params.selectionText), click: () => { if (!wc.isDestroyed()) wc.copy(); } },
      { label: '粘贴', enabled: Boolean(params.isEditable), click: () => { if (!wc.isDestroyed()) wc.paste(); } },
      { type: 'separator' },
      { label: '刷新', click: () => { if (!wc.isDestroyed()) wc.reload(); } },
      { label: '上一页', enabled: wc.navigationHistory.canGoBack(), click: () => { if (!wc.isDestroyed()) wc.navigationHistory.goBack(); } },
      { label: '下一页', enabled: wc.navigationHistory.canGoForward(), click: () => { if (!wc.isDestroyed()) wc.navigationHistory.goForward(); } },
      { type: 'separator' },
      { label: 'app首页', click: () => { const cur = findWindowByView(view) || owner; if (cur) resetSiteHome(cur, site.id); } }
    ]);
    if (owner && owner.win && !owner.win.isDestroyed()) menu.popup({ window: owner.win });
  });
  if (proxyConfiguredPartitions.has(partitionKey)) {
    view.webContents.loadURL(site.url);
  } else {
    applyPartitionProxy(partition, partitionKey).catch(() => {}).finally(() => {
      if (!view.webContents.isDestroyed()) view.webContents.loadURL(site.url);
    });
  }
  ctx.siteViews.set(site.id, view);
  return view;
}

async function tryFetchFavicon(id) {
  const site = siteById(id);
  if (!site) return { ok: false };
  const targetCtx = getActiveOrDefaultWindow();
  if (!findAnySiteView(id) && targetCtx) {
    createSiteView(targetCtx, site);
    broadcastOpened(targetCtx);
  }
  const result = await mechanisms.run('icon-fetch', {
    site,
    getView: (siteId) => findAnySiteView(siteId)
  });
  if (result.ok && result.icon) {
    site.icon = result.icon;
    persistSites();
    broadcastSites();
  }
  return result;
}

function sendToSidebar(ctx, channel, payload) {
  if (ctx && ctx.sidebarView && !ctx.sidebarView.webContents.isDestroyed()) {
    ctx.sidebarView.webContents.send(channel, payload);
  }
}

function themeBg() {
  return config.theme === 'light' ? '#f2f3f6' : '#17181c';
}

function applyWebTheme() {
  const mode = config.webTheme;
  nativeTheme.themeSource = mode === 'dark' || mode === 'light' ? mode : 'system';
}

function broadcastTheme() {
  const theme = config.theme || 'dark';
  applyWebTheme();
  for (const ctx of windows.values()) {
    sendToSidebar(ctx, 'theme:update', { theme });
    if (ctx.titlebarView && !ctx.titlebarView.webContents.isDestroyed()) ctx.titlebarView.webContents.send('theme:update', { theme });
    if (ctx.cornerView && !ctx.cornerView.webContents.isDestroyed()) ctx.cornerView.webContents.send('theme:update', { theme });
    if (ctx.sidebarView && !ctx.sidebarView.webContents.isDestroyed()) ctx.sidebarView.setBackgroundColor(themeBg());
    if (ctx.titlebarView && !ctx.titlebarView.webContents.isDestroyed()) {
      ctx.titlebarView.setBackgroundColor(ctx.titlebarMode === 'docked' ? themeBg() : '#00000000');
    }
    if (ctx.win && !ctx.win.isDestroyed()) ctx.win.setBackgroundColor(themeBg());
  }
  if (panelView && !panelView.webContents.isDestroyed()) panelView.webContents.send('theme:update', { theme });
  if (switcherWindow && !switcherWindow.isDestroyed()) {
    const view = switcherWindow.contentView.children[0];
    if (view && !view.webContents.isDestroyed()) view.webContents.send('theme:update', { theme });
  }
}

function dockedTitlebarShown(ctx) {
  return Boolean(ctx && !ctx.htmlFullscreen && ctx.titlebarMode === 'docked' && ctx.dockedTitlebarVisible);
}

function syncDockedTitlebarView(ctx) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed() || !ctx.titlebarView || ctx.titlebarView.webContents.isDestroyed()) return;
  const has = ctx.win.contentView.children.includes(ctx.titlebarView);
  if (dockedTitlebarShown(ctx)) {
    if (!has) ctx.win.contentView.addChildView(ctx.titlebarView);
  } else if (has) {
    ctx.win.contentView.removeChildView(ctx.titlebarView);
  }
}

function sidebarPresent(ctx) {
  return Boolean(ctx && !ctx.htmlFullscreen && (!ctx.sidebarHidden || ctx.sidebarOverlay));
}

function enterHtmlFullscreen(ctx, view) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  if (ctx.htmlFullscreen && ctx.fullscreenView === view) return;
  ctx.htmlFullscreen = true;
  ctx.fullscreenView = view || ctx.fullscreenView || null;
  ctx.sidebarOverlay = false;
  ctx.edgeDwell = 0;
  stopDockedDrag(ctx);
  stopSidebarResize(ctx);
  stopCornerDrag(ctx);
  if (ctx.titlebarWindow && !ctx.titlebarWindow.isDestroyed() && ctx.titlebarWindow.isVisible()) {
    ctx.titlebarWindow.hide();
  }
  if (panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible() && panelOwnerId === ctx.id) {
    hidePanel();
  }
  ensureSidebarOnTop(ctx);
  syncDockedTitlebarView(ctx);
  layoutViews(ctx);
  syncCornerButton(ctx);
  schedulePaintRefresh(ctx, { nudge: true, delays: [120] });
}

function exitHtmlFullscreen(ctx, { syncWindow = true } = {}) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  const wasFullscreen = Boolean(ctx.htmlFullscreen);
  ctx.htmlFullscreen = false;
  ctx.fullscreenView = null;
  if (syncWindow && ctx.win.isFullScreen()) {
    ctx.win.setFullScreen(false);
  }
  if (!wasFullscreen) return;
  ensureSidebarOnTop(ctx);
  syncDockedTitlebarView(ctx);
  layoutViews(ctx);
  syncCornerButton(ctx);
  schedulePaintRefresh(ctx, { nudge: true, delays: [120] });
}

// 侧边栏可见时把它放到最上层(overlay 浮出时盖在全宽站点之上);隐藏时移除。
function ensureSidebarOnTop(ctx) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed() || !ctx.sidebarView) return;
  const has = ctx.win.contentView.children.includes(ctx.sidebarView);
  if (!sidebarPresent(ctx)) {
    if (has) ctx.win.contentView.removeChildView(ctx.sidebarView);
    return;
  }
  if (has) ctx.win.contentView.removeChildView(ctx.sidebarView);
  ctx.win.contentView.addChildView(ctx.sidebarView);
}

function showSidebarOverlay(ctx) {
  if (!ctx || !ctx.sidebarHidden || ctx.sidebarOverlay) return;
  ctx.sidebarOverlay = true;
  ensureSidebarOnTop(ctx);
  layoutViews(ctx);
}

function hideSidebarOverlay(ctx) {
  if (!ctx || !ctx.sidebarOverlay) return;
  ctx.sidebarOverlay = false;
  ensureSidebarOnTop(ctx);
  layoutViews(ctx);
}

function setSidebarHidden(ctx, hidden) {
  if (!ctx) return { ok: false };
  ctx.sidebarHidden = Boolean(hidden);
  // 只有默认窗口的侧边栏显隐会作为初始值持久化到 local.json;其他窗口独立控制,互不连累
  if (ctx.isDefault) {
    config.sidebarHidden = ctx.sidebarHidden;
    configStore.save(config);
  }
  ctx.sidebarOverlay = false;
  ctx.edgeDwell = 0;
  if (ctx.sidebarHidden) stopSidebarResize(ctx);
  ensureSidebarOnTop(ctx);
  layoutViews(ctx);
  syncCornerButton(ctx);
  if (ctx.titlebarView && !ctx.titlebarView.webContents.isDestroyed()) {
    ctx.titlebarView.webContents.send('sidebar:visibility', { hidden: ctx.sidebarHidden });
  }
  if (panelView && !panelView.webContents.isDestroyed() && panelOwnerId === ctx.id) {
    panelView.webContents.send('sidebar:visibility', { hidden: ctx.sidebarHidden });
  }
  return { ok: true, hidden: ctx.sidebarHidden };
}

function setSidebarResizable(enabled) {
  config.sidebarResizable = Boolean(enabled);
  if (!config.sidebarResizable) stopSidebarResize();
  configStore.save(config);
  for (const ctx of windows.values()) {
    sendToSidebar(ctx, 'sidebar:resizable', { enabled: config.sidebarResizable });
  }
  return { ok: true, sidebarResizable: config.sidebarResizable };
}

function normalizeAutoFoldSeconds(value) {
  const num = Number(value);
  return [30, 120, 300].includes(num) ? num : 0;
}

function sendFoldState(ctx) {
  sendToSidebar(ctx, 'sidebar:fold-state', {
    folded: Boolean(ctx && ctx.inactiveAppsFolded),
    alwaysShowTriangle: Boolean(ctx && ctx.alwaysShowFoldTriangle)
  });
}

function scheduleAutoFold(ctx) {
  if (!ctx) return;
  if (ctx.autoFoldTimer) {
    clearTimeout(ctx.autoFoldTimer);
    ctx.autoFoldTimer = null;
  }
  if (!ctx.win || ctx.win.isDestroyed()) return;
  if (!ctx.autoFoldInactiveSeconds || ctx.inactiveAppsFolded) return;
  ctx.autoFoldTimer = setTimeout(() => {
    ctx.autoFoldTimer = null;
    if (!ctx.win || ctx.win.isDestroyed() || ctx.inactiveAppsFolded || !ctx.autoFoldInactiveSeconds) return;
    setInactiveAppsFolded(ctx, true);
  }, ctx.autoFoldInactiveSeconds * 1000);
}

function setInactiveAppsFolded(ctx, folded) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return { ok: false };
  ctx.inactiveAppsFolded = Boolean(folded);
  sendFoldState(ctx);
  scheduleAutoFold(ctx);
  return { ok: true, inactiveAppsFolded: ctx.inactiveAppsFolded };
}

function setAlwaysShowFoldTriangle(ctx, enabled) {
  const value = Boolean(enabled);
  if (ctx) {
    ctx.alwaysShowFoldTriangle = value;
    sendFoldState(ctx);
  }
  if (!ctx || ctx.isDefault) {
    config.alwaysShowFoldTriangle = value;
    configStore.save(config);
    sync.schedulePush();
  }
  return { ok: true, alwaysShowFoldTriangle: value };
}

function setAutoFoldInactiveSeconds(ctx, seconds) {
  const value = normalizeAutoFoldSeconds(seconds);
  if (ctx) {
    ctx.autoFoldInactiveSeconds = value;
    scheduleAutoFold(ctx);
  }
  if (!ctx || ctx.isDefault) {
    config.autoFoldInactiveSeconds = value;
    configStore.save(config);
    sync.schedulePush();
  }
  return { ok: true, autoFoldInactiveSeconds: value };
}

// 隐藏侧边栏时,鼠标贴窗口左缘停留片刻即浮出侧边栏(overlay);移开自动收起。
function startEdgeWatch() {
  if (edgeTimer) return;
  edgeTimer = setInterval(() => {
    const edgeWidth = Math.max(2, Math.min(40, Number(config.sidebarEdgeWidth) || 16));
    const point = screen.getCursorScreenPoint();
    for (const ctx of windows.values()) {
      if (ctx.htmlFullscreen || !ctx.sidebarHidden) { ctx.edgeDwell = 0; continue; }
      if (!ctx.win || ctx.win.isDestroyed() || !ctx.win.isVisible() || !ctx.win.isFocused()) {
        if (ctx.sidebarOverlay) hideSidebarOverlay(ctx);
        ctx.edgeDwell = 0;
        continue;
      }
      const bounds = ctx.win.getBounds();
      const display = screen.getDisplayMatching(bounds);
      const left = Math.max(bounds.x, display.workArea.x);
      const insideY = point.y >= bounds.y && point.y <= bounds.y + bounds.height;
      if (!ctx.sidebarOverlay) {
        const inStrip = insideY && point.x >= left && point.x <= left + edgeWidth;
        if (inStrip) {
          ctx.edgeDwell += 90;
          if (ctx.edgeDwell >= 180) { showSidebarOverlay(ctx); ctx.edgeDwell = 0; }
        } else {
          ctx.edgeDwell = 0;
        }
      } else if (!insideY || point.x < bounds.x || point.x > bounds.x + currentSidebarWidth()) {
        hideSidebarOverlay(ctx);
      }
    }
  }, 90);
}

const CORNER_SIZE = 34;
const CORNER_MARGIN = 14;
const CORNER_STRIP_WIDTH = 46;

function titlebarEffectivelyHidden(ctx) {
  if (ctx && ctx.titlebarMode === 'docked') return !ctx.dockedTitlebarVisible;
  return !ctx || !ctx.titlebarWindow || ctx.titlebarWindow.isDestroyed() || !ctx.titlebarWindow.isVisible();
}

// 悬浮快捷入口:设置开启时常驻;否则仅在「侧边栏 + 标题栏都隐藏」时作为兜底跳出;网页全屏时隐藏。
function cornerShouldShow(ctx) {
  if (!ctx || ctx.htmlFullscreen) return false;
  const fallback = ctx.sidebarHidden && titlebarEffectivelyHidden(ctx);
  return Boolean(config.cornerButton) || fallback;
}

function normalizeCornerPosition(pos) {
  if (!pos || typeof pos !== 'object') return null;
  const rx = Number(pos.rx);
  const ry = Number(pos.ry);
  if (!Number.isFinite(rx) || !Number.isFinite(ry)) return null;
  return {
    rx: Math.max(0, Math.min(1, rx)),
    ry: Math.max(0, Math.min(1, ry))
  };
}

function cornerAnchorBounds(ctx) {
  const bounds = ctx.win.getContentBounds();
  const topOffset = dockedTitlebarShown(ctx) ? TITLEBAR_HEIGHT : 0;
  const minX = CORNER_MARGIN;
  const maxX = Math.max(minX, bounds.width - CORNER_STRIP_WIDTH - CORNER_MARGIN);
  const minY = topOffset + CORNER_MARGIN;
  const maxY = Math.max(minY, bounds.height - CORNER_SIZE - CORNER_MARGIN);
  const pos = normalizeCornerPosition(ctx.cornerPosition);
  const x = pos ? Math.round(minX + pos.rx * (maxX - minX)) : maxX;
  const y = pos ? Math.round(minY + pos.ry * (maxY - minY)) : maxY;
  return { bounds, minX, maxX, minY, maxY, x, y };
}

function positionCornerButton(ctx) {
  if (!ctx || !ctx.cornerView || ctx.cornerView.webContents.isDestroyed() || !ctx.win || ctx.win.isDestroyed()) return;
  const { bounds, minY, x, y } = cornerAnchorBounds(ctx);
  const expandedH = ctx.cornerExpandedHeight || 0;
  if (expandedH <= CORNER_SIZE) {
    sendToCorner(ctx, 'corner:direction', { direction: 'up' });
    setViewBounds(ctx.cornerView, { x, y, width: CORNER_STRIP_WIDTH, height: CORNER_SIZE });
    return;
  }
  const above = Math.max(0, y - minY);
  const below = Math.max(0, (bounds.height - CORNER_MARGIN) - (y + CORNER_SIZE));
  const neededExtra = expandedH - CORNER_SIZE;
  const direction = above < neededExtra && below > above ? 'down' : 'up';
  sendToCorner(ctx, 'corner:direction', { direction });
  if (direction === 'down') {
    const height = Math.min(expandedH, Math.max(CORNER_SIZE, CORNER_SIZE + below));
    setViewBounds(ctx.cornerView, { x, y, width: CORNER_STRIP_WIDTH, height });
  } else {
    const height = Math.min(expandedH, Math.max(CORNER_SIZE, CORNER_SIZE + above));
    const topY = Math.max(minY, y + CORNER_SIZE - height);
    setViewBounds(ctx.cornerView, { x, y: topY, width: CORNER_STRIP_WIDTH, height });
  }
}

function startCornerDrag(ctx, screenX, screenY) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed() || ctx.cornerDrag || ctx.htmlFullscreen) return;
  if (!cornerShouldShow(ctx)) return;
  ctx.cornerExpandedHeight = 0;
  positionCornerButton(ctx);
  const { x, y } = cornerAnchorBounds(ctx);
  const content = ctx.win.getContentBounds();
  const cursor = screen.getCursorScreenPoint();
  const startX = Number.isFinite(screenX) ? screenX : cursor.x;
  const startY = Number.isFinite(screenY) ? screenY : cursor.y;
  const offsetX = startX - (content.x + x);
  const offsetY = startY - (content.y + y);
  ctx.cornerDrag = {
    offsetX,
    offsetY,
    timer: setInterval(() => {
      if (!ctx.win || ctx.win.isDestroyed() || !ctx.cornerDrag) {
        stopCornerDrag(ctx);
        return;
      }
      const cur = screen.getCursorScreenPoint();
      const rect = ctx.win.getContentBounds();
      const { minX, maxX, minY, maxY } = cornerAnchorBounds(ctx);
      const nextX = Math.max(minX, Math.min(maxX, Math.round(cur.x - rect.x - ctx.cornerDrag.offsetX)));
      const nextY = Math.max(minY, Math.min(maxY, Math.round(cur.y - rect.y - ctx.cornerDrag.offsetY)));
      ctx.cornerPosition = {
        rx: maxX > minX ? (nextX - minX) / (maxX - minX) : 1,
        ry: maxY > minY ? (nextY - minY) / (maxY - minY) : 1
      };
      ctx.cornerExpandedHeight = 0;
      positionCornerButton(ctx);
    }, 16)
  };
}

function stopCornerDrag(ctx = null, { save = true } = {}) {
  if (!ctx) {
    for (const item of windows.values()) stopCornerDrag(item, { save });
    return;
  }
  if (!ctx.cornerDrag) return;
  clearInterval(ctx.cornerDrag.timer);
  ctx.cornerDrag = null;
  if (save) {
    config.cornerPosition = normalizeCornerPosition(ctx.cornerPosition);
    configStore.save(config);
  }
}

function resetCornerPosition() {
  stopCornerDrag(null, { save: false });
  config.cornerPosition = null;
  configStore.save(config);
  for (const ctx of windows.values()) {
    ctx.cornerPosition = null;
    ctx.cornerExpandedHeight = 0;
    positionCornerButton(ctx);
  }
  return { ok: true };
}

function syncCornerButton(ctx) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed() || !ctx.cornerView) return;
  const has = ctx.win.contentView.children.includes(ctx.cornerView);
  if (cornerShouldShow(ctx)) {
    if (has) ctx.win.contentView.removeChildView(ctx.cornerView);
    ctx.win.contentView.addChildView(ctx.cornerView);
    positionCornerButton(ctx);
  } else if (has) {
    ctx.win.contentView.removeChildView(ctx.cornerView);
  }
}

function createCornerView(ctx) {
  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'corner.js'),
      contextIsolation: true,
      sandbox: false
    }
  });
  view.setBackgroundColor('#00000000');
  attachInWindowHotkeys(view.webContents);
  view.webContents.loadFile(path.join(ROOT, 'src', 'renderer', 'corner', 'index.html'));
  view.webContents.on('did-finish-load', () => {
    view.webContents.send('theme:update', { theme: config.theme || 'dark' });
    view.webContents.send('corner:sites', cornerSitesPayload(ctx));
  });
  ctx.cornerView = view;
}

// 快捷入口竖条:主列 APP 以及本窗口临时打开的盒子 APP;隐藏 APP 关闭后自动退出竖条回盒子。
function cornerSitesPayload(ctx) {
  return {
    sites: sites
      .filter((site) => (site.enabled && site.inSidebar !== false) || (ctx && ctx.siteViews.has(site.id)))
      .map((site) => ({ id: site.id, name: site.name, color: site.color, icon: site.icon, letter: site.letter })),
    active: ctx ? ctx.activeSiteId : null
  };
}

function sendToCorner(ctx, channel, payload) {
  if (ctx && ctx.cornerView && !ctx.cornerView.webContents.isDestroyed()) ctx.cornerView.webContents.send(channel, payload);
}

// 网页缩放:按站点共享并持久化在本机 local.json(不同步);同站点多窗同步标题栏缩放显示。
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2.0;
const ZOOM_STEP = 1.1;
function clampZoom(factor) {
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, factor));
}
function getSiteZoom(id) {
  return clampZoom(Number((config.siteZoom || {})[id]) || 1);
}
function setSiteZoom(id, factor) {
  const value = clampZoom(factor);
  if (!config.siteZoom) config.siteZoom = {};
  config.siteZoom[id] = value;
  configStore.save(config);
  for (const ctx of windows.values()) {
    const view = ctx.siteViews.get(id);
    if (view && !view.webContents.isDestroyed()) view.webContents.setZoomFactor(value);
    if (ctx.activeSiteId === id && ctx.titlebarView && !ctx.titlebarView.webContents.isDestroyed()) {
      ctx.titlebarView.webContents.send('titlebar:zoom', { zoom: value });
    }
  }
  return value;
}
function stepSiteZoom(id, direction) {
  const current = getSiteZoom(id);
  return setSiteZoom(id, direction === 'in' ? current * ZOOM_STEP : current / ZOOM_STEP);
}

function currentSidebarWidth() {
  return Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.round(Number(config.sidebarWidth) || SIDEBAR_WIDTH)));
}

function layoutViews(ctx = getDefaultWindow()) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  const bounds = ctx.win.getContentBounds();
  const width = bounds.width;
  const height = bounds.height;
  const dockedShown = dockedTitlebarShown(ctx);
  const topOffset = dockedShown ? TITLEBAR_HEIGHT : 0;
  // 网页全屏时隐藏侧边栏/标题栏/角标并让当前站点铺满全屏;否则隐藏态站点占满全宽,overlay 浮出盖在上面。
  const sidebarW = currentSidebarWidth();
  const siteX = ctx.htmlFullscreen || ctx.sidebarHidden ? 0 : sidebarW;
  if (sidebarPresent(ctx)) {
    setViewBounds(ctx.sidebarView, { x: 0, y: topOffset, width: sidebarW, height: Math.max(0, height - topOffset) });
  }
  const activeView = ctx.siteViews.get(ctx.activeSiteId);
  if (activeView) {
    setViewBounds(activeView, { x: siteX, y: topOffset, width: Math.max(0, width - siteX), height: Math.max(0, height - topOffset) });
  }
  if (dockedShown && ctx.titlebarView && !ctx.titlebarView.webContents.isDestroyed()) {
    setViewBounds(ctx.titlebarView, { x: 0, y: 0, width, height: TITLEBAR_HEIGHT });
  }
  if (cornerShouldShow(ctx)) positionCornerButton(ctx);
}

function layoutAllViews() {
  for (const ctx of windows.values()) layoutViews(ctx);
}

function setViewBounds(view, bounds) {
  if (!view || view.webContents.isDestroyed()) return;
  const current = view.getBounds();
  if (current.x === bounds.x && current.y === bounds.y && current.width === bounds.width && current.height === bounds.height) {
    return;
  }
  view.setBounds(bounds);
}

function visibleChildViews(ctx) {
  const views = [];
  if (!ctx) return views;
  if (sidebarPresent(ctx) && ctx.sidebarView && !ctx.sidebarView.webContents.isDestroyed()) views.push(ctx.sidebarView);
  const activeView = ctx.siteViews.get(ctx.activeSiteId);
  if (activeView && !activeView.webContents.isDestroyed()) views.push(activeView);
  if (dockedTitlebarShown(ctx) && ctx.titlebarView && !ctx.titlebarView.webContents.isDestroyed()) {
    views.push(ctx.titlebarView);
  }
  if (cornerShouldShow(ctx) && ctx.cornerView && !ctx.cornerView.webContents.isDestroyed()) views.push(ctx.cornerView);
  return views;
}

function nudgeViewSurface(ctx, view) {
  if (!ctx || !view || view.webContents.isDestroyed()) return;
  const bounds = view.getBounds();
  if (bounds.width <= 1 || bounds.height <= 1) return;
  const prev = ctx.viewNudgeTimers.get(view);
  if (prev) clearTimeout(prev);
  // 仅对子视图内缩 1px 再于下一帧通过 layoutViews() 还原(不改外框尺寸),
  // 强制 Chromium RenderWidgetHostViewAura / DelegatedFrameHost 重新提交合成帧,且避免整窗闪烁。
  view.setBounds({ ...bounds, height: bounds.height - 1 });
  const timer = setTimeout(() => {
    ctx.viewNudgeTimers.delete(view);
    if (!view.webContents.isDestroyed() && ctx.win && !ctx.win.isDestroyed()) {
      layoutViews(ctx);
      view.webContents.invalidate();
    }
  }, 16);
  ctx.viewNudgeTimers.set(view, timer);
}

// 刷新可见子视图绘制:常规调用仅 invalidate();show/restore/插拔/GPU恢复时附带子视图 1px 表面微调。
function forceRepaintViews(ctx, { nudge = false } = {}) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  const now = Date.now();
  const canNudge = nudge && ctx.win.isVisible() && !ctx.win.isMinimized() && (now - ctx.lastNudgeAt >= 30);
  if (canNudge) {
    ctx.lastNudgeAt = now;
    layoutViews(ctx);
  }
  for (const view of visibleChildViews(ctx)) {
    view.webContents.invalidate();
    if (canNudge && view !== ctx.cornerView) nudgeViewSurface(ctx, view);
  }
}

function schedulePaintRefresh(ctx, { nudge = true, delays = [180] } = {}) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  ctx.win.setBackgroundColor(themeBg());
  if (ctx.sidebarView && !ctx.sidebarView.webContents.isDestroyed()) ctx.sidebarView.setBackgroundColor(themeBg());
  if (ctx.titlebarView && !ctx.titlebarView.webContents.isDestroyed() && ctx.titlebarMode === 'docked') {
    ctx.titlebarView.setBackgroundColor(themeBg());
  }
  forceRepaintViews(ctx, { nudge });
  for (const timer of ctx.repaintFollowupTimers) clearTimeout(timer);
  ctx.repaintFollowupTimers = [];
  for (const delay of delays) {
    const timer = setTimeout(() => {
      if (!ctx.win || ctx.win.isDestroyed() || !ctx.win.isVisible() || ctx.win.isMinimized()) return;
      forceRepaintViews(ctx, { nudge: true });
    }, delay);
    ctx.repaintFollowupTimers.push(timer);
  }
}

// 多屏拔插保护:把窗口 bounds 校验/夹回当前真实存在的显示器。副屏被物理拔出后,
// 停留在其上的窗口坐标会失效(完全落在所有屏幕之外),快捷键/托盘也唤不出本体。
// 这里检测窗口是否与任一显示器工作区有足够交集,没有则居中搬回目标显示器(默认主屏),
// 尺寸夹进工作区。窗口仍有 >=120px 落在某屏内时视为可用,尊重用户摆放,不做搬动。
function clampBoundsToVisibleDisplay(bounds, targetDisplay) {
  const width = Math.max(640, Math.round(Number(bounds.width) || 1200));
  const height = Math.max(480, Math.round(Number(bounds.height) || 800));
  const hasPos = Number.isFinite(bounds.x) && Number.isFinite(bounds.y);
  if (hasPos) {
    const visible = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      const ix = Math.min(bounds.x + width, a.x + a.width) - Math.max(bounds.x, a.x);
      const iy = Math.min(bounds.y + height, a.y + a.height) - Math.max(bounds.y, a.y);
      return ix >= Math.min(120, width) && iy >= Math.min(120, height);
    });
    if (visible) return { x: Math.round(bounds.x), y: Math.round(bounds.y), width, height };
  }
  const target = targetDisplay || screen.getPrimaryDisplay();
  const a = target.workArea;
  const w = Math.min(width, a.width);
  const h = Math.min(height, a.height);
  return {
    x: Math.round(a.x + (a.width - w) / 2),
    y: Math.round(a.y + (a.height - h) / 2),
    width: w,
    height: h
  };
}

// 窗口若已不在任何可见屏内,搬回光标所在屏(用户正看着的那块);默认窗口落盘新坐标。
function ensureWindowOnScreen(ctx) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed() || ctx.win.isMinimized()) return;
  const current = ctx.win.getBounds();
  const target = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const fixed = clampBoundsToVisibleDisplay(current, target);
  if (fixed.x === current.x && fixed.y === current.y && fixed.width === current.width && fixed.height === current.height) return;
  ctx.win.setBounds(fixed);
  if (ctx.isDefault) {
    config.windowBounds = fixed;
    configStore.save(config);
  }
  layoutViews(ctx);
  positionFloatingTitlebar(ctx);
}

// 显示器热插拔/分辨率变化:把所有存活窗口与悬浮栏/面板搬回可见屏,并强制重绘以缓解拔屏后
// GPU 表面丢失导致的整窗黑屏。切换器是瞬时弹窗,直接收起避免停留在失效坐标上。
function handleDisplayChange() {
  for (const ctx of windows.values()) {
    if (!ctx.win || ctx.win.isDestroyed()) continue;
    ensureWindowOnScreen(ctx);
    positionFloatingTitlebar(ctx);
    schedulePaintRefresh(ctx, { nudge: true, delays: [200, 600] });
  }
  if (panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible()) positionPanelWindow();
  if (switcherWindow && !switcherWindow.isDestroyed() && switcherWindow.isVisible()) hideSwitcher();
  rebuildTrayMenu();
}

// 托盘「挪动窗口至」:把全部存活窗口居中搬到指定显示器(无论当前是否激活/聚焦),跟随悬浮栏/面板。
function moveWindowToDisplay(ctx, display, index = 0) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed() || !display) return;
  const wasVisible = ctx.win.isVisible();
  if (ctx.win.isMinimized()) ctx.win.restore();
  if (ctx.win.isMaximized()) ctx.win.unmaximize();
  const current = ctx.win.getBounds();
  const a = display.workArea;
  const width = Math.min(Math.max(640, current.width), a.width);
  const height = Math.min(Math.max(480, current.height), a.height);
  const step = (index % 5) * 28;
  const baseX = Math.round(a.x + (a.width - width) / 2);
  const baseY = Math.round(a.y + (a.height - height) / 2);
  const bounds = {
    x: Math.min(Math.max(baseX + step, a.x), a.x + a.width - width),
    y: Math.min(Math.max(baseY + step, a.y), a.y + a.height - height),
    width,
    height
  };
  ctx.win.setBounds(bounds);
  if (ctx.isDefault) {
    config.windowBounds = bounds;
    configStore.save(config);
  }
  layoutViews(ctx);
  positionFloatingTitlebar(ctx);
  if (panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible() && panelOwnerId === ctx.id) positionPanelWindow();
  if (wasVisible || ctx.isDefault) {
    showWindow(ctx);
  }
}

function moveAllWindowsToDisplay(display) {
  if (!display) return;
  const list = Array.from(windows.values());
  const activeBefore = getActiveOrDefaultWindow();
  list.forEach((ctx, index) => moveWindowToDisplay(ctx, display, index));
  if (activeBefore && activeBefore.win && !activeBefore.win.isDestroyed() && activeBefore.win.isVisible()) {
    activeBefore.win.focus();
    lastFocusedWindowId = activeBefore.id;
  }
  rebuildTrayMenu();
}

// 托盘「挪动窗口至」二级菜单:列出当前所有显示器,主屏标注;全部存活窗口均在该屏时打勾。
function buildMoveToSubmenu() {
  const primaryId = screen.getPrimaryDisplay().id;
  const list = Array.from(windows.values()).filter((c) => c.win && !c.win.isDestroyed());
  const displayIds = new Set(list.map((c) => screen.getDisplayMatching(c.win.getBounds()).id));
  const commonId = displayIds.size === 1 ? displayIds.values().next().value : null;
  return screen.getAllDisplays().map((d, i) => ({
    label: `显示器 ${i + 1} · ${d.bounds.width}×${d.bounds.height}${d.id === primaryId ? ' · 主屏' : ''}`,
    type: 'radio',
    checked: d.id === commonId,
    click: () => moveAllWindowsToDisplay(d)
  }));
}

function activateSite(ctx, id, { focus = true, allowHidden = false } = {}) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  const site = siteById(id);
  if (!site || (!site.enabled && !allowHidden && !ctx.siteViews.has(id))) return;
  if (!ctx.siteViews.has(id)) createSiteView(ctx, site);
  if (ctx.htmlFullscreen && ctx.activeSiteId !== id) {
    exitHtmlFullscreen(ctx, { syncWindow: true });
  }
  if (ctx.activeSiteId && ctx.activeSiteId !== id) {
    const previous = ctx.siteViews.get(ctx.activeSiteId);
    if (previous) ctx.win.contentView.removeChildView(previous);
  }
  ctx.activeSiteId = id;
  const view = ctx.siteViews.get(id);
  ctx.win.contentView.addChildView(view);
  ensureSidebarOnTop(ctx);
  layoutViews(ctx);
  syncCornerButton(ctx);
  if (!view.webContents.isDestroyed()) {
    view.webContents.setZoomFactor(getSiteZoom(id));
    view.webContents.setAudioMuted(Boolean(ctx.muted));
    if (ctx.win.isVisible()) view.webContents.invalidate();
    if (focus) view.webContents.focus();
  }
  scheduleAutoFold(ctx);
  const index = ctx.recentOrder.indexOf(id);
  if (index !== -1) ctx.recentOrder.splice(index, 1);
  ctx.recentOrder.unshift(id);
  if (ctx.isDefault) {
    config.lastActive = id;
    configStore.save(config);
  }
  sendToSidebar(ctx, 'site:active', { id });
  sendToCorner(ctx, 'corner:active', { id });
  sendToSidebar(ctx, 'hotkeys:update', hotkeysForWindow(ctx));
  broadcastOpened(ctx);
  if (ctx.titlebarMode === 'docked') pushTitlebarState(ctx);
  if (switcherWindow && !switcherWindow.isDestroyed() && switcherOwnerId === ctx.id) {
    const switcherView = switcherWindow.contentView.children[0];
    if (switcherView && !switcherView.webContents.isDestroyed()) {
      switcherView.webContents.send('site:active', { id });
    }
  }
  rebuildTrayMenu();
}

function broadcastOpened(ctx) {
  if (!ctx) return;
  sendToSidebar(ctx, 'sites:opened', { opened: Array.from(ctx.siteViews.keys()) });
  sendToCorner(ctx, 'corner:sites', cornerSitesPayload(ctx));
}

function closeSiteView(ctx, id) {
  if (!ctx) return;
  const view = ctx.siteViews.get(id);
  if (!view) return;
  if (ctx.htmlFullscreen && (ctx.fullscreenView === view || ctx.activeSiteId === id)) {
    exitHtmlFullscreen(ctx, { syncWindow: true });
  }
  if (ctx.win && !ctx.win.isDestroyed()) {
    ctx.win.contentView.removeChildView(view);
  }
  ctx.siteViews.delete(id);
  if (!view.webContents.isDestroyed()) view.webContents.close();
  broadcastUnread(id, '');
  if (ctx.activeSiteId === id) {
    ctx.activeSiteId = null;
    if (ctx.isDefault) {
      config.lastActive = '';
      configStore.save(config);
    }
    sendToSidebar(ctx, 'site:active', { id: null });
    sendToCorner(ctx, 'corner:active', { id: null });
    if (ctx.titlebarMode === 'docked') pushTitlebarState(ctx);
  }
  broadcastOpened(ctx);
  scheduleAutoFold(ctx);
  rebuildTrayMenu();
}

// 标题栏「默认 APP」按钮:跳到默认 APP(未打开则打开并切换 UI/侧边栏);默认为空白时回空白页。
function goToDefaultApp(ctx) {
  if (!ctx) return;
  const site = config.defaultAppId ? siteById(config.defaultAppId) : null;
  if (site && site.enabled) activateSite(ctx, site.id);
  else showBlank(ctx);
}

// 回空白页:仅把当前视图移出内容区(仍常驻内存、侧边栏显示已打开),不销毁。
function showBlank(ctx) {
  if (!ctx) return;
  if (ctx.htmlFullscreen) {
    exitHtmlFullscreen(ctx, { syncWindow: true });
  }
  if (ctx.activeSiteId) {
    const view = ctx.siteViews.get(ctx.activeSiteId);
    if (view && ctx.win && !ctx.win.isDestroyed()) ctx.win.contentView.removeChildView(view);
  }
  ctx.activeSiteId = null;
  if (ctx.isDefault) {
    config.lastActive = '';
    configStore.save(config);
  }
  sendToSidebar(ctx, 'site:active', { id: null });
  sendToCorner(ctx, 'corner:active', { id: null });
  if (ctx.titlebarMode === 'docked') pushTitlebarState(ctx);
  broadcastOpened(ctx);
  layoutViews(ctx);
  syncCornerButton(ctx);
  scheduleAutoFold(ctx);
  rebuildTrayMenu();
}

// 迁移或新开 APP 到目标窗口(选型 A:源窗口已打开该 APP 时直接迁移其 WebContentsView 保留现场)
function migrateOrOpenSiteInWindow(sourceCtx, targetCtx, id) {
  if (!targetCtx || !targetCtx.win || targetCtx.win.isDestroyed()) return;
  const site = siteById(id);
  if (!site) return;
  if (sourceCtx && sourceCtx !== targetCtx && sourceCtx.siteViews.has(id) && !targetCtx.siteViews.has(id)) {
    const view = sourceCtx.siteViews.get(id);
    if (sourceCtx.htmlFullscreen && (sourceCtx.fullscreenView === view || sourceCtx.activeSiteId === id)) {
      exitHtmlFullscreen(sourceCtx, { syncWindow: true });
    }
    if (sourceCtx.win && !sourceCtx.win.isDestroyed()) {
      sourceCtx.win.contentView.removeChildView(view);
    }
    sourceCtx.siteViews.delete(id);
    if (sourceCtx.activeSiteId === id) {
      const nextId = sourceCtx.recentOrder.find((sid) => sid !== id && sourceCtx.siteViews.has(sid)) || null;
      if (nextId) activateSite(sourceCtx, nextId, { focus: false, allowHidden: true });
      else showBlank(sourceCtx);
    } else {
      broadcastOpened(sourceCtx);
    }
    targetCtx.siteViews.set(id, view);
    if (!view.webContents.isDestroyed()) {
      view.webContents.setAudioMuted(Boolean(targetCtx.muted));
    }
    activateSite(targetCtx, id, { focus: true, allowHidden: true });
    forceRepaintViews(targetCtx, { nudge: true });
    broadcastUnread(id, '');
    return;
  }
  activateSite(targetCtx, id, { focus: true, allowHidden: true });
}

// 地址栏命中已注册 APP 时直接切过去(用该 APP 自己的登录态),不在当前分区开未登录副本。
// 存储仍各 APP 隔离,这里只做"跳转",不借用任何 Cookie。
function urlHostKey(url) {
  try {
    return new URL(url).host.toLowerCase().replace(/^www\./, '');
  } catch (e) {
    return '';
  }
}

function matchSiteForUrl(url) {
  const key = urlHostKey(url);
  if (!key) return null;
  return enabledSites().find((site) => urlHostKey(site.url) === key) || null;
}

// 判断输入地址是否就是 APP 注册首页(忽略末尾斜杠):是 = 只想切过去,保留 APP 当前页面。
function isSiteHomeUrl(site, url) {
  const norm = (u) => {
    try {
      const x = new URL(u);
      return x.origin + x.pathname.replace(/\/+$/, '') + x.search;
    } catch (e) {
      return '';
    }
  };
  const a = norm(url);
  return Boolean(a) && a === norm(site.url);
}

// 按优先级解析跳转目标窗口:
// 1. 触发跳转的当前窗口已打开该 APP -> 留在当前窗口;
// 2. 否则按窗口打开顺序(默认窗第一,其余按 id 递增)找第一个已打开该 APP 的窗口;
// 3. 所有窗口均未打开 -> 回到当前窗口新建该 APP 并跳转。
function resolveJumpTargetWindow(sourceCtx, siteId) {
  if (sourceCtx && sourceCtx.win && !sourceCtx.win.isDestroyed() && sourceCtx.siteViews.has(siteId)) {
    return sourceCtx;
  }
  const ordered = Array.from(windows.values())
    .filter((w) => w && w.win && !w.win.isDestroyed())
    .sort((a, b) => (a.isDefault === b.isDefault ? a.id - b.id : (a.isDefault ? -1 : 1)));
  return ordered.find((w) => w.siteViews.has(siteId)) || sourceCtx;
}

// 统一跳转入口:优先命中本窗或已打开该 APP 的窗口并切过去,地址比注册首页更深时在其分区内继续导航。
function jumpToMatched(ctx, matched, url) {
  if (!ctx || !matched) return;
  const targetCtx = resolveJumpTargetWindow(ctx, matched.id);
  if (!targetCtx || !targetCtx.win || targetCtx.win.isDestroyed()) return;
  if (targetCtx !== ctx) showWindow(targetCtx);
  activateSite(targetCtx, matched.id);
  const target = targetCtx.siteViews.get(matched.id);
  if (target && !isSiteHomeUrl(matched, url)) target.webContents.loadURL(url);
}

function showWindow(ctx = getDefaultWindow()) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  if (ctx.win.isMinimized()) ctx.win.restore();
  ensureWindowOnScreen(ctx);
  const wasVisible = ctx.win.isVisible();
  ctx.win.show();
  ctx.win.focus();
  lastFocusedWindowId = ctx.id;
  if (wasVisible) {
    forceRepaintViews(ctx, { nudge: false });
  } else {
    schedulePaintRefresh(ctx, { nudge: true, delays: [150] });
  }
  rebuildTrayMenu();
}

function toggleWindowVisibility(ctx = getDefaultWindow()) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  if (ctx.win.isVisible() && !ctx.win.isMinimized() && isWindowFocused(ctx)) {
    ctx.win.hide();
    return;
  }
  showWindow(ctx);
}

function defaultBrowserScheme() {
  try {
    const { execFileSync } = require('child_process');
    if (process.platform === 'win32') {
      const progId = execFileSync('reg', [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice',
        '/v', 'ProgId'
      ], { encoding: 'utf8' });
      if (/edge/i.test(progId)) return 'microsoft-edge';
      return 'chrome';
    }
    if (process.platform === 'darwin') {
      const plist = execFileSync('defaults', [
        'read',
        'com.apple.LaunchServices/com.apple.launchservices.secure',
        'LSHandlers'
      ], { encoding: 'utf8' });
      const httpsBlock = plist.split('}').find((block) => /LSHandlerURLScheme\s*=\s*https/.test(block)) || '';
      if (/edge/i.test(httpsBlock)) return 'microsoft-edge';
      return 'chrome';
    }
    const desktop = execFileSync('xdg-settings', ['get', 'default-urlScheme-handler', 'https'], { encoding: 'utf8' });
    if (/edge/i.test(desktop)) return 'microsoft-edge';
    return 'chrome';
  } catch {
    return 'chrome';
  }
}

function resolveStartupInitialSite({ isNewWindow = false, sourceCtx = null } = {}) {
  const enabled = enabledSites();
  const findEnabled = (id) => enabled.find((site) => site.id === id) || null;
  const startupMode = config.startupMode === 'home' ? 'default' : (config.startupMode || 'last');
  if (startupMode === 'site') {
    return findEnabled(config.startupSiteId) || findEnabled(config.lastActive) || enabled[0] || null;
  }
  if (startupMode === 'default') {
    return findEnabled(config.defaultAppId) || null;
  }
  if (startupMode === 'last') {
    if (isNewWindow) {
      const refCtx = sourceCtx || getDefaultWindow();
      const anyActive = (refCtx && refCtx.activeSiteId) || Array.from(windows.values()).some((c) => Boolean(c.activeSiteId));
      if (anyActive) return null;
    }
    return findEnabled(config.lastActive) || null;
  }
  return null;
}

function createChatWindow({ isDefault = false, initialSiteId = undefined, bounds = null, show = true } = {}) {
  const savedBounds = bounds || config.windowBounds || {};
  const fallbackDisplay = bounds
    ? screen.getDisplayNearestPoint({ x: Math.round(bounds.x || 0), y: Math.round(bounds.y || 0) })
    : undefined;
  // 启动即校验上次坐标:若 savedBounds 落在已拔出的副屏上,居中搬回主屏,避免本体一启动就消失。
  const startBounds = clampBoundsToVisibleDisplay({
    x: savedBounds.x,
    y: savedBounds.y,
    width: savedBounds.width || 1200,
    height: savedBounds.height || 800
  }, fallbackDisplay);

  const win = new BaseWindow({
    width: startBounds.width,
    height: startBounds.height,
    x: startBounds.x,
    y: startBounds.y,
    minWidth: 640,
    minHeight: 480,
    title: 'ChatBox',
    backgroundColor: themeBg(),
    icon: process.platform === 'win32' ? APP_ICON_ICO : APP_ICON_PNG,
    frame: false,
    movable: true,
    show: false
  });

  const ctx = {
    id: nextWindowId++,
    isDefault,
    win,
    sidebarView: null,
    cornerView: null,
    titlebarView: null,
    titlebarWindow: null,
    titlebarMode: config.titlebarMode === 'docked' ? 'docked' : 'floating',
    floatingTitlebarWidth: 0,
    dockedTitlebarVisible: true,
    dockedDrag: null,
    sidebarResize: null,
    cornerDrag: null,
    cornerPosition: normalizeCornerPosition(config.cornerPosition),
    sidebarHidden: Boolean(config.sidebarHidden),
    sidebarOverlay: false,
    htmlFullscreen: false,
    fullscreenView: null,
    edgeDwell: 0,
    activeSiteId: null,
    siteViews: new Map(),
    recentOrder: [],
    showAppHotkey: '',
    alwaysOnTop: false,
    muted: false,
    inactiveAppsFolded: false,
    alwaysShowFoldTriangle: Boolean(config.alwaysShowFoldTriangle),
    autoFoldInactiveSeconds: normalizeAutoFoldSeconds(config.autoFoldInactiveSeconds),
    autoFoldTimer: null,
    cornerExpandedHeight: 0,
    repaintFollowupTimers: [],
    lastNudgeAt: 0,
    viewNudgeTimers: new WeakMap()
  };

  windows.set(ctx.id, ctx);
  if (isDefault) defaultWindowId = ctx.id;

  const sidebarView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'sidebar.js'),
      contextIsolation: true,
      sandbox: false
    }
  });
  ctx.sidebarView = sidebarView;
  sidebarView.setBackgroundColor(themeBg());
  attachInWindowHotkeys(sidebarView.webContents);
  win.contentView.addChildView(sidebarView);
  sidebarView.webContents.loadFile(path.join(ROOT, 'src', 'renderer', 'sidebar', 'index.html'));
  createCornerView(ctx);

  const enabled = enabledSites();
  for (const site of enabled) {
    if (!ctx.recentOrder.includes(site.id)) ctx.recentOrder.push(site.id);
  }
  const startSite = initialSiteId === undefined
    ? (resolveStartupInitialSite({ isNewWindow: !isDefault })?.id || null)
    : initialSiteId;
  if (startSite) activateSite(ctx, startSite, { focus: false, allowHidden: true });

  attachTitlebarEvents(ctx);
  if (ctx.titlebarMode === 'docked') ensureTitlebarWindow(ctx);

  const persistBounds = () => {
    if (!ctx.isDefault || !ctx.win || ctx.win.isDestroyed() || ctx.win.isMaximized() || ctx.win.isMinimized() || ctx.win.isFullScreen() || ctx.htmlFullscreen) return;
    config.windowBounds = ctx.win.getBounds();
    configStore.save(config);
  };
  let boundsTimer = null;
  const scheduleBoundsPersist = () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(persistBounds, 500);
  };
  win.on('resize', scheduleBoundsPersist);
  win.on('move', scheduleBoundsPersist);
  win.on('focus', () => {
    lastFocusedWindowId = ctx.id;
  });
  const refreshPaint = () => {
    schedulePaintRefresh(ctx, { nudge: true, delays: [180] });
  };
  win.on('show', () => {
    refreshPaint();
    rebuildTrayMenu();
  });
  win.on('hide', () => {
    rebuildTrayMenu();
  });
  win.on('restore', refreshPaint);
  win.on('close', (event) => {
    // 默认窗口永驻托盘;其余裂变窗口关窗直接销毁释放(按快捷键或最小化才隐藏)。
    if (!quitting && ctx.isDefault) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => {
    clearTimeout(boundsTimer);
    if (ctx.autoFoldTimer) {
      clearTimeout(ctx.autoFoldTimer);
      ctx.autoFoldTimer = null;
    }
    stopDockedDrag(ctx);
    stopSidebarResize(ctx);
    stopCornerDrag(ctx, { save: false });
    for (const timer of ctx.repaintFollowupTimers) clearTimeout(timer);
    ctx.repaintFollowupTimers = [];
    if (ctx.titlebarWindow && !ctx.titlebarWindow.isDestroyed()) {
      ctx.titlebarWindow.destroy();
    }
    const closedSiteIds = Array.from(ctx.siteViews.keys());
    for (const view of ctx.siteViews.values()) {
      if (!view.webContents.isDestroyed()) view.webContents.close();
    }
    ctx.siteViews.clear();
    if (ctx.sidebarView && !ctx.sidebarView.webContents.isDestroyed()) ctx.sidebarView.webContents.close();
    if (ctx.cornerView && !ctx.cornerView.webContents.isDestroyed()) ctx.cornerView.webContents.close();
    if (ctx.titlebarView && !ctx.titlebarView.webContents.isDestroyed()) ctx.titlebarView.webContents.close();
    windows.delete(ctx.id);
    if (defaultWindowId === ctx.id) defaultWindowId = null;
    if (lastFocusedWindowId === ctx.id) lastFocusedWindowId = defaultWindowId;
    if (panelOwnerId === ctx.id) {
      panelOwnerId = defaultWindowId;
      hidePanel();
    }
    if (switcherOwnerId === ctx.id) {
      switcherOwnerId = defaultWindowId;
      hideSwitcher();
    }
    for (const sid of closedSiteIds) broadcastUnread(sid, '');
    if (!quitting) {
      registerShortcuts();
      rebuildTrayMenu();
    }
  });

  sidebarView.webContents.once('did-finish-load', () => {
    sendToSidebar(ctx, 'init', {
      sites,
      active: ctx.activeSiteId,
      extensionId: safeExtensionId(),
      hotkeys: hotkeysForWindow(ctx),
      titlebarMode: ctx.titlebarMode,
      accentColor: config.accentColor,
      theme: config.theme || 'dark',
      sidebarResizable: Boolean(config.sidebarResizable),
      inactiveAppsFolded: Boolean(ctx.inactiveAppsFolded),
      alwaysShowFoldTriangle: Boolean(ctx.alwaysShowFoldTriangle),
      opened: Array.from(ctx.siteViews.keys())
    });
    if (show && !win.isDestroyed()) {
      win.show();
      win.focus();
      lastFocusedWindowId = ctx.id;
      schedulePaintRefresh(ctx, { nudge: true, delays: [250, 900] });
    }
  });

  ensureSidebarOnTop(ctx);
  layoutViews(ctx);
  syncCornerButton(ctx);
  scheduleAutoFold(ctx);
  rebuildTrayMenu();
  return ctx;
}

function createMainWindow() {
  return createChatWindow({ isDefault: true, show: !startHidden });
}

function nextWindowBounds(sourceCtx, pointHint = null) {
  const ref = sourceCtx || getDefaultWindow();
  const base = ref && ref.win && !ref.win.isDestroyed()
    ? ref.win.getBounds()
    : (config.windowBounds || { width: 1200, height: 800 });
  const width = Math.max(640, Math.round(Number(base.width) || 1200));
  const height = Math.max(480, Math.round(Number(base.height) || 800));
  if (pointHint && Number.isFinite(pointHint.x) && Number.isFinite(pointHint.y)) {
    const display = screen.getDisplayNearestPoint(pointHint);
    const a = display.workArea;
    const w = Math.min(width, a.width);
    const h = Math.min(height, a.height);
    const x = Math.min(Math.max(Math.round(pointHint.x - 100), a.x), a.x + a.width - w);
    const y = Math.min(Math.max(Math.round(pointHint.y - 60), a.y), a.y + a.height - h);
    return { x, y, width: w, height: h };
  }
  const offset = 32 * (windows.size % 6 || 1);
  const targetDisplay = ref && ref.win && !ref.win.isDestroyed()
    ? screen.getDisplayMatching(base)
    : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const a = targetDisplay.workArea;
  const w = Math.min(width, a.width);
  const h = Math.min(height, a.height);
  let x = Number.isFinite(base.x) ? base.x + offset : Math.round(a.x + (a.width - w) / 2);
  let y = Number.isFinite(base.y) ? base.y + offset : Math.round(a.y + (a.height - h) / 2);
  if (x + w > a.x + a.width || y + h > a.y + a.height) {
    x = Math.round(a.x + (a.width - w) / 2);
    y = Math.round(a.y + (a.height - h) / 2);
  }
  return { x, y, width: w, height: h };
}

function createNewWindow(sourceCtx = null) {
  const ref = sourceCtx || getActiveOrDefaultWindow();
  const initial = resolveStartupInitialSite({ isNewWindow: true, sourceCtx: ref });
  return createChatWindow({
    isDefault: false,
    initialSiteId: initial ? initial.id : null,
    bounds: nextWindowBounds(ref),
    show: true
  });
}

function openSiteInNewWindow(sourceCtx, siteId, pointHint = null) {
  const site = siteById(siteId);
  if (!site) return null;
  const newCtx = createChatWindow({
    isDefault: false,
    initialSiteId: null,
    bounds: nextWindowBounds(sourceCtx, pointHint),
    show: true
  });
  migrateOrOpenSiteInWindow(sourceCtx, newCtx, siteId);
  return newCtx;
}

function safeExtensionId() {
  try {
    return nativeHost.extensionId();
  } catch {
    return '';
  }
}

function switcherData(ctx = getActiveOrDefaultWindow()) {
  const order = ctx ? ctx.recentOrder : [];
  const seen = new Set();
  const list = [];
  for (const id of order) {
    const site = siteById(id);
    if (site && (site.enabled || (ctx && ctx.siteViews.has(id))) && !seen.has(id)) {
      seen.add(id);
      list.push(site);
    }
  }
  for (const site of enabledSites()) {
    if (!seen.has(site.id)) {
      seen.add(site.id);
      list.push(site);
    }
  }
  return list;
}

function createSwitcherWindow() {
  switcherReady = false;
  pendingSwitcherPayload = null;
  switcherWindow = new BaseWindow({
    width: 560,
    height: 150,
    frame: false,
    resizable: false,
    movable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    backgroundColor: '#00000000',
    transparent: true
  });
  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'switcher.js'),
      contextIsolation: true,
      sandbox: false
    }
  });
  view.setBackgroundColor('#00000000');
  switcherWindow.contentView.addChildView(view);
  const bounds = switcherWindow.getContentBounds();
  view.setBounds({ x: 0, y: 0, width: bounds.width, height: bounds.height });
  view.webContents.loadFile(path.join(ROOT, 'src', 'renderer', 'switcher', 'index.html'));
  view.webContents.on('blur', hideSwitcher);
  switcherWindow.on('blur', hideSwitcher);
  switcherWindow.on('closed', () => {
    switcherWindow = null;
    switcherReady = false;
    pendingSwitcherPayload = null;
  });
}

function flushSwitcherPayload() {
  if (!pendingSwitcherPayload || !switcherWindow || switcherWindow.isDestroyed()) return;
  const view = switcherWindow.contentView.children[0];
  if (!view || view.webContents.isDestroyed()) return;
  view.webContents.send('switcher:show', pendingSwitcherPayload);
  pendingSwitcherPayload = null;
}

function toggleSwitcher() {
  if (!switcherWindow || switcherWindow.isDestroyed()) createSwitcherWindow();
  if (switcherWindow.isVisible()) {
    hideSwitcher();
    return;
  }
  const owner = getFocusedWindow() || getActiveOrDefaultWindow();
  switcherOwnerId = owner ? owner.id : defaultWindowId;
  const display = owner && owner.win && !owner.win.isDestroyed() && owner.win.isVisible() && !owner.win.isMinimized()
    ? screen.getDisplayMatching(owner.win.getBounds())
    : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const area = display.workArea;
  const bounds = switcherWindow.getBounds();
  switcherWindow.setPosition(
    Math.round(area.x + (area.width - bounds.width) / 2),
    Math.round(area.y + area.height * 0.32)
  );
  pendingSwitcherPayload = {
    sites: switcherData(owner),
    active: owner ? owner.activeSiteId : null,
    theme: config.theme || 'dark'
  };
  if (switcherReady) flushSwitcherPayload();
  switcherWindow.show();
  switcherWindow.setAlwaysOnTop(true, 'pop-up-menu');
  switcherWindow.moveTop();
  switcherWindow.focus();
  const view = switcherWindow.contentView.children[0];
  if (view && !view.webContents.isDestroyed()) view.webContents.focus();
}

function hideSwitcher() {
  if (switcherWindow && !switcherWindow.isDestroyed() && switcherWindow.isVisible()) {
    switcherWindow.hide();
  }
}

function pickFromSwitcher(id) {
  hideSwitcher();
  const target = windows.get(switcherOwnerId) || getActiveOrDefaultWindow();
  if (!target) return;
  showWindow(target);
  activateSite(target, id);
}

function ensurePanelWindow() {
  if (panelWindow && !panelWindow.isDestroyed()) return;
  panelReady = false;
  panelWindow = new BaseWindow({
    width: 540,
    height: 580,
    frame: false,
    resizable: false,
    movable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    backgroundColor: '#00000000',
    transparent: true
  });
  panelView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'panel.js'),
      contextIsolation: true,
      sandbox: false
    }
  });
  panelView.setBackgroundColor('#00000000');
  panelWindow.contentView.addChildView(panelView);
  const bounds = panelWindow.getContentBounds();
  panelView.setBounds({ x: 0, y: 0, width: bounds.width, height: bounds.height });
  panelView.webContents.loadFile(path.join(ROOT, 'src', 'renderer', 'panel', 'index.html'));
  panelWindow.on('blur', () => {
    if (panelModalDepth > 0 || Date.now() < panelBlurIgnoreUntil) return;
    hidePanel();
  });
  panelWindow.on('closed', () => {
    panelWindow = null;
    panelView = null;
    panelReady = false;
    pendingPanelPayload = null;
    panelModalDepth = 0;
    panelBlurIgnoreUntil = 0;
  });
}

function flushPanelPayload() {
  if (!pendingPanelPayload || !panelView || panelView.webContents.isDestroyed()) return;
  panelView.webContents.send('panel:show', pendingPanelPayload);
  pendingPanelPayload = null;
}

// 面板定位:相对触发窗口左下角,并夹进该窗口所在显示器的工作区。
function positionPanelWindow() {
  const owner = windows.get(panelOwnerId) || getActiveOrDefaultWindow();
  if (!panelWindow || panelWindow.isDestroyed() || !owner || !owner.win || owner.win.isDestroyed()) return;
  const mainBounds = owner.win.getBounds();
  const panelBounds = panelWindow.getBounds();
  const area = screen.getDisplayMatching(mainBounds).workArea;
  const sidebarOffset = owner.sidebarHidden ? 0 : currentSidebarWidth();
  let x = mainBounds.x + sidebarOffset + 10;
  let y = mainBounds.y + mainBounds.height - panelBounds.height - 16;
  x = Math.min(Math.max(x, area.x), area.x + area.width - panelBounds.width);
  y = Math.min(Math.max(y, area.y), area.y + area.height - panelBounds.height);
  panelWindow.setPosition(Math.round(x), Math.round(y));
}

function openPanel(mode, extra = {}, ownerCtx = getActiveOrDefaultWindow()) {
  if (ownerCtx) panelOwnerId = ownerCtx.id;
  const owner = windows.get(panelOwnerId) || getDefaultWindow();
  ensurePanelWindow();
  const targetSize = mode === 'downloads' ? { width: 560, height: 520 } : { width: 540, height: 580 };
  const currentSize = panelWindow.getContentBounds();
  if (currentSize.width !== targetSize.width || currentSize.height !== targetSize.height) {
    panelWindow.setContentSize(targetSize.width, targetSize.height);
    if (panelView && !panelView.webContents.isDestroyed()) {
      panelView.setBounds({ x: 0, y: 0, width: targetSize.width, height: targetSize.height });
    }
  }
  positionPanelWindow();
  pendingPanelPayload = {
    mode,
    sites: enabledSites(),
    hotkeys: hotkeysForWindow(owner),
    allSites: sites,
    isDefaultWindow: !owner || owner.isDefault,
    windowLabel: owner && !owner.isDefault ? `窗口 #${owner.id}` : '默认窗口',
    ...extra
  };
  if (panelReady) flushPanelPayload();
  panelWindow.show();
  panelWindow.setAlwaysOnTop(true, 'pop-up-menu');
  panelWindow.moveTop();
  panelWindow.focus();
  if (panelView && !panelView.webContents.isDestroyed()) panelView.webContents.focus();
}

function hidePanel({ force = false } = {}) {
  if (!force && panelModalDepth > 0) return;
  if (panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible()) {
    panelWindow.hide();
  }
}

function panelDialogParent(fallbackCtx) {
  if (panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible()) return panelWindow;
  if (fallbackCtx && fallbackCtx.win && !fallbackCtx.win.isDestroyed()) return fallbackCtx.win;
  const def = getDefaultWindow();
  return def && def.win && !def.win.isDestroyed() ? def.win : undefined;
}

async function withPanelDialog(task) {
  const hadVisiblePanel = Boolean(panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible());
  panelModalDepth += 1;
  try {
    return await task();
  } finally {
    panelModalDepth = Math.max(0, panelModalDepth - 1);
    if (hadVisiblePanel && panelModalDepth === 0) {
      panelBlurIgnoreUntil = Date.now() + 300;
      if (panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible()) {
        panelWindow.focus();
        if (panelView && !panelView.webContents.isDestroyed()) {
          panelView.webContents.focus();
        }
      }
    }
  }
}

function ensureTitlebarWindow(ctx) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  if (!ctx.titlebarView || ctx.titlebarView.webContents.isDestroyed()) {
    const view = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'titlebar.js'),
        contextIsolation: true,
        sandbox: false
      }
    });
    view.setBackgroundColor('#00000000');
    attachInWindowHotkeys(view.webContents, () => ctx);
    view.webContents.loadFile(path.join(ROOT, 'src', 'renderer', 'titlebar', 'index.html'));
    view.webContents.on('did-finish-load', () => pushTitlebarState(ctx));
    ctx.titlebarView = view;
  }
  if (ctx.titlebarMode === 'docked') {
    ctx.titlebarView.setBackgroundColor(themeBg());
    if (ctx.titlebarWindow && !ctx.titlebarWindow.isDestroyed()) {
      ctx.titlebarWindow.contentView.removeChildView(ctx.titlebarView);
      ctx.titlebarWindow.hide();
    }
    syncDockedTitlebarView(ctx);
    layoutViews(ctx);
    pushTitlebarState(ctx);
    return;
  }
  ctx.titlebarView.setBackgroundColor('#00000000');
  if (ctx.win.contentView.children.includes(ctx.titlebarView)) {
    ctx.win.contentView.removeChildView(ctx.titlebarView);
  }
  if (!ctx.titlebarWindow || ctx.titlebarWindow.isDestroyed()) {
    const tw = new BaseWindow({
      width: 760,
      height: 56,
      frame: false,
      resizable: false,
      movable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      backgroundColor: '#00000000',
      transparent: true,
      parent: ctx.win
    });
    tw.on('closed', () => {
      ctx.titlebarWindow = null;
      ctx.floatingTitlebarWidth = 0;
    });
    tw.on('blur', () => hideTitlebar(ctx));
    tw.on('resize', () => {
      if (ctx.titlebarMode === 'docked') return;
      if (!ctx.titlebarWindow || ctx.titlebarWindow.isDestroyed() || !ctx.titlebarView || ctx.titlebarView.webContents.isDestroyed()) return;
      const bounds = ctx.titlebarWindow.getContentBounds();
      ctx.titlebarView.setBounds({ x: 0, y: 0, width: bounds.width, height: 56 });
    });
    ctx.titlebarWindow = tw;
  }
  if (!ctx.titlebarWindow.contentView.children.includes(ctx.titlebarView)) {
    ctx.titlebarWindow.contentView.addChildView(ctx.titlebarView);
  }
  ctx.titlebarWindow.hide();
}

function positionFloatingTitlebar(ctx) {
  if (!ctx || ctx.titlebarMode === 'docked') return;
  if (!ctx.titlebarWindow || ctx.titlebarWindow.isDestroyed() || !ctx.titlebarView || !ctx.titlebarWindow.isVisible()) return;
  if (!ctx.win || ctx.win.isDestroyed()) return;
  const mainBounds = ctx.win.getBounds();
  const display = screen.getDisplayMatching(mainBounds);
  const area = display.workArea;
  const width = Math.min(760, Math.max(480, mainBounds.width - 24));
  const height = 56;
  let x = mainBounds.x + Math.round((mainBounds.width - width) / 2);
  let y = mainBounds.y + 10;
  x = Math.min(Math.max(x, area.x), area.x + area.width - width);
  y = Math.min(Math.max(y, area.y), area.y + area.height - height);
  // 主窗口拖动期间宽高已被钉死,这里的 width/height 恒定。对透明悬浮窗每帧用
  // setBounds 写回固定宽高把尺寸钉死;setPosition(SWP_NOSIZE)会保留并逐帧累积撑大结果。
  ctx.titlebarWindow.setBounds({ x, y, width, height });
  ctx.titlebarView.setBounds({ x: 0, y: 0, width, height });
  ctx.floatingTitlebarWidth = width;
}

function attachTitlebarEvents(ctx) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  ctx.win.on('resize', () => {
    layoutViews(ctx);
    positionFloatingTitlebar(ctx);
  });
  ctx.win.on('move', () => {
    positionFloatingTitlebar(ctx);
  });
  ctx.win.on('enter-full-screen', () => {
    layoutViews(ctx);
  });
  ctx.win.on('leave-full-screen', () => {
    exitHtmlFullscreen(ctx, { syncWindow: false });
    layoutViews(ctx);
  });
  ctx.win.on('hide', () => {
    stopDockedDrag(ctx);
    stopSidebarResize(ctx);
    stopCornerDrag(ctx);
    if (ctx.titlebarWindow && !ctx.titlebarWindow.isDestroyed()) ctx.titlebarWindow.hide();
    hideSidebarOverlay(ctx);
  });
  ctx.win.on('minimize', () => {
    stopDockedDrag(ctx);
    stopSidebarResize(ctx);
    stopCornerDrag(ctx);
  });
  ctx.win.on('blur', () => {
    stopDockedDrag(ctx);
    stopSidebarResize(ctx);
    stopCornerDrag(ctx);
    hideSidebarOverlay(ctx);
  });
}

function pushTitlebarState(ctx) {
  if (!ctx || !ctx.titlebarView || ctx.titlebarView.webContents.isDestroyed()) return;
  const activeView = ctx.siteViews.get(ctx.activeSiteId);
  ctx.titlebarView.webContents.send('titlebar:show', {
    platform: process.platform,
    mode: ctx.titlebarMode,
    theme: config.theme || 'dark',
    sidebarHidden: Boolean(ctx.sidebarHidden),
    site: siteById(ctx.activeSiteId),
    zoom: getSiteZoom(ctx.activeSiteId),
    url: activeView && !activeView.webContents.isDestroyed() ? activeView.webContents.getURL() : ''
  });
}

function toggleTitlebar(ctx) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed() || ctx.htmlFullscreen) return;
  if (ctx.titlebarMode === 'docked') {
    ensureTitlebarWindow(ctx);
    if (ctx.dockedTitlebarVisible) {
      ctx.dockedTitlebarVisible = false;
      syncDockedTitlebarView(ctx);
    } else {
      ctx.dockedTitlebarVisible = true;
      syncDockedTitlebarView(ctx);
      pushTitlebarState(ctx);
    }
    layoutViews(ctx);
    syncCornerButton(ctx);
    return;
  }
  ensureTitlebarWindow(ctx);
  if (ctx.titlebarWindow.isVisible()) {
    hideTitlebar(ctx);
    return;
  }
  const mainBounds = ctx.win.getBounds();
  const display = screen.getDisplayMatching(mainBounds);
  const area = display.workArea;
  const width = Math.min(760, Math.max(480, mainBounds.width - 24));
  const height = 56;
  let x = mainBounds.x + Math.round((mainBounds.width - width) / 2);
  let y = mainBounds.y + 10;
  x = Math.min(Math.max(x, area.x), area.x + area.width - width);
  y = Math.min(Math.max(y, area.y), area.y + area.height - height);
  ctx.titlebarWindow.setBounds({ x, y, width, height });
  ctx.floatingTitlebarWidth = width;
  ctx.titlebarView.setBounds({ x: 0, y: 0, width, height });
  pushTitlebarState(ctx);
  ctx.titlebarWindow.show();
  ctx.titlebarWindow.setAlwaysOnTop(true, 'pop-up-menu');
  ctx.titlebarWindow.moveTop();
  ctx.titlebarWindow.focus();
  ctx.titlebarView.webContents.focus();
  syncCornerButton(ctx);
}

function hideTitlebar(ctx) {
  if (!ctx || ctx.titlebarMode === 'docked') return;
  if (ctx.titlebarWindow && !ctx.titlebarWindow.isDestroyed() && ctx.titlebarWindow.isVisible()) {
    ctx.titlebarWindow.hide();
  }
  syncCornerButton(ctx);
}

function setTitlebarMode(ctx, mode) {
  const nextMode = mode === 'docked' ? 'docked' : 'floating';
  if (ctx) {
    ctx.titlebarMode = nextMode;
    if (nextMode === 'docked') ctx.dockedTitlebarVisible = true;
    ensureTitlebarWindow(ctx);
    layoutViews(ctx);
    syncCornerButton(ctx);
  }
  if (!ctx || ctx.isDefault) {
    config.titlebarMode = nextMode;
    configStore.save(config);
    sync.schedulePush();
  }
  if (panelView && !panelView.webContents.isDestroyed() && (!ctx || panelOwnerId === ctx.id)) {
    panelView.webContents.send('titlebar:mode', { mode: nextMode });
  }
  return { ok: true, titlebarMode: nextMode };
}

function setWindowAlwaysOnTop(ctx, enabled) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return { ok: false };
  ctx.alwaysOnTop = Boolean(enabled);
  ctx.win.setAlwaysOnTop(ctx.alwaysOnTop);
  rebuildTrayMenu();
  return { ok: true, alwaysOnTop: ctx.alwaysOnTop };
}

function setWindowMuted(ctx, muted) {
  if (!ctx) return { ok: false };
  ctx.muted = Boolean(muted);
  for (const view of ctx.siteViews.values()) {
    if (!view.webContents.isDestroyed()) view.webContents.setAudioMuted(ctx.muted);
  }
  rebuildTrayMenu();
  return { ok: true, muted: ctx.muted };
}

function stopDockedDrag(ctx = null) {
  if (ctx) {
    if (ctx.dockedDrag) {
      clearInterval(ctx.dockedDrag.timer);
      ctx.dockedDrag = null;
    }
    return;
  }
  for (const item of windows.values()) stopDockedDrag(item);
}

// 侧边栏宽度拖拽:主进程轮询光标位置实时改宽,松手时落盘并同步全窗口。
function startSidebarResize(ctx) {
  if (!config.sidebarResizable) return;
  if (!ctx || !ctx.win || ctx.win.isDestroyed() || ctx.sidebarResize) return;
  ctx.sidebarResize = {
    timer: setInterval(() => {
      if (!ctx.win || ctx.win.isDestroyed()) {
        stopSidebarResize(ctx);
        return;
      }
      const bounds = ctx.win.getContentBounds();
      const point = screen.getCursorScreenPoint();
      const next = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.round(point.x - bounds.x)));
      if (next !== config.sidebarWidth) {
        config.sidebarWidth = next;
        layoutAllViews();
      }
    }, 16)
  };
}

function stopSidebarResize(ctx = null) {
  if (!ctx) {
    for (const item of windows.values()) stopSidebarResize(item);
    return;
  }
  if (!ctx.sidebarResize) return;
  clearInterval(ctx.sidebarResize.timer);
  ctx.sidebarResize = null;
  configStore.save(config);
  if (panelView && !panelView.webContents.isDestroyed()) {
    panelView.webContents.send('sidebar:width', { width: currentSidebarWidth() });
  }
}

// 窗口内快捷键(侧边栏切换与各站点直达):仅在对应窗口聚焦时由子视图拦截,不占用系统全局快捷键。
function attachInWindowHotkeys(wc, getOwner = null) {
  if (!wc || wc.__chatboxHotkeysBound) return;
  wc.__chatboxHotkeysBound = true;
  wc.on('before-input-event', (event, input) => {
    const pressed = hotkeyUtil.inputToCanonical(input, process.platform);
    if (!pressed) return;
    const ctx = (getOwner && getOwner()) || windowByWebContents(wc);
    if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
    if (config.sidebarHotkey) {
      const sidebarTarget = hotkeyUtil.acceleratorToCanonical(config.sidebarHotkey, process.platform);
      if (hotkeyUtil.canonicalMatches(pressed, sidebarTarget)) {
        event.preventDefault();
        setSidebarHidden(ctx, !ctx.sidebarHidden);
        return;
      }
    }
    if (config.foldInactiveHotkey) {
      const foldTarget = hotkeyUtil.acceleratorToCanonical(config.foldInactiveHotkey, process.platform);
      if (hotkeyUtil.canonicalMatches(pressed, foldTarget)) {
        event.preventDefault();
        setInactiveAppsFolded(ctx, !ctx.inactiveAppsFolded);
        return;
      }
    }
    for (const site of enabledSites()) {
      const target = hotkeyUtil.acceleratorToCanonical(config.siteHotkeys[site.id], process.platform);
      if (hotkeyUtil.canonicalMatches(pressed, target)) {
        event.preventDefault();
        activateSite(ctx, site.id);
        return;
      }
    }
  });
}

function registerShortcuts() {
  globalShortcut.unregisterAll();
  const failed = [];
  const tryRegister = (accelerator, handler, label) => {
    const electronAccel = hotkeyUtil.toElectronAccelerator(accelerator, process.platform);
    if (!electronAccel) return;
    let ok = false;
    try {
      ok = globalShortcut.register(electronAccel, handler);
    } catch {
      ok = false;
    }
    if (!ok) failed.push(label);
  };
  tryRegister(config.switcherHotkey, toggleSwitcher, 'switcher');
  for (const ctx of windows.values()) {
    const accel = ctx.isDefault ? config.showAppHotkey : ctx.showAppHotkey;
    const label = ctx.isDefault ? 'showApp' : `showApp:${ctx.id}`;
    tryRegister(accel, () => toggleWindowVisibility(ctx), label);
  }
  return failed;
}

function inWindowHotkeyConflict(kind, id, accelerator) {
  const target = hotkeyUtil.acceleratorToCanonical(accelerator, process.platform);
  if (!target) return Boolean(accelerator);
  const used = [];
  if (config.switcherHotkey) used.push(config.switcherHotkey);
  for (const ctx of windows.values()) {
    const accel = ctx.isDefault ? config.showAppHotkey : ctx.showAppHotkey;
    if (accel) used.push(accel);
  }
  if (kind !== 'sidebar' && config.sidebarHotkey) used.push(config.sidebarHotkey);
  if (kind !== 'foldInactive' && config.foldInactiveHotkey) used.push(config.foldInactiveHotkey);
  for (const site of enabledSites()) {
    if (kind === 'site' && site.id === id) continue;
    if (config.siteHotkeys[site.id]) used.push(config.siteHotkeys[site.id]);
  }
  return used.some((entry) => hotkeyUtil.canonicalMatches(target, hotkeyUtil.acceleratorToCanonical(entry, process.platform)));
}

function setHotkey(ctx, kind, id, accelerator) {
  const owner = ctx || getDefaultWindow();
  const normalized = accelerator ? hotkeyUtil.normalizeAccelerator(accelerator, process.platform) : '';
  if (accelerator && !normalized) {
    return { ok: false, error: 'register-failed', hotkeys: hotkeysForWindow(owner) };
  }
  if (kind === 'switcher' || kind === 'showApp') {
    const isTemp = kind === 'showApp' && owner && !owner.isDefault;
    const previous = kind === 'switcher'
      ? config.switcherHotkey
      : (isTemp ? owner.showAppHotkey : config.showAppHotkey);
    if (kind === 'switcher') config.switcherHotkey = normalized;
    else if (isTemp) owner.showAppHotkey = normalized;
    else config.showAppHotkey = normalized;
    const failed = registerShortcuts();
    const label = kind === 'switcher' ? 'switcher' : (isTemp ? `showApp:${owner.id}` : 'showApp');
    if (failed.includes(label)) {
      if (kind === 'switcher') config.switcherHotkey = previous;
      else if (isTemp) owner.showAppHotkey = previous;
      else config.showAppHotkey = previous;
      registerShortcuts();
      return { ok: false, error: 'register-failed', hotkeys: hotkeysForWindow(owner) };
    }
    if (!isTemp) {
      configStore.save(config);
      sync.schedulePush();
    }
    rebuildTrayMenu();
    if (isTemp) sendToSidebar(owner, 'hotkeys:update', hotkeysForWindow(owner));
    else broadcastHotkeys();
    return { ok: true, hotkeys: hotkeysForWindow(owner), conflicts: failed };
  }
  if (kind === 'sidebar' || kind === 'foldInactive' || (kind === 'site' && siteById(id))) {
    if (normalized && inWindowHotkeyConflict(kind, id, normalized)) {
      return { ok: false, error: 'register-failed', hotkeys: hotkeysForWindow(owner) };
    }
    if (kind === 'sidebar') config.sidebarHotkey = normalized;
    else if (kind === 'foldInactive') config.foldInactiveHotkey = normalized;
    else config.siteHotkeys[id] = normalized;
    configStore.save(config);
    if (kind === 'site' || kind === 'foldInactive') sync.schedulePush();
    broadcastHotkeys();
    return { ok: true, hotkeys: hotkeysForWindow(owner), conflicts: [] };
  }
  return { ok: false, error: 'unknown target' };
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(ROOT, 'assets', 'tray.png'));
  const icon2x = nativeImage.createFromPath(path.join(ROOT, 'assets', 'tray@2x.png'));
  if (!icon2x.isEmpty()) icon.addRepresentation({ scaleFactor: 2, buffer: icon2x.toPNG() });
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  tray.setToolTip('ChatBox');
  rebuildTrayMenu();
  tray.on('click', () => {
    const def = getDefaultWindow();
    if (def) showWindow(def);
  });
}

function windowDisplayLabel(ctx) {
  const site = ctx.activeSiteId ? siteById(ctx.activeSiteId) : null;
  const siteName = site ? site.name : '空白';
  const tag = ctx.isDefault ? '默认' : `#${ctx.id}`;
  const flags = [
    ctx.alwaysOnTop ? '置顶' : '',
    ctx.muted ? '静音' : '',
    ctx.win && !ctx.win.isDestroyed() && !ctx.win.isVisible() ? '已隐藏' : ''
  ].filter(Boolean);
  return `窗口 ${tag} · ${siteName}${flags.length ? ` · ${flags.join(' · ')}` : ''}`;
}

function buildLivingWindowsSubmenu() {
  const list = Array.from(windows.values());
  if (!list.length) return [{ label: '无存活窗口', enabled: false }];
  return list.map((ctx) => ({
    label: windowDisplayLabel(ctx),
    type: 'radio',
    checked: isWindowFocused(ctx),
    click: () => showWindow(ctx)
  }));
}

function rebuildTrayMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    {
      label: '显示默认窗口',
      click: () => {
        const def = getDefaultWindow();
        if (def) showWindow(def);
      }
    },
    {
      label: '新建窗口',
      click: () => createNewWindow(null)
    },
    {
      label: `存活窗口 (${windows.size})`,
      submenu: buildLivingWindowsSubmenu()
    },
    {
      label: '控制台',
      click: () => {
        const target = getActiveOrDefaultWindow();
        if (target && !openSiteDevTools(target.activeSiteId, target)) showWindow(target);
      }
    },
    {
      label: '挪动窗口至',
      submenu: buildMoveToSubmenu()
    },
    {
      label: '设置',
      click: () => {
        const target = getActiveOrDefaultWindow();
        if (target) {
          showWindow(target);
          openPanel('settings', {}, target);
        }
      }
    },
    {
      label: '检查更新',
      click: () => {
        const target = getActiveOrDefaultWindow();
        if (target) {
          showWindow(target);
          openPanel('settings', { tab: 'about', checkUpdate: true }, target);
        }
      }
    },
    {
      label: forceSoftware ? '硬件加速' : '兼容渲染',
      click: () => {
        writeRenderPref({ software: !forceSoftware });
        app.relaunch();
        quitting = true;
        app.quit();
      }
    },
    { type: 'separator' },
    {
      label: '重启',
      click: () => {
        app.relaunch();
        quitting = true;
        app.quit();
      }
    },
    {
      label: '退出',
      click: () => {
        quitting = true;
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(menu);
}

async function importCookies(skipGoogle, ownerCtx = getActiveOrDefaultWindow()) {
  const importPath = path.join(app.getPath('userData'), 'cookie-import.json');
  if (!fs.existsSync(importPath)) {
    return { ok: false, reason: 'no-data' };
  }
  let data;
  try {
    data = JSON.parse(fs.readFileSync(importPath, 'utf8'));
  } catch {
    return { ok: false, reason: 'bad-data' };
  }
  const allSites = enabledSites();
  const skipped = [];
  const targetSites = skipGoogle
    ? allSites.filter((site) => {
        if (isGoogleSite(site)) { skipped.push(site.name || site.id); return false; }
        return true;
      })
    : allSites;
  const ctx = ownerCtx || getDefaultWindow();
  const result = await mechanisms.run('login-import', {
    data,
    sites: targetSites,
    getSession: siteSession,
    getView: (id) => (ctx && ctx.siteViews.get(id)) || findAnySiteView(id),
    ensureView: (site) => {
      if (!ctx) return null;
      if (!ctx.siteViews.has(site.id)) createSiteView(ctx, site);
      const view = ctx.siteViews.get(site.id);
      if (view && !view.webContents.isDestroyed() && !view.webContents.getURL()) {
        view.webContents.loadURL(site.url);
      }
      return view;
    },
    setUserAgent: (userAgent) => {
      const aligned = String(userAgent).replace(/Chrome\/[\d.]+/, `Chrome/${String(process.versions.chrome || '140.0.0.0').split('.')[0]}.0.0.0`);
      config.userAgent = aligned;
      configStore.save(config);
      for (const site of enabledSites()) siteSession(site).setUserAgent(aligned);
      for (const winCtx of windows.values()) {
        for (const view of winCtx.siteViews.values()) {
          if (view && !view.webContents.isDestroyed()) view.webContents.setUserAgent(aligned);
        }
      }
    }
  });
  // 若同站点在多窗都有开启视图,同步刷新其余窗口的视图使新登录态生效
  for (const site of targetSites) {
    if ((result.imported && result.imported[site.id] > 0) || (result.storage && result.storage[site.id] > 0)) {
      for (const winCtx of windows.values()) {
        if (winCtx === ctx) continue;
        const view = winCtx.siteViews.get(site.id);
        if (view && !view.webContents.isDestroyed()) view.webContents.reload();
      }
    }
  }
  try {
    fs.unlinkSync(importPath);
  } catch {
  }
  result.skipped = skipped;
  result.names = Object.fromEntries(allSites.map((site) => [site.id, site.name || site.id]));
  return result;
}

function setupIpc() {
  ipcMain.on('site:activate', (event, id) => {
    const ctx = resolveTargetWindow(event);
    if (ctx) activateSite(ctx, id);
  });
  ipcMain.on('switcher:pick', (_event, id) => pickFromSwitcher(id));
  ipcMain.on('switcher:hide', hideSwitcher);
  ipcMain.on('switcher:ready', () => {
    switcherReady = true;
    flushSwitcherPayload();
  });
  ipcMain.on('window:minimize', (event) => {
    const ctx = resolveTargetWindow(event);
    if (ctx && ctx.win && !ctx.win.isDestroyed()) ctx.win.minimize();
  });
  ipcMain.on('window:maximize', (event) => {
    const ctx = resolveTargetWindow(event);
    if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
    if (ctx.win.isMaximized()) ctx.win.unmaximize();
    else ctx.win.maximize();
  });
  ipcMain.on('window:close', (event) => {
    const ctx = resolveTargetWindow(event);
    if (ctx && ctx.win && !ctx.win.isDestroyed()) ctx.win.close();
  });
  // 左上角图标双击:默认关闭窗口(默认窗口藏入托盘,裂变窗口销毁),也可改隐藏到托盘/最大化/最小化。
  ipcMain.on('sidebar:logo-double-click', (event) => {
    const ctx = resolveTargetWindow(event);
    if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
    const action = config.logoDoubleClick || 'close';
    if (action === 'maximize') {
      if (ctx.win.isMaximized()) ctx.win.unmaximize();
      else ctx.win.maximize();
    } else if (action === 'minimize') {
      ctx.win.minimize();
    } else if (action === 'hide') {
      ctx.win.hide();
    } else {
      ctx.win.close();
    }
  });
  ipcMain.on('panel:open', (event, mode) => {
    const ctx = resolveTargetWindow(event);
    openPanel(mode, {}, ctx);
  });
  ipcMain.handle('settings:set-drag-strip', (_event, enabled) => {
    config.webDragStrip = Boolean(enabled);
    configStore.save(config);
    sync.schedulePush();
    applyDragStripToAll();
    return { ok: true, webDragStrip: config.webDragStrip };
  });
  ipcMain.handle('settings:set-drag-strip-height', (_event, height) => {
    config.webDragStripHeight = Math.max(4, Math.min(60, Number(height) || 16));
    configStore.save(config);
    sync.schedulePush();
    applyDragStripToAll();
    return { ok: true, webDragStripHeight: config.webDragStripHeight };
  });
  ipcMain.handle('settings:set-gpu', (_event, enabled) => {
    const software = !enabled;
    writeRenderPref({ software });
    forceSoftware = software;
    rebuildTrayMenu();
    app.relaunch();
    quitting = true;
    setTimeout(() => app.quit(), 200);
    return { ok: true, gpuEnabled: enabled };
  });
  ipcMain.handle('downloads:list', () => downloads.list());
  ipcMain.handle('downloads:pause', (_event, id) => { downloads.pause(id); return { ok: true }; });
  ipcMain.handle('downloads:resume', (_event, id) => { downloads.resume(id); return { ok: true }; });
  ipcMain.handle('downloads:cancel', (_event, id) => { downloads.cancel(id); return { ok: true }; });
  ipcMain.handle('downloads:open', (_event, id) => { downloads.openFile(id); return { ok: true }; });
  ipcMain.handle('downloads:folder', (_event, id) => { downloads.showInFolder(id); return { ok: true }; });
  ipcMain.handle('downloads:remove', (_event, id) => { downloads.remove(id); return { ok: true }; });
  ipcMain.on('panel:close', () => hidePanel({ force: true }));
  ipcMain.on('panel:ready', () => {
    panelReady = true;
    flushPanelPayload();
  });
  ipcMain.on('titlebar:toggle', (event) => {
    const ctx = resolveTargetWindow(event);
    if (ctx) toggleTitlebar(ctx);
  });
  ipcMain.on('titlebar:close', (event) => {
    const ctx = resolveTargetWindow(event);
    if (ctx) hideTitlebar(ctx);
  });
  ipcMain.on('sidebar:toggle', (event) => {
    const ctx = resolveTargetWindow(event);
    if (ctx) setSidebarHidden(ctx, !ctx.sidebarHidden);
  });
  ipcMain.on('sidebar:toggle-fold-inactive', (event) => {
    const ctx = resolveTargetWindow(event);
    if (ctx) setInactiveAppsFolded(ctx, !ctx.inactiveAppsFolded);
  });
  ipcMain.on('sidebar:resize-start', (event) => {
    const ctx = resolveTargetWindow(event);
    if (ctx) startSidebarResize(ctx);
  });
  ipcMain.on('sidebar:resize-end', (event) => {
    const ctx = resolveTargetWindow(event);
    stopSidebarResize(ctx);
  });
  ipcMain.handle('settings:set-sidebar-resizable', (_event, enabled) => setSidebarResizable(enabled));
  ipcMain.handle('settings:set-sidebar-width', (_event, width) => {
    config.sidebarWidth = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.round(Number(width) || SIDEBAR_WIDTH)));
    configStore.save(config);
    layoutAllViews();
    return { ok: true, sidebarWidth: config.sidebarWidth };
  });
  ipcMain.on('sidebar:logo-context-menu', (event) => {
    const ctx = resolveTargetWindow(event);
    if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
    const activeView = ctx.siteViews.get(ctx.activeSiteId);
    const menu = Menu.buildFromTemplate([
      { label: '新建窗口', click: () => createNewWindow(ctx) },
      { type: 'separator' },
      { label: '最小化', click: () => ctx.win.minimize() },
      {
        label: ctx.win.isMaximized() ? '还原' : '最大化',
        click: () => {
          if (ctx.win.isMaximized()) ctx.win.unmaximize();
          else ctx.win.maximize();
        }
      },
      ...(ctx.isDefault
        ? [{ label: '隐藏到托盘', click: () => ctx.win.hide() }]
        : [
            { label: '隐藏到托盘', click: () => ctx.win.hide() },
            { label: '关闭窗口', click: () => ctx.win.close() }
          ]),
      { type: 'separator' },
      {
        label: '关闭站点',
        enabled: Boolean(activeView),
        click: () => {
          const id = ctx.activeSiteId;
          if (!id) return;
          const order = enabledSites();
          const index = order.findIndex((item) => item.id === id);
          closeSiteView(ctx, id);
          const openItems = order.filter((item) => item.id !== id && ctx.siteViews.has(item.id));
          if (openItems.length) {
            const next = openItems.find((item) => order.indexOf(item) > index) || openItems[openItems.length - 1];
            activateSite(ctx, next.id);
          } else {
            showBlank(ctx);
          }
        }
      },
      {
        label: '关闭全部',
        click: () => {
          for (const id of Array.from(ctx.siteViews.keys())) closeSiteView(ctx, id);
        }
      },
      {
        label: '收起不活动应用',
        type: 'checkbox',
        checked: Boolean(ctx.inactiveAppsFolded),
        click: () => setInactiveAppsFolded(ctx, !ctx.inactiveAppsFolded)
      },
      {
        label: '控制台',
        enabled: Boolean(activeView),
        click: () => openSiteDevTools(ctx.activeSiteId, ctx)
      },
      { type: 'separator' },
      {
        label: config.sidebarResizable ? '锁定侧边栏' : '锁定侧边栏  ✓',
        click: () => setSidebarResizable(!config.sidebarResizable)
      },
      {
        label: ctx.sidebarHidden ? '显示侧边栏' : '关闭侧边栏',
        click: () => setSidebarHidden(ctx, !ctx.sidebarHidden)
      },
      {
        label: `标题栏模式:${ctx.titlebarMode === 'docked' ? '顶部固定' : '悬浮'}`,
        click: () => setTitlebarMode(ctx, ctx.titlebarMode === 'docked' ? 'floating' : 'docked')
      },
      {
        label: '窗口置顶',
        type: 'checkbox',
        checked: Boolean(ctx.alwaysOnTop),
        click: () => setWindowAlwaysOnTop(ctx, !ctx.alwaysOnTop)
      },
      {
        label: '窗口静音',
        type: 'checkbox',
        checked: Boolean(ctx.muted),
        click: () => setWindowMuted(ctx, !ctx.muted)
      },
      { label: '设置', click: () => { showWindow(ctx); openPanel('settings', {}, ctx); } },
      { type: 'separator' },
      {
        label: '重启',
        click: () => {
          app.relaunch();
          quitting = true;
          app.quit();
        }
      },
      {
        label: '退出',
        click: () => {
          quitting = true;
          app.quit();
        }
      }
    ]);
    menu.popup({ window: ctx.win });
  });
  ipcMain.handle('settings:set-sidebar-hidden', (event, hidden) => {
    const ctx = resolveTargetWindow(event);
    return setSidebarHidden(ctx, hidden);
  });
  ipcMain.handle('settings:set-sidebar-edge-width', (_event, width) => {
    config.sidebarEdgeWidth = Math.max(2, Math.min(40, Number(width) || 16));
    configStore.save(config);
    return { ok: true, sidebarEdgeWidth: config.sidebarEdgeWidth };
  });
  ipcMain.handle('settings:set-corner-button', (_event, enabled) => {
    config.cornerButton = Boolean(enabled);
    configStore.save(config);
    for (const ctx of windows.values()) syncCornerButton(ctx);
    return { ok: true, cornerButton: config.cornerButton };
  });
  ipcMain.handle('settings:reset-corner-position', () => resetCornerPosition());
  // 仅恢复「界面」 tab 里的设置为默认,不动通用/网络/快捷键/云同步等。
  ipcMain.handle('settings:reset-ui', (event) => {
    const owner = resolveTargetWindow(event);
    const P = configStore.PROFILE_DEFAULTS;
    const L = configStore.LOCAL_DEFAULTS;
    config.theme = P.theme;
    config.webTheme = P.webTheme;
    config.accentColor = P.accentColor;
    config.webDragStrip = P.webDragStrip;
    config.webDragStripHeight = P.webDragStripHeight;
    config.sidebarHidden = L.sidebarHidden;
    config.sidebarEdgeWidth = L.sidebarEdgeWidth;
    config.sidebarResizable = L.sidebarResizable;
    config.sidebarWidth = L.sidebarWidth;
    config.cornerButton = L.cornerButton;
    config.cornerPosition = L.cornerPosition;
    config.logoDoubleClick = L.logoDoubleClick;
    config.alwaysShowFoldTriangle = P.alwaysShowFoldTriangle;
    config.autoFoldInactiveSeconds = P.autoFoldInactiveSeconds;
    configStore.save(config);
    sync.schedulePush();
    applyDragStripToAll();
    broadcastTheme();
    for (const ctx of windows.values()) {
      sendToSidebar(ctx, 'accent:update', { accentColor: config.accentColor });
      setSidebarHidden(ctx, config.sidebarHidden);
      setTitlebarMode(ctx, P.titlebarMode);
      setInactiveAppsFolded(ctx, false);
      setAlwaysShowFoldTriangle(ctx, P.alwaysShowFoldTriangle);
      setAutoFoldInactiveSeconds(ctx, P.autoFoldInactiveSeconds);
    }
    resetCornerPosition();
    setSidebarResizable(config.sidebarResizable);
    layoutAllViews();
    for (const ctx of windows.values()) syncCornerButton(ctx);
    if (panelView && !panelView.webContents.isDestroyed()) {
      panelView.webContents.send('sidebar:width', { width: currentSidebarWidth() });
      if (owner) {
        panelView.webContents.send('sidebar:visibility', { hidden: owner.sidebarHidden });
        panelView.webContents.send('titlebar:mode', { mode: owner.titlebarMode });
      }
    }
    return { ok: true };
  });
  ipcMain.on('site:zoom', (event, direction) => {
    const ctx = resolveTargetWindow(event);
    if (ctx && ctx.activeSiteId) stepSiteZoom(ctx.activeSiteId, direction);
  });
  ipcMain.on('site:zoom-reset', (event) => {
    const ctx = resolveTargetWindow(event);
    if (ctx && ctx.activeSiteId) setSiteZoom(ctx.activeSiteId, 1);
  });
  ipcMain.on('site:devtools', (event, { id } = {}) => {
    const ctx = resolveTargetWindow(event);
    if (ctx) toggleSiteDevTools(id, ctx);
  });
  ipcMain.on('site:zoom-wheel', (event, { id, direction } = {}) => {
    const now = Date.now();
    if (now - lastWheelZoom < 80) return;
    lastWheelZoom = now;
    const ctx = resolveTargetWindow(event);
    if (!ctx) return;
    const target = id && siteById(id) ? id : ctx.activeSiteId;
    if (target) stepSiteZoom(target, direction);
  });
  ipcMain.on('titlebar:docked-drag-start', (event, payload = {}) => {
    const { screenX, screenY } = payload || {};
    const ctx = resolveTargetWindow(event);
    if (!ctx || !ctx.win || ctx.win.isDestroyed() || ctx.dockedDrag) return;
    if (ctx.win.isMaximized()) return;
    if (!Number.isFinite(screenX) || !Number.isFinite(screenY)) return;
    const bounds = ctx.win.getBounds();
    const scaleFactor = screen.getDisplayMatching(bounds).scaleFactor || 1;
    ctx.dockedDrag = {
      offsetX: screenX - bounds.x,
      offsetY: screenY - bounds.y,
      width: bounds.width,
      height: bounds.height,
      scaleFactor,
      timer: setInterval(() => {
        if (!ctx.win || ctx.win.isDestroyed() || !ctx.dockedDrag) {
          stopDockedDrag(ctx);
          return;
        }
        const point = screen.getCursorScreenPoint();
        const sf = ctx.dockedDrag.scaleFactor || 1;
        const nextX = Math.round(Math.round((point.x - ctx.dockedDrag.offsetX) * sf) / sf);
        const nextY = Math.round(Math.round((point.y - ctx.dockedDrag.offsetY) * sf) / sf);
        const current = ctx.win.getBounds();
        const moved = current.x !== nextX || current.y !== nextY;
        const drifted = current.width !== ctx.dockedDrag.width || current.height !== ctx.dockedDrag.height;
        // Windows 无边框窗口被程序化移动时会逐帧撑大:setPosition(SWP_NOSIZE)不写尺寸,
        // 撑大结果被保留并继续累积;这里每帧用拖动起始宽高显式写回 setBounds,把尺寸钉死。
        if (moved || drifted) {
          ctx.win.setBounds({ x: nextX, y: nextY, width: ctx.dockedDrag.width, height: ctx.dockedDrag.height });
        }
      }, 16)
    };
  });
  ipcMain.on('titlebar:docked-drag-end', (event) => {
    const ctx = resolveTargetWindow(event);
    if (ctx) stopDockedDrag(ctx);
  });
  ipcMain.on('titlebar:navigate', (event, url) => {
    const ctx = resolveTargetWindow(event);
    if (!ctx) return;
    if (/^https?:\/\//i.test(url)) {
      const matched = matchSiteForUrl(url);
      if (matched) {
        jumpToMatched(ctx, matched, url);
        hideTitlebar(ctx);
        return;
      }
      const view = ctx.siteViews.get(ctx.activeSiteId);
      if (view && !view.webContents.isDestroyed()) view.webContents.loadURL(url);
    }
    hideTitlebar(ctx);
  });
  ipcMain.on('titlebar:back', (event) => {
    const ctx = resolveTargetWindow(event);
    const view = ctx && ctx.siteViews.get(ctx.activeSiteId);
    if (view && !view.webContents.isDestroyed() && view.webContents.navigationHistory.canGoBack()) view.webContents.navigationHistory.goBack();
  });
  ipcMain.on('titlebar:forward', (event) => {
    const ctx = resolveTargetWindow(event);
    const view = ctx && ctx.siteViews.get(ctx.activeSiteId);
    if (view && !view.webContents.isDestroyed() && view.webContents.navigationHistory.canGoForward()) view.webContents.navigationHistory.goForward();
  });
  ipcMain.on('titlebar:reload', (event) => {
    const ctx = resolveTargetWindow(event);
    const view = ctx && ctx.siteViews.get(ctx.activeSiteId);
    if (view && !view.webContents.isDestroyed()) view.webContents.reload();
  });
  ipcMain.on('titlebar:home', (event) => {
    const ctx = resolveTargetWindow(event);
    if (!ctx) return;
    goToDefaultApp(ctx);
    hideTitlebar(ctx);
  });
  ipcMain.handle('hotkeys:get', (event) => hotkeysForWindow(resolveTargetWindow(event)));
  ipcMain.handle('settings:get', (event) => {
    const ctx = resolveTargetWindow(event);
    return {
      titlebarMode: ctx ? ctx.titlebarMode : config.titlebarMode,
      version: app.getVersion(),
      proxyMode: config.proxyMode || 'system',
      proxyRules: config.proxyRules || '',
      proxyType: config.proxyType || 'http',
      proxyHost: config.proxyHost || '',
      proxyPort: config.proxyPort || '',
      proxyUser: config.proxyUser || '',
      proxyHasPass: Boolean(config.proxyPassEnc),
      accentColor: config.accentColor,
      defaultAppId: config.defaultAppId || '',
      theme: config.theme || 'dark',
      webTheme: config.webTheme || 'system',
      webDragStrip: Boolean(config.webDragStrip),
      webDragStripHeight: Number(config.webDragStripHeight) || 16,
      sidebarHidden: Boolean(ctx ? ctx.sidebarHidden : config.sidebarHidden),
      sidebarWidth: currentSidebarWidth(),
      sidebarEdgeWidth: Number(config.sidebarEdgeWidth) || 16,
      sidebarResizable: Boolean(config.sidebarResizable),
      cornerButton: Boolean(config.cornerButton),
      logoDoubleClick: config.logoDoubleClick || 'close',
      alwaysShowFoldTriangle: Boolean(ctx ? ctx.alwaysShowFoldTriangle : config.alwaysShowFoldTriangle),
      autoFoldInactiveSeconds: normalizeAutoFoldSeconds(ctx ? ctx.autoFoldInactiveSeconds : config.autoFoldInactiveSeconds),
      startupMode: config.startupMode || 'last',
      startupSiteId: config.startupSiteId || '',
      gpuEnabled: !forceSoftware,
      isDefaultWindow: !ctx || ctx.isDefault
    };
  });
  ipcMain.handle('settings:set-titlebar-mode', (event, mode) => setTitlebarMode(resolveTargetWindow(event), mode));
  ipcMain.handle('settings:set-logo-double-click', (_event, value) => {
    config.logoDoubleClick = ['maximize', 'minimize', 'hide'].includes(value) ? value : 'close';
    configStore.save(config);
    return { ok: true, logoDoubleClick: config.logoDoubleClick };
  });
  ipcMain.handle('settings:set-fold-triangle-always', (event, enabled) => (
    setAlwaysShowFoldTriangle(resolveTargetWindow(event), enabled)
  ));
  ipcMain.handle('settings:set-auto-fold-seconds', (event, seconds) => (
    setAutoFoldInactiveSeconds(resolveTargetWindow(event), seconds)
  ));
  ipcMain.handle('settings:set-theme', (_event, theme) => {
    config.theme = theme === 'light' ? 'light' : 'dark';
    configStore.save(config);
    sync.schedulePush();
    broadcastTheme();
    return { ok: true, theme: config.theme };
  });
  ipcMain.handle('settings:set-web-theme', (_event, mode) => {
    config.webTheme = ['system', 'dark', 'light'].includes(mode) ? mode : 'system';
    configStore.save(config);
    sync.schedulePush();
    applyWebTheme();
    return { ok: true, webTheme: config.webTheme };
  });
  ipcMain.handle('settings:set-default-app', (_event, id) => {
    const value = typeof id === 'string' ? id : '';
    config.defaultAppId = value && siteById(value) ? value : '';
    configStore.save(config);
    return { ok: true, defaultAppId: config.defaultAppId };
  });
  ipcMain.handle('settings:set-startup', (_event, options = {}) => {
    const mode = options.mode === 'home' ? 'default' : options.mode;
    const allowed = ['default', 'last', 'blank', 'site'];
    config.startupMode = allowed.includes(mode) ? mode : 'last';
    config.startupSiteId = typeof options.siteId === 'string' ? options.siteId : '';
    configStore.save(config);
    return { ok: true, startupMode: config.startupMode, startupSiteId: config.startupSiteId };
  });
  ipcMain.handle('settings:set-accent', (_event, color) => {
    if (typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color)) {
      config.accentColor = color;
      configStore.save(config);
      sync.schedulePush();
      for (const ctx of windows.values()) sendToSidebar(ctx, 'accent:update', { accentColor: color });
    }
    return { ok: true, accentColor: config.accentColor };
  });
  ipcMain.handle('update:check', async () => {
    try {
      return await updater.check();
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  });
  ipcMain.handle('update:install', async (_event, info) => {
    try {
      const def = getDefaultWindow();
      const result = await updater.downloadAndInstall(info, { relaunchHidden: startHidden || !def || !def.win || def.win.isDestroyed() || !def.win.isVisible() });
      if (result.ok && result.state === 'installer-launched') {
        quitting = true;
        setTimeout(() => app.quit(), 300);
        setTimeout(() => {
          updater.updateLog('watchdog: still alive 25s after installer launch, opening releases page');
          if (panelView && !panelView.webContents.isDestroyed()) {
            panelView.webContents.send('update:progress', { phase: 'error', error: '安装未生效,已打开下载页,请手动安装。' });
          }
          updater.openReleasesPage();
        }, 25000);
      }
      return result;
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  });
  ipcMain.handle('update:open-page', () => {
    updater.openReleasesPage();
    return { ok: true };
  });
  ipcMain.handle('settings:set-autolaunch', (_event, enabled) => {
    config.autoLaunch = Boolean(enabled);
    configStore.save(config);
    applyAutoLaunchSetting(config.autoLaunch);
    sync.schedulePush();
    return { ok: true, autoLaunch: config.autoLaunch };
  });
  ipcMain.handle('settings:about', () => ({
    version: app.getVersion(),
    userDataPath: app.getPath('userData'),
    platform: process.platform,
    autoLaunch: config.autoLaunch
  }));
  ipcMain.handle('settings:open-user-data', () => {
    shell.openPath(app.getPath('userData'));
    return { ok: true };
  });
  ipcMain.handle('sync:status', () => sync.status());
  ipcMain.handle('sync:configure', async (_event, options) => {
    const result = await sync.configure(options || {});
    return { ...result, status: sync.status() };
  });
  ipcMain.handle('sync:set-enabled', async (_event, enabled) => {
    const result = await sync.setEnabled(enabled);
    return { ...result, status: sync.status() };
  });
  ipcMain.handle('sync:set-auto', async (_event, autoSync) => {
    const result = await sync.setAutoSync(autoSync);
    return { ...result, status: sync.status() };
  });
  ipcMain.handle('dialog:confirm-danger', async (event, options) => {
    const ctx = resolveTargetWindow(event);
    return withPanelDialog(async () => {
      const parent = panelDialogParent(ctx);
      const result = await dialog.showMessageBox(parent, {
        type: 'warning',
        title: String((options && options.title) || '确认操作'),
        message: String((options && options.message) || ''),
        detail: String((options && options.detail) || ''),
        buttons: [String((options && options.confirmLabel) || '确定'), '取消'],
        defaultId: 1,
        cancelId: 1,
        noLink: true
      });
      return { ok: result.response === 0 };
    });
  });
  ipcMain.handle('sync:upload', async () => {
    const result = await sync.push();
    return { ...result, status: sync.status() };
  });
  ipcMain.handle('sync:pull', async () => {
    const result = await sync.pull();
    return { ...result, status: sync.status() };
  });
  ipcMain.handle('hotkeys:set', (event, { kind, id, accelerator }) => {
    const ctx = resolveTargetWindow(event);
    return setHotkey(ctx, kind, id, accelerator);
  });
  ipcMain.handle('hotkeys:clear-all', (event) => {
    const ctx = resolveTargetWindow(event);
    config.switcherHotkey = '';
    if (!ctx || ctx.isDefault) config.showAppHotkey = '';
    else ctx.showAppHotkey = '';
    config.sidebarHotkey = '';
    config.foldInactiveHotkey = '';
    for (const key of Object.keys(config.siteHotkeys)) config.siteHotkeys[key] = '';
    registerShortcuts();
    configStore.save(config);
    rebuildTrayMenu();
    broadcastHotkeys();
    sync.schedulePush();
    return { ok: true, hotkeys: hotkeysForWindow(ctx) };
  });
  ipcMain.handle('import:run', (event, skipGoogle) => importCookies(skipGoogle, resolveTargetWindow(event)));
  ipcMain.handle('mechanisms:list', () => mechanisms.list());
  ipcMain.handle('import:register-host', () => {
    try {
      nativeHost.register();
      return { ok: true, extensionId: safeExtensionId() };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  });
  ipcMain.handle('import:open-extensions-page', () => {
    shell.openExternal(`${defaultBrowserScheme()}://extensions/`).catch(() => {});
    return { ok: true };
  });
  ipcMain.handle('import:extension-path', () => (
    app.isPackaged ? path.join(process.resourcesPath, 'extension') : path.join(ROOT, 'extension')
  ));
  ipcMain.on('site:open-external', (_event, id) => {
    const site = siteById(id);
    if (site) shell.openExternal(site.url);
  });
  ipcMain.on('site:reload', (event, id) => {
    const ctx = resolveTargetWindow(event);
    const view = ctx && ctx.siteViews.get(id);
    if (view && !view.webContents.isDestroyed()) view.webContents.reload();
  });
  ipcMain.on('site:context-menu', (event, id) => {
    const ctx = resolveTargetWindow(event);
    if (ctx) popupSiteMenu(ctx, id);
  });
  ipcMain.on('site:close', (event, id) => {
    const ctx = resolveTargetWindow(event);
    if (ctx) closeSiteView(ctx, id);
  });
  // 侧边栏图标拖出窗外:落到其他存活窗口内则迁移/切过去;落到所有窗口外则在光标处裂变新窗口。
  ipcMain.on('site:drag-end', (event, id) => {
    const sourceCtx = resolveTargetWindow(event);
    if (!sourceCtx || !sourceCtx.win || sourceCtx.win.isDestroyed()) return;
    const site = siteById(id);
    if (!site) return;
    const point = screen.getCursorScreenPoint();
    const inRect = (rect) => point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
    if (sourceCtx.win.isVisible() && !sourceCtx.win.isMinimized() && inRect(sourceCtx.win.getBounds())) {
      return;
    }
    for (const other of windows.values()) {
      if (other === sourceCtx || !other.win || other.win.isDestroyed()) continue;
      if (!other.win.isVisible() || other.win.isMinimized()) continue;
      if (inRect(other.win.getBounds())) {
        migrateOrOpenSiteInWindow(sourceCtx, other, id);
        showWindow(other);
        return;
      }
    }
    openSiteInNewWindow(sourceCtx, id, point);
  });
  // 盒子里单击 = 跳转(完全隐藏的也允许显式点开);仅跳转的跳完仍留在盒子里,恢复显示走右键。
  ipcMain.on('site:jump', (event, id) => {
    const ctx = resolveTargetWindow(event);
    if (ctx) activateSite(ctx, id, { allowHidden: true });
  });
  ipcMain.on('site:box-context-menu', (event, id) => {
    const ctx = resolveTargetWindow(event);
    if (ctx) popupSiteMenu(ctx, id);
  });
  ipcMain.on('site:open-config', (event, id) => {
    const ctx = resolveTargetWindow(event);
    const site = siteById(id);
    if (!site || !ctx) return;
    showWindow(ctx);
    openPanel('site-config', { site }, ctx);
  });
  // 悬浮快捷入口:悬停展开竖条 / 长按拖动位置 / 竖条内进 APP / 竖条内开关侧边栏。
  ipcMain.on('corner:hover', (event, payload) => {
    const ctx = resolveTargetWindow(event);
    if (!ctx || ctx.cornerDrag) return;
    ctx.cornerExpandedHeight = payload && payload.expanded ? Math.max(0, Number(payload.height) || 0) : 0;
    positionCornerButton(ctx);
  });
  ipcMain.on('corner:drag-start', (event, payload = {}) => {
    const ctx = resolveTargetWindow(event);
    if (ctx) startCornerDrag(ctx, payload && payload.screenX, payload && payload.screenY);
  });
  ipcMain.on('corner:drag-end', (event) => {
    const ctx = resolveTargetWindow(event);
    if (ctx) stopCornerDrag(ctx);
  });
  ipcMain.on('corner:activate', (event, id) => {
    const ctx = resolveTargetWindow(event);
    if (ctx) activateSite(ctx, id);
  });
  ipcMain.on('corner:toggle-sidebar', (event) => {
    const ctx = resolveTargetWindow(event);
    if (ctx) setSidebarHidden(ctx, !ctx.sidebarHidden);
  });
  ipcMain.handle('sites:get-all', () => sites);
  ipcMain.handle('sites:fetch-icon', async (event, id) => {
    const ctx = resolveTargetWindow(event);
    const site = siteById(id);
    if (!site) return { ok: false, error: 'not-found' };
    if (!findAnySiteView(id) && ctx) {
      createSiteView(ctx, site);
      broadcastOpened(ctx);
    }
    site.icon = '';
    await tryFetchFavicon(id);
    const updated = siteById(id);
    if (!updated) return { ok: false, error: 'not-found' };
    return { ok: Boolean(updated.icon), icon: updated.icon || '' };
  });
  ipcMain.handle('sites:preview-icon', async (_event, url) => {
    return iconFetch.previewByUrl(String(url || ''), session.defaultSession);
  });
  ipcMain.handle('sites:clear-all-login', clearAllLogin);
  ipcMain.handle('settings:set-proxy', async (_event, mode, rules) => {
    config.proxyMode = mode === 'custom' ? 'custom' : 'system';
    config.proxyRules = String(rules || '').trim();
    configStore.save(config);
    sync.schedulePush();
    await applyProxy();
    return { ok: true, proxyMode: config.proxyMode, proxyRules: config.proxyRules };
  });
  ipcMain.handle('settings:set-proxy-structured', async (_event, options) => {
    const opts = options || {};
    if (opts.mode === 'system') {
      config.proxyMode = 'system';
    } else if (opts.mode === 'direct') {
      config.proxyMode = 'direct';
    } else {
      const host = String(opts.host || '').trim();
      const port = String(opts.port || '').trim();
      if (!host || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
        return { ok: false, error: '请填写有效的服务器和端口(1-65535)' };
      }
      config.proxyMode = 'custom';
      config.proxyType = opts.type === 'socks5' ? 'socks5' : 'http';
      config.proxyHost = host;
      config.proxyPort = port;
      config.proxyUser = String(opts.username || '').trim();
      config.proxyRules = buildProxyRules(config.proxyType, host, port);
      if (opts.password) {
        config.proxyPassEnc = encodeProxyPass(opts.password);
      }
    }
    configStore.save(config);
    sync.schedulePush();
    await applyProxy();
    attachProxyAuth();
    return { ok: true, proxyMode: config.proxyMode };
  });
  ipcMain.handle('sites:reorder', (_event, orderedIds) => {
    const byId = new Map(sites.map((site) => [site.id, site]));
    const reordered = [];
    for (const id of orderedIds) {
      if (byId.has(id)) {
        reordered.push(byId.get(id));
        byId.delete(id);
      }
    }
    for (const site of sites) {
      if (byId.has(site.id)) reordered.push(site);
    }
    sites = reordered;
    persistSites();
    registerShortcuts();
    broadcastSites();
    return { ok: true };
  });
  ipcMain.handle('sites:update', (event, { id, patch }) => {
    const ctx = resolveTargetWindow(event);
    const site = siteById(id);
    if (!site) return { ok: false, error: 'not-found' };
    if (typeof patch.name === 'string' && patch.name.trim()) {
      site.name = patch.name.trim();
      if (!patch.letter) site.letter = site.name.charAt(0).toUpperCase();
    }
    if (typeof patch.url === 'string' && /^https?:\/\//i.test(patch.url.trim())) {
      const newUrl = patch.url.trim();
      if (newUrl !== site.url) {
        site.url = newUrl;
        try {
          const host = new URL(newUrl).hostname.replace(/^www\./, '');
          if (!site.domains.includes(host)) site.domains.push(host);
        } catch {
        }
        sitesStore.ensureRootDomain(site);
        site.icon = '';
        let reloaded = false;
        for (const winCtx of windows.values()) {
          const view = winCtx.siteViews.get(id);
          if (view && !view.webContents.isDestroyed()) {
            view.webContents.loadURL(newUrl);
            reloaded = true;
          }
        }
        if (!reloaded && ctx && site.enabled && ctx.win && !ctx.win.isDestroyed()) {
          const fresh = createSiteView(ctx, site);
          broadcastOpened(ctx);
          if (ctx.activeSiteId === id) {
            ctx.win.contentView.addChildView(fresh);
            ensureSidebarOnTop(ctx);
            layoutViews(ctx);
            syncCornerButton(ctx);
          }
        }
      }
    }
    if (typeof patch.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(patch.color)) site.color = patch.color;
    if (typeof patch.letter === 'string' && patch.letter.trim()) site.letter = patch.letter.trim().charAt(0).toUpperCase();
    if (typeof patch.icon === 'string') site.icon = patch.icon;
    if (typeof patch.openInApp === 'boolean') site.openInApp = patch.openInApp;
    if (typeof patch.inSidebar === 'boolean') site.inSidebar = patch.inSidebar;
    if (typeof patch.enabled === 'boolean') {
      setSiteVisible(id, patch.enabled);
    }
    persistSites();
    registerShortcuts();
    rebuildTrayMenu();
    broadcastSites();
    for (const winCtx of windows.values()) {
      if (winCtx.titlebarMode === 'docked') pushTitlebarState(winCtx);
    }
    return { ok: true, site };
  });
  ipcMain.handle('sites:add', async (event, { name, url, color, icon, openInApp, hotkey }) => {
    const ctx = resolveTargetWindow(event);
    if (!name || !/^https?:\/\//i.test(url || '')) return { ok: false, error: 'invalid' };
    let id = `custom-${Date.now().toString(36)}`;
    const site = sitesStore.normalizeSite({
      id,
      name,
      url,
      color: color || '#ffffff',
      icon: typeof icon === 'string' ? icon : '',
      openInApp: openInApp === true,
      enabled: true
    });
    sitesStore.ensureRootDomain(site);
    sites.push(site);
    persistSites();
    for (const winCtx of windows.values()) {
      if (!winCtx.recentOrder.includes(id)) winCtx.recentOrder.push(id);
    }
    await applyPartitionProxy(siteSession(site), `persist:${id}`).catch(() => {});
    const liveCtx = ctx && ctx.win && !ctx.win.isDestroyed() ? ctx : null;
    if (liveCtx) createSiteView(liveCtx, site);
    const normalizedHotkey = typeof hotkey === 'string' && hotkey
      ? hotkeyUtil.normalizeAccelerator(hotkey, process.platform)
      : '';
    if (normalizedHotkey) {
      config.siteHotkeys[id] = normalizedHotkey;
      configStore.save(config);
    }
    registerShortcuts();
    broadcastSites();
    if (liveCtx) activateSite(liveCtx, id);
    return { ok: true, site };
  });
  ipcMain.handle('sites:pick-icon', async (event) => {
    const ctx = resolveTargetWindow(event);
    const result = await withPanelDialog(async () => {
      const parent = panelDialogParent(ctx);
      return dialog.showOpenDialog(parent, {
        title: '选择图标',
        filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'svg', 'webp', 'ico', 'gif'] }],
        properties: ['openFile']
      });
    });
    if (result.canceled || result.filePaths.length === 0) return { ok: false };
    const filePath = result.filePaths[0];
    const buffer = fs.readFileSync(filePath);
    if (buffer.length > 512 * 1024) return { ok: false, error: 'too-large' };
    const ext = path.extname(filePath).toLowerCase();
    const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon', '.gif': 'image/gif' }[ext] || 'image/png';
    return { ok: true, icon: `data:${mime};base64,${buffer.toString('base64')}` };
  });
  ipcMain.handle('sites:delete', (event, id) => confirmDeleteSite(id, resolveTargetWindow(event)));
}

// 侧边栏 / 盒子 / 右下角快捷竖条共用同一份右键菜单:结构一致,只有收纳相关项随状态变化。
function siteMenuTemplate(ctx, site) {
  const boxed = !site.enabled || site.inSidebar === false;
  const fullyHidden = !site.enabled;
  const restoreVisible = () => {
    const current = siteById(site.id);
    if (!current) return;
    current.enabled = true;
    current.inSidebar = true;
    persistSites();
    registerShortcuts();
    rebuildTrayMenu();
    broadcastSites();
    for (const winCtx of windows.values()) broadcastOpened(winCtx);
  };
  const toggleFullyHidden = () => {
    const current = siteById(site.id);
    if (!current) return;
    current.enabled = !current.enabled;
    if (!current.enabled) {
      current.inSidebar = false;
      for (const winCtx of windows.values()) closeSiteView(winCtx, site.id);
    }
    persistSites();
    registerShortcuts();
    rebuildTrayMenu();
    broadcastSites();
    for (const winCtx of windows.values()) broadcastOpened(winCtx);
  };
  return [
    {
      label: '在新窗口打开',
      click: () => openSiteInNewWindow(ctx, site.id)
    },
    {
      label: '刷新',
      click: () => {
        const view = ctx && ctx.siteViews.get(site.id);
        if (view && !view.webContents.isDestroyed()) view.webContents.reload();
      }
    },
    { label: 'app首页', click: () => resetSiteHome(ctx, site.id) },
    { label: '关闭', click: () => closeSiteView(ctx, site.id) },
    boxed
      ? { label: '恢复显示(放回侧边栏)', click: restoreVisible }
      : {
          label: '收进盒子(仅跳转)',
          click: () => {
            const current = siteById(site.id);
            if (!current) return;
            current.inSidebar = false;
            persistSites();
            broadcastSites();
          }
        },
    ...(boxed
      ? [{ label: fullyHidden ? '取消完全隐藏(变为仅跳转)' : '完全隐藏(不被跳转)', click: toggleFullyHidden }]
      : []),
    { label: '在默认浏览器打开', click: () => shell.openExternal(site.url) },
    { label: '清除数据…', click: () => confirmClearSiteData(ctx, site.id) },
    { type: 'separator' },
    {
      label: '配置…',
      click: () => {
        showWindow(ctx);
        openPanel('site-config', { site }, ctx);
      }
    },
    { type: 'separator' },
    { label: '删除…', click: () => confirmDeleteSite(site.id, ctx) }
  ];
}

function popupSiteMenu(ctx, id) {
  const site = siteById(id);
  if (!site || !ctx || !ctx.win || ctx.win.isDestroyed()) return;
  Menu.buildFromTemplate(siteMenuTemplate(ctx, site)).popup({ window: ctx.win });
}

function resetSiteHome(ctx, id) {
  if (!ctx) return;
  const wasActive = ctx.activeSiteId === id;
  closeSiteView(ctx, id);
  // 菜单里显式操作,完全隐藏的 APP 也允许重开(同盒内单击)。
  if (wasActive) activateSite(ctx, id, { allowHidden: true });
}

async function confirmClearSiteData(ctx, id) {
  const site = siteById(id);
  if (!site) return;
  const def = getDefaultWindow();
  const parent = ctx && ctx.win && !ctx.win.isDestroyed() ? ctx.win : (def && def.win && !def.win.isDestroyed() ? def.win : undefined);
  const result = await dialog.showMessageBox(parent, {
    type: 'warning',
    title: '清除站点数据',
    message: `确定清除「${site.name}」的本地数据吗?`,
    detail: '将清除该站点在本应用内的 Cookie、缓存与登录态,需重新登录或重新导入。快捷键、图标等站点设置不受影响。',
    buttons: ['清除', '取消'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  });
  if (result.response !== 0) return;
  try {
    await session.fromPartition(`persist:${id}`).clearStorageData();
  } catch {
  }
  for (const winCtx of windows.values()) {
    const view = winCtx.siteViews.get(id);
    if (view && !view.webContents.isDestroyed()) view.webContents.reload();
  }
}

async function clearAllLogin() {
  // 二次确认已在面板内完成(按钮二次点击),此处直接清除。
  const targets = sites;
  let cleared = 0;
  for (const site of targets) {
    try {
      await session.fromPartition(`persist:${site.id}`).clearStorageData();
      cleared += 1;
    } catch {
    }
    for (const winCtx of windows.values()) {
      const view = winCtx.siteViews.get(site.id);
      if (view && !view.webContents.isDestroyed()) view.webContents.reload();
    }
  }
  return { ok: true, cleared };
}

async function confirmDeleteSite(id, ownerCtx = getActiveOrDefaultWindow()) {
  const site = siteById(id);
  if (!site) return { ok: false, error: 'not-found' };
  const result = await withPanelDialog(async () => {
    const parent = panelDialogParent(ownerCtx);
    return dialog.showMessageBox(parent, {
      type: 'warning',
      title: '删除站点',
      message: `确定删除「${site.name}」吗?`,
      detail: '将移除该站点及其本地登录数据,此操作不可撤销。',
      buttons: ['删除', '取消'],
      defaultId: 1,
      cancelId: 1,
      noLink: true
    });
  });
  if (result.response !== 0) return { ok: false, canceled: true };
  for (const ctx of windows.values()) removeSiteView(ctx, id);
  broadcastUnread(id, '');
  sites = sites.filter((item) => item.id !== id);
  delete config.siteHotkeys[id];
  if (config.defaultAppId === id) config.defaultAppId = '';
  if (config.startupSiteId === id) config.startupSiteId = '';
  const next = enabledSites()[0];
  for (const ctx of windows.values()) {
    if (ctx.activeSiteId === id) {
      ctx.activeSiteId = null;
      if (next) activateSite(ctx, next.id, { focus: false });
      else showBlank(ctx);
    }
  }
  configStore.save(config);
  persistSites();
  registerShortcuts();
  broadcastSites();
  rebuildTrayMenu();
  try {
    await session.fromPartition(`persist:${id}`).clearStorageData();
  } catch {
  }
  return { ok: true };
}

function removeSiteView(ctx, id) {
  if (!ctx) return;
  const view = ctx.siteViews.get(id);
  if (view) {
    if (ctx.win && !ctx.win.isDestroyed()) {
      ctx.win.contentView.removeChildView(view);
    }
    ctx.siteViews.delete(id);
    view.webContents.close();
  }
  const index = ctx.recentOrder.indexOf(id);
  if (index !== -1) ctx.recentOrder.splice(index, 1);
}

function setSiteVisible(id, visible) {
  const site = siteById(id);
  if (!site) return;
  site.enabled = visible;
  persistSites();
  if (visible) {
    for (const ctx of windows.values()) {
      if (!ctx.recentOrder.includes(id)) ctx.recentOrder.push(id);
    }
  } else {
    for (const ctx of windows.values()) closeSiteView(ctx, id);
  }
  registerShortcuts();
  broadcastSites();
  for (const ctx of windows.values()) broadcastOpened(ctx);
}

function applyAutoLaunchSetting(enabled) {
  const openAtLogin = Boolean(enabled);
  try {
    if (process.platform === 'darwin') {
      app.setLoginItemSettings({ openAtLogin, openAsHidden: openAtLogin });
    } else {
      app.setLoginItemSettings({ openAtLogin, args: openAtLogin ? ['--hidden'] : [] });
    }
  } catch {
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    if (argv.includes('--quit-for-update')) {
      quitting = true;
      app.quit();
      return;
    }
    const def = getDefaultWindow();
    if (def) showWindow(def);
  });
  app.whenReady().then(async () => {
    if (process.platform === 'darwin') {
      try {
        if (app.getLoginItemSettings().wasOpenedAsHidden) startHidden = true;
      } catch {
      }
    }
    config = configStore.load();
    sites = sitesStore.load();
    // GPU 进程崩溃会让 WebGPU/WebGL 特征退化(浏览器风控站会判定异常),留痕并在可见时尝试恢复重绘
    app.on('child-process-gone', (_event, details) => {
      if (details && details.type === 'GPU') {
        console.log('[gpu] GPU 子进程退出:', details.reason, 'code', details.exitCode);
        if (details.reason !== 'clean-exit') {
          for (const ctx of windows.values()) {
            if (ctx.win && !ctx.win.isDestroyed() && ctx.win.isVisible()) {
              schedulePaintRefresh(ctx, { nudge: true, delays: [200, 600] });
            }
          }
        }
      }
    });
    // 站点网络层 hints 与请求头一致性的事实来源;必须在建窗前拿到(失败走实测回退)
    await probeEngineUAData();
    console.log('[ua] Sec-CH-UA:', uaHints.buildHints(engineUADataForHints())['Sec-CH-UA']);
    // 主世界补丁扩展预热:loadExtension 是异步的,尽量先于站点首帧导航就绪
    for (const site of enabledSites()) attachStealth(siteSession(site));
    // 副屏物理拔出/接入、分辨率或 DPI 变化时,把本体搬回可见屏并强制重绘(缓解黑屏)。
    screen.on('display-removed', handleDisplayChange);
    screen.on('display-added', handleDisplayChange);
    screen.on('display-metrics-changed', handleDisplayChange);
    applyWebTheme();
    await applyProxy().catch(() => {});
    attachProxyAuth();
    downloads.init({
      change: (list) => {
        for (const ctx of windows.values()) sendToSidebar(ctx, 'downloads:update', { downloads: list });
        if (panelView && !panelView.webContents.isDestroyed()) {
          panelView.webContents.send('downloads:update', { downloads: list });
        }
      }
    });
    try {
      nativeHost.register();
    } catch {
    }
    applyAutoLaunchSetting(config.autoLaunch);
    updater.init({
      progress: (info) => {
        if (panelView && !panelView.webContents.isDestroyed()) {
          panelView.webContents.send('update:progress', info);
        }
      }
    });
    sync.init({
      getState: () => config,
      persist: (cfg) => {
        config = cfg;
        configStore.save(config);
      },
      status: (syncState) => {
        if (panelView && !panelView.webContents.isDestroyed()) {
          panelView.webContents.send('sync:status', syncState);
        }
      },
      onRemoteProfile: (profile) => {
        for (const key of configStore.PROFILE_KEYS) {
          if (profile[key] !== undefined) config[key] = profile[key];
        }
        config.autoFoldInactiveSeconds = normalizeAutoFoldSeconds(config.autoFoldInactiveSeconds);
        config.alwaysShowFoldTriangle = Boolean(config.alwaysShowFoldTriangle);
        config.siteHotkeys = { ...(profile.siteHotkeys || {}) };
        const hotkeyMigrated = hotkeyUtil.migrateHotkeyConfig(config, process.platform);
        config.revision = profile.revision || config.revision;
        if (hotkeyMigrated) {
          configStore.save(config);
        } else {
          configStore.save(config, { keepRemoteMeta: true, remoteUpdatedAt: profile.updatedAt });
        }
        registerShortcuts();
        applyDragStripToAll();
        applyProxy().catch(() => {});
        attachProxyAuth();
        applyAutoLaunchSetting(config.autoLaunch);
        for (const ctx of windows.values()) {
          ctx.titlebarMode = config.titlebarMode === 'docked' ? 'docked' : 'floating';
          if (ctx.titlebarMode === 'docked') ctx.dockedTitlebarVisible = true;
          ensureTitlebarWindow(ctx);
          syncCornerButton(ctx);
          sendToSidebar(ctx, 'accent:update', { accentColor: config.accentColor });
          if (ctx.isDefault) {
            ctx.alwaysShowFoldTriangle = Boolean(config.alwaysShowFoldTriangle);
            ctx.autoFoldInactiveSeconds = normalizeAutoFoldSeconds(config.autoFoldInactiveSeconds);
            sendFoldState(ctx);
            scheduleAutoFold(ctx);
          }
        }
        layoutAllViews();
        broadcastHotkeys();
        broadcastSites();
        broadcastTheme();
        rebuildTrayMenu();
      },
      onRemoteSites: (remoteSites) => {
        sites = remoteSites.map((site) => sitesStore.ensureRootDomain(sitesStore.normalizeSite(site)));
        sitesStore.save(sites);
        for (const ctx of windows.values()) {
          for (const id of Array.from(ctx.siteViews.keys())) {
            const matched = siteById(id);
            if (!matched || !matched.enabled) closeSiteView(ctx, id);
          }
          if (ctx.activeSiteId && (!siteById(ctx.activeSiteId) || !siteById(ctx.activeSiteId).enabled)) {
            const next = enabledSites()[0];
            if (next) activateSite(ctx, next.id, { focus: false });
            else showBlank(ctx);
          }
        }
        registerShortcuts();
        broadcastSites();
        rebuildTrayMenu();
      }
    });
    setupIpc();
    createMainWindow();
    createTray();
    registerShortcuts();
    startEdgeWatch();
    app.on('activate', () => {
      const target = getActiveOrDefaultWindow();
      if (target) showWindow(target);
    });
  });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('window-all-closed', () => {});
  app.on('before-quit', () => {
    quitting = true;
  });
}
