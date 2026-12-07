/**
 * @fileoverview 插件安全分阶段落盘、核心产物完整性自检与 Git 防截断快进更新。
 *
 * 宿主进程（如 `language_server`）监听 `plugin.json` 等插件清单/入口文件变更并在毫秒内重启 Sidecar
 * 且终止其子进程树。本模块负责：
 * 1. 核心产物非空与过期 `.git/index.lock` 只读自检（`inspectPluginInstallHealth`）；
 * 2. Git 变更清单安全解析（`parseGitDiffTreeNameStatusZ`）；
 * 3. Git 通道离线暂存检出、语法/完整性预检、非触发文件增量落盘、提前原子推进 `HEAD`/`.git/index`
 *    与触发文件压轴写入及全量回滚（`applyStagedGitFastForwardUpdate`）。
 */

import { compareSemver, isValidSemver, pluginUpdateState } from '../pricing/catalog.mjs';
import { DATA_DIR, LS_ADDR, lsRuntimeEndpoint } from '../core/environment.mjs';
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
import { loadJson } from '../storage/cache/json-files.mjs';

/**
 * 宿主进程可能监听插件清单或入口文件变更并在毫秒内重启 Sidecar。
 * 将这些触发文件延后至全量非触发文件落盘、废弃文件清理及 Git 引用/索引推进之后再按序落盘
 * （`plugin.json` 置于最后），防止更新半途被宿主强杀导致文件截断为 0 字节或残留 `.git/index.lock`。
 */
export const DEFERRED_UPDATE_TRIGGER_FILES = Object.freeze([
  join('sidecars', 'panel', 'main.mjs'),
  join('sidecars', 'panel', 'sidecar.json'),
  'mcp_config.json',
  'plugin.json',
]);

export const REQUIRED_PLUGIN_CORE_FILES = Object.freeze([
  'plugin.json',
  join('sidecars', 'panel', 'main.mjs'),
  join('sidecars', 'panel', 'app.js'),
  join('sidecars', 'panel', 'styles.css'),
  join('sidecars', 'panel', 'index.html'),
]);

export const STALE_UPDATE_STAGING_MAX_AGE_MS = 2 * 60 * 1000;

/**
 * 以 Promise 形式安全执行外部子进程命令（默认隐藏 Windows 控制台窗口并设置 25 秒超时与 8 MiB 缓冲）。
 *
 * @param {string} cmd 可执行文件名
 * @param {string[]} args 参数列表
 * @param {object} [opts] `execFile` 附加选项
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
export function runUpdaterExecFile(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    if (typeof execFile !== 'function') {
      reject(new Error('execFile unavailable in current environment'));
      return;
    }
    execFile(
      cmd,
      args,
      { windowsHide: true, timeout: 25000, maxBuffer: 8 * 1024 * 1024, ...opts },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || stdout || err.message || '').trim();
          reject(new Error(detail || err.message));
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    );
  });
}

/**
 * 在真实运行环境下对目标目录的核心 JS 文件执行 `node --check` 语法预检。
 *
 * @param {string} rootDir 插件根目录或暂存目录
 */
export async function verifyPluginJsSyntax(rootDir) {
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
      await runUpdaterExecFile(nodeBin, ['--check', file]);
    }
  }
}

function toPosixRelPath(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

export function normalizeUpdatePathKey(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function isSafeRepoRelPath(relPath) {
  const raw = String(relPath || '');
  if (!raw || raw.includes('\0')) return false;
  const normalized = raw.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return false;
  const segments = normalized.split('/');
  if (segments.length === 0) return false;
  if (segments[0].toLowerCase() === '.git') return false;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false;
  }
  return true;
}

function resolveRelInDir(baseDir, relPosixPath) {
  return join(baseDir, ...toPosixRelPath(relPosixPath).split('/'));
}

export function inspectRequiredPluginFiles(rootDir, { excludeRelKeys = null } = {}) {
  const missingFiles = [];
  const emptyFiles = [];
  for (const rel of REQUIRED_PLUGIN_CORE_FILES) {
    const relPosix = toPosixRelPath(rel);
    if (excludeRelKeys && excludeRelKeys.has(relPosix.toLowerCase())) continue;
    const fullPath = join(rootDir, rel);
    if (!existsSync(fullPath)) {
      missingFiles.push(relPosix);
      continue;
    }
    try {
      const st = statSync(fullPath);
      if (!st || (typeof st.isFile === 'function' && !st.isFile())) {
        missingFiles.push(relPosix);
      } else if (!Number.isFinite(st.size) || st.size <= 0) {
        emptyFiles.push(relPosix);
      }
    } catch {
      missingFiles.push(relPosix);
    }
  }
  return { missingFiles, emptyFiles };
}

export function formatCorruptedCoreFilesError(prefix, { missingFiles, emptyFiles }) {
  const parts = [];
  if (missingFiles.length > 0) parts.push(`缺失: ${missingFiles.join(', ')}`);
  if (emptyFiles.length > 0) parts.push(`空文件(0 字节): ${emptyFiles.join(', ')}`);
  return `${prefix}（${parts.join('；')}）`;
}

function resolvePluginGitDir(pluginRoot) {
  const dotGit = join(pluginRoot, '.git');
  if (!existsSync(dotGit)) return '';
  try {
    const st = statSync(dotGit);
    if (st && typeof st.isFile === 'function' && st.isFile()) {
      const content = String(readFileSync(dotGit, 'utf8') || '');
      const match = /^gitdir:\s*(.+)$/im.exec(content);
      if (!match) return '';
      const rawDir = match[1].trim();
      if (!rawDir) return '';
      if (rawDir.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(rawDir)) {
        return rawDir;
      }
      return join(pluginRoot, rawDir);
    }
  } catch {
    return '';
  }
  return dotGit;
}

/**
 * 解析 `git diff-tree -r --no-renames --name-status -z <oldSha> <targetSha>` 输出，
 * 返回经过路径穿越与 `.git` 防护校验的更新文件与删除文件清单。
 *
 * @param {string} stdout
 * @returns {{ updatedPaths: string[], deletedPaths: string[] }}
 */
export function parseGitDiffTreeNameStatusZ(stdout) {
  const updatedPaths = [];
  const deletedPaths = [];
  if (!stdout) return { updatedPaths, deletedPaths };
  const tokens = String(stdout).split('\0');
  while (tokens.length > 0 && tokens[tokens.length - 1] === '') {
    tokens.pop();
  }
  if (tokens.length % 2 !== 0) {
    throw new Error('Git 变更清单格式异常，已中止更新');
  }
  for (let i = 0; i < tokens.length; i += 2) {
    const status = String(tokens[i] || '').trim();
    const relPath = String(tokens[i + 1] || '');
    if (!isSafeRepoRelPath(relPath)) {
      throw new Error(`Git 变更包含不安全路径: ${relPath}`);
    }
    const posixRel = toPosixRelPath(relPath);
    if (status === 'D') {
      deletedPaths.push(posixRel);
    } else if (status === 'A' || status === 'M' || status === 'T') {
      updatedPaths.push(posixRel);
    } else {
      throw new Error(`Git 变更包含不支持的状态 (${status}): ${relPath}`);
    }
  }
  return { updatedPaths, deletedPaths };
}

function pruneEmptyParentDirs(startDir, stopDir) {
  const stopKey = normalizeUpdatePathKey(stopDir);
  if (!stopKey) return;
  let current = startDir;
  while (current) {
    const curKey = normalizeUpdatePathKey(current);
    if (!curKey || curKey === stopKey || !curKey.startsWith(`${stopKey}/`)) break;
    const base = basename(current).toLowerCase();
    if (base === '.git' || base === '.data' || base === 'node_modules' || base === 'plan') break;
    try {
      const entries = readdirSync(current);
      if (entries.length > 0) break;
      rmSync(current, { recursive: false, force: true });
    } catch {
      break;
    }
    const parent = dirname(current);
    if (!parent || normalizeUpdatePathKey(parent) === curKey) break;
    current = parent;
  }
}

function createUniqueStagingDir(dataDir) {
  const baseTs = Date.now();
  let candidate = join(dataDir, `.update-staging-${baseTs}`);
  let suffix = 0;
  while (existsSync(candidate)) {
    suffix += 1;
    candidate = join(dataDir, `.update-staging-${baseTs}-${suffix}`);
  }
  return candidate;
}

/**
 * 启动期插件安装完整性自检（零子进程、只读不改写用户工作区）：
 * 检测核心运行产物是否缺失或被截断为 0 字节（如 `sidecars/panel/styles.css`），
 * 以及是否存在超过宽限期的残留 `.git/index.lock`。
 *
 * @param {{
 *   pluginRoot?: string,
 *   nowMs?: number,
 *   staleLockAgeMs?: number,
 *   logWarning?: boolean,
 * }} [options]
 */
export function inspectPluginInstallHealth({
  pluginRoot = PLUGIN_ROOT,
  nowMs = Date.now(),
  staleLockAgeMs = STALE_UPDATE_STAGING_MAX_AGE_MS,
  logWarning = true,
} = {}) {
  const { missingFiles, emptyFiles } = inspectRequiredPluginFiles(pluginRoot);
  let staleGitIndexLock = null;
  if (!pluginUpdateState.isUpdating) {
    const gitDir = resolvePluginGitDir(pluginRoot);
    if (gitDir) {
      const lockPath = join(gitDir, 'index.lock');
      if (existsSync(lockPath)) {
        try {
          const mtimeMs = Number(statSync(lockPath)?.mtimeMs || 0);
          const ageMs = mtimeMs > 0 ? Math.max(0, nowMs - mtimeMs) : 0;
          if (mtimeMs > 0 && ageMs >= staleLockAgeMs) {
            staleGitIndexLock = { path: lockPath, ageMs };
          }
        } catch {
          // 忽略锁文件读取竞争
        }
      }
    }
  }
  const ok = missingFiles.length === 0 && emptyFiles.length === 0 && !staleGitIndexLock;
  const result = { ok, missingFiles, emptyFiles, staleGitIndexLock };
  pluginUpdateState.installHealth = result;
  if (!ok && logWarning) {
    const issues = [];
    if (emptyFiles.length > 0) issues.push(`空文件(0 字节): ${emptyFiles.join(', ')}`);
    if (missingFiles.length > 0) issues.push(`缺失文件: ${missingFiles.join(', ')}`);
    if (staleGitIndexLock) {
      issues.push(
        `检测到过期 Git 锁文件: ${staleGitIndexLock.path} (${Math.round(staleGitIndexLock.ageMs / 1000)}s)`
      );
    }
    const recoveryHint = resolvePluginGitDir(pluginRoot)
      ? '请删除残留的 .git/index.lock 后在插件目录执行 `git reset --hard origin/main` 恢复。'
      : '请重新下载完整 Release 压缩包覆盖安装。';
    console.error(
      `[usage-monitor] 插件安装完整性异常（可能因上次更新被中断）: ${issues.join('；')}。${recoveryHint}`
    );
  }
  return result;
}

/**
 * 安全执行 Git 快进更新（防宿主监听 `plugin.json` 提前重启强杀 `git pull` 子进程导致文件截断与 `.git/index.lock` 残留）：
 * 1. 只读解析 `oldHeadSha -> targetSha` 精确变更清单（`git diff-tree --no-renames -z`），绝不触碰 `.gitignore` 忽略文件；
 * 2. 使用独立临时索引（`GIT_INDEX_FILE`）将 `targetSha` 离线检出到 `DATA_DIR/.update-staging-*`，
 *    在修改工作区任何文件前完成核心产物非空校验、版本号复核与 `node --check` 语法预检；
 * 3. 精准备份受影响旧文件后，先删除废弃非触发文件并复制全部非触发新文件（`styles.css`/`app.js`/`backend/**` 等 100% 落盘）；
 * 4. 在写入任何触发文件前，原子推进 `HEAD`（CAS 校验 `oldHeadSha`）与主 `.git/index`（`git read-tree`），释放全部 Git 锁；
 * 5. 最后从内存缓冲区按固定顺序同步写入触发文件（`plugin.json` 压轴），任意阶段失败自动回滚工作区、`HEAD` 与 `.git/index`。
 */
export async function applyStagedGitFastForwardUpdate({
  pluginRoot = PLUGIN_ROOT,
  targetBranch = 'main',
  oldHeadSha,
  targetSha,
  gitDir,
  dataDir = DATA_DIR,
  previousVersion = '',
  execGit = runUpdaterExecFile,
  verifySyntax = verifyPluginJsSyntax,
  onBeforeUpdateRef = null,
  onBeforeWriteFile = null,
}) {
  if (!oldHeadSha || !targetSha || !gitDir) {
    throw new Error('缺少 Git 快进所需的提交或仓库元信息');
  }
  if (oldHeadSha === targetSha) {
    return { changedFiles: 0, deferredFiles: [], oldHeadSha, targetSha };
  }

  const diffRes = await execGit('git', [
    '-C',
    pluginRoot,
    'diff-tree',
    '-r',
    '--no-renames',
    '--name-status',
    '-z',
    oldHeadSha,
    targetSha,
  ]);
  const { updatedPaths, deletedPaths } = parseGitDiffTreeNameStatusZ(diffRes.stdout);

  if (updatedPaths.length === 0 && deletedPaths.length === 0) {
    if (typeof onBeforeUpdateRef === 'function') {
      onBeforeUpdateRef();
    }
    await execGit('git', [
      '-C',
      pluginRoot,
      'update-ref',
      '-m',
      `plugin-updater: fast-forward ${targetBranch} to ${targetSha.slice(0, 12)}`,
      'HEAD',
      targetSha,
      oldHeadSha,
    ]);
    await execGit('git', ['-C', pluginRoot, 'read-tree', targetSha]);
    return { changedFiles: 0, deferredFiles: [], oldHeadSha, targetSha };
  }

  const stagingDir = createUniqueStagingDir(dataDir);
  const stagedTreeDir = join(stagingDir, 'tree');
  const backupDir = join(stagingDir, 'backup');
  const tempIndexFile = join(stagingDir, 'git.index');

  const deferredRank = new Map(
    DEFERRED_UPDATE_TRIGGER_FILES.map((rel, idx) => [toPosixRelPath(rel).toLowerCase(), idx])
  );

  const nonTriggerUpdatedPaths = [];
  const deferredWritePaths = [];
  for (const rel of updatedPaths) {
    if (deferredRank.has(rel.toLowerCase())) {
      deferredWritePaths.push(rel);
    } else {
      nonTriggerUpdatedPaths.push(rel);
    }
  }
  deferredWritePaths.sort(
    (a, b) => deferredRank.get(a.toLowerCase()) - deferredRank.get(b.toLowerCase())
  );

  const nonTriggerDeletedPaths = [];
  const deferredDeletePaths = [];
  for (const rel of deletedPaths) {
    if (deferredRank.has(rel.toLowerCase())) {
      deferredDeletePaths.push(rel);
    } else {
      nonTriggerDeletedPaths.push(rel);
    }
  }
  deferredDeletePaths.sort(
    (a, b) => deferredRank.get(a.toLowerCase()) - deferredRank.get(b.toLowerCase())
  );

  let deferredWrites = [];
  try {
    mkdirSync(stagedTreeDir, { recursive: true });
    const tempIndexEnv = { ...process.env, GIT_INDEX_FILE: tempIndexFile };
    delete tempIndexEnv.GIT_DIR;
    delete tempIndexEnv.GIT_WORK_TREE;
    await execGit('git', ['--git-dir', gitDir, 'read-tree', targetSha], { env: tempIndexEnv });
    await execGit(
      'git',
      ['--git-dir', gitDir, '--work-tree', stagedTreeDir, 'checkout-index', '-a', '-f'],
      { env: tempIndexEnv }
    );

    const stagedHealth = inspectRequiredPluginFiles(stagedTreeDir);
    if (stagedHealth.missingFiles.length > 0 || stagedHealth.emptyFiles.length > 0) {
      throw new Error(formatCorruptedCoreFilesError('目标提交缺少有效核心插件文件', stagedHealth));
    }
    if (previousVersion) {
      const stagedManifest = loadJson(join(stagedTreeDir, 'plugin.json'), null);
      const rawStagedVer =
        typeof stagedManifest?.version === 'string' ? stagedManifest.version.trim() : '';
      const stagedVer = isValidSemver(rawStagedVer) ? rawStagedVer.replace(/^v/i, '') : '';
      if (!stagedVer || compareSemver(stagedVer, previousVersion) <= 0) {
        throw new Error(
          `目标提交版本 (v${stagedVer || '未知'}) 不高于当前已安装版本 (v${previousVersion})，已中止更新`
        );
      }
    }
    await verifySyntax(stagedTreeDir);

    deferredWrites = deferredWritePaths.map((rel) => {
      const srcPath = resolveRelInDir(stagedTreeDir, rel);
      const content = readFileSync(srcPath);
      if (!content || content.length <= 0) {
        throw new Error(`目标提交中的触发文件为空: ${rel}`);
      }
      return {
        rel,
        targetPath: resolveRelInDir(pluginRoot, rel),
        content,
      };
    });
  } catch (prepErr) {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
    throw prepErr;
  }

  const affectedPaths = [...new Set([...deletedPaths, ...updatedPaths])];
  const backedUpPaths = [];
  const createdPaths = [];
  mkdirSync(backupDir, { recursive: true });
  try {
    for (const rel of affectedPaths) {
      const targetPath = resolveRelInDir(pluginRoot, rel);
      if (existsSync(targetPath)) {
        const backupPath = resolveRelInDir(backupDir, rel);
        mkdirSync(dirname(backupPath), { recursive: true });
        cpSync(targetPath, backupPath, { recursive: true, force: true });
        backedUpPaths.push(rel);
      } else {
        createdPaths.push(rel);
      }
    }
  } catch (backupErr) {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
    throw backupErr;
  }

  let refUpdated = false;
  let indexUpdated = false;
  try {
    for (const rel of nonTriggerDeletedPaths) {
      const targetPath = resolveRelInDir(pluginRoot, rel);
      if (existsSync(targetPath)) {
        rmSync(targetPath, { recursive: true, force: true });
        pruneEmptyParentDirs(dirname(targetPath), pluginRoot);
      }
    }
    for (const rel of nonTriggerUpdatedPaths) {
      const srcPath = resolveRelInDir(stagedTreeDir, rel);
      const targetPath = resolveRelInDir(pluginRoot, rel);
      if (existsSync(targetPath)) {
        try {
          const st = statSync(targetPath);
          if (st && typeof st.isDirectory === 'function' && st.isDirectory()) {
            rmSync(targetPath, { recursive: true, force: true });
          }
        } catch {
          // 忽略类型探测错误，交由 cpSync 覆写
        }
      }
      mkdirSync(dirname(targetPath), { recursive: true });
      cpSync(srcPath, targetPath, { force: true });
    }

    const deferredRelKeys = new Set(deferredWrites.map((item) => item.rel.toLowerCase()));
    const nonTriggerHealth = inspectRequiredPluginFiles(pluginRoot, {
      excludeRelKeys: deferredRelKeys,
    });
    if (nonTriggerHealth.missingFiles.length > 0 || nonTriggerHealth.emptyFiles.length > 0) {
      throw new Error(formatCorruptedCoreFilesError('更新后核心插件文件校验失败', nonTriggerHealth));
    }

    for (const tempPath of [stagedTreeDir, tempIndexFile]) {
      try {
        rmSync(tempPath, { recursive: true, force: true });
      } catch {
        // 忽略临时清理错误
      }
    }

    if (typeof onBeforeUpdateRef === 'function') {
      onBeforeUpdateRef();
    }
    await execGit('git', [
      '-C',
      pluginRoot,
      'update-ref',
      '-m',
      `plugin-updater: fast-forward ${targetBranch} to ${targetSha.slice(0, 12)}`,
      'HEAD',
      targetSha,
      oldHeadSha,
    ]);
    refUpdated = true;
    await execGit('git', ['-C', pluginRoot, 'read-tree', targetSha]);
    indexUpdated = true;

    for (const rel of deferredDeletePaths) {
      const targetPath = resolveRelInDir(pluginRoot, rel);
      if (existsSync(targetPath)) {
        rmSync(targetPath, { recursive: true, force: true });
        pruneEmptyParentDirs(dirname(targetPath), pluginRoot);
      }
    }
    for (const item of deferredWrites) {
      if (typeof onBeforeWriteFile === 'function') {
        onBeforeWriteFile(item.rel);
      }
      mkdirSync(dirname(item.targetPath), { recursive: true });
      writeFileSync(item.targetPath, item.content);
    }
  } catch (applyErr) {
    if (refUpdated) {
      try {
        await execGit('git', [
          '-C',
          pluginRoot,
          'update-ref',
          '-m',
          'plugin-updater: rollback failed fast-forward',
          'HEAD',
          oldHeadSha,
        ]);
      } catch {
        // 忽略回滚二级异常
      }
    }
    if (indexUpdated) {
      try {
        await execGit('git', ['-C', pluginRoot, 'read-tree', oldHeadSha]);
      } catch {
        // 忽略回滚二级异常
      }
    }
    try {
      for (const rel of new Set([...createdPaths, ...updatedPaths])) {
        const targetPath = resolveRelInDir(pluginRoot, rel);
        if (existsSync(targetPath)) {
          rmSync(targetPath, { recursive: true, force: true });
          pruneEmptyParentDirs(dirname(targetPath), pluginRoot);
        }
      }
      for (const rel of backedUpPaths) {
        const backupPath = resolveRelInDir(backupDir, rel);
        const targetPath = resolveRelInDir(pluginRoot, rel);
        if (existsSync(backupPath)) {
          mkdirSync(dirname(targetPath), { recursive: true });
          cpSync(backupPath, targetPath, { recursive: true, force: true });
        }
      }
    } catch {
      // 忽略回滚二级异常
    }
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
    throw applyErr;
  }

  try {
    rmSync(stagingDir, { recursive: true, force: true });
  } catch {
    // 若在写入 plugin.json 后被宿主瞬时重启，残留 stagingDir 将由新进程启动扫尾清理
  }

  return {
    changedFiles: updatedPaths.length + deletedPaths.length,
    deferredFiles: deferredWrites.map((item) => item.rel),
    oldHeadSha,
    targetSha,
  };
}
