const registry = require('./index');

function stripDarkMediaRules(svg) {
  const re = /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)\s*\{/gi;
  let out = '';
  let last = 0;
  let match;
  while ((match = re.exec(svg)) !== null) {
    out += svg.slice(last, match.index);
    let depth = 1;
    let i = re.lastIndex;
    while (i < svg.length && depth > 0) {
      if (svg[i] === '{') depth += 1;
      else if (svg[i] === '}') depth -= 1;
      i += 1;
    }
    last = i;
    re.lastIndex = i;
  }
  out += svg.slice(last);
  return out;
}

function lockSvgLight(dataUrl) {
  if (!dataUrl.startsWith('data:image/svg+xml')) return dataUrl;
  try {
    const comma = dataUrl.indexOf(',');
    if (comma === -1) return dataUrl;
    const header = dataUrl.slice(0, comma).toLowerCase();
    const payload = dataUrl.slice(comma + 1);
    // SVG data URL 有两种载荷:base64(抓取/上传)与百分号编码(预制图标)。
    // 一律按 base64 解会把百分号编码解成乱码,图标直接碎掉。
    const raw = header.includes(';base64')
      ? Buffer.from(payload, 'base64').toString('utf8')
      : decodeURIComponent(payload);
    const svg = stripDarkMediaRules(raw);
    return 'data:image/svg+xml;base64,' + Buffer.from(svg, 'utf8').toString('base64');
  } catch {
    return dataUrl;
  }
}

async function fetchIconRaw(ses, iconUrl) {
  // 在主进程用会话发起请求:不受页面 CORS 限制(google favicon 服务等跨域候选才能成功),
  // 并自动走该会话的代理设置;不依赖页面是否渲染完成。
  try {
    const response = await ses.fetch(iconUrl, { credentials: 'omit' });
    if (!response.ok) return { error: 'http-' + response.status };
    const type = response.headers.get('content-type') || '';
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length === 0 || buffer.length > 512 * 1024) return { error: 'size-' + buffer.length };
    const isPng = buffer.length >= 2 && buffer[0] === 0x89 && buffer[1] === 0x50;
    const isGif = buffer.length >= 2 && buffer[0] === 0x47 && buffer[1] === 0x49;
    const isJpeg = buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd8;
    const isWebp = buffer.length >= 12
      && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
      && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
    const isIco = buffer.length >= 3 && buffer[0] === 0x00 && buffer[1] === 0x00 && buffer[2] === 0x01;
    const head = buffer.subarray(0, 512).toString('utf8').replace(/^\uFEFF/, '').trim().toLowerCase();
    const isHtml = head.startsWith('<!doctype html') || head.startsWith('<html');
    const isSvg = !isHtml && (head.startsWith('<svg') || head.startsWith('<?xml') || head.startsWith('<!doctype svg'));
    const rawMime = type.split(';')[0].trim().toLowerCase();
    const validImageMime = /^image\/[a-z0-9.+-]+$/i.test(rawMime) && !isHtml;
    if (!validImageMime && !isPng && !isGif && !isJpeg && !isWebp && !isIco && !isSvg) {
      return { error: 'not-image type=' + type };
    }
    const mime = validImageMime ? rawMime
      : isSvg ? 'image/svg+xml' : isIco ? 'image/x-icon' : isPng ? 'image/png'
      : isGif ? 'image/gif' : isJpeg ? 'image/jpeg' : 'image/webp';
    return { data: 'data:' + mime + ';base64,' + buffer.toString('base64') };
  } catch (error) {
    return { error: String(error).slice(0, 80) };
  }
}

async function run({ site, getView }) {
  if (!site) return { ok: false, error: 'no-site' };
  let parsedSiteUrl;
  try {
    parsedSiteUrl = new URL(site.url);
  } catch {
    return { ok: false, error: 'bad-url' };
  }
  let view = getView(site.id);
  if (!view || view.webContents.isDestroyed()) return { ok: false, error: 'no-view' };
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
      const onFail = (_e, _code, _desc, _url, isMainFrame) => { if (isMainFrame) done(); };
      const timer = setTimeout(done, 15000);
      wc.once('did-finish-load', done);
      wc.on('did-fail-load', onFail);
      wc.once('destroyed', done);
    });
  }
  if (!view || view.webContents.isDestroyed()) return { ok: false, error: 'destroyed' };
  let href = '';
  try {
    href = await view.webContents.executeJavaScript(`(() => {
      const link = document.querySelector('link[rel~="icon"]');
      return link ? link.href : '';
    })()`);
  } catch {
  }
  if (!view || view.webContents.isDestroyed()) return { ok: false, error: 'destroyed' };
  const candidates = [];
  if (href) candidates.push(href);
  const origin = parsedSiteUrl.origin;
  candidates.push(`${origin}/favicon.ico`);
  candidates.push(`https://www.google.com/s2/favicons?domain=${parsedSiteUrl.hostname}&sz=64`);
  for (const iconUrl of candidates) {
    try {
      if (view.webContents.isDestroyed()) break;
      const result = await fetchIconRaw(view.webContents.session, iconUrl);
      if (result && result.data) return { ok: true, icon: lockSvgLight(result.data) };
    } catch {
    }
  }
  return { ok: false };
}

async function previewByUrl(url, ses) {
  let origin;
  let hostname;
  try {
    const parsed = new URL(url);
    origin = parsed.origin;
    hostname = parsed.hostname;
  } catch {
    return { ok: false, error: 'bad-url' };
  }
  const candidates = [
    `${origin}/favicon.ico`,
    `https://www.google.com/s2/favicons?domain=${hostname}&sz=64`
  ];
  for (const iconUrl of candidates) {
    const result = await fetchIconRaw(ses, iconUrl);
    if (result && result.data) return { ok: true, icon: lockSvgLight(result.data) };
  }
  return { ok: false };
}

registry.register({
  id: 'icon-fetch',
  name: '图标获取',
  description: '按 link[rel=icon] → /favicon.ico → favicon 服务的规则链抓取站点图标',
  run
});

module.exports = { run, lockSvgLight, previewByUrl };
