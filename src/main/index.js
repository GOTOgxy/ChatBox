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
const configStore = require('./config');
const sitesStore = require('./sites-store');
const nativeHost = require('./native-host');
const mechanisms = require('./mechanisms');
const sync = require('./sync');
const updater = require('./updater');
const downloads = require('./downloads');
const iconFetch = require('./mechanisms/icon-fetch');
require('./mechanisms/login-import');

const startHidden = process.argv.includes('--hidden');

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

let mainWindow = null;
let sidebarView = null;
let switcherWindow = null;
let panelWindow = null;
let panelView = null;
let panelReady = false;
let pendingPanelPayload = null;
let titlebarWindow = null;
let titlebarView = null;
let floatingTitlebarWidth = 0;
let cornerView = null;
let cornerExpandedHeight = 0;
let dockedTitlebarVisible = true;
let dockedDrag = null;
let sidebarResize = null;
let tray = null;
let config = null;
let sites = [];
let activeSiteId = null;
let quitting = false;
const siteViews = new Map();
const recentOrder = [];
let sidebarOverlay = false;
let edgeDwell = 0;
let edgeTimer = null;
let lastWheelZoom = 0;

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

function broadcastSites() {
  sendToSidebar('sites:update', { sites, active: activeSiteId, hotkeys: currentHotkeys(), opened: Array.from(siteViews.keys()) });
  sendToCorner('corner:sites', cornerSitesPayload());
  if (switcherWindow && !switcherWindow.isDestroyed()) {
    const switcherView = switcherWindow.contentView.children[0];
    if (switcherView && !switcherView.webContents.isDestroyed()) {
      switcherView.webContents.send('switcher:sites', { sites: switcherData() });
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

async function applyProxy() {
  const partitions = ['', ...sites.map((site) => `persist:${site.id}`)];
  for (const partition of partitions) {
    const ses = partition ? session.fromPartition(partition) : session.defaultSession;
    if (config.proxyMode === 'custom' && config.proxyRules) {
      await ses.setProxy({ mode: 'fixed_servers', proxyRules: effectiveProxyRules() });
    } else if (config.proxyMode === 'direct') {
      await ses.setProxy({ mode: 'direct' });
    } else {
      await ses.setProxy({ mode: 'system' });
    }
  }
}

function proxyPassword() {
  if (!config.proxyPassEnc) return '';
  try {
    return safeStorage.decryptString(Buffer.from(config.proxyPassEnc, 'base64'));
  } catch {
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
  const handler = (event, webContents, request, authInfo, callback) => {
    if (authInfo.isProxy && config.proxyMode === 'custom' && config.proxyUser) {
      event.preventDefault();
      callback(config.proxyUser, proxyPassword());
    }
  };
  const sessions = [session.defaultSession, ...sites.map((site) => session.fromPartition(`persist:${site.id}`))];
  for (const ses of sessions) {
    if (ses.__chatboxProxyAuth) ses.removeListener('login', ses.__chatboxProxyAuth);
    ses.__chatboxProxyAuth = handler;
    ses.on('login', handler);
  }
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
    engineUAData = await Promise.race([read, new Promise((resolve) => setTimeout(() => resolve(null), 6000))]);
    console.log('[ua] engine UA-CH:', engineUAData ? '探针 OK ' + JSON.stringify(engineUAData.brands) : '探针失败/超时,使用回退值');
    // 同页顺带自检 WebGPU/Turnstile 关注特征:真实浏览器有 adapter,null 会被风控重点扣分
    try {
      const gpu = await probe.webContents.executeJavaScript(`(async () => {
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
      console.log('[ua] selfcheck:', gpu);
    } catch (e) {}
  } catch (e) {
    console.log('[ua] probe error:', (e && e.message) || e);
  } finally {
    if (probe) probe.webContents.close();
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
  for (const view of siteViews.values()) applyDragStripToView(view);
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
function toggleSiteDevTools(id) {
  const target = id && siteById(id) ? id : activeSiteId;
  const view = siteViews.get(target);
  if (!view || view.webContents.isDestroyed()) return;
  if (view.webContents.isDevToolsOpened()) view.webContents.closeDevTools();
  else view.webContents.openDevTools({ mode: 'detach' });
}

// 打开(已开则聚焦)站点 DevTools。托盘 / 左上角图标右键菜单用;无站点时返回 false。
function openSiteDevTools(id) {
  const target = id && siteById(id) ? id : activeSiteId;
  const view = siteViews.get(target);
  if (!view || view.webContents.isDestroyed()) return false;
  if (view.webContents.isDevToolsOpened()) {
    if (view.webContents.devToolsWebContents) view.webContents.devToolsWebContents.focus();
  } else {
    view.webContents.openDevTools({ mode: 'detach' });
  }
  return true;
}

function createSiteView(site) {
  const partition = siteSession(site);
  partition.setUserAgent(chromeUserAgent());
  attachClientHints(partition);
  attachStealth(partition);
  if (config.proxyMode === 'custom' && config.proxyRules) {
    partition.setProxy({ mode: 'fixed_servers', proxyRules: effectiveProxyRules() }).catch(() => {});
  } else if (config.proxyMode === 'direct') {
    partition.setProxy({ mode: 'direct' }).catch(() => {});
  }
  attachProxyAuth();
  downloads.attach(partition);
  const view = new WebContentsView({
    webPreferences: {
      partition: `persist:${site.id}`,
      backgroundThrottling: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, '..', 'preload', 'site.js'),
      additionalArguments: [`--chatbox-site-id=${site.id}`]
    }
  });
  view.setBackgroundColor('#ffffff');
  // 主 frame UA 再保一道。跨站 OOPIF(挑战 iframe)拿不到 session/webContents 级覆盖,
  // 仍会落到 Electron 默认 UA —— 那部分由 stealth.js 在 MAIN world 逐 frame 清洗,
  // 并由 attachClientHints 统一改写请求头 User-Agent,保证 JS 与请求头两头一致。
  view.webContents.setUserAgent(chromeUserAgent());
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) {
      // 页内新窗口指向别的已注册 APP:切过去用它的登录态,不在本分区开未登录副本。
      const matched = matchSiteForUrl(url);
      if (matched && matched.id !== site.id) {
        jumpToMatched(matched, url);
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
    const matched = matchSiteForUrl(url);
    if (matched && matched.id !== site.id) {
      event.preventDefault();
      jumpToMatched(matched, url);
      return;
    }
    if (!/^https?:/i.test(url) && !/^about:/i.test(url)) {
      event.preventDefault();
    }
  });
  // 302 等服务器重定向不经过 will-navigate:落地后发现是别家 APP 再切过去,
  // 并把误入的页面退回本 APP,避免历史里留下别家登录页。
  view.webContents.on('did-navigate', (_event, url) => {
    const matched = matchSiteForUrl(url);
    if (!matched || matched.id === site.id) return;
    jumpToMatched(matched, url);
    if (view.webContents.navigationHistory.canGoBack()) view.webContents.navigationHistory.goBack();
    else view.webContents.loadURL(site.url);
  });
  view.webContents.on('did-finish-load', () => {
    const current = siteById(site.id);
    if (current && !current.icon) tryFetchFavicon(site.id);
    applyDragStripToView(view);
    applyStealthLate(view);
    view.webContents.setZoomFactor(getSiteZoom(site.id));
    if (activeSiteId === site.id && mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
      view.webContents.invalidate();
    }
  });
  view.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    setTimeout(() => {
      if (!view.webContents.isDestroyed() && view.webContents.getURL() === validatedURL) {
        view.webContents.reload();
      }
    }, 1500);
  });
  view.webContents.on('page-title-updated', (_event, title) => {
    const match = title.match(/^\((\d+)\)/);
    const unread = match ? Number(match[1]) : 0;
    sendToSidebar('site:unread', { id: site.id, unread, title });
    if (switcherWindow && !switcherWindow.isDestroyed()) {
      const switcherView = switcherWindow.contentView.children[0];
      if (switcherView && !switcherView.webContents.isDestroyed()) {
        switcherView.webContents.send('site:unread', { id: site.id, unread });
      }
    }
  });
  const syncUrl = () => {
    if (titlebarWindow && !titlebarWindow.isDestroyed() && titlebarWindow.isVisible() && activeSiteId === site.id) {
      titlebarView.webContents.send('titlebar:url', { url: view.webContents.getURL() });
    }
  };
  view.webContents.on('did-navigate', syncUrl);
  view.webContents.on('did-navigate-in-page', syncUrl);
  view.webContents.on('render-process-gone', (_event, details) => {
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
    const menu = Menu.buildFromTemplate([
      { label: '复制', enabled: Boolean(params.selectionText), click: () => { if (!wc.isDestroyed()) wc.copy(); } },
      { label: '粘贴', enabled: Boolean(params.isEditable), click: () => { if (!wc.isDestroyed()) wc.paste(); } },
      { type: 'separator' },
      { label: '刷新', click: () => { if (!wc.isDestroyed()) wc.reload(); } },
      { label: '上一页', enabled: wc.navigationHistory.canGoBack(), click: () => { if (!wc.isDestroyed()) wc.navigationHistory.goBack(); } },
      { label: '下一页', enabled: wc.navigationHistory.canGoForward(), click: () => { if (!wc.isDestroyed()) wc.navigationHistory.goForward(); } },
      { type: 'separator' },
      { label: 'app首页', click: () => resetSiteHome(site.id) }
    ]);
    menu.popup({ window: mainWindow });
  });
  view.webContents.loadURL(site.url);
  siteViews.set(site.id, view);
  return view;
}

async function tryFetchFavicon(id) {
  const site = siteById(id);
  if (!site) return { ok: false };
  if (!siteViews.has(id)) createSiteView(site);
  const result = await mechanisms.run('icon-fetch', {
    site,
    getView: (siteId) => siteViews.get(siteId)
  });
  if (result.ok && result.icon) {
    site.icon = result.icon;
    persistSites();
    broadcastSites();
  }
  return result;
}

function sendToSidebar(channel, payload) {
  if (sidebarView && !sidebarView.webContents.isDestroyed()) {
    sidebarView.webContents.send(channel, payload);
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
  sendToSidebar('theme:update', { theme });
  if (panelView && !panelView.webContents.isDestroyed()) panelView.webContents.send('theme:update', { theme });
  if (titlebarView && !titlebarView.webContents.isDestroyed()) titlebarView.webContents.send('theme:update', { theme });
  if (cornerView && !cornerView.webContents.isDestroyed()) cornerView.webContents.send('theme:update', { theme });
  if (switcherWindow && !switcherWindow.isDestroyed()) {
    const view = switcherWindow.contentView.children[0];
    if (view && !view.webContents.isDestroyed()) view.webContents.send('theme:update', { theme });
  }
  if (sidebarView && !sidebarView.webContents.isDestroyed()) sidebarView.setBackgroundColor(themeBg());
  if (titlebarView && !titlebarView.webContents.isDestroyed()) {
    titlebarView.setBackgroundColor(config.titlebarMode === 'docked' ? themeBg() : '#00000000');
  }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setBackgroundColor(themeBg());
}

function sidebarPresent() {
  return !config.sidebarHidden || sidebarOverlay;
}

// 侧边栏可见时把它放到最上层(overlay 浮出时盖在全宽站点之上);隐藏时移除。
function ensureSidebarOnTop() {
  if (!mainWindow || mainWindow.isDestroyed() || !sidebarView) return;
  const has = mainWindow.contentView.children.includes(sidebarView);
  if (!sidebarPresent()) {
    if (has) mainWindow.contentView.removeChildView(sidebarView);
    return;
  }
  if (has) mainWindow.contentView.removeChildView(sidebarView);
  mainWindow.contentView.addChildView(sidebarView);
}

function showSidebarOverlay() {
  if (!config.sidebarHidden || sidebarOverlay) return;
  sidebarOverlay = true;
  ensureSidebarOnTop();
  layoutViews();
}

function hideSidebarOverlay() {
  if (!sidebarOverlay) return;
  sidebarOverlay = false;
  ensureSidebarOnTop();
  layoutViews();
}

function setSidebarHidden(hidden) {
  config.sidebarHidden = Boolean(hidden);
  configStore.save(config);
  sidebarOverlay = false;
  edgeDwell = 0;
  ensureSidebarOnTop();
  layoutViews();
  syncCornerButton();
  if (titlebarView && !titlebarView.webContents.isDestroyed()) {
    titlebarView.webContents.send('sidebar:visibility', { hidden: config.sidebarHidden });
  }
  if (panelView && !panelView.webContents.isDestroyed()) {
    panelView.webContents.send('sidebar:visibility', { hidden: config.sidebarHidden });
  }
  return { ok: true, hidden: config.sidebarHidden };
}

function setSidebarResizable(enabled) {
  config.sidebarResizable = Boolean(enabled);
  configStore.save(config);
  sendToSidebar('sidebar:resizable', { enabled: config.sidebarResizable });
  return { ok: true, sidebarResizable: config.sidebarResizable };
}

// 隐藏侧边栏时,鼠标贴窗口左缘停留片刻即浮出侧边栏(overlay);移开自动收起。
function startEdgeWatch() {
  if (edgeTimer) return;
  edgeTimer = setInterval(() => {
    if (!config.sidebarHidden) { edgeDwell = 0; return; }
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || !mainWindow.isFocused()) {
      if (sidebarOverlay) hideSidebarOverlay();
      edgeDwell = 0;
      return;
    }
    const bounds = mainWindow.getBounds();
    const display = screen.getDisplayMatching(bounds);
    const left = Math.max(bounds.x, display.workArea.x);
    const edgeWidth = Math.max(2, Math.min(40, Number(config.sidebarEdgeWidth) || 16));
    const point = screen.getCursorScreenPoint();
    const insideY = point.y >= bounds.y && point.y <= bounds.y + bounds.height;
    if (!sidebarOverlay) {
      const inStrip = insideY && point.x >= left && point.x <= left + edgeWidth;
      if (inStrip) {
        edgeDwell += 90;
        if (edgeDwell >= 180) { showSidebarOverlay(); edgeDwell = 0; }
      } else {
        edgeDwell = 0;
      }
    } else if (!insideY || point.x < bounds.x || point.x > bounds.x + currentSidebarWidth()) {
      hideSidebarOverlay();
    }
  }, 90);
}

const CORNER_SIZE = 34;
const CORNER_MARGIN = 14;
const CORNER_STRIP_WIDTH = 46;

function titlebarEffectivelyHidden() {
  if (config.titlebarMode === 'docked') return !dockedTitlebarVisible;
  return !titlebarWindow || titlebarWindow.isDestroyed() || !titlebarWindow.isVisible();
}

// 右下角设置按钮:设置开启时常驻;否则仅在「侧边栏 + 标题栏都隐藏」时作为兜底跳出。
function cornerShouldShow() {
  const fallback = config.sidebarHidden && titlebarEffectivelyHidden();
  return Boolean(config.cornerButton) || fallback;
}

function positionCornerButton() {
  if (!cornerView || cornerView.webContents.isDestroyed() || !mainWindow || mainWindow.isDestroyed()) return;
  const bounds = mainWindow.getContentBounds();
  // 悬停展开时把视图向上长高,容纳 APP 竖条;右缘与底缘保持不动。
  // 宽度恒定(竖条宽),悬停只长高:横杠按钮水平位置不随展开移动。
  const width = CORNER_STRIP_WIDTH;
  const height = Math.min(cornerExpandedHeight || CORNER_SIZE, Math.max(CORNER_SIZE, bounds.height - CORNER_MARGIN * 2));
  cornerView.setBounds({
    x: Math.max(0, bounds.width - width - CORNER_MARGIN),
    y: Math.max(0, bounds.height - height - CORNER_MARGIN),
    width,
    height
  });
}

function syncCornerButton() {
  if (!mainWindow || mainWindow.isDestroyed() || !cornerView) return;
  const has = mainWindow.contentView.children.includes(cornerView);
  if (cornerShouldShow()) {
    if (has) mainWindow.contentView.removeChildView(cornerView);
    mainWindow.contentView.addChildView(cornerView);
    positionCornerButton();
  } else if (has) {
    mainWindow.contentView.removeChildView(cornerView);
  }
}

function createCornerView() {
  cornerView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'corner.js'),
      contextIsolation: true,
      sandbox: false
    }
  });
  cornerView.setBackgroundColor('#00000000');
  cornerView.webContents.loadFile(path.join(ROOT, 'src', 'renderer', 'corner', 'index.html'));
  cornerView.webContents.on('did-finish-load', () => {
    cornerView.webContents.send('theme:update', { theme: config.theme || 'dark' });
    cornerView.webContents.send('corner:sites', cornerSitesPayload());
  });
}

// 快捷入口竖条:只列侧边栏主列的 APP(启用且未收进盒子);仅跳转/完全隐藏都不出现。
function cornerSitesPayload() {
  return {
    sites: enabledSites().filter((site) => site.inSidebar !== false).map((site) => ({ id: site.id, name: site.name, color: site.color, icon: site.icon, letter: site.letter })),
    active: activeSiteId
  };
}

function sendToCorner(channel, payload) {
  if (cornerView && !cornerView.webContents.isDestroyed()) cornerView.webContents.send(channel, payload);
}

// 网页缩放:按站点隔离,持久化在本机 local.json(不同步)。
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
  const view = siteViews.get(id);
  if (view && !view.webContents.isDestroyed()) view.webContents.setZoomFactor(value);
  if (activeSiteId === id && titlebarView && !titlebarView.webContents.isDestroyed()) {
    titlebarView.webContents.send('titlebar:zoom', { zoom: value });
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

function layoutViews() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const bounds = mainWindow.getContentBounds();
  const width = bounds.width;
  const height = bounds.height;
  const dockedShown = config.titlebarMode === 'docked' && dockedTitlebarVisible;
  const topOffset = dockedShown ? TITLEBAR_HEIGHT : 0;
  // 隐藏态站点占满全宽;overlay 浮出不改站点布局,只把侧边栏盖上去。
  const sidebarW = currentSidebarWidth();
  const siteX = config.sidebarHidden ? 0 : sidebarW;
  if (sidebarPresent()) {
    setViewBounds(sidebarView, { x: 0, y: topOffset, width: sidebarW, height: Math.max(0, height - topOffset) });
  }
  const activeView = siteViews.get(activeSiteId);
  if (activeView) {
    setViewBounds(activeView, { x: siteX, y: topOffset, width: Math.max(0, width - siteX), height: Math.max(0, height - topOffset) });
  }
  if (dockedShown && titlebarView && !titlebarView.webContents.isDestroyed()) {
    setViewBounds(titlebarView, { x: 0, y: 0, width, height: TITLEBAR_HEIGHT });
  }
  if (cornerShouldShow()) positionCornerButton();
}

function setViewBounds(view, bounds) {
  if (!view || view.webContents.isDestroyed()) return;
  const current = view.getBounds();
  if (current.x === bounds.x && current.y === bounds.y && current.width === bounds.width && current.height === bounds.height) {
    return;
  }
  view.setBounds(bounds);
}

let repaintFollowupTimers = [];
let lastNudgeAt = 0;
const viewNudgeTimers = new WeakMap();

function visibleChildViews() {
  const views = [];
  if (sidebarPresent() && sidebarView && !sidebarView.webContents.isDestroyed()) views.push(sidebarView);
  const activeView = siteViews.get(activeSiteId);
  if (activeView && !activeView.webContents.isDestroyed()) views.push(activeView);
  if (config && config.titlebarMode === 'docked' && dockedTitlebarVisible && titlebarView && !titlebarView.webContents.isDestroyed()) {
    views.push(titlebarView);
  }
  if (cornerShouldShow() && cornerView && !cornerView.webContents.isDestroyed()) views.push(cornerView);
  return views;
}

function nudgeViewSurface(view) {
  if (!view || view.webContents.isDestroyed()) return;
  const bounds = view.getBounds();
  if (bounds.width <= 1 || bounds.height <= 1) return;
  const prev = viewNudgeTimers.get(view);
  if (prev) clearTimeout(prev);
  // 仅对子视图内缩 1px 再于下一帧通过 layoutViews() 还原(不改 mainWindow 外框尺寸),
  // 强制 Chromium RenderWidgetHostViewAura / DelegatedFrameHost 重新提交合成帧,且避免整窗闪烁。
  view.setBounds({ ...bounds, height: bounds.height - 1 });
  const timer = setTimeout(() => {
    viewNudgeTimers.delete(view);
    if (!view.webContents.isDestroyed()) {
      layoutViews();
      view.webContents.invalidate();
    }
  }, 16);
  viewNudgeTimers.set(view, timer);
}

// 刷新可见子视图绘制:常规调用仅 invalidate();show/restore/插拔/GPU恢复时附带子视图 1px 表面微调。
function forceRepaintViews({ nudge = false } = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const now = Date.now();
  const canNudge = nudge && mainWindow.isVisible() && !mainWindow.isMinimized() && (now - lastNudgeAt >= 30);
  if (canNudge) {
    lastNudgeAt = now;
    layoutViews();
  }
  for (const view of visibleChildViews()) {
    view.webContents.invalidate();
    if (canNudge && view !== cornerView) nudgeViewSurface(view);
  }
}

function schedulePaintRefresh({ nudge = true, delays = [180] } = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.setBackgroundColor(themeBg());
  if (sidebarView && !sidebarView.webContents.isDestroyed()) sidebarView.setBackgroundColor(themeBg());
  if (titlebarView && !titlebarView.webContents.isDestroyed() && config && config.titlebarMode === 'docked') {
    titlebarView.setBackgroundColor(themeBg());
  }
  forceRepaintViews({ nudge });
  for (const timer of repaintFollowupTimers) clearTimeout(timer);
  repaintFollowupTimers = [];
  for (const delay of delays) {
    const timer = setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized()) return;
      forceRepaintViews({ nudge: true });
    }, delay);
    repaintFollowupTimers.push(timer);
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

// 本体若已不在任何可见屏内,搬回光标所在屏(用户正看着的那块),并落盘新坐标。
function ensureMainWindowOnScreen() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const current = mainWindow.getBounds();
  const target = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const fixed = clampBoundsToVisibleDisplay(current, target);
  if (fixed.x === current.x && fixed.y === current.y && fixed.width === current.width && fixed.height === current.height) return;
  mainWindow.setBounds(fixed);
  config.windowBounds = fixed;
  configStore.save(config);
  layoutViews();
  positionFloatingTitlebar();
}

// 显示器热插拔/分辨率变化:把本体与悬浮栏/面板搬回可见屏,并强制重绘以缓解拔屏后
// GPU 表面丢失导致的整窗黑屏。切换器是瞬时弹窗,直接收起避免停留在失效坐标上。
function handleDisplayChange() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  ensureMainWindowOnScreen();
  positionFloatingTitlebar();
  if (panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible()) positionPanelWindow();
  if (switcherWindow && !switcherWindow.isDestroyed() && switcherWindow.isVisible()) hideSwitcher();
  schedulePaintRefresh({ nudge: true, delays: [200, 600] });
  rebuildTrayMenu();
}

// 托盘「挪动窗口至」:把本体居中搬到指定显示器(强制搬动,即便当前可见),跟随悬浮栏/面板。
function moveMainWindowToDisplay(display) {
  if (!mainWindow || mainWindow.isDestroyed() || !display) return;
  const current = mainWindow.getBounds();
  const a = display.workArea;
  const width = Math.min(Math.max(640, current.width), a.width);
  const height = Math.min(Math.max(480, current.height), a.height);
  const bounds = {
    x: Math.round(a.x + (a.width - width) / 2),
    y: Math.round(a.y + (a.height - height) / 2),
    width,
    height
  };
  mainWindow.setBounds(bounds);
  config.windowBounds = bounds;
  configStore.save(config);
  layoutViews();
  positionFloatingTitlebar();
  if (panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible()) positionPanelWindow();
  showMainWindow();
  rebuildTrayMenu();
}

// 托盘「挪动窗口至」二级菜单:列出当前所有显示器,主屏标注,本体所在屏打勾。
function buildMoveToSubmenu() {
  const primaryId = screen.getPrimaryDisplay().id;
  const currentId = mainWindow && !mainWindow.isDestroyed()
    ? screen.getDisplayMatching(mainWindow.getBounds()).id
    : null;
  return screen.getAllDisplays().map((d, i) => ({
    label: `显示器 ${i + 1} · ${d.bounds.width}×${d.bounds.height}${d.id === primaryId ? ' · 主屏' : ''}`,
    type: 'radio',
    checked: d.id === currentId,
    click: () => moveMainWindowToDisplay(d)
  }));
}

function activateSite(id, { focus = true, allowHidden = false } = {}) {
  const site = siteById(id);
  if (!site || (!site.enabled && !allowHidden)) return;
  if (!siteViews.has(id)) createSiteView(site);
  if (activeSiteId && activeSiteId !== id) {
    const previous = siteViews.get(activeSiteId);
    if (previous) mainWindow.contentView.removeChildView(previous);
  }
  activeSiteId = id;
  const view = siteViews.get(id);
  mainWindow.contentView.addChildView(view);
  ensureSidebarOnTop();
  layoutViews();
  syncCornerButton();
  if (!view.webContents.isDestroyed() && mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
    view.webContents.invalidate();
  }
  if (focus) view.webContents.focus();
  const index = recentOrder.indexOf(id);
  if (index !== -1) recentOrder.splice(index, 1);
  recentOrder.unshift(id);
  config.lastActive = id;
  configStore.save(config);
  sendToSidebar('site:active', { id });
  sendToCorner('corner:active', { id });
  sendToSidebar('hotkeys:update', currentHotkeys());
  broadcastOpened();
  if (config.titlebarMode === 'docked') pushTitlebarState();
  if (switcherWindow && !switcherWindow.isDestroyed()) {
    const switcherView = switcherWindow.contentView.children[0];
    if (switcherView && !switcherView.webContents.isDestroyed()) {
      switcherView.webContents.send('site:active', { id });
    }
  }
}

function broadcastOpened() {
  sendToSidebar('sites:opened', { opened: Array.from(siteViews.keys()) });
}

function closeSiteView(id) {
  const view = siteViews.get(id);
  if (!view) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.contentView.removeChildView(view);
  }
  siteViews.delete(id);
  view.webContents.close();
  if (activeSiteId === id) {
    activeSiteId = null;
    config.lastActive = '';
    configStore.save(config);
    sendToSidebar('site:active', { id: null });
    sendToCorner('corner:active', { id: null });
    if (config.titlebarMode === 'docked') pushTitlebarState();
  }
  broadcastOpened();
}

// 标题栏「默认 APP」按钮:跳到默认 APP(未打开则打开并切换 UI/侧边栏);默认为空白时回空白页。
function goToDefaultApp() {
  const site = config.defaultAppId ? siteById(config.defaultAppId) : null;
  if (site && site.enabled) activateSite(site.id);
  else showBlank();
}

// 回空白页:仅把当前视图移出内容区(仍常驻内存、侧边栏显示已打开),不销毁。
function showBlank() {
  if (activeSiteId) {
    const view = siteViews.get(activeSiteId);
    if (view && mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(view);
  }
  activeSiteId = null;
  config.lastActive = '';
  configStore.save(config);
  sendToSidebar('site:active', { id: null });
  sendToCorner('corner:active', { id: null });
  if (config.titlebarMode === 'docked') pushTitlebarState();
  broadcastOpened();
  layoutViews();
  syncCornerButton();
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

// 统一跳转入口:切到命中 APP(未打开则打开),地址比注册首页更深时在其分区内继续导航。
function jumpToMatched(matched, url) {
  activateSite(matched.id);
  const target = siteViews.get(matched.id);
  if (target && !isSiteHomeUrl(matched, url)) target.webContents.loadURL(url);
}

function showMainWindow() {
  if (!mainWindow) return;
  ensureMainWindowOnScreen();
  if (mainWindow.isMinimized()) mainWindow.restore();
  const wasVisible = mainWindow.isVisible();
  mainWindow.show();
  mainWindow.focus();
  if (wasVisible) {
    forceRepaintViews({ nudge: false });
  } else {
    schedulePaintRefresh({ nudge: true, delays: [150] });
  }
}

function toggleMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isVisible() && !mainWindow.isMinimized() && mainWindow.isFocused()) {
    mainWindow.hide();
    return;
  }
  showMainWindow();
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

function createMainWindow() {
  const savedBounds = config.windowBounds || {};
  // 启动即校验上次坐标:若 savedBounds 落在已拔出的副屏上,居中搬回主屏,避免本体一启动就消失。
  const startBounds = clampBoundsToVisibleDisplay({
    x: savedBounds.x,
    y: savedBounds.y,
    width: savedBounds.width || 1200,
    height: savedBounds.height || 800
  });
  mainWindow = new BaseWindow({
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

  sidebarView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'sidebar.js'),
      contextIsolation: true,
      sandbox: false
    }
  });
  sidebarView.setBackgroundColor(themeBg());
  mainWindow.contentView.addChildView(sidebarView);
  sidebarView.webContents.loadFile(path.join(ROOT, 'src', 'renderer', 'sidebar', 'index.html'));
  createCornerView();

  const enabled = enabledSites();
  const findEnabled = (id) => enabled.find((site) => site.id === id) || null;
  const startupMode = config.startupMode === 'home' ? 'default' : (config.startupMode || 'last');
  let initial = null;
  if (startupMode === 'site') {
    initial = findEnabled(config.startupSiteId) || findEnabled(config.lastActive) || enabled[0] || null;
  } else if (startupMode === 'default') {
    initial = findEnabled(config.defaultAppId) || null;
  } else if (startupMode === 'last') {
    initial = findEnabled(config.lastActive);
  }
  // 'blank' 或默认 APP 为空白时 initial 保持 null,启动后为空白。
  if (initial) activateSite(initial.id, { focus: false });
  for (const site of enabled) {
    if (!recentOrder.includes(site.id)) recentOrder.push(site.id);
  }

  attachTitlebarEvents();
  const persistBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMaximized() || mainWindow.isMinimized()) return;
    config.windowBounds = mainWindow.getBounds();
    configStore.save(config);
  };
  let boundsTimer = null;
  const scheduleBoundsPersist = () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(persistBounds, 500);
  };
  mainWindow.on('resize', scheduleBoundsPersist);
  mainWindow.on('move', scheduleBoundsPersist);
  const refreshPaint = () => {
    schedulePaintRefresh({ nudge: true, delays: [180] });
  };
  mainWindow.on('show', refreshPaint);
  mainWindow.on('restore', refreshPaint);
  mainWindow.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  sidebarView.webContents.once('did-finish-load', () => {
    sendToSidebar('init', {
      sites,
      active: activeSiteId,
      extensionId: safeExtensionId(),
      hotkeys: currentHotkeys(),
      titlebarMode: config.titlebarMode,
      accentColor: config.accentColor,
      theme: config.theme || 'dark',
      sidebarResizable: Boolean(config.sidebarResizable),
      opened: Array.from(siteViews.keys())
    });
    if (!startHidden) {
      mainWindow.show();
      schedulePaintRefresh({ nudge: true, delays: [250, 900] });
    }
  });
  ensureSidebarOnTop();
  layoutViews();
  syncCornerButton();
}

function currentHotkeys() {
  return {
    switcher: config.switcherHotkey,
    showApp: config.showAppHotkey,
    sidebar: config.sidebarHotkey,
    sites: { ...config.siteHotkeys }
  };
}

function safeExtensionId() {
  try {
    return nativeHost.extensionId();
  } catch {
    return '';
  }
}

function switcherData() {
  return recentOrder.map((id) => siteById(id)).filter((site) => site && site.enabled);
}

function createSwitcherWindow() {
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
}

function toggleSwitcher() {
  if (!switcherWindow) createSwitcherWindow();
  if (switcherWindow.isVisible()) {
    hideSwitcher();
    return;
  }
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const area = display.workArea;
  const bounds = switcherWindow.getBounds();
  switcherWindow.setPosition(
    Math.round(area.x + (area.width - bounds.width) / 2),
    Math.round(area.y + area.height * 0.32)
  );
  const view = switcherWindow.contentView.children[0];
  view.webContents.send('switcher:show', { sites: switcherData(), active: activeSiteId, theme: config.theme || 'dark' });
  switcherWindow.show();
  switcherWindow.focus();
  view.webContents.focus();
}

function hideSwitcher() {
  if (switcherWindow && !switcherWindow.isDestroyed() && switcherWindow.isVisible()) {
    switcherWindow.hide();
  }
}

function pickFromSwitcher(id) {
  hideSwitcher();
  showMainWindow();
  activateSite(id);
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
    transparent: true,
    parent: mainWindow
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
  panelWindow.on('blur', hidePanel);
  panelWindow.on('closed', () => {
    panelWindow = null;
    panelView = null;
    panelReady = false;
    pendingPanelPayload = null;
  });
}

function flushPanelPayload() {
  if (!pendingPanelPayload || !panelView || panelView.webContents.isDestroyed()) return;
  panelView.webContents.send('panel:show', pendingPanelPayload);
  pendingPanelPayload = null;
}

// 面板定位:相对本体左下角,并夹进本体所在显示器的工作区。getDisplayMatching 在本体
// 离屏时回退到主屏,所以即便本体 stranded,面板也能落在可见屏上(这正是「设置看得到、
// 本体看不到」的成因)。拔屏后本体被搬回,这里据此重新定位面板。
function positionPanelWindow() {
  if (!panelWindow || panelWindow.isDestroyed() || !mainWindow || mainWindow.isDestroyed()) return;
  const mainBounds = mainWindow.getBounds();
  const panelBounds = panelWindow.getBounds();
  const area = screen.getDisplayMatching(mainBounds).workArea;
  const sidebarOffset = config.sidebarHidden ? 0 : currentSidebarWidth();
  let x = mainBounds.x + sidebarOffset + 10;
  let y = mainBounds.y + mainBounds.height - panelBounds.height - 16;
  x = Math.min(Math.max(x, area.x), area.x + area.width - panelBounds.width);
  y = Math.min(Math.max(y, area.y), area.y + area.height - panelBounds.height);
  panelWindow.setPosition(Math.round(x), Math.round(y));
}

function openPanel(mode, extra = {}) {
  ensurePanelWindow();
  const targetSize = mode === 'downloads' ? { width: 560, height: 520 } : { width: 540, height: 580 };
  const currentSize = panelWindow.getContentBounds();
  if (currentSize.width !== targetSize.width || currentSize.height !== targetSize.height) {
    panelWindow.setContentSize(targetSize.width, targetSize.height);
    panelView.setBounds({ x: 0, y: 0, width: targetSize.width, height: targetSize.height });
  }
  positionPanelWindow();
  pendingPanelPayload = {
    mode,
    sites: enabledSites(),
    hotkeys: currentHotkeys(),
    allSites: sites,
    ...extra
  };
  if (panelReady) flushPanelPayload();
  panelWindow.show();
  panelWindow.focus();
  panelView.webContents.focus();
}

function hidePanel() {
  if (panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible()) {
    panelWindow.hide();
  }
}

function ensureTitlebarWindow() {
  if (!titlebarView || titlebarView.webContents.isDestroyed()) {
    titlebarView = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'titlebar.js'),
        contextIsolation: true,
        sandbox: false
      }
    });
    titlebarView.setBackgroundColor('#00000000');
    titlebarView.webContents.loadFile(path.join(ROOT, 'src', 'renderer', 'titlebar', 'index.html'));
    titlebarView.webContents.on('did-finish-load', () => pushTitlebarState());
  }
  if (config.titlebarMode === 'docked') {
    titlebarView.setBackgroundColor(themeBg());
    if (titlebarWindow && !titlebarWindow.isDestroyed()) {
      titlebarWindow.contentView.removeChildView(titlebarView);
      titlebarWindow.hide();
    }
    if (!mainWindow.contentView.children.includes(titlebarView)) {
      mainWindow.contentView.addChildView(titlebarView);
    }
    layoutViews();
    pushTitlebarState();
    return;
  }
  titlebarView.setBackgroundColor('#00000000');
  if (mainWindow.contentView.children.includes(titlebarView)) {
    mainWindow.contentView.removeChildView(titlebarView);
  }
  if (!titlebarWindow || titlebarWindow.isDestroyed()) {
    titlebarWindow = new BaseWindow({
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
      parent: mainWindow
    });
    titlebarWindow.on('closed', () => {
      titlebarWindow = null;
      floatingTitlebarWidth = 0;
    });
    titlebarWindow.on('blur', hideTitlebar);
    titlebarWindow.on('resize', () => {
      if (!titlebarWindow || titlebarWindow.isDestroyed() || !titlebarView) return;
      const bounds = titlebarWindow.getContentBounds();
      titlebarView.setBounds({ x: 0, y: 0, width: bounds.width, height: 56 });
    });
  }
  if (!titlebarWindow.contentView.children.includes(titlebarView)) {
    titlebarWindow.contentView.addChildView(titlebarView);
  }
  titlebarWindow.hide();
}

function positionFloatingTitlebar() {
  if (config.titlebarMode === 'docked') return;
  if (!titlebarWindow || titlebarWindow.isDestroyed() || !titlebarView || !titlebarWindow.isVisible()) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const mainBounds = mainWindow.getBounds();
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
  titlebarWindow.setBounds({ x, y, width, height });
  titlebarView.setBounds({ x: 0, y: 0, width, height });
  floatingTitlebarWidth = width;
}

function attachTitlebarEvents() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.on('resize', () => {
    layoutViews();
    positionFloatingTitlebar();
  });
  mainWindow.on('move', () => {
    positionFloatingTitlebar();
  });
  mainWindow.on('hide', () => {
    if (titlebarWindow && !titlebarWindow.isDestroyed()) titlebarWindow.hide();
    hideSidebarOverlay();
  });
  mainWindow.on('blur', () => {
    hideSidebarOverlay();
  });
}

function pushTitlebarState() {
  if (!titlebarView || titlebarView.webContents.isDestroyed()) return;
  const activeView = siteViews.get(activeSiteId);
  titlebarView.webContents.send('titlebar:show', {
    platform: process.platform,
    mode: config.titlebarMode,
    theme: config.theme || 'dark',
    sidebarHidden: Boolean(config.sidebarHidden),
    site: siteById(activeSiteId),
    zoom: getSiteZoom(activeSiteId),
    url: activeView ? activeView.webContents.getURL() : ''
  });
}

function toggleTitlebar() {
  if (config.titlebarMode === 'docked') {
    ensureTitlebarWindow();
    if (dockedTitlebarVisible) {
      dockedTitlebarVisible = false;
      if (mainWindow.contentView.children.includes(titlebarView)) {
        mainWindow.contentView.removeChildView(titlebarView);
      }
    } else {
      dockedTitlebarVisible = true;
      if (!mainWindow.contentView.children.includes(titlebarView)) {
        mainWindow.contentView.addChildView(titlebarView);
      }
      pushTitlebarState();
    }
    layoutViews();
    syncCornerButton();
    return;
  }
  ensureTitlebarWindow();
  if (titlebarWindow.isVisible()) {
    hideTitlebar();
    return;
  }
  const mainBounds = mainWindow.getBounds();
  const display = screen.getDisplayMatching(mainBounds);
  const area = display.workArea;
  const width = Math.min(760, Math.max(480, mainBounds.width - 24));
  const height = 56;
  let x = mainBounds.x + Math.round((mainBounds.width - width) / 2);
  let y = mainBounds.y + 10;
  x = Math.min(Math.max(x, area.x), area.x + area.width - width);
  y = Math.min(Math.max(y, area.y), area.y + area.height - height);
  titlebarWindow.setBounds({ x, y, width, height });
  floatingTitlebarWidth = width;
  titlebarView.setBounds({ x: 0, y: 0, width, height });
  pushTitlebarState();
  titlebarWindow.show();
  titlebarWindow.focus();
  titlebarView.webContents.focus();
  syncCornerButton();
}

function hideTitlebar() {
  if (config.titlebarMode === 'docked') return;
  if (titlebarWindow && !titlebarWindow.isDestroyed() && titlebarWindow.isVisible()) {
    titlebarWindow.hide();
  }
  syncCornerButton();
}

function setTitlebarMode(mode) {
  config.titlebarMode = mode === 'docked' ? 'docked' : 'floating';
  configStore.save(config);
  sync.schedulePush();
  if (config.titlebarMode === 'docked') dockedTitlebarVisible = true;
  ensureTitlebarWindow();
  layoutViews();
  syncCornerButton();
  if (panelView && !panelView.webContents.isDestroyed()) {
    panelView.webContents.send('titlebar:mode', { mode: config.titlebarMode });
  }
  return { ok: true, titlebarMode: config.titlebarMode };
}

function stopDockedDrag() {
  if (dockedDrag) {
    clearInterval(dockedDrag.timer);
    dockedDrag = null;
  }
}

// 侧边栏宽度拖拽:主进程轮询光标位置实时改宽,松手时落盘。
function startSidebarResize() {
  if (!config.sidebarResizable) return;
  if (!mainWindow || mainWindow.isDestroyed() || sidebarResize) return;
  sidebarResize = {
    timer: setInterval(() => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        stopSidebarResize();
        return;
      }
      const bounds = mainWindow.getContentBounds();
      const point = screen.getCursorScreenPoint();
      const next = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.round(point.x - bounds.x)));
      if (next !== config.sidebarWidth) {
        config.sidebarWidth = next;
        layoutViews();
      }
    }, 16)
  };
}

function stopSidebarResize() {
  if (!sidebarResize) return;
  clearInterval(sidebarResize.timer);
  sidebarResize = null;
  configStore.save(config);
  if (panelView && !panelView.webContents.isDestroyed()) {
    panelView.webContents.send('sidebar:width', { width: currentSidebarWidth() });
  }
}

function registerShortcuts() {
  globalShortcut.unregisterAll();
  const failed = [];
  const tryRegister = (accelerator, handler, label) => {
    if (!accelerator) return;
    let ok = false;
    try {
      ok = globalShortcut.register(accelerator, handler);
    } catch {
      ok = false;
    }
    if (!ok) failed.push(label);
  };
  tryRegister(config.switcherHotkey, toggleSwitcher, 'switcher');
  tryRegister(config.showAppHotkey, toggleMainWindow, 'showApp');
  tryRegister(config.sidebarHotkey, () => setSidebarHidden(!config.sidebarHidden), 'sidebar');
  for (const site of enabledSites()) {
    tryRegister(config.siteHotkeys[site.id], () => {
      showMainWindow();
      activateSite(site.id);
    }, site.id);
  }
  return failed;
}

function setHotkey(kind, id, accelerator) {
  const previous =
    kind === 'switcher' ? config.switcherHotkey
    : kind === 'showApp' ? config.showAppHotkey
    : kind === 'sidebar' ? config.sidebarHotkey
    : config.siteHotkeys[id];
  if (kind === 'switcher') config.switcherHotkey = accelerator;
  else if (kind === 'showApp') config.showAppHotkey = accelerator;
  else if (kind === 'sidebar') config.sidebarHotkey = accelerator;
  else if (kind === 'site' && siteById(id)) config.siteHotkeys[id] = accelerator;
  else return { ok: false, error: 'unknown target' };
  const failed = registerShortcuts();
  const label = kind === 'site' ? id : kind;
  if (failed.includes(label)) {
    if (kind === 'switcher') config.switcherHotkey = previous;
    else if (kind === 'showApp') config.showAppHotkey = previous;
    else if (kind === 'sidebar') config.sidebarHotkey = previous;
    else config.siteHotkeys[id] = previous;
    registerShortcuts();
    return { ok: false, error: 'register-failed', hotkeys: currentHotkeys() };
  }
  configStore.save(config);
  rebuildTrayMenu();
  sendToSidebar('hotkeys:update', currentHotkeys());
  sync.schedulePush();
  return { ok: true, hotkeys: currentHotkeys(), conflicts: failed };
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(ROOT, 'assets', 'tray.png'));
  const icon2x = nativeImage.createFromPath(path.join(ROOT, 'assets', 'tray@2x.png'));
  if (!icon2x.isEmpty()) icon.addRepresentation({ scaleFactor: 2, buffer: icon2x.toPNG() });
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  tray.setToolTip('ChatBox');
  rebuildTrayMenu();
  tray.on('click', showMainWindow);
}

function rebuildTrayMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    {
      label: '显示窗口',
      click: showMainWindow
    },
    {
      label: '控制台',
      click: () => { if (!openSiteDevTools(activeSiteId)) showMainWindow(); }
    },
    {
      label: '挪动窗口至',
      submenu: buildMoveToSubmenu()
    },
    {
      label: '设置',
      click: () => {
        showMainWindow();
        openPanel('settings');
      }
    },
    {
      label: '检查更新',
      click: () => {
        showMainWindow();
        openPanel('settings');
        if (panelView && !panelView.webContents.isDestroyed()) {
          panelView.webContents.send('panel:check-update');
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

async function importCookies(skipGoogle) {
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
  const sites = skipGoogle
    ? allSites.filter((site) => {
        if (isGoogleSite(site)) { skipped.push(site.name || site.id); return false; }
        return true;
      })
    : allSites;
  const result = await mechanisms.run('login-import', {
    data,
    sites,
    getSession: siteSession,
    getView: (id) => siteViews.get(id),
    ensureView: (site) => {
      if (!siteViews.has(site.id)) createSiteView(site);
      const view = siteViews.get(site.id);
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
    }
  });
  try {
    fs.unlinkSync(importPath);
  } catch {
  }
  result.skipped = skipped;
  result.names = Object.fromEntries(allSites.map((site) => [site.id, site.name || site.id]));
  return result;
}

function setupIpc() {
  ipcMain.on('site:activate', (_event, id) => activateSite(id));
  ipcMain.on('switcher:pick', (_event, id) => pickFromSwitcher(id));
  ipcMain.on('switcher:hide', hideSwitcher);
  ipcMain.on('window:minimize', () => mainWindow && mainWindow.minimize());
  ipcMain.on('window:maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('window:close', () => mainWindow && mainWindow.close());
  // 左上角图标双击:默认关闭 UI 窗口,可在设置改为最大化/还原。
  ipcMain.on('sidebar:logo-double-click', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const action = config.logoDoubleClick || 'close';
    if (action === 'maximize') {
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      else mainWindow.maximize();
    } else if (action === 'minimize') {
      mainWindow.minimize();
    } else {
      mainWindow.close();
    }
  });
  ipcMain.on('panel:open', (_event, mode) => openPanel(mode));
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
  ipcMain.on('panel:close', hidePanel);
  ipcMain.on('panel:ready', () => {
    panelReady = true;
    flushPanelPayload();
  });
  ipcMain.on('titlebar:toggle', toggleTitlebar);
  ipcMain.on('titlebar:close', hideTitlebar);
  ipcMain.on('sidebar:toggle', () => setSidebarHidden(!config.sidebarHidden));
  ipcMain.on('sidebar:resize-start', () => startSidebarResize());
  ipcMain.on('sidebar:resize-end', stopSidebarResize);
  ipcMain.handle('settings:set-sidebar-resizable', (_event, enabled) => setSidebarResizable(enabled));
  ipcMain.handle('settings:set-sidebar-width', (_event, width) => {
    config.sidebarWidth = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.round(Number(width) || SIDEBAR_WIDTH)));
    configStore.save(config);
    layoutViews();
    return { ok: true, sidebarWidth: config.sidebarWidth };
  });
  ipcMain.on('sidebar:logo-context-menu', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const activeView = siteViews.get(activeSiteId);
    const menu = Menu.buildFromTemplate([
      { label: '最小化', click: () => mainWindow.minimize() },
      {
        label: mainWindow.isMaximized() ? '还原' : '最大化',
        click: () => {
          if (mainWindow.isMaximized()) mainWindow.unmaximize();
          else mainWindow.maximize();
        }
      },
      { label: '关闭', click: () => mainWindow.close() },
      { type: 'separator' },
      {
        label: '关闭站点',
        enabled: Boolean(activeView),
        click: () => {
          const id = activeSiteId;
          if (!id) return;
          const order = enabledSites();
          const index = order.findIndex((item) => item.id === id);
          closeSiteView(id);
          const remaining = enabledSites();
          if (remaining.length) {
            activateSite(remaining[Math.min(Math.max(index, 0), remaining.length - 1)].id);
          }
        }
      },
      {
        label: '关闭全部',
        click: () => {
          for (const id of Array.from(siteViews.keys())) closeSiteView(id);
        }
      },
      {
        label: '控制台',
        enabled: Boolean(activeView),
        click: () => openSiteDevTools(activeSiteId)
      },
      { type: 'separator' },
      {
        label: config.sidebarResizable ? '锁定侧边栏' : '锁定侧边栏  ✓',
        click: () => setSidebarResizable(!config.sidebarResizable)
      },
      {
        label: config.sidebarHidden ? '显示侧边栏' : '关闭侧边栏',
        click: () => setSidebarHidden(!config.sidebarHidden)
      },
      {
        label: `标题栏模式:${config.titlebarMode === 'docked' ? '顶部固定' : '悬浮'}`,
        click: () => setTitlebarMode(config.titlebarMode === 'docked' ? 'floating' : 'docked')
      },
      { label: '设置', click: () => { showMainWindow(); openPanel('settings'); } },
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
    menu.popup({ window: mainWindow });
  });
  ipcMain.handle('settings:set-sidebar-hidden', (_event, hidden) => setSidebarHidden(hidden));
  ipcMain.handle('settings:set-sidebar-edge-width', (_event, width) => {
    config.sidebarEdgeWidth = Math.max(2, Math.min(40, Number(width) || 16));
    configStore.save(config);
    return { ok: true, sidebarEdgeWidth: config.sidebarEdgeWidth };
  });
  ipcMain.handle('settings:set-corner-button', (_event, enabled) => {
    config.cornerButton = Boolean(enabled);
    configStore.save(config);
    syncCornerButton();
    return { ok: true, cornerButton: config.cornerButton };
  });
  // 仅恢复「界面」 tab 里的设置为默认,不动通用/网络/快捷键/云同步等。
  ipcMain.handle('settings:reset-ui', () => {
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
    config.logoDoubleClick = L.logoDoubleClick;
    configStore.save(config);
    sync.schedulePush();
    applyDragStripToAll();
    broadcastTheme();
    sendToSidebar('accent:update', { accentColor: config.accentColor });
    setSidebarResizable(config.sidebarResizable);
    setSidebarHidden(config.sidebarHidden);
    layoutViews();
    syncCornerButton();
    setTitlebarMode(P.titlebarMode);
    if (panelView && !panelView.webContents.isDestroyed()) {
      panelView.webContents.send('sidebar:width', { width: currentSidebarWidth() });
    }
    return { ok: true };
  });
  ipcMain.on('site:zoom', (_event, direction) => {
    if (activeSiteId) stepSiteZoom(activeSiteId, direction);
  });
  ipcMain.on('site:zoom-reset', () => {
    if (activeSiteId) setSiteZoom(activeSiteId, 1);
  });
  ipcMain.on('site:devtools', (_event, { id } = {}) => toggleSiteDevTools(id));
  ipcMain.on('site:zoom-wheel', (_event, { id, direction } = {}) => {
    const now = Date.now();
    if (now - lastWheelZoom < 80) return;
    lastWheelZoom = now;
    const target = id && siteById(id) ? id : activeSiteId;
    if (target) stepSiteZoom(target, direction);
  });
  ipcMain.on('titlebar:docked-drag-start', (_event, { screenX, screenY }) => {
    if (!mainWindow || mainWindow.isDestroyed() || dockedDrag) return;
    if (mainWindow.isMaximized()) return;
    if (!Number.isFinite(screenX) || !Number.isFinite(screenY)) return;
    const bounds = mainWindow.getBounds();
    const scaleFactor = screen.getDisplayMatching(bounds).scaleFactor || 1;
    dockedDrag = {
      offsetX: screenX - bounds.x,
      offsetY: screenY - bounds.y,
      width: bounds.width,
      height: bounds.height,
      scaleFactor,
      timer: setInterval(() => {
        if (!mainWindow || mainWindow.isDestroyed() || !dockedDrag) {
          stopDockedDrag();
          return;
        }
        const point = screen.getCursorScreenPoint();
        const sf = dockedDrag.scaleFactor || 1;
        const nextX = Math.round((point.x - dockedDrag.offsetX) * sf) / sf;
        const nextY = Math.round((point.y - dockedDrag.offsetY) * sf) / sf;
        const current = mainWindow.getBounds();
        const moved = current.x !== Math.round(nextX) || current.y !== Math.round(nextY);
        const drifted = current.width !== dockedDrag.width || current.height !== dockedDrag.height;
        // Windows 无边框窗口被程序化移动时会逐帧撑大:setPosition(SWP_NOSIZE)不写尺寸,
        // 撑大结果被保留并继续累积;这里每帧用拖动起始宽高显式写回 setBounds,把尺寸钉死。
        if (moved || drifted) {
          mainWindow.setBounds({ x: nextX, y: nextY, width: dockedDrag.width, height: dockedDrag.height });
        }
      }, 16)
    };
  });
  ipcMain.on('titlebar:docked-drag-end', stopDockedDrag);
  ipcMain.on('titlebar:navigate', (_event, url) => {
    if (/^https?:\/\//i.test(url)) {
      const matched = matchSiteForUrl(url);
      if (matched) {
        jumpToMatched(matched, url);
        hideTitlebar();
        return;
      }
      const view = siteViews.get(activeSiteId);
      if (view) view.webContents.loadURL(url);
    }
    hideTitlebar();
  });
  ipcMain.on('titlebar:back', () => {
    const view = siteViews.get(activeSiteId);
    if (view && view.webContents.navigationHistory.canGoBack()) view.webContents.navigationHistory.goBack();
  });
  ipcMain.on('titlebar:forward', () => {
    const view = siteViews.get(activeSiteId);
    if (view && view.webContents.navigationHistory.canGoForward()) view.webContents.navigationHistory.goForward();
  });
  ipcMain.on('titlebar:reload', () => {
    const view = siteViews.get(activeSiteId);
    if (view) view.webContents.reload();
  });
  ipcMain.on('titlebar:home', () => {
    goToDefaultApp();
    hideTitlebar();
  });
  ipcMain.handle('hotkeys:get', () => currentHotkeys());
  ipcMain.handle('settings:get', () => ({
    titlebarMode: config.titlebarMode,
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
    sidebarHidden: Boolean(config.sidebarHidden),
    sidebarWidth: currentSidebarWidth(),
    sidebarEdgeWidth: Number(config.sidebarEdgeWidth) || 16,
    sidebarResizable: Boolean(config.sidebarResizable),
    cornerButton: Boolean(config.cornerButton),
    logoDoubleClick: config.logoDoubleClick || 'close',
    startupMode: config.startupMode || 'last',
    startupSiteId: config.startupSiteId || '',
    gpuEnabled: !forceSoftware
  }));
  ipcMain.handle('settings:set-titlebar-mode', (_event, mode) => setTitlebarMode(mode));
  ipcMain.handle('settings:set-logo-double-click', (_event, value) => {
    config.logoDoubleClick = ['maximize', 'minimize'].includes(value) ? value : 'close';
    configStore.save(config);
    return { ok: true, logoDoubleClick: config.logoDoubleClick };
  });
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
      sendToSidebar('accent:update', { accentColor: color });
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
      const result = await updater.downloadAndInstall(info, { relaunchHidden: startHidden || !mainWindow.isVisible() });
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
    try {
      app.setLoginItemSettings({
        openAtLogin: config.autoLaunch,
        args: config.autoLaunch ? ['--hidden'] : []
      });
    } catch {
    }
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
  ipcMain.handle('dialog:confirm-danger', async (_event, options) => {
    const parent = panelWindow && !panelWindow.isDestroyed() ? panelWindow : mainWindow;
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
  ipcMain.handle('sync:upload', async () => {
    const result = await sync.push();
    return { ...result, status: sync.status() };
  });
  ipcMain.handle('sync:pull', async () => {
    const result = await sync.pull();
    return { ...result, status: sync.status() };
  });
  ipcMain.handle('hotkeys:set', (_event, { kind, id, accelerator }) =>
    setHotkey(kind, id, accelerator)
  );
  ipcMain.handle('hotkeys:clear-all', () => {
    config.switcherHotkey = '';
    config.showAppHotkey = '';
    config.sidebarHotkey = '';
    for (const key of Object.keys(config.siteHotkeys)) config.siteHotkeys[key] = '';
    registerShortcuts();
    configStore.save(config);
    rebuildTrayMenu();
    sendToSidebar('hotkeys:update', currentHotkeys());
    sync.schedulePush();
    return { ok: true, hotkeys: currentHotkeys() };
  });
  ipcMain.handle('import:run', (_event, skipGoogle) => importCookies(skipGoogle));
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
    shell.openExternal(`${defaultBrowserScheme()}://extensions/`);
  });
  ipcMain.handle('import:extension-path', () => (
    app.isPackaged ? path.join(process.resourcesPath, 'extension') : path.join(ROOT, 'extension')
  ));
  ipcMain.on('site:open-external', (_event, id) => {
    const site = siteById(id);
    if (site) shell.openExternal(site.url);
  });
  ipcMain.on('site:reload', (_event, id) => {
    const view = siteViews.get(id);
    if (view) view.webContents.reload();
  });
  ipcMain.on('site:context-menu', (_event, id) => popupSiteMenu(id));
  ipcMain.on('site:close', (_event, id) => closeSiteView(id));
  // 盒子里单击 = 跳转(完全隐藏的也允许显式点开);仅跳转的跳完仍留在盒子里,恢复显示走右键。
  ipcMain.on('site:jump', (_event, id) => activateSite(id, { allowHidden: true }));
  ipcMain.on('site:box-context-menu', (_event, id) => popupSiteMenu(id));
  ipcMain.on('site:open-config', (_event, id) => {
    const site = siteById(id);
    if (!site) return;
    showMainWindow();
    openPanel('site-config', { site });
  });
  // 右下角快捷入口:悬停展开竖条 / 竖条内进 APP / 竖条内开关侧边栏。
  ipcMain.on('corner:hover', (_event, payload) => {
    cornerExpandedHeight = payload && payload.expanded ? Math.max(0, Number(payload.height) || 0) : 0;
    positionCornerButton();
  });
  ipcMain.on('corner:activate', (_event, id) => activateSite(id));
  ipcMain.on('corner:toggle-sidebar', () => setSidebarHidden(!config.sidebarHidden));
  ipcMain.handle('sites:get-all', () => sites);
  ipcMain.handle('sites:fetch-icon', async (_event, id) => {
    const site = siteById(id);
    if (!site) return { ok: false, error: 'not-found' };
    if (!siteViews.has(id)) createSiteView(site);
    site.icon = '';
    await tryFetchFavicon(id);
    const updated = siteById(id);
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
        config.proxyPassEnc = safeStorage.isEncryptionAvailable()
          ? safeStorage.encryptString(String(opts.password)).toString('base64')
          : Buffer.from(String(opts.password)).toString('base64');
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
  ipcMain.handle('sites:update', (_event, { id, patch }) => {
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
        const view = siteViews.get(id);
        if (view) {
          view.webContents.loadURL(newUrl);
        } else {
          const fresh = createSiteView(site);
          if (activeSiteId === id) {
            mainWindow.contentView.addChildView(fresh);
            layoutViews();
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
    if (config.titlebarMode === 'docked') pushTitlebarState();
    return { ok: true, site };
  });
  ipcMain.handle('sites:add', (_event, { name, url, color, icon, openInApp, hotkey }) => {
    if (!name || !/^https?:\/\//i.test(url || '')) return { ok: false, error: 'invalid' };
    let id = `custom-${Date.now().toString(36)}`;
    const site = sitesStore.normalizeSite({
      id,
      name,
      url,
      color: color || '#4d6bfe',
      icon: typeof icon === 'string' ? icon : '',
      openInApp: openInApp === true,
      enabled: true
    });
    sitesStore.ensureRootDomain(site);
    sites.push(site);
    persistSites();
    createSiteView(site);
    recentOrder.push(id);
    if (typeof hotkey === 'string' && hotkey) {
      config.siteHotkeys[id] = hotkey;
      configStore.save(config);
    }
    registerShortcuts();
    broadcastSites();
    activateSite(id);
    return { ok: true, site };
  });
  ipcMain.handle('sites:pick-icon', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择图标',
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'svg', 'webp', 'ico', 'gif'] }],
      properties: ['openFile']
    });
    if (result.canceled || result.filePaths.length === 0) return { ok: false };
    const filePath = result.filePaths[0];
    const buffer = fs.readFileSync(filePath);
    if (buffer.length > 512 * 1024) return { ok: false, error: 'too-large' };
    const ext = path.extname(filePath).toLowerCase();
    const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon', '.gif': 'image/gif' }[ext] || 'image/png';
    return { ok: true, icon: `data:${mime};base64,${buffer.toString('base64')}` };
  });
  ipcMain.handle('sites:delete', (_event, id) => confirmDeleteSite(id));
}

// 侧边栏 / 盒子 / 右下角快捷竖条共用同一份右键菜单:结构一致,只有收纳相关项随状态变化。
function siteMenuTemplate(site) {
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
    broadcastOpened();
  };
  const toggleFullyHidden = () => {
    const current = siteById(site.id);
    if (!current) return;
    current.enabled = !current.enabled;
    if (!current.enabled) {
      current.inSidebar = false;
      closeSiteView(site.id);
    }
    persistSites();
    registerShortcuts();
    rebuildTrayMenu();
    broadcastSites();
    broadcastOpened();
  };
  return [
    {
      label: '刷新',
      click: () => {
        const view = siteViews.get(site.id);
        if (view) view.webContents.reload();
      }
    },
    { label: 'app首页', click: () => resetSiteHome(site.id) },
    { label: '关闭', click: () => closeSiteView(site.id) },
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
    { label: '清除数据…', click: () => confirmClearSiteData(site.id) },
    { type: 'separator' },
    {
      label: '配置…',
      click: () => {
        showMainWindow();
        openPanel('site-config', { site });
      }
    },
    { type: 'separator' },
    { label: '删除…', click: () => confirmDeleteSite(site.id) }
  ];
}

function popupSiteMenu(id) {
  const site = siteById(id);
  if (!site) return;
  Menu.buildFromTemplate(siteMenuTemplate(site)).popup({ window: mainWindow });
}

function resetSiteHome(id) {
  const wasActive = activeSiteId === id;
  closeSiteView(id);
  // 菜单里显式操作,完全隐藏的 APP 也允许重开(同盒内单击)。
  if (wasActive) activateSite(id, { allowHidden: true });
}

async function confirmClearSiteData(id) {
  const site = siteById(id);
  if (!site) return;
  const result = await dialog.showMessageBox(mainWindow, {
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
  const view = siteViews.get(id);
  if (view && !view.webContents.isDestroyed()) view.webContents.reload();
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
    const view = siteViews.get(site.id);
    if (view && !view.webContents.isDestroyed()) view.webContents.reload();
  }
  return { ok: true, cleared };
}

async function confirmDeleteSite(id) {
  const site = siteById(id);
  if (!site) return { ok: false, error: 'not-found' };
  const result = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: '删除站点',
    message: `确定删除「${site.name}」吗?`,
    detail: '将移除该站点及其本地登录数据,此操作不可撤销。',
    buttons: ['删除', '取消'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  });
  if (result.response !== 0) return { ok: false, canceled: true };
  removeSiteView(id);
  sites = sites.filter((item) => item.id !== id);
  delete config.siteHotkeys[id];
  configStore.save(config);
  persistSites();
  try {
    await session.fromPartition(`persist:${id}`).clearStorageData();
  } catch {
  }
  if (activeSiteId === id) {
    activeSiteId = null;
    const next = enabledSites()[0];
    if (next) activateSite(next.id);
  }
  registerShortcuts();
  broadcastSites();
  return { ok: true };
}

function removeSiteView(id) {
  const view = siteViews.get(id);
  if (!view) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.contentView.removeChildView(view);
  }
  siteViews.delete(id);
  view.webContents.close();
  const index = recentOrder.indexOf(id);
  if (index !== -1) recentOrder.splice(index, 1);
}

function setSiteVisible(id, visible) {
  const site = siteById(id);
  if (!site) return;
  site.enabled = visible;
  persistSites();
  if (visible) {
    if (!recentOrder.includes(id)) recentOrder.push(id);
  } else {
    closeSiteView(id);
  }
  registerShortcuts();
  broadcastSites();
  broadcastOpened();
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
    showMainWindow();
  });
  app.whenReady().then(async () => {
    config = configStore.load();
    sites = sitesStore.load();
    // GPU 进程崩溃会让 WebGPU/WebGL 特征退化(浏览器风控站会判定异常),留痕并在可见时尝试恢复重绘
    app.on('child-process-gone', (_event, details) => {
      if (details && details.type === 'GPU') {
        console.log('[gpu] GPU 子进程退出:', details.reason, 'code', details.exitCode);
        if (details.reason !== 'clean-exit' && mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
          schedulePaintRefresh({ nudge: true, delays: [200, 600] });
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
    applyProxy().catch(() => {});
    attachProxyAuth();
    downloads.init({
      change: (list) => {
        sendToSidebar('downloads:update', { downloads: list });
        if (panelView && !panelView.webContents.isDestroyed()) {
          panelView.webContents.send('downloads:update', { downloads: list });
        }
      }
    });
    try {
      nativeHost.register();
    } catch {
    }
    try {
      app.setLoginItemSettings({ openAtLogin: Boolean(config.autoLaunch), args: config.autoLaunch ? ['--hidden'] : [] });
    } catch {
    }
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
        config.siteHotkeys = { ...(profile.siteHotkeys || {}) };
        config.revision = profile.revision || config.revision;
        configStore.save(config);
        registerShortcuts();
        layoutViews();
        broadcastSites();
        broadcastTheme();
        sendToSidebar('accent:update', { accentColor: config.accentColor });
      },
      onRemoteSites: (remoteSites) => {
        sites = remoteSites.map((site) => sitesStore.ensureRootDomain(sitesStore.normalizeSite(site)));
        persistSites();
        registerShortcuts();
        broadcastSites();
      }
    });
    setupIpc();
    createMainWindow();
    if (config.titlebarMode === 'docked') ensureTitlebarWindow();
    createTray();
    registerShortcuts();
    startEdgeWatch();
    app.on('activate', showMainWindow);
  });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('window-all-closed', () => {});
  app.on('before-quit', () => {
    quitting = true;
  });
}
