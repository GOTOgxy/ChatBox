// UA 元数据核对工具:升级 Electron 大版本后跑一下,确认引擎品牌列表与生产头构造。
// 用法:npx electron scripts/ua-metadata-probe.js (在项目根目录)
const path = require('path');
const http = require('http');
const { app, WebContentsView, session } = require('electron');
const uaHints = require('../src/shared/ua-hints.js');

function log(...a) { process.stdout.write('[probe] ' + a.join(' ') + '\n'); }
setTimeout(() => { log('TIMEOUT'); app.exit(2); }, 30000);

app.whenReady().then(async () => {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<title>probe</title>');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;

  const ses = session.fromPartition('persist:ua-meta-probe');
  await ses.setProxy({ mode: 'direct' });
  const view = new WebContentsView({ webPreferences: { sandbox: true, partition: 'persist:ua-meta-probe' } });
  await view.webContents.loadURL(`http://127.0.0.1:${port}/`);
  const engine = await view.webContents.executeJavaScript(`(async () => {
    const d = navigator.userAgentData;
    if (!d) return null;
    const hev = await d.getHighEntropyValues(['platformVersion','architecture','model','uaFullVersion','fullVersionList','bitness']);
    return { brands: d.brands, fullVersionList: hev.fullVersionList, platform: d.platform, mobile: d.mobile,
      platformVersion: hev.platformVersion, architecture: hev.architecture, bitness: hev.bitness, model: hev.model, uaFullVersion: hev.uaFullVersion };
  })()`);
  view.webContents.close();
  server.close();

  if (!engine) { log('引擎 UA-CH 读取失败(检查安全上下文/代理)'); app.exit(1); }
  log('electron:', process.versions.electron, '| chrome:', process.versions.chrome);
  log('引擎 brands       :', JSON.stringify(engine.brands));
  log('引擎 fullVersionList:', JSON.stringify(engine.fullVersionList));
  log('生产头 Sec-CH-UA   :', uaHints.buildHints(engine)['Sec-CH-UA']);
  const fallbackHeader = uaHints.buildHints(uaHints.fallbackEngineUAData())['Sec-CH-UA'];
  const realHeader = uaHints.buildHints(engine)['Sec-CH-UA'];
  if (fallbackHeader !== realHeader) {
    log('⚠ src/shared/ua-hints.js 的回退常量与新引擎不一致,请照上面「引擎 brands」更新!');
    log('  回退头:', fallbackHeader);
  } else {
    log('✓ 回退常量与引擎一致,无需更新');
  }
  app.exit(0);
});
