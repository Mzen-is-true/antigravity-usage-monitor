/** @fileoverview 运行时代码版本计算。 */

import { existsSync, readdirSync, statSync, watch } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { HERE, LOCAL_CATALOG_FILE } from './paths.mjs';

const RUNTIME_CODE_VERSION_TTL_MS = 30_000;
let cachedRuntimeCodeVersion = '';
let cachedRuntimeCodeVersionExpiresAt = 0;
let runtimeCodeVersionDirty = true;
const runtimeCodeWatchers = new Map();
const runtimeCodeExcludedDirectories = new Set(['data', 'test', 'src', 'node_modules', 'dist', 'plan']);

function isRuntimeCodeWatchEvent(dir, eventType, filename) {
  if (!filename) return true;
  const name = basename(String(filename));
  if (dir === dirname(LOCAL_CATALOG_FILE) && dir !== HERE) {
    return name === basename(LOCAL_CATALOG_FILE);
  }
  if (name.startsWith('.') || runtimeCodeExcludedDirectories.has(name)) return false;
  const isCodeFile = name.endsWith('.mjs') || name.endsWith('.js') || name === 'styles.css';
  if (dir === HERE) return isCodeFile || name === 'shared' || name === 'backend';
  return isCodeFile || (eventType === 'rename' && !/\.(?:ps1|json|tmp|bak|sqlite|md)$/i.test(name));
}

function closeRuntimeCodeWatcher(dir, watcher) {
  try {
    watcher.close();
  } catch {
    // 忽略已关闭或被替换的目录监听
  }
  runtimeCodeWatchers.delete(dir);
}

function refreshRuntimeCodeWatchers(directories) {
  // 目录原子替换后旧 watcher 可能仍绑定原 inode，重算时刷新整个监听集合。
  for (const [dir, watcher] of runtimeCodeWatchers) closeRuntimeCodeWatcher(dir, watcher);
  if (typeof watch !== 'function') return;
  for (const dir of directories) {
    try {
      const watcher = watch(dir, { persistent: false }, (eventType, filename) => {
        if (isRuntimeCodeWatchEvent(dir, eventType, filename)) runtimeCodeVersionDirty = true;
      });
      runtimeCodeWatchers.set(dir, watcher);
      watcher.unref?.();
      watcher.on('error', () => {
        if (runtimeCodeWatchers.get(dir) !== watcher) return;
        closeRuntimeCodeWatcher(dir, watcher);
        runtimeCodeVersionDirty = true;
      });
    } catch {
      // 不支持监听或目录正在替换时，仍由原版本调用的 TTL 重算覆盖
    }
  }
}

function collectRuntimeCodeCandidates(dir, candidates, directories) {
  try {
    if (!existsSync(dir)) return;
    const entries = readdirSync(dir, { withFileTypes: true });
    directories.add(dir);
    for (const entry of entries) {
      const target = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !runtimeCodeExcludedDirectories.has(entry.name)) {
          collectRuntimeCodeCandidates(target, candidates, directories);
        }
      } else if (entry.isFile() && (entry.name.endsWith('.mjs') || entry.name.endsWith('.js'))) {
        candidates.push(target);
      }
    }
  } catch {
    // 忽略单个目录列举异常，其余代码候选仍参与版本计算
  }
}

/**
 * 计算前端产物与后端源码文件的最大修改时间戳，用于插件热更新后触发客户端重载。
 * 目录事件只标脏；缓存命中零枚举，30 秒期限和 force 使用真实文件重新计算。
 *
 * @param {{ force?: boolean }} [options={}]
 * @returns {string}
 */
export function computeRuntimeCodeVersion(options = {}) {
  const nowMs = Date.now();
  if (!options?.force && !runtimeCodeVersionDirty && cachedRuntimeCodeVersion && nowMs < cachedRuntimeCodeVersionExpiresAt) {
    return cachedRuntimeCodeVersion;
  }
  let maxMtime = 0;
  const candidates = [
    join(HERE, 'app.js'),
    join(HERE, 'styles.css'),
    join(HERE, 'main.mjs'),
    join(HERE, 'standalone.mjs'),
    join(HERE, 'bridge-daemon.mjs'),
    join(HERE, 'mcp-entry.mjs'),
    join(HERE, 'cli-statusline.mjs'),
    join(HERE, 'cli-usage.mjs'),
    join(HERE, 'cli-usage-hook.mjs'),
    LOCAL_CATALOG_FILE,
  ];
  const directories = new Set([HERE, dirname(LOCAL_CATALOG_FILE)]);
  for (const subDir of ['shared', 'backend']) {
    collectRuntimeCodeCandidates(join(HERE, subDir), candidates, directories);
  }
  candidates.sort();
  let hash = 0x811c9dc5;
  let counted = 0;
  for (const file of candidates) {
    try {
      const st = statSync(file, { throwIfNoEntry: false });
      if (st) {
        const mtime = Math.floor(st.mtimeMs || 0);
        const size = Math.floor(st.size || 0);
        if (mtime > maxMtime) maxMtime = mtime;
        counted += 1;
        const entry = `${file}|${mtime}|${size}`;
        for (let i = 0; i < entry.length; i += 1) {
          hash ^= entry.charCodeAt(i);
          hash = Math.imul(hash, 0x01000193);
        }
      }
    } catch {
      // 忽略单文件 stat 异常
    }
  }
  const digest = (hash >>> 0).toString(16).padStart(8, '0');
  cachedRuntimeCodeVersion = `${maxMtime || nowMs}-${counted}-${digest}`;
  cachedRuntimeCodeVersionExpiresAt = nowMs + RUNTIME_CODE_VERSION_TTL_MS;
  runtimeCodeVersionDirty = false;
  refreshRuntimeCodeWatchers(directories);
  return cachedRuntimeCodeVersion;
}
