/**
 * @fileoverview 基于 `fs.watch` 目录变更通知与定期对账的会话产物目录增量索引 (`artifact-index.mjs`)。
 *
 * 目录通知用于精准定位需要刷新的单个会话；若文件系统不支持递归监听、监听出错或事件丢失，
 * 则自动降级并在 60 秒对账周期内全量核对，确保跨平台一致可靠。
 */

import { readdirSync, watch } from 'node:fs';

const SESSION_ARTIFACT_RECONCILE_MS = 60_000;
const SESSION_ARTIFACT_MAX_DIRS = 24;
const sessionArtifactDirectories = new Map();

function forgetSessionArtifactDir(dirPath) {
  const state = sessionArtifactDirectories.get(dirPath);
  sessionArtifactDirectories.delete(dirPath);
  state?.watcher?.close();
}

export function clearSessionArtifactIndex() {
  for (const dirPath of Array.from(sessionArtifactDirectories.keys())) {
    forgetSessionArtifactDir(dirPath);
  }
}

function trackSessionArtifactDir(dirPath, identity, recursive, classify) {
  if (sessionArtifactDirectories.size >= SESSION_ARTIFACT_MAX_DIRS) {
    forgetSessionArtifactDir(sessionArtifactDirectories.keys().next().value);
  }
  const state = {
    identity,
    names: new Set(),
    sessions: new Map(),
    dirty: new Set(),
    watcher: null,
    lastFull: 0,
    listingStamp: '',
  };
  sessionArtifactDirectories.set(dirPath, state);
  try {
    state.watcher = watch(dirPath, { recursive, persistent: false }, (_event, filename) => {
      if (!filename) {
        state.lastFull = 0;
        return;
      }
      const name = String(filename).split(/[\\/]/, 1)[0];
      if (classify(name)) state.dirty.add(name);
    });
    state.watcher.on('close', () => {
      state.watcher = null;
    });
    state.watcher.on('error', () => {
      if (sessionArtifactDirectories.get(dirPath) === state) {
        forgetSessionArtifactDir(dirPath);
      }
    });
  } catch {
    // 不支持递归 watch 的文件系统自动退回按次轮询
  }
  return state;
}

export function readSessionArtifactDirectory(check, { recursive = false, classify, read }) {
  const { path: dirPath, stat } = check;
  if (!check.ok || !check.exists || !stat?.isDirectory()) {
    forgetSessionArtifactDir(dirPath);
    return new Map();
  }
  const identity = [stat.dev, stat.ino, stat.birthtimeMs].join(':');
  let state = sessionArtifactDirectories.get(dirPath);
  if (state?.identity !== identity) {
    forgetSessionArtifactDir(dirPath);
    state = trackSessionArtifactDir(dirPath, identity, recursive, classify);
  }
  const now = Date.now();
  const full = !state.watcher || !state.lastFull || now - state.lastFull >= SESSION_ARTIFACT_RECONCILE_MS;
  const stamp = [stat.mtimeMs, stat.ctimeMs].join(':');
  if (full || stamp !== state.listingStamp) {
    let names;
    try {
      names = new Set(readdirSync(dirPath).filter(classify));
    } catch {
      state.lastFull = 0;
      return new Map();
    }
    for (const name of state.names) {
      if (!names.has(name)) state.dirty.add(name);
    }
    for (const name of names) {
      if (full || !state.names.has(name)) state.dirty.add(name);
    }
    state.listingStamp = stamp;
    if (full) state.lastFull = now;
  }
  for (const name of state.dirty) {
    const classified = classify(name);
    if (!classified) continue;
    const { id, kind } = classified;
    const next = read(dirPath, name);
    if (!next && !state.names.has(name)) continue;
    if (next) state.names.add(name);
    else state.names.delete(name);
    const session = { ...state.sessions.get(id) };
    if (next) session[kind] = { ...next, name };
    else if (!session[kind] || session[kind].name === name) delete session[kind];
    if (Object.keys(session).length) state.sessions.set(id, session);
    else state.sessions.delete(id);
  }
  state.dirty.clear();
  return state.sessions;
}
