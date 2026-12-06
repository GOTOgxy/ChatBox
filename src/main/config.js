const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { SITES } = require('../shared/sites');
const hotkeys = require('../shared/hotkeys');

const PROFILE_DEFAULTS = {
  titlebarMode: 'floating',
  theme: 'dark',
  webTheme: 'system',
  webDragStrip: true,
  webDragStripHeight: 16,
  accentColor: '#ff5fa2',
  proxyMode: 'system',
  proxyRules: '',
  proxyType: 'http',
  proxyHost: '',
  proxyPort: '',
  proxyUser: '',
  proxyPassEnc: '',
  autoLaunch: false,
  switcherHotkey: '',
  showAppHotkey: '',
  foldInactiveHotkey: '',
  alwaysShowFoldTriangle: false,
  autoFoldInactiveSeconds: 0,
  siteHotkeys: {
    chatgpt: '',
    gemini: '',
    qwen: '',
    deepseek: ''
  }
};

const LOCAL_DEFAULTS = {
  userAgent: '',
  lastActive: 'chatgpt',
  startupMode: 'last',
  startupSiteId: '',
  defaultAppId: '',
  windowBounds: null,
  sidebarHidden: false,
  sidebarHotkey: '',
  sidebarWidth: 64,
  sidebarResizable: false,
  sidebarEdgeWidth: 16,
  cornerButton: false,
  cornerPosition: null,
  logoDoubleClick: 'close',
  siteZoom: {},
  sync: {
    enabled: false,
    autoSync: false,
    serverUrl: '',
    username: '',
    passwordEnc: '',
    remoteDir: '/ChatBox/',
    lastSyncAt: 0,
    lastError: '',
    lastSitesHash: ''
  }
};

const PROFILE_KEYS = Object.keys(PROFILE_DEFAULTS);
const LOCAL_KEYS = Object.keys(LOCAL_DEFAULTS);
let lastSavedProfileJson = '';

function profileSnapshotString(cfg) {
  const snap = {};
  for (const key of PROFILE_KEYS) snap[key] = cfg[key];
  snap.siteHotkeys = { ...(cfg.siteHotkeys || {}) };
  return JSON.stringify(snap);
}

function filePath(name) {
  return path.join(app.getPath('userData'), name);
}

function readJson(name) {
  try {
    return JSON.parse(fs.readFileSync(filePath(name), 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(name, data) {
  fs.mkdirSync(path.dirname(filePath(name)), { recursive: true });
  fs.writeFileSync(filePath(name), JSON.stringify(data, null, 2));
}

function load() {
  const legacy = readJson('config.json');
  const storedProfile = readJson('profile.json');
  const storedLocal = readJson('local.json');

  const profile = { ...PROFILE_DEFAULTS, ...(storedProfile || {}) };
  const local = {
    ...LOCAL_DEFAULTS,
    ...(storedLocal || {}),
    sync: { ...LOCAL_DEFAULTS.sync, ...((storedLocal && storedLocal.sync) || {}) }
  };
  profile.siteHotkeys = { ...PROFILE_DEFAULTS.siteHotkeys, ...(profile.siteHotkeys || {}) };

  if (legacy && !storedProfile && !storedLocal) {
    for (const key of PROFILE_KEYS) {
      if (legacy[key] !== undefined) profile[key] = legacy[key];
    }
    profile.siteHotkeys = { ...PROFILE_DEFAULTS.siteHotkeys, ...(legacy.siteHotkeys || {}) };
    for (const key of LOCAL_KEYS) {
      if (legacy[key] !== undefined) local[key] = legacy[key];
    }
    delete profile.directHotkeyPrefix;
    writeJson('profile.json', { ...profile, revision: 1, updatedAt: Date.now() });
    writeJson('local.json', local);
    try {
      fs.renameSync(filePath('config.json'), filePath('config.json.migrated'));
    } catch {
    }
  }

  if (!readJson('profile.json')) {
    writeJson('profile.json', { ...profile, revision: 1, updatedAt: Date.now() });
  }
  if (!readJson('local.json')) {
    writeJson('local.json', local);
  }
  lastSavedProfileJson = profileSnapshotString(profile);

  const merged = { ...profile, ...local };
  merged.revision = (storedProfile && storedProfile.revision) || 1;
  if (hotkeys.migrateHotkeyConfig(merged, process.platform)) {
    save(merged);
  }
  return merged;
}

function save(config, options = {}) {
  const nextSnap = profileSnapshotString(config);
  const profileExists = fs.existsSync(filePath('profile.json'));
  if (options.keepRemoteMeta) {
    const profile = {
      revision: config.revision || 1,
      updatedAt: Number(options.remoteUpdatedAt) || Date.now()
    };
    for (const key of PROFILE_KEYS) profile[key] = config[key];
    profile.siteHotkeys = { ...(config.siteHotkeys || {}) };
    writeJson('profile.json', profile);
    lastSavedProfileJson = nextSnap;
  } else if (!profileExists || nextSnap !== lastSavedProfileJson) {
    const profile = { revision: (config.revision || 1) + 1, updatedAt: Date.now() };
    for (const key of PROFILE_KEYS) profile[key] = config[key];
    profile.siteHotkeys = { ...(config.siteHotkeys || {}) };
    writeJson('profile.json', profile);
    config.revision = profile.revision;
    lastSavedProfileJson = nextSnap;
  }

  const local = {};
  for (const key of LOCAL_KEYS) local[key] = config[key];
  local.sync = { ...LOCAL_DEFAULTS.sync, ...(config.sync || {}) };
  writeJson('local.json', local);
}

function profilePath() {
  return filePath('profile.json');
}

function localPath() {
  return filePath('local.json');
}

function siteById(id) {
  return SITES.find((site) => site.id === id);
}

module.exports = { load, save, siteById, profilePath, localPath, PROFILE_KEYS, LOCAL_KEYS, PROFILE_DEFAULTS, LOCAL_DEFAULTS };
