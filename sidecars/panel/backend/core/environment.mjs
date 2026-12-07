/** @fileoverview 原数据目录、LS 端点和配额摘要状态；保留原解析与初始化顺序。 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HERE, resolveBridgeLeaseFilePath, resolveSharedGeminiBaseDir, resolveSharedSidecarDataDir } from './paths.mjs';

function resolveGeminiBaseDir(env = process.env, homeDir = homedir()) {
  return resolveSharedGeminiBaseDir(env, homeDir);
}

function dedupeDirCandidates(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item || '').trim();
    if (!clean) continue;
    const key =
      process.platform === 'win32'
        ? clean.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
        : clean.replace(/\/+$/, '') || '/';
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function resolveProductDataRoots() {
  const geminiBase = resolveGeminiBaseDir();
  const explicitAppDir = String(
    process.env.USAGE_MONITOR_APP_DATA_DIR || process.env.ANTIGRAVITY_APP_DATA_DIR || ''
  ).trim();
  const customRoot = explicitAppDir
    ? /[\\/]|^[a-zA-Z]:/.test(explicitAppDir)
      ? explicitAppDir
      : join(geminiBase, explicitAppDir)
    : '';
  return dedupeDirCandidates([
    customRoot,
    join(geminiBase, 'antigravity'),
    join(geminiBase, 'antigravity-cli'),
    join(geminiBase, 'antigravity-ide'),
    join(geminiBase, 'antigravity-idea'),
  ]);
}

/**
 * 插件持久化数据目录（默认由 Antigravity 宿主注入 `~/.gemini/antigravity/sidecar_data/usage-monitor/panel/data`）。
 * 兼容桌面端、Antigravity IDE 与无头 `agy` CLI（`~/.gemini/antigravity-cli`）：
 * 优先使用已存在的持久化目录，并在缺失 `ANTIGRAVITY_EXECUTABLE_DATA_DIR`（如 MCP `bridge-daemon`）时
 * 优先对齐共享租约中记录的活跃 Sidecar 数据目录（`sidecarDataDir`），彻底避免 2.36.0 下双进程配置分叉。
 */
export function resolveDefaultDataDir(
  env = process.env,
  {
    existsSyncFn = existsSync,
    readFileSyncFn = readFileSync,
    homeDir = homedir(),
    leaseFilePath = '',
    platform = process.platform,
  } = {}
) {
  const explicitDataDir = String(env?.USAGE_MONITOR_DATA_DIR || '').trim();
  if (explicitDataDir) {
    return explicitDataDir;
  }
  if (env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    return String(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR).trim();
  }
  if (String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim() === 'test.invalid') {
    return join(HERE, '.data');
  }
  const sharedSidecarDir = resolveSharedSidecarDataDir({
    env,
    leaseFilePath,
    existsSyncFn,
    readFileSyncFn,
    homeDir,
    platform,
  });
  if (sharedSidecarDir) {
    return sharedSidecarDir;
  }
  const geminiBase = resolveGeminiBaseDir(env, homeDir);
  const antigravityRoot = join(geminiBase, 'antigravity');
  const ideRoot = join(geminiBase, 'antigravity-ide');
  const cliRoot = join(geminiBase, 'antigravity-cli');
  const panelDataDir = join(antigravityRoot, 'sidecar_data', 'usage-monitor', 'panel', 'data');
  const legacyDataDir = join(antigravityRoot, 'sidecar_data', 'usage-monitor', 'data');
  const idePanelDataDir = join(ideRoot, 'sidecar_data', 'usage-monitor', 'panel', 'data');
  const cliPanelDataDir = join(cliRoot, 'sidecar_data', 'usage-monitor', 'panel', 'data');
  const pluginEnvDataDir =
    env?.USAGE_MONITOR_PLUGIN_DATA && !String(env.USAGE_MONITOR_PLUGIN_DATA).includes('${')
      ? String(env.USAGE_MONITOR_PLUGIN_DATA).trim()
      : '';
  if (existsSyncFn(panelDataDir)) return panelDataDir;
  if (existsSyncFn(legacyDataDir)) return legacyDataDir;
  if (pluginEnvDataDir && existsSyncFn(pluginEnvDataDir)) return pluginEnvDataDir;
  if (existsSyncFn(idePanelDataDir)) return idePanelDataDir;
  if (existsSyncFn(cliPanelDataDir)) return cliPanelDataDir;
  if (existsSyncFn(antigravityRoot)) return panelDataDir;
  if (pluginEnvDataDir) return pluginEnvDataDir;
  if (existsSyncFn(ideRoot)) return idePanelDataDir;
  if (existsSyncFn(cliRoot)) return cliPanelDataDir;
  return join(HERE, '.data');
}

export const DATA_DIR = resolveDefaultDataDir();
export const SHARED_BRIDGE_LEASE_FILE = resolveBridgeLeaseFilePath({ dataDir: DATA_DIR });
export const SETTINGS_FILE = join(DATA_DIR, 'settings.json');
export const CACHE_FILE = join(DATA_DIR, 'trajectory_usage_cache.json');
export const TRAJECTORY_DB_FILE = join(DATA_DIR, 'trajectory_store.sqlite');
export const REMOTE_CATALOG_CACHE_FILE = join(DATA_DIR, 'remote_pricing_cache.json');
export const FX_RATES_CACHE_FILE = join(DATA_DIR, 'fx_rates_cache.json');
export const CLI_STATUS_SNAPSHOT_FILE = join(DATA_DIR, 'cli-status-snapshot.json');
export const CLI_QUOTA_FALLBACK_CACHE_FILE = join(DATA_DIR, 'cli_quota_fallback_cache.json');
export const SESSION_QUOTA_LEDGER_FILE = join(DATA_DIR, 'session_quota_ledger.json');
export const QUOTA_RESERVATION_STATE_FILE = join(DATA_DIR, 'quota_reservation_state.json');
export const SAFETY_MONITOR_STATE_FILE = join(DATA_DIR, 'safety_monitor_state.json');
export const ACCOUNT_QUOTA_HISTORY_FILE = join(DATA_DIR, 'account_quota_history.json');
export const NETWORK_PROXY_RELAUNCH_STATE_FILE = join(DATA_DIR, 'network-proxy-relaunch-state.json');
export const DEEP_STATS_COVERAGE_MEMO_FILE = join(DATA_DIR, 'deep_stats_coverage_memo.json');

/**
 * 本地对话记录目录、脑图日志目录、守护发现目录与跨端深层统计缓存路径候选列表（联合覆盖 Desktop / CLI / IDE）。
 */
export const PRODUCT_DATA_ROOTS = resolveProductDataRoots();
export const CONVERSATION_DIRS = PRODUCT_DATA_ROOTS.map((root) => join(root, 'conversations'));
export const BRAIN_DIRS = PRODUCT_DATA_ROOTS.map((root) => join(root, 'brain'));
export const ANNOTATION_DIRS = PRODUCT_DATA_ROOTS.map((root) => join(root, 'annotations'));
export const DAEMON_DIRS = dedupeDirCandidates([
  join(resolveGeminiBaseDir(), 'antigravity-cli', 'daemon'),
  ...PRODUCT_DATA_ROOTS.map((root) => join(root, 'daemon')),
]);
export const CONVERSATIONS_DIR = CONVERSATION_DIRS[0];
export const BRAIN_DIR = BRAIN_DIRS[0];
export const DEEP_STATS_CACHE_CANDIDATES = dedupeDirCandidates([
  join(resolveGeminiBaseDir(), 'antigravity-ide', 'brain', '.deep_stats_cache.json'),
  join(resolveGeminiBaseDir(), 'antigravity-cli', 'brain', '.deep_stats_cache.json'),
  join(resolveGeminiBaseDir(), 'antigravity', 'brain', '.deep_stats_cache.json'),
  join(resolveGeminiBaseDir(), 'antigravity-idea', 'brain', '.deep_stats_cache.json'),
  ...BRAIN_DIRS.map((dir) => join(dir, '.deep_stats_cache.json')),
]);

/**
 * Antigravity 本地 Language Server Connect RPC 端点与鉴权 Token（支持环境变量静态注入与进程/守护文件动态发现）。
 */
const rawLsAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
const LS_PROTOCOL = /^https:\/\//i.test(rawLsAddr) ? 'https' : 'http';
export const LS_ADDR = rawLsAddr.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
export const LS_BASE_URL = LS_ADDR ? `${LS_PROTOCOL}://${LS_ADDR}` : '';
export const CSRF_TOKEN =
  process.env.ANTIGRAVITY_CSRF_TOKEN || process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN;

export const lsRuntimeEndpoint = {
  addr: LS_ADDR,
  baseUrl: LS_BASE_URL,
  csrfToken: CSRF_TOKEN || '',
  isDynamic: false,
};

/**
 * 动态更新运行时 Language Server / Hub RPC 连接端点与 CSRF 令牌。
 *
 * @param {string} nextAddr
 * @param {string} nextCsrfToken
 * @param {{ isDynamic?: boolean }} [opts]
 */
export function setLsRuntimeEndpoint(nextAddr, nextCsrfToken, { isDynamic = true } = {}) {
  const raw = String(nextAddr || '').trim();
  const proto = /^https:\/\//i.test(raw) ? 'https' : 'http';
  const cleanAddr = raw.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  lsRuntimeEndpoint.addr = cleanAddr;
  lsRuntimeEndpoint.baseUrl = cleanAddr ? `${proto}://${cleanAddr}` : '';
  lsRuntimeEndpoint.csrfToken = String(nextCsrfToken || '').trim();
  lsRuntimeEndpoint.isDynamic = Boolean(cleanAddr && isDynamic);
}

/** 官方配额摘要 10 秒短期缓存与失败退避冷却记录。 */
export const quotaSummaryCache = {
  ts: 0,
  lastAttemptTs: 0,
  accountName: '',
  accountGeneration: 0,
  data: null,
  error: null,
};
