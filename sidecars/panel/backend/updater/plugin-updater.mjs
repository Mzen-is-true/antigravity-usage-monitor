/**
 * @fileoverview 云端价格表同步与插件双通道更新器（Git Fast-Forward / Release ZIP 覆盖）。
 *
 * 核心能力与多重防御不变量：
 * 1. `syncCloudCatalog`：定期或手动从 GitHub 主干拉取最新 `pricing-catalog.json`，
 *    经 Schema 与可信域名白名单清洗后落盘至 `DATA_DIR/remote_pricing_cache.json` 并热更新内存价格字典；
 * 2. `performPluginUpdate` 严格执行以下防降级与防损坏门禁：
 *    - 开发仓库自动更新隔离：非 `.gemini/config/plugins/` 目录一律禁止后台自动更新（`dev_repo_auto_disabled`），
 *      且若手动更新撞上正在进行的后台自动检查，等待自动检查结束后再执行手动更新；
 *    - 全量工作区干净度门禁（含未跟踪文件）：执行 `git status --porcelain`（不带 `--untracked-files=no`），
 *      只要存在任何已修改或未跟踪文件（`??`），立即终止（`dirty_worktree`），绝不执行 `git stash`；
 *    - 分支门禁：仅允许 `main` 或 `release/*` 发布分支执行快进更新（`not_on_main_branch`），防止污染特性分支或游离 HEAD；
 *    - 强制远端版本门禁（Git 通道）：必须且只能从 `git show origin/<branch>:plugin.json` 解析出合法 SemVer，
 *      严禁回退使用缓存的 `cloudSyncState.latestPluginVersion`；仅当 `remoteVersion > previousVersion` 时才继续；
 *    - 提交拓扑与核心文件门禁：通过 `git merge-base --is-ancestor HEAD origin/<branch>` 确认本地无分叉提交（`diverged_worktree`）；
 *    - ZIP 通道安全覆盖与多余旧文件裁剪：覆盖前备份关键文件，覆盖后清理新版已删除的旧源码文件，异常回滚时同步删除残留新文件。
 */

import {
  CLOUD_CATALOG_URLS,
  CLOUD_SYNC_RETRY_COOLDOWN_MS,
  CLOUD_SYNC_TTL_MS,
  DEFAULT_ARCHIVE_FALLBACK_URL,
  DEFAULT_DOWNLOAD_URL,
  LEGACY_GITHUB_REPOS,
  OFFICIAL_GITHUB_REPO,
  cloudSyncState,
  compareSemver,
  getCloudStatus,
  isValidSemver,
  pluginUpdateState,
  readInstalledPluginVersion,
  rebuildActiveCatalog,
  sanitizeCatalogPayload,
} from '../pricing/catalog.mjs';
import {
  DATA_DIR,
  LS_ADDR,
  REMOTE_CATALOG_CACHE_FILE,
  lsRuntimeEndpoint,
} from '../core/environment.mjs';
import { PLUGIN_ROOT } from '../core/paths.mjs';
import { basename, dirname, join } from 'node:path';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { execFile } from 'node:child_process';
import { loadJson, saveJson } from '../storage/cache/json-files.mjs';
import { loadSettings } from '../settings/store.mjs';
import {
  MANAGED_PROXY_ENV_KEYS,
  NETWORK_PROXY_MANAGED_ENV_KEY,
  resolveEffectivePluginProxyUrl,
} from '../proxy/system-proxy.mjs';
import { fetchHttpsViaExplicitProxy } from '../proxy/tunnel.mjs';
import { applyOrClearManagedProxyEnv } from '../proxy/host-profile.mjs';

function extractGitRemoteHostname(rawRemoteUrl) {
  const raw = String(rawRemoteUrl || '').trim();
  if (!raw) return 'github.com';
  const scpLike = /^(?:[^@\s]+@)?([A-Za-z0-9.-]+):/.exec(raw);
  if (scpLike && !raw.includes('://')) {
    return scpLike[1];
  }
  try {
    const parsed = new URL(raw);
    return parsed.hostname || 'github.com';
  } catch {
    return 'github.com';
  }
}

async function fetchPluginRemoteViaProxy(url, { headers = {}, timeoutMs = 15000, signal } = {}) {
  const activeAddr = lsRuntimeEndpoint.addr || LS_ADDR;
  if (activeAddr !== 'test.invalid' && String(url || '').startsWith('https://')) {
    const settings = loadSettings();
    const isExplicitManualProxy =
      settings?.developerModeEnabled === true && settings?.networkProxyMode === 'manual';
    let proxyUrl = '';
    try {
      const host = new URL(url).hostname;
      proxyUrl = await resolveEffectivePluginProxyUrl(host, { settings }).catch(() => '');
    } catch {
      proxyUrl = '';
    }
    if (proxyUrl) {
      try {
        return await fetchHttpsViaExplicitProxy(url, {
          proxyUrl,
          headers,
          timeoutMs,
          signal,
        });
      } catch (proxyErr) {
        if (isExplicitManualProxy) {
          throw proxyErr;
        }
        try {
          return await fetch(url, { method: 'GET', headers, signal });
        } catch {
          throw proxyErr;
        }
      }
    }
  }
  return fetch(url, { method: 'GET', headers, signal });
}

async function resolveGitNetworkExecOpts(remoteUrl = '') {
  const activeAddr = lsRuntimeEndpoint.addr || LS_ADDR;
  if (activeAddr === 'test.invalid') return {};
  try {
    const settings = loadSettings();
    const remoteHost = extractGitRemoteHostname(remoteUrl);
    const proxyUrl = await resolveEffectivePluginProxyUrl(remoteHost, { settings }).catch(() => '');
    const hadManagedInEnv = Boolean(String(process.env?.[NETWORK_PROXY_MANAGED_ENV_KEY] || '').trim());
    if (!proxyUrl) {
      if (!hadManagedInEnv) return {};
      const cleanedEnv = { ...process.env };
      applyOrClearManagedProxyEnv(
        cleanedEnv,
        { active: false, clearManaged: true },
        { hadManagedInEnv: true }
      );
      return { env: cleanedEnv };
    }
    const envCopy = { ...process.env };
    const bypass = settings?.networkProxyBypass || 'localhost,127.0.0.1,::1';
    for (const key of MANAGED_PROXY_ENV_KEYS) {
      envCopy[key] = key.toLowerCase() === 'no_proxy' ? bypass : proxyUrl;
    }
    return { env: envCopy };
  } catch {
    return {};
  }
}

/**
 * 以 Promise 形式安全执行外部子进程命令（默认隐藏 Windows 控制台窗口并设置 25 秒超时）。
 *
 * @param {string} cmd 可执行文件名
 * @param {string[]} args 参数列表
 * @param {object} [opts] `execFile` 附加选项
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
function runExecFile(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    if (typeof execFile !== 'function') {
      reject(new Error('execFile unavailable in current environment'));
      return;
    }
    execFile(cmd, args, { windowsHide: true, timeout: 25000, ...opts }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || stdout || err.message || '').trim();
        reject(new Error(detail || err.message));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

let customSidecarRestartHandler = null;

/**
 * 注册自定义运行时热重载回调（例如 `main.mjs` 的 `Worker` 热替换或 `bridge-daemon.mjs` 的平滑退出），
 * 避免直接调用 `process.exit(0)` 导致宿主 `SidecarApp` 固定端口失联。
 *
 * @param {(() => void)|null} handler
 */
export function setSidecarRestartHandler(handler) {
  customSidecarRestartHandler = typeof handler === 'function' ? handler : null;
}

/**
 * 更新完成后调度 Sidecar 运行时热重载（若未注册自定义处理器，则回退平滑退出供父监督器拉起）。
 * 在单元测试环境（`!LS_ADDR || LS_ADDR === 'test.invalid'`）下自动跳过。
 *
 * @param {number} [delayMs=350] 延迟毫秒数，确保当前 HTTP 响应先发回前端
 */
export function scheduleSidecarRestart(delayMs = 350) {
  const activeAddr = lsRuntimeEndpoint.addr || LS_ADDR;
  if (!activeAddr || activeAddr === 'test.invalid') return;
  if (typeof customSidecarRestartHandler === 'function') {
    const fn = customSidecarRestartHandler;
    setTimeout(() => {
      try {
        fn();
      } catch {
        // 忽略自定义热重载回调异常
      }
    }, delayMs);
    return;
  }
  if (typeof process?.exit !== 'function') return;
  setTimeout(() => {
    try {
      process.exit(0);
    } catch {
      // 忽略退出异常
    }
  }, delayMs);
}

/**
 * 在解压后的临时目录中定位包含 `plugin.json` 的插件根目录（兼容顶层平铺或单层子目录包装）。
 *
 * @param {string} extractDir 解压目标目录
 * @returns {string|null}
 */
function locateExtractedPluginRoot(extractDir) {
  if (existsSync(join(extractDir, 'plugin.json'))) return extractDir;
  try {
    for (const name of readdirSync(extractDir)) {
      const sub = join(extractDir, name);
      if (existsSync(join(sub, 'plugin.json'))) {
        return sub;
      }
    }
  } catch {
    // 忽略目录读取错误
  }
  return null;
}

/**
 * `cpSync` 安全过滤函数：严格禁止覆盖 `.git`、`.data`、`node_modules`、`plan` 或临时更新目录。
 *
 * @param {string} srcPath
 * @returns {boolean}
 */
function isSafeCopyPath(srcPath) {
  const name = basename(String(srcPath || '')).toLowerCase();
  if (
    name === '.git' ||
    name === '.data' ||
    name === 'node_modules' ||
    name === 'plan' ||
    name.startsWith('.update-staging-')
  ) {
    return false;
  }
  return true;
}

/**
 * 递归清理 `targetDir` 中在 `referenceDir` 已不存在的多余文件/目录（保护 `.git`/`.data`/`node_modules`/`plan`）。
 * 用于 ZIP 升级后清理旧版废弃源码文件，以及在覆盖中途异常回滚时清除半途写入的新增文件。
 *
 * @param {string} targetDir
 * @param {string} referenceDir
 */
function pruneExtraneousFiles(targetDir, referenceDir) {
  if (!existsSync(targetDir) || !existsSync(referenceDir)) return;
  let names = [];
  try {
    names = readdirSync(targetDir);
  } catch {
    return;
  }
  for (const name of names) {
    const targetChild = join(targetDir, name);
    if (!isSafeCopyPath(targetChild)) continue;
    const refChild = join(referenceDir, name);
    if (!existsSync(refChild)) {
      try {
        rmSync(targetChild, { recursive: true, force: true });
      } catch {
        // 忽略单项删除异常
      }
    } else {
      pruneExtraneousFiles(targetChild, refChild);
    }
  }
}

/**
 * 宿主进程（如 `language_server`）可能监听插件清单或入口文件变更并在毫秒内重启 Sidecar。
 * 将这些触发文件延后至全量文件复制、旧文件裁剪与临时解压产物清理之后再按序落盘（`plugin.json` 置于最后），
 * 防止复制半途被宿主强杀造成文件残缺或跳过旧文件裁剪。
 */
const DEFERRED_UPDATE_TRIGGER_FILES = Object.freeze([
  join('sidecars', 'panel', 'main.mjs'),
  join('sidecars', 'panel', 'sidecar.json'),
  'mcp_config.json',
  'plugin.json',
]);

const STALE_UPDATE_STAGING_MAX_AGE_MS = 2 * 60 * 1000;

function normalizeUpdatePathKey(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/**
 * 安全应用解压后的 ZIP 更新包到 `pluginRoot`：
 * 1. 先全量备份 `pluginRoot` 至 `backupDir`；
 * 2. 先复制除宿主热重载触发文件外的全部文件并执行 `pruneExtraneousFiles` 裁剪废弃旧文件；
 * 3. 在写入触发文件前先移除体积最大的 `bundle.zip` 与 `extracted/`，保留 `backupDir` 保障完整回滚；
 * 4. 最后按序写入触发文件（`plugin.json` 压轴），再清理剩余 `stagingDir`；任意阶段异常自动完整回滚。
 *
 * @param {{
 *   extractedRoot: string,
 *   pluginRoot: string,
 *   backupDir: string,
 *   stagingDir?: string,
 *   zipFile?: string,
 *   extractDir?: string,
 *   onBeforeWriteFile?: (relPath: string) => void,
 * }} opts
 */
export function applyExtractedPluginUpdate({
  extractedRoot,
  pluginRoot,
  backupDir,
  stagingDir = '',
  zipFile = '',
  extractDir = '',
  onBeforeWriteFile = null,
}) {
  const deferredFiles = [];
  for (const rel of DEFERRED_UPDATE_TRIGGER_FILES) {
    const srcPath = join(extractedRoot, rel);
    if (!existsSync(srcPath)) continue;
    deferredFiles.push({
      rel: rel.replace(/\\/g, '/'),
      srcPath,
      srcKey: normalizeUpdatePathKey(srcPath),
      targetPath: join(pluginRoot, rel),
      content: readFileSync(srcPath),
    });
  }
  const deferredSrcKeys = new Set(deferredFiles.map((item) => item.srcKey));

  mkdirSync(backupDir, { recursive: true });
  cpSync(pluginRoot, backupDir, { recursive: true, force: true, filter: isSafeCopyPath });
  try {
    cpSync(extractedRoot, pluginRoot, {
      recursive: true,
      force: true,
      filter: (srcPath) =>
        isSafeCopyPath(srcPath) && !deferredSrcKeys.has(normalizeUpdatePathKey(srcPath)),
    });
    pruneExtraneousFiles(pluginRoot, extractedRoot);

    // 保留 backupDir 支撑触发文件写入期回滚，提前清理大体积压缩包和解压目录以缩短收尾清理耗时
    for (const tempPath of [zipFile, extractDir]) {
      if (!tempPath) continue;
      try {
        rmSync(tempPath, { recursive: true, force: true });
      } catch {
        // 忽略临时清理错误
      }
    }

    for (const item of deferredFiles) {
      if (typeof onBeforeWriteFile === 'function') {
        onBeforeWriteFile(item.rel);
      }
      mkdirSync(dirname(item.targetPath), { recursive: true });
      writeFileSync(item.targetPath, item.content);
    }
  } catch (copyErr) {
    try {
      cpSync(backupDir, pluginRoot, {
        recursive: true,
        force: true,
        filter: isSafeCopyPath,
      });
      pruneExtraneousFiles(pluginRoot, backupDir);
    } catch {
      // 忽略回滚二级异常
    }
    throw copyErr;
  }

  if (stagingDir) {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // 忽略临时目录清理错误（若此时恰好被宿主重启，由新进程启动扫尾清理）
    }
  }
}

/**
 * 清理 `DATA_DIR` 中因跨版本热更新被宿主提前重启而遗留的过期 `.update-staging-*` 目录。
 * 仅清理超过安全宽限期且当前无在途更新的目录，避免误删并发更新进程正在使用的临时目录。
 *
 * @param {{ dataDir?: string, maxAgeMs?: number, nowMs?: number, scheduleFollowUp?: boolean }} [options]
 * @returns {{ removed: string[], deferredDelayMs: number }}
 */
export function cleanupStaleUpdateStagingDirs({
  dataDir = DATA_DIR,
  maxAgeMs = STALE_UPDATE_STAGING_MAX_AGE_MS,
  nowMs = Date.now(),
  scheduleFollowUp = false,
} = {}) {
  const removed = [];
  let minRemainingMs = 0;
  if (pluginUpdateState.isUpdating || !dataDir || !existsSync(dataDir)) {
    return { removed, deferredDelayMs: 0 };
  }
  let names = [];
  try {
    names = readdirSync(dataDir);
  } catch {
    return { removed, deferredDelayMs: 0 };
  }
  for (const name of names) {
    if (!String(name).toLowerCase().startsWith('.update-staging-')) continue;
    const fullPath = join(dataDir, name);
    const tsMatch = /^\.update-staging-(\d+)$/i.exec(name);
    const parsedTs = tsMatch ? Number(tsMatch[1]) : 0;
    let mtimeMs = 0;
    try {
      mtimeMs = Number(statSync(fullPath)?.mtimeMs || 0);
    } catch {
      continue;
    }
    const refMs = Math.max(Number.isFinite(parsedTs) ? parsedTs : 0, mtimeMs);
    const ageMs = nowMs - refMs;
    if (refMs > 0 && ageMs < maxAgeMs) {
      const remaining = Math.max(1000, maxAgeMs - ageMs + 1000);
      minRemainingMs = minRemainingMs > 0 ? Math.min(minRemainingMs, remaining) : remaining;
      continue;
    }
    try {
      rmSync(fullPath, { recursive: true, force: true });
      removed.push(name);
    } catch {
      // 忽略清理异常
    }
  }
  if (scheduleFollowUp && minRemainingMs > 0) {
    const timer = setTimeout(() => {
      cleanupStaleUpdateStagingDirs({ dataDir, maxAgeMs, scheduleFollowUp: false });
    }, minRemainingMs);
    timer.unref?.();
  }
  return { removed, deferredDelayMs: minRemainingMs };
}

/**
 * 若本地 Git 仓库的 `origin` 仍指向已迁移的旧官方仓库地址，返回同协议的新官方仓库地址；
 * 对于非旧官方仓库（如已是新地址或用户自建 Fork）返回空字符串，不做改动。
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function resolveMigratedGitRemoteUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  for (const legacyRepo of LEGACY_GITHUB_REPOS) {
    const escaped = legacyRepo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`^https://github\\.com/${escaped}(?:\\.git)?/?$`, 'i').test(trimmed)) {
      return `https://github.com/${OFFICIAL_GITHUB_REPO}.git`;
    }
    if (new RegExp(`^git@github\\.com:${escaped}(?:\\.git)?/?$`, 'i').test(trimmed)) {
      return `git@github.com:${OFFICIAL_GITHUB_REPO}.git`;
    }
    if (new RegExp(`^ssh://git@github\\.com/${escaped}(?:\\.git)?/?$`, 'i').test(trimmed)) {
      return `ssh://git@github.com/${OFFICIAL_GITHUB_REPO}.git`;
    }
  }
  return '';
}

/**
 * 在真实运行环境下对目标目录的核心 JS 文件执行 `node --check` 语法预检。
 *
 * @param {string} rootDir 插件根目录或解压目录
 */
async function verifyPluginJsSyntax(rootDir) {
  const activeAddr = lsRuntimeEndpoint.addr || LS_ADDR;
  if (!activeAddr || activeAddr === 'test.invalid') return;
  const nodeBin = process?.execPath || 'node';
  const filesToCheck = [
    join(rootDir, 'sidecars', 'panel', 'main.mjs'),
    join(rootDir, 'sidecars', 'panel', 'bridge-daemon.mjs'),
    join(rootDir, 'sidecars', 'panel', 'mcp-entry.mjs'),
    join(rootDir, 'sidecars', 'panel', 'app.js'),
  ];
  for (const file of filesToCheck) {
    if (existsSync(file)) {
      await runExecFile(nodeBin, ['--check', file]);
    }
  }
}

const MAX_UPDATE_ARCHIVE_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
const MAX_UPDATE_ARCHIVE_ENTRIES = 2000;

/**
 * 在解压前零子进程扫描 ZIP Central Directory，拒绝路径穿越 (`..` / 绝对路径 / 驱动器前缀)、符号链接条目及超大解压炸弹。
 *
 * @param {Buffer} buf
 */
function validateZipEntriesSafe(buf) {
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('下载的更新包目录结构无效');
  }
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  let offset = buf.readUInt32LE(eocdOffset + 16);
  if (entryCount > MAX_UPDATE_ARCHIVE_ENTRIES || offset + cdSize > buf.length) {
    throw new Error('下载的更新包超出安全限制');
  }
  let totalUncompressed = 0;
  for (let idx = 0; idx < entryCount && offset + 46 <= buf.length; idx += 1) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('下载的更新包目录校验失败');
    }
    const versionMadeBy = buf.readUInt16LE(offset + 4);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const extAttrs = buf.readUInt32LE(offset + 38);
    const nextOffset = offset + 46 + nameLen + extraLen + commentLen;
    if (nextOffset > buf.length) {
      throw new Error('下载的更新包条目截断');
    }
    const entryName = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    const normalized = entryName.replace(/\\/g, '/');
    const segments = normalized.split('/');
    if (
      normalized.startsWith('/') ||
      /^[a-zA-Z]:/.test(normalized) ||
      entryName.includes('\0') ||
      segments.some((seg) => seg === '..')
    ) {
      throw new Error(`更新包包含不安全路径: ${entryName}`);
    }
    // Unix external attributes high 16 bits: S_IFLNK (0o120000)
    if ((versionMadeBy >> 8) === 3 && (((extAttrs >>> 16) & 0o170000) === 0o120000)) {
      throw new Error(`更新包包含不允许的符号链接: ${entryName}`);
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_UPDATE_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new Error('下载的更新包解压体积超出限制');
    }
    offset = nextOffset;
  }
}

/**
 * 执行插件本体更新（支持手动一键更新与后台静默更新）。
 *
 * @param {{ isAuto?: boolean }} [options]
 * @returns {Promise<object>} 更新结果对象
 */
export async function performPluginUpdate({ isAuto = false } = {}) {
  if (pluginUpdateState.inFlight) {
    if (isAuto || !pluginUpdateState.inFlightIsAuto) {
      return pluginUpdateState.inFlight;
    }
    // 若用户点击手动更新时恰好有一轮后台自动更新检查正在运行，等待其收尾后再按手动模式继续执行
    await pluginUpdateState.inFlight.catch(() => {});
    if (pluginUpdateState.inFlight) {
      return pluginUpdateState.inFlight;
    }
  }

  pluginUpdateState.inFlightIsAuto = Boolean(isAuto);
  pluginUpdateState.inFlight = (async () => {
    pluginUpdateState.isUpdating = true;
    pluginUpdateState.lastError = null;
    const previousVersion = readInstalledPluginVersion();
    const hasGit = existsSync(join(PLUGIN_ROOT, '.git'));
    const normalizedRoot = PLUGIN_ROOT.replace(/\\/g, '/').toLowerCase();
    const isInstalledPluginDir = normalizedRoot.includes('/.gemini/config/plugins/');

    try {
      if (hasGit) {
        // 0. 开发仓库（非 ~/.gemini/config/plugins/）一律禁止后台自动更新
        if (isAuto && !isInstalledPluginDir) {
          const msg = '当前处于本地开发仓库，已自动禁用后台静默更新';
          const result = {
            ok: false,
            skipped: true,
            mode: 'git',
            reason: 'dev_repo_auto_disabled',
            previousVersion,
            currentVersion: previousVersion,
            message: msg,
            updatedAtMs: Date.now(),
          };
          pluginUpdateState.lastResult = result;
          return result;
        }

        // 1. 全量工作区检查（包含未跟踪文件 ??）：只要存在任何未提交改动或新增未跟踪文件，立即中止
        const statusRes = await runExecFile('git', ['-C', PLUGIN_ROOT, 'status', '--porcelain']);
        const isDirty = statusRes.stdout.trim().length > 0;
        if (isDirty) {
          const msg = isInstalledPluginDir
            ? '本地文件有改动，已跳过覆盖更新'
            : '开发目录有未提交修改，已跳过更新';
          pluginUpdateState.lastError = isAuto ? null : msg;
          pluginUpdateState.lastResult = {
            ok: false,
            skipped: true,
            mode: 'git',
            reason: 'dirty_worktree',
            previousVersion,
            currentVersion: previousVersion,
            message: msg,
            updatedAtMs: Date.now(),
          };
          return pluginUpdateState.lastResult;
        }

        // 2. 分支检查：仅当处于 main 或 release/* 发布分支时才允许快进拉取，防止污染特性分支或游离 HEAD
        const branchRes = await runExecFile('git', [
          '-C',
          PLUGIN_ROOT,
          'rev-parse',
          '--abbrev-ref',
          'HEAD',
        ]);
        const currentBranch = branchRes.stdout.trim();
        const isAllowedBranch =
          !currentBranch ||
          currentBranch === 'main' ||
          /^release\/[0-9A-Za-z._-]+$/.test(currentBranch);
        if (!isAllowedBranch) {
          const msg = `当前分支为 ${currentBranch}，已跳过更新`;
          pluginUpdateState.lastError = isAuto ? null : msg;
          pluginUpdateState.lastResult = {
            ok: false,
            skipped: true,
            mode: 'git',
            reason: 'not_on_main_branch',
            branch: currentBranch,
            previousVersion,
            currentVersion: previousVersion,
            message: msg,
            updatedAtMs: Date.now(),
          };
          return pluginUpdateState.lastResult;
        }

        const targetBranch = currentBranch || 'main';
        const remoteRef = `origin/${targetBranch}`;

        // 3. 存量旧仓库远程地址平滑迁移：若 origin 仍指向已更换的旧官方仓库，自动切换至新仓库地址
        let activeOriginUrl = '';
        try {
          const remoteUrlRes = await runExecFile('git', [
            '-C',
            PLUGIN_ROOT,
            'remote',
            'get-url',
            'origin',
          ]);
          activeOriginUrl = String(remoteUrlRes.stdout || '').trim();
          const migratedRemoteUrl = resolveMigratedGitRemoteUrl(remoteUrlRes.stdout);
          if (migratedRemoteUrl) {
            await runExecFile('git', [
              '-C',
              PLUGIN_ROOT,
              'remote',
              'set-url',
              'origin',
              migratedRemoteUrl,
            ]);
            activeOriginUrl = migratedRemoteUrl;
          }
        } catch {
          // 忽略非标准 remote 配置异常，不阻断常规拉取
        }

        // 4. 只读拉取远端分支引用，并严格从 origin/<branch>:plugin.json 读取远端版本号（严禁回退使用缓存版本）
        const gitNetOpts = await resolveGitNetworkExecOpts(activeOriginUrl);
        await runExecFile('git', ['-C', PLUGIN_ROOT, 'fetch', 'origin', targetBranch, '--tags'], gitNetOpts);

        let remoteVersion = '';
        try {
          const showRes = await runExecFile('git', [
            '-C',
            PLUGIN_ROOT,
            'show',
            `${remoteRef}:plugin.json`,
          ]);
          const parsedManifest = JSON.parse(showRes.stdout || '{}');
          const rawVer =
            typeof parsedManifest?.version === 'string' ? parsedManifest.version.trim() : '';
          if (isValidSemver(rawVer)) {
            remoteVersion = rawVer.replace(/^v/i, '');
          }
        } catch {
          remoteVersion = '';
        }

        // 5. 强制版本门禁：远端版本无法确认或不高于当前版本时，严禁执行 git pull 降级/覆盖
        if (!remoteVersion || compareSemver(remoteVersion, previousVersion) <= 0) {
          const msg = `当前已是最新版本 (v${previousVersion})`;
          const result = {
            ok: false,
            skipped: true,
            upToDate: true,
            mode: 'git',
            reason: 'already_up_to_date',
            previousVersion,
            currentVersion: previousVersion,
            remoteVersion: remoteVersion || previousVersion,
            message: msg,
            updatedAtMs: Date.now(),
          };
          pluginUpdateState.lastResult = result;
          return result;
        }

        // 6. 提交拓扑预检：确保当前 HEAD 是远端分支的祖先提交（无本地超前或分叉提交）
        try {
          await runExecFile('git', [
            '-C',
            PLUGIN_ROOT,
            'merge-base',
            '--is-ancestor',
            'HEAD',
            remoteRef,
          ]);
        } catch {
          const msg = '本地分支存在未推送提交，已跳过更新';
          pluginUpdateState.lastError = isAuto ? null : msg;
          pluginUpdateState.lastResult = {
            ok: false,
            skipped: true,
            mode: 'git',
            reason: 'diverged_worktree',
            previousVersion,
            currentVersion: previousVersion,
            message: msg,
            updatedAtMs: Date.now(),
          };
          return pluginUpdateState.lastResult;
        }

        // 7. 确认全部门禁通过后，执行快进合并并校验 JS 语法
        await runExecFile('git', ['-C', PLUGIN_ROOT, 'pull', '--ff-only', 'origin', targetBranch], gitNetOpts);
        await verifyPluginJsSyntax(PLUGIN_ROOT);
        rebuildActiveCatalog();
        const currentVersion = readInstalledPluginVersion();
        const result = {
          ok: true,
          mode: 'git',
          previousVersion,
          currentVersion,
          restarting: true,
          message: `已升级至 v${currentVersion}，正在重启面板…`,
          updatedAtMs: Date.now(),
        };
        pluginUpdateState.lastResult = result;
        scheduleSidecarRestart();
        return result;
      }

      // Release ZIP 归档更新通道（适用于无 .git 的压缩包安装目录）
      const targetVersion = cloudSyncState.latestPluginVersion || '';
      if (!isValidSemver(targetVersion) || compareSemver(targetVersion, previousVersion) <= 0) {
        const msg = `当前已是最新版本 (v${previousVersion})`;
        const result = {
          ok: false,
          skipped: true,
          upToDate: true,
          mode: 'zip',
          reason: 'already_up_to_date',
          previousVersion,
          currentVersion: previousVersion,
          remoteVersion: targetVersion || previousVersion,
          message: msg,
          updatedAtMs: Date.now(),
        };
        pluginUpdateState.lastResult = result;
        return result;
      }

      const candidateUrls = [
        cloudSyncState.downloadUrl || DEFAULT_DOWNLOAD_URL,
        cloudSyncState.archiveFallbackUrl || DEFAULT_ARCHIVE_FALLBACK_URL,
      ].filter(Boolean);

      let lastZipErr = null;
      for (const zipUrl of candidateUrls) {
        const stagingDir = join(DATA_DIR, `.update-staging-${Date.now()}`);
        const zipFile = join(stagingDir, 'bundle.zip');
        const extractDir = join(stagingDir, 'extracted');
        const backupDir = join(stagingDir, 'backup');
        try {
          mkdirSync(extractDir, { recursive: true });
          const res = await fetchPluginRemoteViaProxy(zipUrl, {
            timeoutMs: 25000,
            signal: AbortSignal.timeout(25000),
          });
          if (!res.ok) {
            throw new Error(`下载更新包失败 (HTTP ${res.status})`);
          }
          const buf = Buffer.from(await res.arrayBuffer());
          // 校验 ZIP 文件头魔数 ('PK') 与最小合理体积，并预扫目录条目防 ZIP-slip / 符号链接 / 解压炸弹
          if (buf.length < 1024 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
            throw new Error('下载的更新包格式校验未通过');
          }
          validateZipEntriesSafe(buf);
          writeFileSync(zipFile, buf);

          if (process.platform === 'win32') {
            await runExecFile('powershell.exe', [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipFile.replace(/'/g, "''")}', '${extractDir.replace(/'/g, "''")}')`,
            ]);
          } else {
            await runExecFile('unzip', ['-oq', zipFile, '-d', extractDir]);
          }

          const extractedRoot = locateExtractedPluginRoot(extractDir);
          if (
            !extractedRoot ||
            !existsSync(join(extractedRoot, 'sidecars', 'panel', 'main.mjs')) ||
            !existsSync(join(extractedRoot, 'sidecars', 'panel', 'app.js')) ||
            !existsSync(join(extractedRoot, 'sidecars', 'panel', 'styles.css')) ||
            !existsSync(join(extractedRoot, 'sidecars', 'panel', 'index.html'))
          ) {
            throw new Error('更新包缺少核心插件文件');
          }

          const extractedManifest = loadJson(join(extractedRoot, 'plugin.json'), null);
          const rawExtractedVer =
            typeof extractedManifest?.version === 'string'
              ? extractedManifest.version.trim()
              : '';
          const extractedVer = isValidSemver(rawExtractedVer)
            ? rawExtractedVer.replace(/^v/i, '')
            : '';
          if (!extractedVer || compareSemver(extractedVer, previousVersion) <= 0) {
            throw new Error(
              `下载包版本 (v${extractedVer || '未知'}) 不高于当前已安装版本 (v${previousVersion})，已拒绝降级覆盖`
            );
          }
          if (
            zipUrl !== candidateUrls[candidateUrls.length - 1] &&
            compareSemver(targetVersion, extractedVer) > 0
          ) {
            throw new Error(
              `Release 压缩包版本 (v${extractedVer}) 尚未同步至 v${targetVersion}，切换至主干归档源`
            );
          }

          // 覆盖前先对解压目录执行 JS 语法预检，防止损坏代码覆盖现有安装
          await verifyPluginJsSyntax(extractedRoot);

          // 备份当前插件根目录关键文件，先覆盖非触发文件并裁剪已废弃旧文件，最后落盘 plugin.json；异常自动完整回滚
          applyExtractedPluginUpdate({
            extractedRoot,
            pluginRoot: PLUGIN_ROOT,
            backupDir,
            stagingDir,
            zipFile,
            extractDir,
          });

          rebuildActiveCatalog();
          const currentVersion = readInstalledPluginVersion();
          const result = {
            ok: true,
            mode: 'zip',
            previousVersion,
            currentVersion,
            restarting: true,
            message: `已下载并更新至 v${currentVersion}，正在重载面板…`,
            updatedAtMs: Date.now(),
          };
          pluginUpdateState.lastResult = result;
          scheduleSidecarRestart();
          return result;
        } catch (err) {
          lastZipErr = err;
          try {
            rmSync(stagingDir, { recursive: true, force: true });
          } catch {
            // 忽略临时目录清理错误
          }
        }
      }
      throw lastZipErr || new Error('未能下载可用的插件更新包');
    } catch (err) {
      const errMsg = err?.message || '插件更新失败';
      pluginUpdateState.lastError = errMsg;
      const result = {
        ok: false,
        mode: hasGit ? 'git' : 'zip',
        previousVersion,
        currentVersion: readInstalledPluginVersion(),
        message: errMsg,
        updatedAtMs: Date.now(),
      };
      pluginUpdateState.lastResult = result;
      return result;
    } finally {
      pluginUpdateState.isUpdating = false;
      pluginUpdateState.inFlightIsAuto = false;
      pluginUpdateState.inFlight = null;
    }
  })();
  return pluginUpdateState.inFlight;
}

/**
 * 同步云端 `pricing-catalog.json` 目录并在满足条件时触发插件自动更新。
 *
 * @param {{ force?: boolean, urls?: string[] }} [options]
 * @returns {Promise<ReturnType<typeof getCloudStatus>>}
 */
export async function syncCloudCatalog({ force = false, urls = CLOUD_CATALOG_URLS } = {}) {
  if (cloudSyncState.inFlight) return cloudSyncState.inFlight;
  const now = Date.now();
  if (!force) {
    if (cloudSyncState.fetchedAtMs > 0 && now - cloudSyncState.fetchedAtMs < CLOUD_SYNC_TTL_MS) {
      return getCloudStatus();
    }
    if (
      cloudSyncState.lastAttemptMs > 0 &&
      now - cloudSyncState.lastAttemptMs < CLOUD_SYNC_RETRY_COOLDOWN_MS
    ) {
      return getCloudStatus();
    }
  }

  cloudSyncState.inFlight = (async () => {
    cloudSyncState.isSyncing = true;
    cloudSyncState.lastAttemptMs = Date.now();
    let lastErr = null;
    try {
      for (const url of urls) {
        try {
          const sep = url.includes('?') ? '&' : '?';
          const reqUrl = force ? `${url}${sep}_t=${Date.now()}` : url;
          const res = await fetchPluginRemoteViaProxy(reqUrl, {
            headers: {
              Accept: url.startsWith('https://api.github.com/')
                ? 'application/vnd.github.raw+json'
                : 'application/json',
              'Cache-Control': 'no-cache',
            },
            timeoutMs: 4500,
            signal: AbortSignal.timeout(4500),
          });
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          const raw = await res.json();
          const sanitized = sanitizeCatalogPayload(raw);
          if (!sanitized) {
            throw new Error('Invalid cloud catalog schema');
          }
          const persisted = {
            ...sanitized,
            fetchedAtMs: Date.now(),
            sourceUrl: url,
          };
          saveJson(REMOTE_CATALOG_CACHE_FILE, persisted);
          cloudSyncState.fetchedAtMs = persisted.fetchedAtMs;
          cloudSyncState.sourceUrl = url;
          cloudSyncState.lastError = null;
          rebuildActiveCatalog();

          const statusAfter = getCloudStatus();
          const settings = loadSettings();
          const allowAutoUpdate =
            settings.pluginUpdateMode !== undefined
              ? settings.pluginUpdateMode === 'auto'
              : Boolean(settings.autoUpdatePlugin);
          if (
            statusAfter.updateAvailable &&
            allowAutoUpdate &&
            !pluginUpdateState.isUpdating &&
            pluginUpdateState.lastAutoAttemptVersion !== statusAfter.latestPluginVersion
          ) {
            pluginUpdateState.lastAutoAttemptVersion = statusAfter.latestPluginVersion;
            performPluginUpdate({ isAuto: true }).catch(() => {});
          }
          return statusAfter;
        } catch (err) {
          lastErr = err;
        }
      }
      cloudSyncState.lastError = lastErr?.message || '云端价格表同步失败';
      return getCloudStatus();
    } finally {
      cloudSyncState.isSyncing = false;
      cloudSyncState.inFlight = null;
    }
  })();

  return cloudSyncState.inFlight;
}
