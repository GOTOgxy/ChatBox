const fs = require('fs');
const path = require('path');
const { app, safeStorage, net } = require('electron');

const SYNC_FILES = ['profile.json', 'sites.json'];

let state = null;
let pushTimer = null;
let initialPullTimer = null;
let pollTimer = null;
let syncInFlight = Promise.resolve();
let onStatus = () => {};
let getLocalConfig = () => null;
let saveLocalConfig = () => {};
let applyRemote = () => {};

function withSyncLock(task) {
  const run = syncInFlight.then(task, task);
  syncInFlight = run.catch(() => {});
  return run;
}

function init({ getState, persist, onRemoteProfile, onRemoteSites, status }) {
  getLocalConfig = getState;
  saveLocalConfig = persist;
  onStatus = status || (() => {});
  applyRemote = ({ profile, sites }) => {
    if (profile && onRemoteProfile) onRemoteProfile(profile);
    if (sites && onRemoteSites) onRemoteSites(sites);
  };
  state = getLocalConfig().sync;
  startPolling();
}

function startPolling() {
  clearTimeout(initialPullTimer);
  initialPullTimer = null;
  clearInterval(pollTimer);
  pollTimer = null;
  const cfg = getLocalConfig().sync;
  if (cfg.enabled && cfg.autoSync && cfg.serverUrl) {
    initialPullTimer = setTimeout(() => pull().catch(() => {}), 3000);
    pollTimer = setInterval(() => pull().catch(() => {}), 30 * 60 * 1000);
  }
}

function encodeSecret(plain) {
  if (safeStorage.isEncryptionAvailable()) {
    return 'enc:' + safeStorage.encryptString(plain).toString('base64');
  }
  return 'plain:' + Buffer.from(plain, 'utf8').toString('base64');
}

function decodeSecret(stored) {
  if (!stored) return '';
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

function credentials() {
  const cfg = getLocalConfig().sync;
  return { username: cfg.username, password: decodeSecret(cfg.passwordEnc) };
}

function baseUrl() {
  const cfg = getLocalConfig().sync;
  const server = String(cfg.serverUrl || '').replace(/\/+$/, '');
  const dir = String(cfg.remoteDir || '/ChatBox/').replace(/^\/?/, '/').replace(/\/?$/, '/');
  return server + dir;
}

function authHeader() {
  const { username, password } = credentials();
  return 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');
}

async function request(method, url, body) {
  // Chromium may reuse a cached GET response for WebDAV resources. That is
  // particularly confusing here because the server can already contain a new
  // revision while the client keeps reading the previous JSON. Add a cache
  // buster and explicit revalidation for downloads.
  let requestUrl = url;
  if (method === 'GET') {
    requestUrl += `${requestUrl.includes('?') ? '&' : '?'}chatboxSync=${Date.now()}`;
  }
  const response = await net.fetch(requestUrl, {
    method,
    headers: {
      Authorization: authHeader(),
      ...(method === 'GET' ? { 'Cache-Control': 'no-cache, no-store', Pragma: 'no-cache' } : {}),
      ...(method === 'PROPFIND' ? { Depth: '0' } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  return response;
}

function setStatus(patch) {
  const cfg = getLocalConfig();
  cfg.sync = { ...cfg.sync, ...patch };
  saveLocalConfig(cfg);
  onStatus(status());
}

function readLocalJson(name, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), name), 'utf8'));
  } catch {
    return fallback;
  }
}

function sitesHash(list) {
  return Array.isArray(list) ? JSON.stringify(list) : '';
}

async function ensureRemoteDir() {
  const cfg = getLocalConfig().sync;
  const server = String(cfg.serverUrl || '').replace(/\/+$/, '');
  const segments = String(cfg.remoteDir || '/ChatBox/')
    .split('/')
    .filter(Boolean);
  let acc = server;
  for (const seg of segments) {
    acc += '/' + encodeURIComponent(decodeURIComponent(seg));
    const res = await request('MKCOL', acc);
    if (!res.ok && res.status !== 405 && res.status !== 301 && res.status !== 302) {
      throw new Error(`MKCOL HTTP ${res.status}`);
    }
  }
}

function validateProfile(data) {
  return data && typeof data === 'object' && typeof data.switcherHotkey === 'string';
}

function validateSites(data) {
  return Array.isArray(data) && data.every((site) => site && typeof site.id === 'string' && typeof site.url === 'string');
}

function pull() {
  return withSyncLock(async () => {
    const cfg = getLocalConfig().sync;
    if (!cfg.enabled || !cfg.serverUrl) return { ok: false, error: 'not-configured' };
    try {
      const remote = {};
      for (const name of SYNC_FILES) {
        const response = await request('GET', baseUrl() + name);
        if (response.status === 404) continue;
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (name === 'profile.json' && !validateProfile(data)) throw new Error('bad-profile');
        if (name === 'sites.json' && !validateSites(data)) throw new Error('bad-sites');
        remote[name] = data;
      }
      const localProfile = readLocalJson('profile.json', { revision: 0, updatedAt: 0 });
      const localSites = readLocalJson('sites.json', null);
      const localSitesHash = sitesHash(localSites);
      const remoteProfile = remote['profile.json'];
      const remoteSites = remote['sites.json'];
      const remoteSitesHash = sitesHash(remoteSites);
      let nextSitesHash = cfg.lastSitesHash || '';

      if (remoteProfile && (remoteProfile.revision || 0) > (localProfile.revision || 0)) {
        applyRemote({ profile: remoteProfile, sites: remoteSites });
        if (remoteSites) nextSitesHash = remoteSitesHash;
      } else if (remoteProfile && (remoteProfile.updatedAt || 0) > (localProfile.updatedAt || 0)) {
        fs.writeFileSync(
          path.join(app.getPath('userData'), `profile.conflict-${Date.now()}.json`),
          JSON.stringify(localProfile, null, 2)
        );
        applyRemote({ profile: remoteProfile, sites: remoteSites });
        if (remoteSites) nextSitesHash = remoteSitesHash;
      } else if (remoteSites && remoteSitesHash !== localSitesHash && (!remoteProfile || !localSites || !cfg.lastSitesHash || localSitesHash === cfg.lastSitesHash)) {
        applyRemote({ sites: remoteSites });
        nextSitesHash = remoteSitesHash;
      }
      setStatus({ lastSyncAt: Date.now(), lastError: '', lastSitesHash: nextSitesHash });
      return { ok: true };
    } catch (error) {
      setStatus({ lastError: String(error.message || error).slice(0, 120) });
      return { ok: false, error: String(error.message || error) };
    }
  });
}

function push() {
  return withSyncLock(async () => {
    const cfg = getLocalConfig().sync;
    if (!cfg.enabled || !cfg.serverUrl) return { ok: false, error: 'not-configured' };
    try {
      await ensureRemoteDir();
      let nextSitesHash = cfg.lastSitesHash || '';
      for (const name of SYNC_FILES) {
        const local = readLocalJson(name, null);
        if (!local) continue;
        if (name === 'profile.json' && !validateProfile(local)) continue;
        if (name === 'sites.json' && !validateSites(local)) continue;
        const response = await request('PUT', baseUrl() + name, local);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        if (name === 'sites.json') nextSitesHash = sitesHash(local);
      }
      setStatus({ lastSyncAt: Date.now(), lastError: '', lastSitesHash: nextSitesHash });
      return { ok: true };
    } catch (error) {
      setStatus({ lastError: String(error.message || error).slice(0, 120) });
      return { ok: false, error: String(error.message || error) };
    }
  });
}

function schedulePush() {
  const cfg = getLocalConfig().sync;
  if (!cfg.enabled || !cfg.autoSync) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => push().catch(() => {}), 30 * 1000);
}

async function configure({ serverUrl, username, password, remoteDir }) {
  const cfg = getLocalConfig();
  const sync = { ...cfg.sync };
  if (serverUrl !== undefined) sync.serverUrl = String(serverUrl).trim();
  if (username !== undefined) sync.username = String(username).trim();
  if (remoteDir !== undefined) sync.remoteDir = String(remoteDir).trim() || '/ChatBox/';
  if (password) {
    sync.passwordEnc = encodeSecret(password);
  }
  cfg.sync = sync;
  saveLocalConfig(cfg);
  onStatus(status());
  if (!sync.serverUrl || !sync.username || !sync.passwordEnc) {
    return { ok: true, test: { ok: false, error: '服务器、账号与应用密码填写完整后才能测试连接' } };
  }
  try {
    const probe = await request('PROPFIND', baseUrl().replace(/\/$/, ''));
    if (probe.status === 401 || probe.status === 403) {
      return { ok: true, test: { ok: false, error: `认证失败 (HTTP ${probe.status})` } };
    }
    if (!probe.ok && probe.status !== 404 && probe.status !== 405) {
      return { ok: true, test: { ok: false, error: `HTTP ${probe.status}` } };
    }
    return { ok: true, test: { ok: true } };
  } catch (error) {
    return { ok: true, test: { ok: false, error: String(error.message || error).slice(0, 120) } };
  }
}

async function setEnabled(enabled) {
  const cfg = getLocalConfig();
  if (enabled) {
    if (!cfg.sync.serverUrl || !cfg.sync.username || !cfg.sync.passwordEnc) {
      return { ok: false, error: '启用同步前请先填写服务器、账号与应用密码并保存' };
    }
    try {
      const probe = await request('PROPFIND', baseUrl().replace(/\/$/, ''));
      if (probe.status === 401 || probe.status === 403) {
        return { ok: false, error: `连接测试失败:认证失败 (HTTP ${probe.status}),请修改配置后重试` };
      }
      if (!probe.ok && probe.status !== 404 && probe.status !== 405) {
        return { ok: false, error: `连接测试失败:HTTP ${probe.status},请修改配置后重试` };
      }
    } catch (error) {
      return { ok: false, error: `连接测试失败:${String(error.message || error).slice(0, 80)},请修改配置后重试` };
    }
  }
  cfg.sync.enabled = Boolean(enabled);
  if (!enabled) cfg.sync.autoSync = false;
  saveLocalConfig(cfg);
  clearTimeout(pushTimer);
  startPolling();
  onStatus(status());
  return { ok: true };
}

async function setAutoSync(autoSync) {
  const cfg = getLocalConfig();
  if (autoSync && !cfg.sync.enabled) {
    return { ok: false, error: '请先启用同步' };
  }
  cfg.sync.autoSync = Boolean(autoSync);
  saveLocalConfig(cfg);
  clearTimeout(pushTimer);
  startPolling();
  onStatus(status());
  return { ok: true };
}

function status() {
  const cfg = getLocalConfig().sync;
  return {
    enabled: cfg.enabled,
    autoSync: cfg.autoSync,
    serverUrl: cfg.serverUrl,
    username: cfg.username,
    remoteDir: cfg.remoteDir,
    hasPassword: Boolean(cfg.passwordEnc),
    lastSyncAt: cfg.lastSyncAt,
    lastError: cfg.lastError
  };
}

module.exports = { init, pull, push, schedulePush, configure, setEnabled, setAutoSync, status };
