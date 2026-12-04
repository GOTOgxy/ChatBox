const fs = require('fs');
const path = require('path');
const { app, session, shell } = require('electron');

let nextId = 1;
const items = new Map();
let onChange = () => {};

function snapshot(item) {
  return {
    id: item.id,
    filename: item.filename,
    savePath: item.savePath,
    state: item.state,
    received: item.received,
    total: item.total,
    startTime: item.startTime
  };
}

function list() {
  return Array.from(items.values())
    .sort((a, b) => b.startTime - a.startTime)
    .map(snapshot);
}

function notify() {
  onChange(list());
}

function attach(ses) {
  if (ses.__chatboxDownloads) return;
  ses.__chatboxDownloads = true;
  ses.on('will-download', (_event, item) => {
    const id = nextId++;
    const rawName = path.basename(String(item.getFilename() || 'download')).trim();
    const filename = rawName && rawName !== '.' && rawName !== '..' ? rawName : 'download';
    const downloadsDir = app.getPath('downloads');
    const pathReserved = (candidate) => (
      fs.existsSync(candidate) || Array.from(items.values()).some((entry) => entry.savePath === candidate)
    );
    let savePath = path.join(downloadsDir, filename);
    let counter = 1;
    while (pathReserved(savePath)) {
      const ext = path.extname(filename);
      const base = path.basename(filename, ext);
      savePath = path.join(downloadsDir, `${base} (${counter++})${ext}`);
    }
    item.setSavePath(savePath);
    const record = {
      id,
      item,
      filename: path.basename(savePath),
      savePath,
      state: 'progressing',
      received: 0,
      total: item.getTotalBytes(),
      startTime: Date.now(),
      finished: false
    };
    items.set(id, record);
    notify();
    const onUpdated = (_e, state) => {
      if (!items.has(id)) return;
      record.received = item.getReceivedBytes();
      record.total = item.getTotalBytes();
      record.state = item.isPaused() ? 'paused' : (state === 'interrupted' ? 'interrupted' : 'progressing');
      notify();
    };
    const onDone = (_e, state) => {
      record.finished = true;
      item.removeListener('updated', onUpdated);
      if (!items.has(id)) return;
      record.received = item.getReceivedBytes();
      record.state = state;
      notify();
    };
    record.cleanup = () => {
      item.removeListener('updated', onUpdated);
      item.removeListener('done', onDone);
    };
    item.on('updated', onUpdated);
    item.once('done', onDone);
  });
}

function init({ change }) {
  onChange = change || (() => {});
  attach(session.defaultSession);
}

function pause(id) {
  const record = items.get(id);
  if (record && record.state === 'progressing' && !record.item.isPaused()) {
    record.item.pause();
    record.state = 'paused';
    notify();
  }
}

function resume(id) {
  const record = items.get(id);
  if (record && record.item.canResume()) {
    record.item.resume();
    if (!record.item.isPaused()) {
      record.state = 'progressing';
      notify();
    }
  }
}

function cancel(id) {
  const record = items.get(id);
  if (record) record.item.cancel();
}

function openFile(id) {
  const record = items.get(id);
  if (record && record.state === 'completed') shell.openPath(record.savePath);
}

function showInFolder(id) {
  const record = items.get(id);
  if (record) shell.showItemInFolder(record.savePath);
}

function remove(id) {
  const record = items.get(id);
  if (!record) return;
  if (record.cleanup) record.cleanup();
  items.delete(id);
  if (!record.finished && (record.state === 'progressing' || record.state === 'paused' || record.state === 'interrupted')) {
    record.item.cancel();
  }
  notify();
}

module.exports = { init, attach, list, pause, resume, cancel, openFile, showInFolder, remove };
