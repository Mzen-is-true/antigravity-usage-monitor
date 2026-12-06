/** @fileoverview 安装资源路径、共享桥接租约和宿主路径解析；不初始化用户数据。 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** backend/core 向上两层为 panel；VM 传入的 main.mjs 已位于 panel。 */
const rawModuleDir = dirname(fileURLToPath(import.meta.url));
export const HERE = /[\\/]backend[\\/]core$/i.test(rawModuleDir)
  ? dirname(dirname(rawModuleDir))
  : rawModuleDir;
export const PLUGIN_ROOT = dirname(dirname(HERE));
export const PLUGIN_MANIFEST_FILE = join(PLUGIN_ROOT, 'plugin.json');
export const LOCAL_CATALOG_FILE = join(PLUGIN_ROOT, 'pricing-catalog.json');
export const ACCOUNT_CREDENTIALS_SCRIPT_FILE = join(HERE, 'backend', 'accounts', 'account-credentials.ps1');
export const ACCOUNT_SWITCH_POSIX_WORKER_FILE = join(HERE, 'backend', 'runtime', 'account-switch-posix-worker.mjs');
export const SESSION_PAGE_WORKER_FILE = join(HERE, 'backend', 'runtime', 'session-page-worker.mjs');
export const WINDOWS_SHORTCUT_SCRIPT_FILE = join(HERE, 'backend', 'launcher', 'windows-shortcut-provision.ps1');

/**
 * @fileoverview 轻量级跨进程桥接租约与活跃 Sidecar 数据目录定位工具 (`bridge-paths.mjs`).
 *
 * 零重型依赖（仅使用 Node 内置模块），供 `config.mjs`、`bridge/controller.mjs`、
 * `host/theme-store.mjs`、`http-helpers.mjs` 与 `mcp-entry.mjs` 共享同一事实源：
 * 1. 将 `window-bridge-lease.json` 存放于脱离 `DATA_DIR` 的用户级共享路径（按 `ANTIGRAVITY_GEMINI_DIR`
 *    / `homedir()` 哈希隔离于 `os.tmpdir()`），避免 Antigravity 2.36.0 下 Sidecar 与 MCP 守护进程
 *    因 `DATA_DIR` 解析不一致而看不到彼此租约、引发双 Leader 争抢顶栏胶囊；
 * 2. 在共享租约中记录并读取活跃 Sidecar 的 `sidecarDataDir`，使未获宿主注入
 *    `ANTIGRAVITY_EXECUTABLE_DATA_DIR` 的 MCP `bridge-daemon` 自动对齐至同一份 `settings.json` 与缓存目录。
 */

export function resolveSharedGeminiBaseDir(env = process.env, homeDir = homedir()) {
  const envGemini = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim();
  return envGemini || join(homeDir, '.gemini');
}

function normalizeScopeKey(dirPath, platform = process.platform) {
  const clean = String(dirPath || '').trim();
  if (!clean) return '';
  return platform === 'win32'
    ? clean.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
    : clean.replace(/\/+$/, '') || '/';
}

/**
 * 解析脱离 `DATA_DIR` 的跨进程共享桥接租约路径。
 * - 显式配置 `USAGE_MONITOR_BRIDGE_LEASE_FILE` 时直接采用；
 * - 测试沙箱（`ANTIGRAVITY_LS_ADDRESS=test.invalid`）维持 `DATA_DIR/window-bridge-lease.json` 隔离；
 * - 生产环境按规范化的 `ANTIGRAVITY_GEMINI_DIR` 计算 12 位 SHA-256 哈希落于 `os.tmpdir()`，
 *   确保同用户同环境下的 Sidecar 与 MCP `bridge-daemon` 永远读写同一份租约文件。
 *
 * @param {object} [options]
 * @returns {string}
 */
export function resolveBridgeLeaseFilePath({
  env = process.env,
  dataDir = '',
  tmpDir = tmpdir(),
  homeDir = homedir(),
  platform = process.platform,
} = {}) {
  const explicitLease = String(env?.USAGE_MONITOR_BRIDGE_LEASE_FILE || '').trim();
  if (explicitLease) {
    return explicitLease;
  }
  if (String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim() === 'test.invalid') {
    const cleanDataDir = String(dataDir || '').trim();
    return cleanDataDir ? join(cleanDataDir, 'window-bridge-lease.json') : '';
  }
  const geminiBase = resolveSharedGeminiBaseDir(env, homeDir);
  const scopeKey = normalizeScopeKey(geminiBase, platform) || 'default';
  const scopeHash = createHash('sha256').update(scopeKey).digest('hex').slice(0, 12);
  return join(tmpDir, `antigravity-usage-monitor-lease-${scopeHash}.json`);
}

/**
 * 静默读取并解析桥接租约 JSON；文件缺失或损坏时返回 `null`。
 *
 * @param {string} leaseFilePath
 * @param {{ existsSyncFn?: typeof existsSync, readFileSyncFn?: typeof readFileSync }} [options]
 * @returns {Record<string, any> | null}
 */
export function readBridgeLeaseSync(
  leaseFilePath,
  { existsSyncFn = existsSync, readFileSyncFn = readFileSync } = {}
) {
  try {
    if (!leaseFilePath || !existsSyncFn(leaseFilePath)) return null;
    const parsed = JSON.parse(readFileSyncFn(leaseFilePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 从共享桥接租约中提取活跃 Sidecar 记录的持久化数据目录（`sidecarDataDir`）。
 * 仅当目录字符串有效且实际存在于磁盘时返回，供 MCP 进程在缺少 `ANTIGRAVITY_EXECUTABLE_DATA_DIR` 时对齐目录。
 *
 * @param {object} [options]
 * @returns {string}
 */
export function resolveSharedSidecarDataDir({
  env = process.env,
  leaseFilePath = '',
  existsSyncFn = existsSync,
  readFileSyncFn = readFileSync,
  tmpDir = tmpdir(),
  homeDir = homedir(),
  platform = process.platform,
} = {}) {
  if (String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim() === 'test.invalid' && !leaseFilePath) {
    return '';
  }
  const targetLease =
    String(leaseFilePath || '').trim() ||
    resolveBridgeLeaseFilePath({ env, tmpDir, homeDir, platform });
  const lease = readBridgeLeaseSync(targetLease, { existsSyncFn, readFileSyncFn });
  if (!lease) return '';
  const candidate = String(
    lease.sidecarDataDir || (lease.role === 'sidecar' ? lease.dataDir : '') || ''
  ).trim();
  if (!candidate) return '';
  try {
    return existsSyncFn(candidate) ? candidate : '';
  } catch {
    return '';
  }
}

/**
 * @fileoverview Cross-platform Antigravity host & Usage Monitor path resolver (`host-paths.mjs`).
 *
 * Single source of truth for OS-specific Desktop app-data, Electron log directories,
 * `app_storage.json`, `DevToolsActivePort`, and Usage Monitor vault base directories.
 * Pure path computation only (zero filesystem I/O, zero side effects).
 */

function pushUniquePath(out, seen, rawPath) {
  const clean = String(rawPath || '').trim();
  if (clean && !seen.has(clean)) {
    seen.add(clean);
    out.push(clean);
  }
}

function resolveWindowsAppDataDir(env, homeDir) {
  const fromEnv = String(env?.APPDATA || '').trim();
  if (fromEnv) return fromEnv;
  const home = String(homeDir || '').trim();
  return home ? join(home, 'AppData', 'Roaming') : '';
}

function resolveWindowsLocalAppDataDir(env, homeDir) {
  const fromEnv = String(env?.LOCALAPPDATA || '').trim();
  if (fromEnv) return fromEnv;
  const home = String(homeDir || '').trim();
  return home ? join(home, 'AppData', 'Local') : '';
}

function resolveLinuxConfigHome(env, homeDir) {
  const fromEnv = String(env?.XDG_CONFIG_HOME || '').trim();
  if (fromEnv) return fromEnv;
  const home = String(homeDir || '').trim();
  return home ? join(home, '.config') : '';
}

function resolveLinuxDataHome(env, homeDir) {
  const fromEnv = String(env?.XDG_DATA_HOME || '').trim();
  if (fromEnv) return fromEnv;
  const home = String(homeDir || '').trim();
  return home ? join(home, '.local', 'share') : '';
}

/**
 * Resolves the `~/.gemini` base directory (honoring `ANTIGRAVITY_GEMINI_DIR`).
 */
export function resolveAntigravityGeminiDir({
  env = process.env,
  homeDir = homedir(),
} = {}) {
  const override = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim();
  if (override) return override;
  const home = String(homeDir || '').trim();
  return home ? join(home, '.gemini') : '';
}

/**
 * Resolves the primary Antigravity Desktop Electron userData / AppData directory.
 *
 * - Windows: `%APPDATA%\Antigravity`
 * - macOS:   `~/Library/Application Support/Antigravity`
 * - Linux:   `${XDG_CONFIG_HOME:-~/.config}/Antigravity`
 */
export function getAntigravityDesktopAppDataDir({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
} = {}) {
  const home = String(homeDir || '').trim();
  if (platform === 'win32') {
    const appData = resolveWindowsAppDataDir(env, home);
    return appData ? join(appData, 'Antigravity') : '';
  }
  if (platform === 'darwin') {
    return home ? join(home, 'Library', 'Application Support', 'Antigravity') : '';
  }
  const configHome = resolveLinuxConfigHome(env, home);
  return configHome ? join(configHome, 'Antigravity') : '';
}

/**
 * Resolves candidate Antigravity Desktop log directories in priority order.
 *
 * On macOS (`darwin`), Electron's `app.getPath('logs')` writes to
 * `~/Library/Logs/Antigravity` rather than `~/Library/Application Support/Antigravity/logs`.
 * The `Library/Logs` directory is always checked first, with `Application Support/.../logs`
 * retained as a fallback for older builds or user-created symlinks.
 */
export function getAntigravityDesktopLogDirs({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  includeLocalAppData = false,
  includeLegacyGemini = false,
} = {}) {
  const out = [];
  const seen = new Set();
  const home = String(homeDir || '').trim();

  if (platform === 'win32') {
    const appData = resolveWindowsAppDataDir(env, home);
    if (appData) pushUniquePath(out, seen, join(appData, 'Antigravity', 'logs'));
    if (includeLocalAppData) {
      const localAppData = resolveWindowsLocalAppDataDir(env, home);
      if (localAppData) pushUniquePath(out, seen, join(localAppData, 'Antigravity', 'logs'));
    }
  } else if (platform === 'darwin') {
    if (home) {
      pushUniquePath(out, seen, join(home, 'Library', 'Logs', 'Antigravity'));
      pushUniquePath(out, seen, join(home, 'Library', 'Application Support', 'Antigravity', 'logs'));
    }
  } else {
    const configHome = resolveLinuxConfigHome(env, home);
    if (configHome) pushUniquePath(out, seen, join(configHome, 'Antigravity', 'logs'));
  }

  if (includeLegacyGemini) {
    const geminiDir = resolveAntigravityGeminiDir({ env, homeDir: home });
    if (geminiDir) pushUniquePath(out, seen, join(geminiDir, 'antigravity', 'logs'));
  }

  return out;
}

/**
 * Resolves candidate Desktop `language_server.log` file paths in priority order.
 */
export function getAntigravityDesktopLogFiles({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  logFileName = 'language_server.log',
} = {}) {
  return getAntigravityDesktopLogDirs({
    env,
    platform,
    homeDir,
    includeLocalAppData: false,
    includeLegacyGemini: false,
  }).map((dir) => join(dir, logFileName));
}

/**
 * Resolves candidate Antigravity `app_storage.json` paths across Windows, macOS, Linux, and WSL2.
 */
export function getAntigravityAppStoragePaths({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  wslMode = false,
  wslWindowsAppDataPosix = '',
} = {}) {
  const out = [];
  const seen = new Set();
  const home = String(homeDir || '').trim();

  if (env?.ANTIGRAVITY_USER_DATA_DIR) {
    pushUniquePath(out, seen, join(env.ANTIGRAVITY_USER_DATA_DIR, 'app_storage.json'));
  }
  if (platform === 'win32') {
    const appData = resolveWindowsAppDataDir(env, home);
    if (appData) {
      pushUniquePath(out, seen, join(appData, 'Antigravity', 'app_storage.json'));
      pushUniquePath(out, seen, join(appData, 'Antigravity IDE', 'app_storage.json'));
    }
    return out;
  }
  if (platform === 'darwin') {
    if (home) {
      pushUniquePath(
        out,
        seen,
        join(home, 'Library', 'Application Support', 'Antigravity', 'app_storage.json')
      );
      pushUniquePath(
        out,
        seen,
        join(home, 'Library', 'Application Support', 'Antigravity IDE', 'app_storage.json')
      );
    }
    return out;
  }
  if (wslMode && wslWindowsAppDataPosix) {
    const cleanPosix = String(wslWindowsAppDataPosix).replace(/\/+$/, '');
    pushUniquePath(out, seen, `${cleanPosix}/Antigravity/app_storage.json`);
    pushUniquePath(out, seen, `${cleanPosix}/Antigravity IDE/app_storage.json`);
  }
  const configHome = resolveLinuxConfigHome(env, home);
  if (configHome) {
    pushUniquePath(out, seen, join(configHome, 'Antigravity', 'app_storage.json'));
    pushUniquePath(out, seen, join(configHome, 'antigravity', 'app_storage.json'));
    pushUniquePath(out, seen, join(configHome, 'Antigravity IDE', 'app_storage.json'));
  }
  return out;
}

/**
 * Resolves static candidate `DevToolsActivePort` paths for Antigravity Desktop / IDE.
 * Dynamic Linux Flatpak / Snap directory scans remain in `bridge/targets.mjs` to keep this
 * module strictly I/O-free.
 */
export function getAntigravityDevToolsPortPaths({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
} = {}) {
  const out = [];
  const seen = new Set();
  const home = String(homeDir || '').trim();
  const portableRoot = String(env?.VSCODE_PORTABLE || '').trim();

  if (platform === 'win32') {
    const appData = resolveWindowsAppDataDir(env, home);
    const localAppData = resolveWindowsLocalAppDataDir(env, home);
    if (appData) pushUniquePath(out, seen, join(appData, 'Antigravity', 'DevToolsActivePort'));
    if (localAppData) pushUniquePath(out, seen, join(localAppData, 'Antigravity', 'DevToolsActivePort'));
    if (appData) pushUniquePath(out, seen, join(appData, 'Antigravity IDE', 'DevToolsActivePort'));
    if (localAppData) {
      pushUniquePath(out, seen, join(localAppData, 'Antigravity IDE', 'DevToolsActivePort'));
    }
    if (portableRoot) pushUniquePath(out, seen, join(portableRoot, 'user-data', 'DevToolsActivePort'));
    return out;
  }

  if (platform === 'darwin') {
    if (home) {
      pushUniquePath(
        out,
        seen,
        join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort')
      );
      pushUniquePath(
        out,
        seen,
        join(home, 'Library', 'Application Support', 'Antigravity IDE', 'DevToolsActivePort')
      );
      pushUniquePath(
        out,
        seen,
        join(home, 'Library', 'Application Support', 'antigravity', 'DevToolsActivePort')
      );
      pushUniquePath(
        out,
        seen,
        join(home, 'Library', 'Application Support', 'antigravity-ide', 'DevToolsActivePort')
      );
      pushUniquePath(out, seen, join(home, '.config', 'Antigravity', 'DevToolsActivePort'));
      pushUniquePath(out, seen, join(home, '.config', 'Antigravity IDE', 'DevToolsActivePort'));
    }
    if (portableRoot) pushUniquePath(out, seen, join(portableRoot, 'user-data', 'DevToolsActivePort'));
    return out;
  }

  const defaultConfigHome = home ? join(home, '.config') : '';
  const configHome = resolveLinuxConfigHome(env, home);
  if (configHome) {
    pushUniquePath(out, seen, join(configHome, 'Antigravity', 'DevToolsActivePort'));
    pushUniquePath(out, seen, join(configHome, 'Antigravity IDE', 'DevToolsActivePort'));
    pushUniquePath(out, seen, join(configHome, 'antigravity', 'DevToolsActivePort'));
    pushUniquePath(out, seen, join(configHome, 'antigravity-ide', 'DevToolsActivePort'));
  }
  if (defaultConfigHome && configHome !== defaultConfigHome) {
    pushUniquePath(out, seen, join(defaultConfigHome, 'Antigravity', 'DevToolsActivePort'));
    pushUniquePath(out, seen, join(defaultConfigHome, 'Antigravity IDE', 'DevToolsActivePort'));
    pushUniquePath(out, seen, join(defaultConfigHome, 'antigravity', 'DevToolsActivePort'));
    pushUniquePath(out, seen, join(defaultConfigHome, 'antigravity-ide', 'DevToolsActivePort'));
  }
  if (portableRoot) pushUniquePath(out, seen, join(portableRoot, 'user-data', 'DevToolsActivePort'));
  return out;
}

/**
 * Resolves the Antigravity Usage Monitor account-vault base directory.
 *
 * - Override: `USAGE_MONITOR_VAULT_DIR`
 * - Windows:  `%LOCALAPPDATA%\AntigravityUsageMonitor`
 * - macOS:    `~/Library/Application Support/AntigravityUsageMonitor`
 * - Linux:    `${XDG_DATA_HOME:-~/.local/share}/AntigravityUsageMonitor`
 */
export function getUsageMonitorVaultBaseDir({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
} = {}) {
  const customDir = String(env?.USAGE_MONITOR_VAULT_DIR || '').trim();
  if (customDir) return customDir;
  const home = String(homeDir || '').trim();
  if (platform === 'darwin') {
    return home ? join(home, 'Library', 'Application Support', 'AntigravityUsageMonitor') : '';
  }
  if (platform === 'win32') {
    const localAppData = resolveWindowsLocalAppDataDir(env, home);
    return localAppData ? join(localAppData, 'AntigravityUsageMonitor') : '';
  }
  const dataHome = resolveLinuxDataHome(env, home);
  return dataHome ? join(dataHome, 'AntigravityUsageMonitor') : '';
}

/**
 * Canonicalizes a script path for direct-entry comparison (`process.argv[1]` vs `import.meta.url`).
 *
 * Resolves Windows junctions, directory/file symlinks, POSIX symlinks, 8.3 short names, and
 * Windows drive/path casing via `realpathSync.native` -> `realpathSync` -> `resolve`, so plugins
 * installed under symlinked/junctioned `~/.gemini/config/plugins/usage-monitor` launch reliably.
 *
 * @param {string} rawPath
 * @param {{
 *   platform?: string,
 *   realpathSyncFn?: ((p: string) => string) & { native?: (p: string) => string },
 *   resolveFn?: (p: string) => string,
 * }} [options]
 * @returns {string}
 */
export function canonicalizeEntryPointPath(
  rawPath,
  {
    platform = process.platform,
    realpathSyncFn = typeof realpathSync === 'function' ? realpathSync : null,
    resolveFn = typeof resolve === 'function' ? resolve : null,
  } = {}
) {
  const clean = String(rawPath || '').trim();
  if (!clean) return '';
  let resolved = '';
  const nativeRealpath =
    typeof realpathSyncFn?.native === 'function' ? realpathSyncFn.native : null;
  if (nativeRealpath) {
    try {
      resolved = nativeRealpath(clean);
    } catch {
      resolved = '';
    }
  }
  if (!resolved && typeof realpathSyncFn === 'function') {
    try {
      resolved = realpathSyncFn(clean);
    } catch {
      resolved = '';
    }
  }
  if (!resolved) {
    resolved = typeof resolveFn === 'function' ? resolveFn(clean) : clean;
  }
  if (platform === 'win32') {
    let winResolved = String(resolved || '');
    if (/^\\\\\?\\UNC\\/i.test(winResolved)) {
      winResolved = `\\\\${winResolved.slice(8)}`;
    } else if (/^\\\\\?\\[A-Za-z]:/.test(winResolved)) {
      winResolved = winResolved.slice(4);
    }
    return winResolved.replace(/\//g, '\\').toLowerCase();
  }
  return String(resolved || '');
}

/**
 * Returns true when the current ESM module was directly invoked as `process.argv[1]`,
 * remaining resilient to Windows junctions, symlinks, relative paths, and casing differences.
 *
 * @param {string | URL} moduleUrl
 * @param {string} [argv1=process.argv[1]]
 * @param {{
 *   platform?: string,
 *   realpathSyncFn?: ((p: string) => string) & { native?: (p: string) => string },
 *   resolveFn?: (p: string) => string,
 *   env?: Record<string, string | undefined>,
 *   logError?: (message: string) => void,
 * }} [options]
 * @returns {boolean}
 */
export function isDirectEntryScript(moduleUrl, argv1 = process.argv[1], options = {}) {
  const rawArgv = String(argv1 || '').trim();
  if (!rawArgv || !moduleUrl) return false;
  let modulePath = '';
  try {
    modulePath =
      typeof moduleUrl === 'string' && !moduleUrl.startsWith('file:')
        ? moduleUrl
        : fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
  const invokedCanonical = canonicalizeEntryPointPath(rawArgv, options);
  const moduleCanonical = canonicalizeEntryPointPath(modulePath, options);
  const matched = Boolean(invokedCanonical && invokedCanonical === moduleCanonical);
  const env = options?.env ?? process?.env;
  if (!matched && env?.USAGE_MONITOR_DEBUG_ENTRY === '1') {
    const logger = typeof options?.logError === 'function' ? options.logError : console.error;
    logger(
      `[usage-monitor] Entry guard skipped: argv1="${rawArgv}" (${invokedCanonical}) !== module="${modulePath}" (${moduleCanonical})`
    );
  }
  return matched;
}
