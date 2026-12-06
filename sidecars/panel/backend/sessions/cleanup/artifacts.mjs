/** @fileoverview 清理文件过滤与准备，以及外部 Electron/app_storage 收据操作。 */

import { collectAllStoresLiveIds } from '../storage/artifacts.mjs';
import { detectRunningClients } from '../storage/processes.mjs';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import {
  normalizeSessionUuid,
  resolveElectronAppDataDir,
  resolveGeminiDir,
  resolveMigrationBackupRoot,
  resolveNoFollowFile,
  resolveNoFollowPath,
} from '../storage/layout.mjs';
import { writeJsonAtomicSync } from '../../core/fs-atomic.mjs';

export const MAX_SIDECAR_LOG_BYTES = 16 * 1024 * 1024;

/**
 * 逐字节切分 JSONL/日志文本行，保留原始 `\n` / `\r\n` 换行符。
 *
 * @param {Buffer} rawBuf
 * @returns {Buffer[]}
 */
function splitRawBufferLines(rawBuf) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < rawBuf.length; i += 1) {
    if (rawBuf[i] === 0x0a) {
      lines.push(rawBuf.subarray(start, i + 1));
      start = i + 1;
    }
  }
  if (start < rawBuf.length) {
    lines.push(rawBuf.subarray(start));
  }
  return lines;
}

export function filterHistoryJsonlBuffer(rawBuf, removeSet) {
  const lines = splitRawBufferLines(rawBuf);
  const kept = [];
  let changed = false;
  for (const lineBuf of lines) {
    const text = lineBuf.toString('utf8').trim();
    if (!text) {
      kept.push(lineBuf);
      continue;
    }
    try {
      const parsed = JSON.parse(text);
      const cid = normalizeSessionUuid(parsed?.conversationId || parsed?.conversation_id || '');
      if (cid && removeSet.has(cid)) {
        changed = true;
        continue;
      }
    } catch {
      // 无法解析的原始行原样保留，绝不丢数据
    }
    kept.push(lineBuf);
  }
  return { buffer: changed ? Buffer.concat(kept) : rawBuf, changed };
}

export function filterLogLinesContainingIds(rawBuf, removeList) {
  if (rawBuf.length === 0 || removeList.length === 0) {
    return { buffer: rawBuf, changed: false };
  }
  const lines = splitRawBufferLines(rawBuf);
  const kept = [];
  let changed = false;
  for (const lineBuf of lines) {
    const lower = lineBuf.toString('latin1').toLowerCase();
    let hit = false;
    for (const id of removeList) {
      if (lower.includes(id)) {
        hit = true;
        break;
      }
    }
    if (hit) {
      changed = true;
    } else {
      kept.push(lineBuf);
    }
  }
  return { buffer: changed ? Buffer.concat(kept) : rawBuf, changed };
}

export function filterLastConversationsJson(rawBuf, removeSet) {
  const text = rawBuf.toString('utf8');
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { buffer: rawBuf, changed: false };
  }
  let changed = false;
  const next = {};
  for (const [ws, val] of Object.entries(parsed)) {
    const cid = normalizeSessionUuid(val);
    if (cid && removeSet.has(cid)) {
      changed = true;
      continue;
    }
    next[ws] = val;
  }
  if (!changed) return { buffer: rawBuf, changed: false };
  return { buffer: Buffer.from(`${JSON.stringify(next, null, 2)}\n`, 'utf8'), changed: true };
}

export function filterConversationMetadataJson(rawBuf, removeSet) {
  const text = rawBuf.toString('utf8');
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || !parsed.conversations || typeof parsed.conversations !== 'object') {
    return { buffer: rawBuf, changed: false };
  }
  let changed = false;
  const nextConvs = {};
  for (const [k, v] of Object.entries(parsed.conversations)) {
    const cid = normalizeSessionUuid(k);
    if (cid && removeSet.has(cid)) {
      changed = true;
      continue;
    }
    nextConvs[k] = v;
  }
  if (!changed) return { buffer: rawBuf, changed: false };
  const nextRoot = { ...parsed, conversations: nextConvs };
  return { buffer: Buffer.from(`${JSON.stringify(nextRoot, null, 2)}\n`, 'utf8'), changed: true };
}

/**
 * 扫描 `sidecar_data/<plugin>/<panel>/events/*.json`，找出归属被删会话的事件文件。
 * 显式保护 `/fork` 事件（`parentConversationId` 非空且 `nestingDepth === 0` 且自身/根 ID 未命中 `removeSet`）。
 *
 * @param {string} clientRoot
 * @param {Set<string>} removeSet
 * @returns {string[][]} 相对路径段列表
 */
export function findMatchingSidecarEventRelPaths(clientRoot, removeSet) {
  const matched = [];
  const sidecarCheck = resolveNoFollowPath(clientRoot, ['sidecar_data']);
  if (!sidecarCheck.ok || !sidecarCheck.exists || !sidecarCheck.stat?.isDirectory()) {
    return matched;
  }

  let plugins = [];
  try {
    plugins = readdirSync(sidecarCheck.path);
  } catch {
    return matched;
  }

  for (const pluginName of plugins) {
    const pluginCheck = resolveNoFollowPath(clientRoot, ['sidecar_data', pluginName]);
    if (!pluginCheck.ok || !pluginCheck.exists || !pluginCheck.stat?.isDirectory()) continue;
    let panels = [];
    try {
      panels = readdirSync(pluginCheck.path);
    } catch {
      continue;
    }
    for (const panelName of panels) {
      const eventsCheck = resolveNoFollowPath(clientRoot, ['sidecar_data', pluginName, panelName, 'events']);
      if (!eventsCheck.ok || !eventsCheck.exists || !eventsCheck.stat?.isDirectory()) continue;
      let files = [];
      try {
        files = readdirSync(eventsCheck.path);
      } catch {
        continue;
      }
      for (const fileName of files) {
        if (!fileName.toLowerCase().endsWith('.json')) continue;
        const relSegments = ['sidecar_data', pluginName, panelName, 'events', fileName];
        const fileCheck = resolveNoFollowFile(clientRoot, relSegments);
        if (!fileCheck.ok || !fileCheck.exists) continue;
        try {
          const parsed = JSON.parse(readFileSync(fileCheck.path, 'utf8'));
          const convMeta = parsed?.payload?.conversationMetadata;
          const innerMeta = convMeta?.metadata || {};
          const directCid = normalizeSessionUuid(
            convMeta?.conversationId || parsed?.conversationId || parsed?.payload?.conversationId || ''
          );
          const rootCid = normalizeSessionUuid(innerMeta?.rootConversationId || '');
          const parentCid = normalizeSessionUuid(innerMeta?.parentConversationId || '');
          const depth = Number(innerMeta?.nestingDepth || 0);

          if (directCid && removeSet.has(directCid)) {
            matched.push(relSegments);
            continue;
          }
          // 明确保护独立 /fork 会话事件（含多级 /fork 链 A -> B -> C，绝不因共享早期 rootCid 而误删）
          if (depth === 0) {
            continue;
          }
          if (parentCid) {
            if (removeSet.has(parentCid)) {
              matched.push(relSegments);
            }
          } else if (rootCid && removeSet.has(rootCid)) {
            matched.push(relSegments);
          }
        } catch {
          // 忽略非 JSON 或损坏事件文件
        }
      }
    }
  }

  return matched;
}

// ---------------------------------------------------------------------------
// 外部关联清理（app_storage.json + 可选 Electron Cache / Code Cache）
// ---------------------------------------------------------------------------

function cleanupAppStorageFile(appStoragePath, goneIdSet) {
  if (!appStoragePath || !existsSync(appStoragePath) || goneIdSet.size === 0) {
    return { changed: false, removedKeys: 0 };
  }
  const st = lstatSync(appStoragePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    return { changed: false, removedKeys: 0 };
  }
  const parsed = JSON.parse(readFileSync(appStoragePath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { changed: false, removedKeys: 0 };
  }

  let changed = false;
  let removedKeys = 0;
  const next = { ...parsed };

  for (const key of Object.keys(next)) {
    const m = key.match(/^antigravity-multi-conversation-layout-v3-([0-9a-f-]{36})$/i);
    if (m && goneIdSet.has(m[1].toLowerCase())) {
      delete next[key];
      changed = true;
      removedKeys += 1;
    }
  }

  const indexKey = 'antigravity-multi-conversation-layout-v3-index';
  if (typeof next[indexKey] === 'string') {
    try {
      const arr = JSON.parse(next[indexKey]);
      if (Array.isArray(arr)) {
        const filtered = arr.filter((item) => {
          const norm = normalizeSessionUuid(item);
          return !(norm && goneIdSet.has(norm));
        });
        if (filtered.length !== arr.length) {
          next[indexKey] = JSON.stringify(filtered);
          changed = true;
          removedKeys += arr.length - filtered.length;
        }
      }
    } catch {
      // 保留不可解析项
    }
  }

  for (const paneKey of ['aux-pane-session', 'aux-pane-v2-session']) {
    if (typeof next[paneKey] !== 'string') continue;
    try {
      const obj = JSON.parse(next[paneKey]);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      let paneChanged = false;
      if (obj.conversationPanes && typeof obj.conversationPanes === 'object') {
        for (const k of Object.keys(obj.conversationPanes)) {
          const norm = normalizeSessionUuid(k);
          if (norm && goneIdSet.has(norm)) {
            delete obj.conversationPanes[k];
            paneChanged = true;
            removedKeys += 1;
          }
        }
      }
      for (const k of Object.keys(obj)) {
        const norm = normalizeSessionUuid(k);
        if (norm && goneIdSet.has(norm)) {
          delete obj[k];
          paneChanged = true;
          removedKeys += 1;
        }
      }
      if (paneChanged) {
        next[paneKey] = JSON.stringify(obj);
        changed = true;
      }
    } catch {
      // 忽略损坏 JSON 字符串
    }
  }

  if (changed) {
    writeJsonAtomicSync(appStoragePath, next);
  }
  return { changed, removedKeys };
}

export function clearElectronBrowserCachesIfIdle({
  electronAppDataDir = '',
  geminiDir = '',
  runningClients = null,
} = {}) {
  const warnings = [];
  const dir = resolveElectronAppDataDir({
    explicitAppDataDir: electronAppDataDir,
    explicitGeminiDir: geminiDir,
  });
  if (!dir || !existsSync(dir)) return { clearedDirs: 0, warnings };
  const running = runningClients || detectRunningClients();
  if (!running.checked || running.desktop) {
    warnings.push('browser_cache_skipped_desktop_running');
    return { clearedDirs: 0, warnings };
  }
  const clearedDirs = clearElectronBrowserCaches(dir, warnings);
  return { clearedDirs, warnings };
}

function clearElectronBrowserCaches(electronAppDataDir, warnings) {
  let clearedDirs = 0;
  for (const subName of ['Cache', 'Code Cache']) {
    const check = resolveNoFollowPath(electronAppDataDir, [subName]);
    if (!check.ok || !check.exists || !check.stat?.isDirectory()) continue;
    try {
      rmSync(check.path, { recursive: true, force: true });
      clearedDirs += 1;
    } catch (err) {
      warnings.push(`browser_cache_clear_failed(${subName}): ${err?.message || 'unknown'}`);
    }
  }
  return clearedDirs;
}

export function executeExternalReceipt(receipt, options = {}) {
  const warnings = [];
  if (!receipt || typeof receipt !== 'object') {
    return { warnings, appStorageCleaned: false, clearedCacheDirs: 0, deferred: false };
  }

  const rawGeminiDir = options.geminiDir || receipt.geminiDir || '';
  const geminiDir = resolveGeminiDir(rawGeminiDir);
  const backupDir = resolveMigrationBackupRoot(options.backupDir || receipt.backupDir || '', rawGeminiDir);
  const electronAppDataDir = resolveElectronAppDataDir({
    explicitAppDataDir: options.electronAppDataDir || receipt.electronAppDataDir || '',
    explicitGeminiDir: rawGeminiDir,
  });
  const targetIds = Array.isArray(receipt.targetIds)
    ? receipt.targetIds.map((id) => normalizeSessionUuid(id)).filter(Boolean)
    : [];

  if (!electronAppDataDir || !existsSync(electronAppDataDir)) {
    return { warnings, appStorageCleaned: false, clearedCacheDirs: 0, deferred: false };
  }
  if (targetIds.length === 0 && !receipt.clearBrowserCache) {
    return { warnings, appStorageCleaned: false, clearedCacheDirs: 0, deferred: false };
  }

  // 严禁在桌面端 Electron 正在运行时覆写其内存持有的 app_storage.json 或删除浏览器缓存；
  // 保留 .um-clean-extras-*.json 收据，待桌面端退出后由 recoverPendingCleanups 自动补完。
  const running = options.runningClients || detectRunningClients(options);
  if (!running.checked || running.desktop) {
    if (receipt.clearBrowserCache) {
      warnings.push('browser_cache_skipped_desktop_running');
    }
    return { warnings, appStorageCleaned: false, clearedCacheDirs: 0, deferred: true };
  }

  let appStorageCleaned = false;
  if (targetIds.length > 0) {
    const liveAcrossAll = collectAllStoresLiveIds({ geminiDir, backupDir });
    const completelyGone = new Set(targetIds.filter((id) => !liveAcrossAll.has(id)));
    if (completelyGone.size > 0) {
      const storageCheck = resolveNoFollowFile(electronAppDataDir, ['app_storage.json']);
      if (storageCheck.ok && storageCheck.exists) {
        try {
          const res = cleanupAppStorageFile(storageCheck.path, completelyGone);
          appStorageCleaned = res.changed;
        } catch (err) {
          warnings.push(`app_storage_cleanup_failed: ${err?.message || 'unknown'}`);
        }
      }
    }
  }

  let clearedCacheDirs = 0;
  if (receipt.clearBrowserCache) {
    clearedCacheDirs = clearElectronBrowserCaches(electronAppDataDir, warnings);
  }

  return { warnings, appStorageCleaned, clearedCacheDirs, deferred: false };
}
