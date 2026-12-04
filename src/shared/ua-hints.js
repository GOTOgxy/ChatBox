// UA-CH(Client Hints)纯函数层:不含 electron API,可被主进程与脚本测试共用。
// 核心思路:以引擎自身报告的 UA-CH 元数据为唯一事实来源(GNAP 品牌 + Chromium +
// 真实 build 号 + 平台信息都是货真价实的 Chromium 值),原样供给网络层 Sec-CH-UA 头。
//
// 不再补写 "Google Chrome" 品牌,也不在页面 JS 里覆写 navigator.userAgentData:
// 实测裸 Electron(仅清洗 UA)的 webdriver / plugins / permissions / userAgentData
// 全部已是原生、与 Chrome 一致的值(instanceof NavigatorUAData、native getter 等)。
// 任何 defineProperty 覆写都会留下非原生 getter / Function.toString 痕迹
// (如 "() => false"、[object Object]),恰是 Cloudflare 识别自动化篡改的签名。
// 保持引擎原值,请求头与页面 JS 天然一致,零篡改。

// structured field 风格序列化:带引号 + 反斜杠转义(GNAP 品牌串可能含引号字符)
function serializeCHUAList(list) {
  const esc = (value) => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  return list.map((item) => `${esc(item.brand)};v=${esc(item.version)}`).join(', ');
}

// 引擎元数据不可用时的回退值(按 Electron 38 / Chromium 140 实测值;升级 Electron
// 大版本后需重新核对这两行,以启动探针实测的引擎真值为准)
function fallbackEngineUAData() {
  const os = require('os');
  const major = String(process.versions.chrome || '140').split('.')[0];
  const full = process.versions.chrome || `${major}.0.0.0`;
  return {
    brands: [{ brand: 'Not=A?Brand', version: '24' }, { brand: 'Chromium', version: major }],
    fullVersionList: [{ brand: 'Not=A?Brand', version: '24.0.0.0' }, { brand: 'Chromium', version: full }],
    platform: process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux',
    mobile: false,
    platformVersion: process.platform === 'win32' ? `${os.release().split('.').slice(0, 2).join('.')}.0` : '',
    architecture: process.arch === 'arm64' ? 'arm' : 'x86',
    bitness: '64',
    model: '',
    uaFullVersion: full
  };
}

function escapeHeaderString(value) {
  return String(value || '')
    .replace(/[\r\n]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
}

// 由引擎元数据生成 Sec-CH-UA 系列请求头(原样,不补品牌)
function buildHints(engine) {
  const source = engine && typeof engine === 'object' ? engine : fallbackEngineUAData();
  const full = source.uaFullVersion || process.versions.chrome || '140.0.0.0';
  const major = String(full).split('.')[0];
  const brands = source.brands && source.brands.length ? source.brands : [{ brand: 'Chromium', version: major }];
  const fullList = source.fullVersionList && source.fullVersionList.length ? source.fullVersionList : [{ brand: 'Chromium', version: full }];
  const headers = {
    'Sec-CH-UA': serializeCHUAList(brands),
    'Sec-CH-UA-Full-Version-List': serializeCHUAList(fullList),
    'Sec-CH-UA-Mobile': source.mobile ? '?1' : '?0',
    'Sec-CH-UA-Platform': `"${escapeHeaderString(source.platform || 'Windows')}"`,
    'Sec-CH-UA-Arch': `"${escapeHeaderString(source.architecture || (process.arch === 'arm64' ? 'arm' : 'x86'))}"`,
    'Sec-CH-UA-Bitness': `"${escapeHeaderString(source.bitness || '64')}"`,
    'Sec-CH-UA-Model': `"${escapeHeaderString(source.model || '')}"`
  };
  if (source.platformVersion) headers['Sec-CH-UA-Platform-Version'] = `"${escapeHeaderString(source.platformVersion)}"`;
  return headers;
}

module.exports = { serializeCHUAList, fallbackEngineUAData, buildHints };