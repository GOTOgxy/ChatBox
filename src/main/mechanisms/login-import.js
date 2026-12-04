const registry = require('./index');

function domainMatches(domain, allowed) {
  const clean = String(domain || '').toLowerCase().replace(/^\./, '');
  if (!clean) return false;
  return (allowed || []).some((entry) => {
    const target = String(entry || '').toLowerCase().replace(/^\./, '');
    return target && (clean === target || clean.endsWith(`.${target}`));
  });
}

function normalizeSameSite(value) {
  if (value === 'no_restriction') return 'no_restriction';
  if (value === 'lax') return 'lax';
  if (value === 'strict') return 'strict';
  return 'unspecified';
}

async function importCookies({ sites, getSession, data }) {
  const cookies = Array.isArray(data.cookies) ? data.cookies : [];
  const imported = {};
  const failures = {};
  for (const site of sites) {
    const partition = getSession(site);
    let count = 0;
    const failedNames = [];
    for (const cookie of cookies) {
      if (!cookie || typeof cookie.name !== 'string' || !cookie.name) continue;
      if (!domainMatches(cookie.domain, site.domains)) continue;
      const domain = String(cookie.domain || '').replace(/^\./, '');
      const cookiePath = typeof cookie.path === 'string' && cookie.path.startsWith('/') ? cookie.path : '/';
      const isHostOnly = cookie.hostOnly === true || cookie.name.startsWith('__Host-');
      const isHostPrefixed = cookie.name.startsWith('__Host-') || cookie.name.startsWith('__Secure-');
      const url = isHostPrefixed ? `https://${domain}/` : `https://${domain}${cookiePath}`;
      const secure = Boolean(cookie.secure);
      const sameSite = normalizeSameSite(cookie.sameSite);
      try {
        await partition.cookies.set({
          url,
          name: cookie.name,
          value: String(cookie.value ?? ''),
          domain: isHostOnly ? undefined : cookie.domain,
          path: cookie.name.startsWith('__Host-') ? '/' : cookiePath,
          secure,
          httpOnly: Boolean(cookie.httpOnly),
          expirationDate: cookie.expirationDate,
          sameSite: sameSite === 'no_restriction' && !secure ? 'lax' : sameSite
        });
        count += 1;
      } catch (error) {
        failedNames.push(`${cookie.name}(${String(error.message || error).slice(0, 60)})`);
      }
    }
    imported[site.id] = count;
    if (failedNames.length > 0) failures[site.id] = failedNames.slice(0, 5);
  }
  return { imported, failures };
}

async function importStorage({ sites, getView, ensureView, storageByOrigin }) {
  const report = {};
  for (const site of sites) {
    const byOrigin = {};
    for (const [origin, entriesForOrigin] of Object.entries(storageByOrigin || {})) {
      let parsed;
      try {
        parsed = new URL(origin);
      } catch {
        continue;
      }
      if (domainMatches(parsed.hostname, site.domains) && entriesForOrigin && typeof entriesForOrigin === 'object') {
        byOrigin[parsed.origin] = entriesForOrigin;
      }
    }
    if (Object.keys(byOrigin).length === 0) continue;
    let view = getView(site.id);
    if ((!view || view.webContents.isDestroyed()) && ensureView) {
      view = ensureView(site);
    }
    if (!view || view.webContents.isDestroyed()) continue;
    if (view.webContents.isLoading()) {
      await new Promise((resolve) => {
        const wc = view.webContents;
        const done = () => {
          clearTimeout(timer);
          wc.removeListener('did-finish-load', done);
          wc.removeListener('did-fail-load', onFail);
          wc.removeListener('destroyed', done);
          resolve();
        };
        const onFail = (_e, _c, _d, _u, isMain) => { if (isMain) done(); };
        const timer = setTimeout(done, 15000);
        wc.once('did-finish-load', done);
        wc.on('did-fail-load', onFail);
        wc.once('destroyed', done);
      });
    }
    if (!view || view.webContents.isDestroyed()) continue;
    let currentOrigin = '';
    try {
      currentOrigin = new URL(view.webContents.getURL()).origin;
    } catch {
      continue;
    }
    const entries = byOrigin[currentOrigin];
    if (!entries || Object.keys(entries).length === 0) continue;
    try {
      const wrote = await view.webContents.executeJavaScript(`(() => {
        const entries = ${JSON.stringify(entries)};
        let count = 0;
        for (const [key, value] of Object.entries(entries)) {
          try {
            localStorage.setItem(key, value);
            count += 1;
          } catch {}
        }
        return count;
      })()`);
      if (wrote > 0) report[site.id] = wrote;
    } catch {
    }
  }
  return report;
}

async function run(context) {
  const { data, sites, getSession, getView, ensureView } = context;
  const cookieReport = await importCookies({ sites, getSession, data });
  const storageReport = await importStorage({ sites, getView, ensureView, storageByOrigin: data.storage || {} });
  if (data.userAgent && context.setUserAgent) {
    const cleaned = String(data.userAgent).replace(/\s*Edg\/[\d.]+/g, '').replace(/\s*Edge\/[\d.]+/g, '');
    context.setUserAgent(cleaned);
  }
  for (const site of sites) {
    const view = getView(site.id);
    if (view && !view.webContents.isDestroyed() && (cookieReport.imported[site.id] > 0 || storageReport[site.id] > 0)) {
      view.webContents.reload();
    }
  }
  return {
    ok: true,
    imported: cookieReport.imported,
    failures: cookieReport.failures,
    storage: storageReport,
    storageStatus: data.storageStatus || {}
  };
}

registry.register({
  id: 'login-import',
  name: '登录态导入',
  description: '按站点域名规则集注入 Cookie 与 localStorage,对齐 UA 并刷新',
  run
});

module.exports = { run, domainMatches };
