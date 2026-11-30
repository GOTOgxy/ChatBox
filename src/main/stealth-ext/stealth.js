// 主世界一致性补丁(stealth-ext 扩展 content script,world=MAIN,document_start)。
// 经 session.loadExtension 装入各站点会话;全部 try/catch,任何一项失败都不影响页面。
//
// 重要教训:裸 Electron(仅清洗 UA)的 webdriver / plugins / permissions / userAgentData
// 本来就是原生、与 Chrome 一致的值。用 defineProperty 覆写它们会留下非原生 getter /
// Function.toString 痕迹(如 "() => false"、[object Object]),恰是 Cloudflare 识别
// puppeteer-stealth 式自动化篡改的签名,验证因此无限循环。故这些属性一律保持引擎原值。
//
// 唯一必须动手的是跨站 OOPIF(挑战 iframe)的 navigator.userAgent:session/webContents
// 级 UA 覆盖到不了那里,会残留 Electron/应用名 token。patchUserAgent 只在检测到该 token
// 时清洗(主 frame 已干净则不动),并与请求头 User-Agent 保持一致。
//
// 另保留两类无篡改风险的兜底:
//  - languages 为空时补一个真实列表(正常已有值,不会触发);
//  - accounts.google.com 登录页:网络层已伪装 Firefox,这里抹掉 Chromium 独有 API。
(() => {
  'use strict';

  const spoofFirefox = /(^|\.)accounts\.google\.com$/.test(location.hostname);

  // 语言列表兜底:已有真实非空值时绝不改动(避免与 Accept-Language 头不一致)。
  function patchLanguages() {
    try {
      if (navigator.languages && navigator.languages.length) return;
      Object.defineProperty(Navigator.prototype, 'languages', {
        get: () => ['zh-CN', 'zh', 'en-US', 'en'],
        configurable: true
      });
    } catch (e) {}
  }

  // Firefox 没有 navigator.userAgentData / window.chrome(Chromium 独有),伪装时抹掉
  function hideChromiumApis() {
    try {
      Object.defineProperty(navigator, 'userAgentData', { get: () => undefined, configurable: true });
    } catch (e) {}
    try {
      if (window.chrome) Object.defineProperty(window, 'chrome', { value: undefined, configurable: true, writable: true });
    } catch (e) {}
  }

  // 清洗 OOPIF(挑战 iframe)的 UA:session / webContents 级 UA 覆盖到不了跨站子帧,
  // 那里的 navigator.userAgent 会落到 Electron 默认值(带 Electron / 应用名 token),
  // 与干净的 Sec-CH-UA 头矛盾,被风控识破。仅在确实检测到 Electron token 时覆写
  // (主 frame 已是干净 UA,保持原生不动);清洗结果与请求头 User-Agent(chromeUserAgent)一致。
  function patchUserAgent() {
    try {
      const ua = navigator.userAgent || '';
      if (!/Electron\//.test(ua)) return;
      const major = (/Chrome\/(\d+)/.exec(ua) || [])[1] || '';
      const clean = ua
        .replace(/\s*Electron\/[\d.]+/g, '')
        .replace(/\s*[A-Za-z][\w]*\/[\d.]+(?=\s+Chrome\/)/, '')
        .replace(/Chrome\/[\d.]+/, 'Chrome/' + major + '.0.0.0');
      Object.defineProperty(Navigator.prototype, 'userAgent', { get: () => clean, configurable: true });
    } catch (e) {}
  }

  function apply() {
    patchLanguages();
    if (spoofFirefox) {
      hideChromiumApis();
    } else {
      patchUserAgent();
    }
  }

  apply();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', apply, { once: true });
  }
  setTimeout(apply, 0);
})();