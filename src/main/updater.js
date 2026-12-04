const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { app, net, shell } = require('electron');
const { spawn, spawnSync } = require('child_process');

const REPO = 'GOTOgxy/ChatBox';
const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;

let onProgress = () => {};

function updateLog(line) {
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'update.log'), `[${new Date().toISOString()}] ${line}\n`);
  } catch {
  }
}

function compareSemver(a, b) {
  const parse = (v) => {
    const clean = String(v || '').trim().replace(/^v/i, '');
    const [core, pre = ''] = clean.split('-', 2);
    const nums = core.split('.').map((n) => parseInt(n, 10) || 0);
    return { nums: [nums[0] || 0, nums[1] || 0, nums[2] || 0], pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre > pb.pre ? 1 : -1;
}

function init({ progress }) {
  onProgress = progress || (() => {});
}

async function check() {
  const response = await net.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { 'User-Agent': 'ChatBox-Update-Check', Accept: 'application/vnd.github+json' }
  });
  if (response.status === 404) return { ok: true, state: 'no-release', current: app.getVersion() };
  if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
  const data = await response.json();
  const latest = String(data.tag_name || '').replace(/^v/i, '');
  const asset = (data.assets || []).find((item) => {
    if (process.platform === 'darwin') return new RegExp(`^ChatBox-.*-${process.arch}\\.dmg$`, 'i').test(item.name);
    return /^ChatBox-Setup-.*\.exe$/i.test(item.name);
  });
  const checksums = (data.assets || []).find((item) => /checksums/i.test(item.name));
  const current = app.getVersion();
  return {
    ok: true,
    state: latest && compareSemver(latest, current) > 0 ? 'available' : 'up-to-date',
    current,
    latest,
    notes: String(data.body || '').slice(0, 500),
    downloadUrl: asset ? asset.browser_download_url : '',
    assetName: asset ? asset.name : '',
    checksumsUrl: checksums ? checksums.browser_download_url : '',
    pageUrl: data.html_url || RELEASES_PAGE
  };
}

async function downloadToFile(url, dest, expectedSha256) {
  let fullRestart = false;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    let out = null;
    try {
      let existing = 0;
      if (!fullRestart && fs.existsSync(dest)) {
        const stat = fs.statSync(dest);
        if (stat.size > 0) existing = stat.size;
      }
      if (existing === 0 && fs.existsSync(dest)) fs.unlinkSync(dest);
      const response = await net.fetch(url, {
        headers: existing > 0 ? { Range: `bytes=${existing}-` } : {}
      });
      if (response.status === 416) {
        fullRestart = true;
        try { fs.unlinkSync(dest); } catch {}
        throw new Error('HTTP 416 (range reset)');
      }
      if (!response.ok && response.status !== 206) throw new Error(`HTTP ${response.status}`);
      const append = response.status === 206 && existing > 0;
      out = fs.createWriteStream(dest, { flags: append ? 'a' : 'w' });
      const hash = crypto.createHash('sha256');
      if (append) {
        const prior = fs.readFileSync(dest);
        hash.update(prior);
      }
      let received = append ? existing : 0;
      const contentLength = Number(response.headers.get('content-length') || 0);
      const total = contentLength > 0 ? contentLength + received : 0;
      for await (const chunk of response.body) {
        if (!out.write(chunk)) {
          await new Promise((resolve, reject) => {
            const cleanup = () => {
              out.removeListener('drain', onDrain);
              out.removeListener('error', onErr);
              out.removeListener('close', onClose);
            };
            const onDrain = () => { cleanup(); resolve(); };
            const onErr = (err) => { cleanup(); reject(err); };
            const onClose = () => { cleanup(); reject(new Error('stream-closed')); };
            out.once('drain', onDrain);
            out.once('error', onErr);
            out.once('close', onClose);
          });
        }
        hash.update(chunk);
        received += chunk.length;
        if (total > 0) onProgress({ phase: 'download', percent: Math.min(100, Math.round((received / total) * 100)) });
      }
      await new Promise((resolve, reject) => {
        out.once('error', reject);
        out.end(resolve);
      });
      out = null;
      const digest = hash.digest('hex');
      if (expectedSha256 && digest !== expectedSha256.toLowerCase()) {
        try { fs.unlinkSync(dest); } catch {}
        fullRestart = true;
        throw new Error('checksum-mismatch');
      }
      return { ok: true, path: dest, sha256: digest };
    } catch (error) {
      if (out && !out.destroyed) {
        try { out.destroy(); } catch {}
      }
      if (attempt === 3) return { ok: false, error: String(error.message || error) };
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
    }
  }
  return { ok: false, error: 'unreachable' };
}

async function fetchExpectedSha256(checksumsUrl, assetName) {
  if (!checksumsUrl || !assetName) return '';
  try {
    const response = await net.fetch(checksumsUrl);
    if (!response.ok) return '';
    const text = await response.text();
    for (const line of text.split(/\r?\n/)) {
      const match = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
      if (match && match[2].trim() === assetName) return match[1];
    }
  } catch {
  }
  return '';
}

function safeAssetName(name, fallback) {
  const base = path.basename(String(name || '').trim());
  return base && base !== '.' && base !== '..' ? base : fallback;
}

function isSafeDownloadUrl(url) {
  try {
    const parsed = new URL(String(url || ''));
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

async function downloadAndInstall(info, { relaunchHidden }) {
  if (!info || typeof info !== 'object') return { ok: false, error: 'invalid-update-info' };
  if (process.platform === 'darwin') return installMac(info, { relaunchHidden });
  if (process.platform !== 'win32') {
    shell.openExternal(info.pageUrl || RELEASES_PAGE);
    return { ok: true, state: 'opened-browser' };
  }
  if (!info.downloadUrl || !isSafeDownloadUrl(info.downloadUrl)) {
    shell.openExternal(info.pageUrl || RELEASES_PAGE);
    return { ok: false, error: 'no-asset', state: 'opened-browser' };
  }
  onProgress({ phase: 'download', percent: 0 });
  const assetName = safeAssetName(info.assetName, 'ChatBox-Setup.exe');
  const dest = path.join(os.tmpdir(), assetName);
  const expected = await fetchExpectedSha256(info.checksumsUrl, assetName);
  if (info.checksumsUrl && !expected) {
    updateLog('checksum fetch/lookup failed');
    return { ok: false, error: 'checksum-unavailable', state: 'download-failed', pageUrl: info.pageUrl || RELEASES_PAGE };
  }
  const result = await downloadToFile(info.downloadUrl, dest, expected);
  if (!result.ok) {
    updateLog(`download failed: ${result.error}`);
    return { ok: false, error: result.error, state: 'download-failed', pageUrl: info.pageUrl || RELEASES_PAGE };
  }
  updateLog(`download ok: ${dest} sha256=${result.sha256}`);
  onProgress({ phase: 'installing', percent: 100 });
  const args = ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-'];
  try {
    const cleanEnv = { ...process.env };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    const child = spawn(dest, args, {
      detached: true,
      stdio: 'ignore',
      env: cleanEnv,
      windowsHide: true
    });
    child.unref();
    updateLog(`installer spawned (detached): ${dest} ${args.join(' ')}`);
  } catch (error) {
    updateLog(`installer spawn failed: ${error.message || error}`);
    shell.openExternal(info.pageUrl || RELEASES_PAGE);
    return { ok: false, error: String(error.message || error), state: 'spawn-failed', pageUrl: info.pageUrl || RELEASES_PAGE };
  }
  return { ok: true, state: 'installer-launched' };
}

function runTool(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`${command} failed: ${String(result.stderr || result.stdout || '').trim().slice(0, 200)}`);
  }
  return result.stdout;
}

const MAC_SWAP_SCRIPT = `#!/bin/bash
PID="$1"; OLD="$2"; NEW="$3"; STAGE="$4"; DMG="$5"; HIDDEN="$6"
for _ in $(seq 1 100); do
  kill -0 "$PID" 2>/dev/null || break
  sleep 0.3
done
if kill -0 "$PID" 2>/dev/null; then
  kill "$PID" 2>/dev/null
  sleep 3
  kill -9 "$PID" 2>/dev/null
  sleep 1
fi
if ! mv "$OLD" "$STAGE/old.app"; then
  rm -rf "$STAGE"
  exit 1
fi
if ! mv "$NEW" "$OLD"; then
  mv "$STAGE/old.app" "$OLD"
  rm -rf "$STAGE"
  exit 1
fi
xattr -dr com.apple.quarantine "$OLD" 2>/dev/null
rm -f "$DMG"
if [ "$HIDDEN" = "1" ]; then
  open "$OLD" --args --hidden
else
  open "$OLD"
fi
rm -rf "$STAGE"
`;

async function installMac(info, { relaunchHidden }) {
  if (!info.downloadUrl || !isSafeDownloadUrl(info.downloadUrl)) {
    shell.openExternal(info.pageUrl || RELEASES_PAGE);
    return { ok: false, error: 'no-asset', state: 'opened-browser' };
  }
  onProgress({ phase: 'download', percent: 0 });
  const assetName = safeAssetName(info.assetName, `ChatBox-${info.latest || 'update'}-${process.arch}.dmg`);
  const dest = path.join(os.tmpdir(), assetName);
  const expected = await fetchExpectedSha256(info.checksumsUrl, assetName);
  if (info.checksumsUrl && !expected) {
    updateLog('checksum fetch/lookup failed');
    return { ok: false, error: 'checksum-unavailable', state: 'download-failed', pageUrl: info.pageUrl || RELEASES_PAGE };
  }
  const result = await downloadToFile(info.downloadUrl, dest, expected);
  if (!result.ok) {
    updateLog(`download failed: ${result.error}`);
    return { ok: false, error: result.error, state: 'download-failed', pageUrl: info.pageUrl || RELEASES_PAGE };
  }
  updateLog(`download ok: ${dest} sha256=${result.sha256}`);
  onProgress({ phase: 'installing', percent: 100 });
  let stage = '';
  try {
    const bundle = path.resolve(app.getPath('exe'), '..', '..', '..');
    if (!bundle.endsWith('.app') || bundle.startsWith('/Volumes/')) {
      throw new Error('当前运行位置不支持就地更新,请先将应用拖入 Applications');
    }
    fs.accessSync(path.dirname(bundle), fs.constants.W_OK);
    stage = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbox-update-'));
    const mount = path.join(stage, 'mnt');
    fs.mkdirSync(mount);
    runTool('hdiutil', ['attach', dest, '-nobrowse', '-noverify', '-quiet', '-mountpoint', mount]);
    const newApp = path.join(stage, 'ChatBox.app');
    try {
      runTool('ditto', [path.join(mount, 'ChatBox.app'), newApp]);
    } finally {
      try { runTool('hdiutil', ['detach', mount, '-quiet']); } catch {}
    }
    const script = path.join(stage, 'swap.sh');
    fs.writeFileSync(script, MAC_SWAP_SCRIPT, { mode: 0o755 });
    const child = spawn('/bin/bash', [script, String(process.pid), bundle, newApp, stage, dest, relaunchHidden ? '1' : '0'], {
      detached: true,
      stdio: 'ignore'
    });
    child.unref();
    updateLog(`mac swap script spawned (detached): ${script} target=${bundle}`);
    return { ok: true, state: 'installer-launched' };
  } catch (error) {
    if (stage) { try { fs.rmSync(stage, { recursive: true, force: true }); } catch {} }
    updateLog(`mac install failed: ${error.message || error}`);
    shell.openExternal(info.pageUrl || RELEASES_PAGE);
    return { ok: false, error: String(error.message || error), state: 'opened-browser', pageUrl: info.pageUrl || RELEASES_PAGE };
  }
}

function openReleasesPage() {
  shell.openExternal(RELEASES_PAGE);
}

module.exports = { init, check, downloadAndInstall, openReleasesPage, updateLog, RELEASES_PAGE };
