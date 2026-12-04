const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { SITES: DEFAULT_SITES } = require('../shared/sites');
const { lockSvgLight } = require('./mechanisms/icon-fetch');
const { PRESET_ICONS, presetIconUrl } = require('../renderer/common/preset-icons');

// 旧版 lockSvgLight 把百分号编码的预制图标误按 base64 解,存成了乱码。
// 误码过程是确定的(base64 解码会跳过 '%'),按预制逐一反推签名即可认回并恢复。
function mangledSignature(url) {
  const payload = url.slice(url.indexOf(',') + 1);
  return 'data:image/svg+xml;base64,' + Buffer.from(Buffer.from(payload, 'base64').toString('utf8'), 'utf8').toString('base64');
}

function repairMangledPreset(site) {
  if (!site.icon || !site.icon.startsWith('data:image/svg+xml;base64,')) return false;
  let decoded = '';
  try {
    decoded = Buffer.from(site.icon.slice(site.icon.indexOf(',') + 1), 'base64').toString('utf8');
  } catch {
    return false;
  }
  if (!decoded.includes(String.fromCharCode(0xfffd))) return false;
  for (const preset of PRESET_ICONS) {
    for (const color of ['#ffffff', '#4d6bfe']) {
      if (mangledSignature(presetIconUrl(preset.key, color)) === site.icon) {
        site.icon = presetIconUrl(preset.key, site.color);
        return true;
      }
    }
  }
  return false;
}

function sitesPath() {
  return path.join(app.getPath('userData'), 'sites.json');
}

function normalizeSite(site) {
  const url = String(site.url || '').trim();
  let hostname = '';
  try {
    hostname = new URL(url).hostname;
  } catch {
    hostname = '';
  }
  const domains = Array.isArray(site.domains) && site.domains.length > 0
    ? site.domains
    : hostname
      ? [hostname.replace(/^www\./, '')]
      : [];
  return {
    id: String(site.id),
    name: String(site.name || hostname || site.id),
    url,
    domains,
    color: site.color || '#ffffff',
    letter: site.letter || String(site.name || hostname || '?').charAt(0).toUpperCase(),
    icon: site.icon || '',
    enabled: site.enabled !== false,
    inSidebar: site.inSidebar !== false,
    openInApp: site.openInApp === true
  };
}

function registrableDomain(hostname) {
  const parts = String(hostname || '').toLowerCase().split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const secondLevel = new Set(['com', 'net', 'org', 'gov', 'edu', 'co', 'ac']);
  const tail = parts.slice(-2);
  if (secondLevel.has(tail[0]) && tail[1].length <= 3) return parts.slice(-3).join('.');
  return tail.join('.');
}

function ensureRootDomain(site) {
  try {
    const root = registrableDomain(new URL(site.url).hostname);
    if (root && !site.domains.some((entry) => typeof entry === 'string' && entry.replace(/^\./, '') === root)) {
      site.domains.push(root);
    }
  } catch {
  }
  return site;
}

function load() {
  try {
    const stored = JSON.parse(fs.readFileSync(sitesPath(), 'utf8'));
    if (Array.isArray(stored) && stored.length > 0) {
      const normalized = stored.map((site) => ensureRootDomain(normalizeSite(site)));
      for (const site of normalized) {
        if (site.icon) {
          repairMangledPreset(site);
          site.icon = lockSvgLight(site.icon);
        }
      }
      const domainsChanged = JSON.stringify(normalized.map((site) => site.domains)) !== JSON.stringify(stored.map((site) => site.domains));
      const iconsChanged = normalized.some((site, index) => site.icon !== stored[index].icon);
      if (domainsChanged || iconsChanged) {
        save(normalized);
      }
      return normalized;
    }
  } catch {
  }
  const defaults = DEFAULT_SITES.map((site) => ensureRootDomain(normalizeSite({ ...site, enabled: true })));
  try {
    save(defaults);
  } catch {
  }
  return defaults;
}

function save(sites) {
  fs.mkdirSync(path.dirname(sitesPath()), { recursive: true });
  fs.writeFileSync(sitesPath(), JSON.stringify(sites, null, 2));
}

module.exports = { load, save, normalizeSite, ensureRootDomain, registrableDomain };
