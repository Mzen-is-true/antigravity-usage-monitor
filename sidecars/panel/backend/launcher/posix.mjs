/** @fileoverview Linux desktop/XDG/AppImage、macOS wrapper 与 POSIX 重拉。 */

import {
  REMOTE_DEBUG_ANY_RE,
  REMOTE_DEBUG_LAUNCH_FLAG,
  discoverRunningHostExecutable,
  ensureRemoteDebugFlagInArgs,
  isBlockedInTestSandbox,
  matchesLinuxExeLeafForProduct,
  normalizeLauncherProduct,
  resolveDesktopHostExecutable,
  runLauncherExecFile,
  spawnDetachedProcess,
  writeTextFileAtomically,
} from './common.mjs';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { NETWORK_PROXY_MANAGED_ENV_KEY } from '../proxy/system-proxy.mjs';

export const MACOS_MANAGED_WRAPPER_KEY = 'com.yuhuan.usageMonitor.managedWrapper';

function splitLinuxExecTokens(cmdBody) {
  const tokens = [];
  const re = /(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"']+)+/g;
  let m;
  while ((m = re.exec(cmdBody)) !== null) {
    tokens.push({ raw: m[0], start: m.index, end: m.index + m[0].length });
  }
  return tokens;
}

function stripOuterQuotes(tok) {
  if (
    (tok.startsWith('"') && tok.endsWith('"')) ||
    (tok.startsWith("'") && tok.endsWith("'"))
  ) {
    return tok.slice(1, -1);
  }
  return tok;
}

/**
 * 修补 Linux XDG `.desktop` 文件文本中的 `Exec=` 启动行。
 * 兼容 `Exec=env VAR=1 ...` 前缀与 `Antigravity-*.AppImage` 可执行文件，严格排除 `antigravity-ide`。
 *
 * @param {string} rawText
 * @param {{ enabled?: boolean }} [options]
 * @returns {{ matched: boolean, changed: boolean, configured: boolean, text: string }}
 */
export function patchLinuxDesktopEntryText(rawText, { enabled = true, product = 'desktop' } = {}) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { matched: false, changed: false, configured: false, text: String(rawText || '') };
  }
  const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawText.split(/\r?\n/);
  let matched = false;
  let changed = false;
  let configured = false;

  const nextLines = lines.map((line) => {
    const execMatch = line.match(/^(\s*Exec\s*=\s*)(.+)$/);
    if (!execMatch) return line;
    const prefix = execMatch[1];
    const cmdBody = execMatch[2].trim();
    const tokens = splitLinuxExecTokens(cmdBody);
    if (!tokens.length) return line;

    let binIdx = 0;
    const firstLeaf = (stripOuterQuotes(tokens[0].raw).split('/').pop() || '').toLowerCase();
    if (firstLeaf === 'env') {
      binIdx = 1;
      while (binIdx < tokens.length) {
        const unquoted = stripOuterQuotes(tokens[binIdx].raw);
        if (unquoted === '-u' || unquoted === '--unset') {
          binIdx += 2;
          continue;
        }
        if (
          unquoted === '-S' ||
          unquoted === '-i' ||
          unquoted === '--ignore-environment' ||
          unquoted.startsWith('--unset=') ||
          /^[A-Za-z_][A-Za-z0-9_]*=/.test(unquoted)
        ) {
          binIdx += 1;
          continue;
        }
        break;
      }
    }
    if (binIdx >= tokens.length) return line;

    const exeTok = tokens[binIdx];
    const exeLeaf = stripOuterQuotes(exeTok.raw).split('/').pop() || '';
    if (!matchesLinuxExeLeafForProduct(exeLeaf, product)) {
      return line;
    }

    matched = true;
    const headThroughExe = cmdBody.slice(0, exeTok.end).trim();
    const rest = cmdBody.slice(exeTok.end).trim();

    if (enabled) {
      if (REMOTE_DEBUG_ANY_RE.test(rest)) {
        configured = true;
        return line;
      }
      configured = true;
      changed = true;
      const doubleDashMatch = rest.match(/^(.*?)(?:^|\s)(--(?:\s+.*)?)$/);
      if (doubleDashMatch) {
        const beforeDash = doubleDashMatch[1].trim();
        const fromDash = doubleDashMatch[2].trim();
        const mid = beforeDash
          ? `${beforeDash} ${REMOTE_DEBUG_LAUNCH_FLAG}`
          : REMOTE_DEBUG_LAUNCH_FLAG;
        return `${prefix}${headThroughExe} ${mid} ${fromDash}`;
      }
      const fieldCodeMatch = rest.match(/^(.*?)\s*(%[fFuUdDnNickvm](?:\s+%[fFuUdDnNickvm])*)\s*$/);
      if (fieldCodeMatch) {
        const beforeCodes = fieldCodeMatch[1].trim();
        const codes = fieldCodeMatch[2].trim();
        const mid = beforeCodes
          ? `${beforeCodes} ${REMOTE_DEBUG_LAUNCH_FLAG}`
          : REMOTE_DEBUG_LAUNCH_FLAG;
        return `${prefix}${headThroughExe} ${mid} ${codes}`;
      }
      return rest
        ? `${prefix}${headThroughExe} ${rest} ${REMOTE_DEBUG_LAUNCH_FLAG}`
        : `${prefix}${headThroughExe} ${REMOTE_DEBUG_LAUNCH_FLAG}`;
    }

    const stripped = ensureRemoteDebugFlagInArgs(rest, { enabled: false });
    configured = configured || stripped.configured;
    if (!stripped.changed) return line;
    changed = true;
    return stripped.args ? `${prefix}${headThroughExe} ${stripped.args}` : `${prefix}${headThroughExe}`;
  });

  return {
    matched,
    changed,
    configured,
    text: changed ? nextLines.join(eol) : rawText,
  };
}

function collectLinuxDesktopCandidates(dirPath, ops, { filterByName = false, fallbackNames = [] } = {}) {
  const files = [];
  const seen = new Set();
  const joinDir = (name) =>
    dirPath.startsWith('/')
      ? `${dirPath.replace(/\/+$/, '')}/${name}`
      : join(dirPath, name);
  const addName = (name) => {
    const clean = String(name || '').trim();
    if (!clean || !clean.toLowerCase().endsWith('.desktop')) return;
    if (filterByName && !clean.toLowerCase().includes('antigravity')) return;
    const full = joinDir(clean);
    if (!seen.has(full)) {
      seen.add(full);
      files.push({ name: clean, full });
    }
  };

  try {
    const rawEntries = ops.readdirFn(dirPath);
    if (Array.isArray(rawEntries)) {
      let count = 0;
      for (const entry of rawEntries) {
        const name = typeof entry === 'string' ? entry : String(entry?.name || '');
        if (!name || !name.toLowerCase().endsWith('.desktop')) continue;
        count += 1;
        if (count > 256) break;
        addName(name);
      }
    }
  } catch {
    // 目录不存在或无读取权限时退回显式候选探测
  }

  for (const fallback of fallbackNames) {
    const full = joinDir(fallback);
    if (!seen.has(full) && ops.existsFn(full)) {
      seen.add(full);
      files.push({ name: fallback, full });
    }
  }
  return files;
}

/**
 * 触发跨平台一键退出系统托盘后台并追加 `--remote-debugging-port=0` 重新拉起宿主客户端。
 *
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   platform?: string,
 *   homeDir?: string,
 *   stalePortFiles?: string[],
 *   readOnlyShortcutPaths?: string[],
 *   execFileFn?: ((file: string, args: string[], opts?: object) => Promise<string>)|null,
 *   spawnFn?: ((file: string, args: string[], opts?: object) => Promise<{ pid: number }>)|null,
 *   existsFn?: typeof existsSync,
 *   writeFileFn?: typeof writeFileSync,
 *   mkdirFn?: typeof mkdirSync,
 *   allowInTest?: boolean,
 * }} [options]
 */
function escapeXmlPlistText(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function shellSingleQuote(raw) {
  return `'${String(raw ?? '').replace(/'/g, "'\\''")}'`;
}

function getMacOsWrapperBundleSpec(product, homeDir = homedir()) {
  const kind = product === 'ide' ? 'ide' : 'desktop';
  const wrapperName = kind === 'ide' ? 'Antigravity IDE (Monitor).app' : 'Antigravity (Monitor).app';
  const displayName = kind === 'ide' ? 'Antigravity IDE (Monitor)' : 'Antigravity (Monitor)';
  const bundleId =
    kind === 'ide'
      ? 'com.yuhuan.usage-monitor.launcher.ide'
      : 'com.yuhuan.usage-monitor.launcher.desktop';
  return {
    kind,
    wrapperName,
    displayName,
    bundleId,
    wrapperPath: join(homeDir, 'Applications', wrapperName),
  };
}

function hasSymlinkInWrapperBundle(wrapperPath, lstatFn = lstatSync) {
  if (typeof lstatFn !== 'function') return false;
  const contentsDir = join(wrapperPath, 'Contents');
  const macOsDir = join(contentsDir, 'MacOS');
  const resourcesDir = join(contentsDir, 'Resources');
  const candidates = [
    wrapperPath,
    contentsDir,
    macOsDir,
    join(macOsDir, 'launcher'),
    resourcesDir,
    join(resourcesDir, 'launcher.icns'),
    join(contentsDir, 'Info.plist'),
  ];
  for (const p of candidates) {
    try {
      const st = lstatFn(p);
      if (st && typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
        return true;
      }
    } catch {
      // 路径尚不存在 (ENOENT) 时视为安全
    }
  }
  return false;
}

/**
 * 检查 macOS `~/Applications` 下是否已存在本插件受管生成的带参启动器 `.app`（严格校验 `Info.plist` 自管标记与符号链接防护）。
 *
 * @param {{
 *   platform?: string,
 *   homeDir?: string,
 *   existsFn?: typeof existsSync,
 *   readFn?: typeof readFileSync,
 *   lstatFn?: typeof lstatSync,
 * }} [options]
 */
export function inspectMacOsLaunchWrapperStatus({
  platform = process.platform,
  homeDir = homedir(),
  existsFn = existsSync,
  readFn = readFileSync,
  lstatFn = lstatSync,
} = {}) {
  if (platform !== 'darwin') {
    return {
      supported: false,
      exists: false,
      desktopExists: false,
      ideExists: false,
      paths: [],
    };
  }
  const paths = [];
  let desktopExists = false;
  let ideExists = false;
  for (const kind of ['desktop', 'ide']) {
    const spec = getMacOsWrapperBundleSpec(kind, homeDir);
    const plistPath = join(spec.wrapperPath, 'Contents', 'Info.plist');
    try {
      if (hasSymlinkInWrapperBundle(spec.wrapperPath, lstatFn)) continue;
      if (!existsFn(plistPath)) continue;
      const plistText = String(readFn(plistPath, 'utf8') || '');
      if (!plistText.includes(`<key>${MACOS_MANAGED_WRAPPER_KEY}</key>`)) continue;
      paths.push(spec.wrapperPath);
      if (kind === 'ide') ideExists = true;
      else desktopExists = true;
    } catch {
      // 忽略损坏或无权限的单个候选
    }
  }
  return {
    supported: true,
    exists: paths.length > 0,
    desktopExists,
    ideExists,
    paths,
  };
}

/**
 * 在 macOS 用户目录 `~/Applications/` 下按需创建轻量后台代理启动器 `.app`：
 * - 声明 `LSUIElement = true`，从 Spotlight / Raycast / Finder 启动时不额外占用 Dock 与 `Cmd+Tab` 图标槽；
 * - 自动拷贝原版应用 `.icns` 图标并写入自管标记 `com.yuhuan.usageMonitor.managedWrapper`；
 * - 绝不触碰原版 `/Applications/Antigravity*.app` 内部任何文件。
 *
 * @param {{
 *   product?: 'desktop'|'ide',
 *   env?: Record<string, string|undefined>,
 *   platform?: string,
 *   homeDir?: string,
 *   execFileFn?: ((file: string, args: string[], opts?: object) => Promise<string>)|null,
 *   fsOps?: {
 *     existsFn?: typeof existsSync,
 *     readFn?: typeof readFileSync,
 *     writeFn?: typeof writeFileSync,
 *     mkdirFn?: typeof mkdirSync,
 *     readdirFn?: typeof readdirSync,
 *     chmodFn?: ((p: string, mode: number) => void)|null,
 *   }|null,
 *   allowInTest?: boolean,
 * }} [options]
 */
export async function createMacOsLaunchWrapper({
  product = 'desktop',
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  execFileFn = null,
  fsOps = null,
  allowInTest = false,
} = {}) {
  if (isBlockedInTestSandbox(allowInTest)) {
    return { ok: false, status: 403, error: 'Disabled in test sandbox' };
  }
  if (platform !== 'darwin') {
    return { ok: false, status: 400, error: 'macOS wrapper is only supported on darwin' };
  }

  const targetKind = product === 'ide' ? 'ide' : 'desktop';
  const existsFn = fsOps?.existsFn || existsSync;
  const readFn = fsOps?.readFn || readFileSync;
  const writeFn = fsOps?.writeFn || writeFileSync;
  const mkdirFn = fsOps?.mkdirFn || mkdirSync;
  const readdirFn = fsOps?.readdirFn || readdirSync;
  const lstatFn = fsOps?.lstatFn || (fsOps?.existsFn ? null : lstatSync);

  let hostInfo = resolveDesktopHostExecutable({
    env,
    platform,
    homeDir,
    existsFn,
    preferredProduct: targetKind,
  });
  if (!hostInfo.found) {
    hostInfo = await discoverRunningHostExecutable({
      platform,
      env,
      execFileFn,
      preferredProduct: targetKind,
    });
  }
  const targetBundle = hostInfo.appBundlePath || hostInfo.executablePath;
  if (!hostInfo.found || !targetBundle) {
    return {
      ok: false,
      status: 404,
      error: `Unable to locate ${targetKind === 'ide' ? 'Antigravity IDE.app' : 'Antigravity.app'} on this Mac`,
    };
  }

  const spec = getMacOsWrapperBundleSpec(targetKind, homeDir);
  if (hasSymlinkInWrapperBundle(spec.wrapperPath, lstatFn)) {
    return {
      ok: false,
      status: 409,
      error: 'Refusing to operate on symbolic link at wrapper path',
    };
  }
  const contentsDir = join(spec.wrapperPath, 'Contents');
  const existingPlistPath = join(contentsDir, 'Info.plist');
  if (existsFn(spec.wrapperPath)) {
    let isManaged = false;
    try {
      if (existsFn(existingPlistPath)) {
        const prevPlist = String(readFn(existingPlistPath, 'utf8') || '');
        isManaged = prevPlist.includes(`<key>${MACOS_MANAGED_WRAPPER_KEY}</key>`);
      }
    } catch {
      isManaged = false;
    }
    if (!isManaged) {
      return {
        ok: false,
        status: 409,
        error: 'Refusing to overwrite existing unmanaged application bundle',
      };
    }
  }
  const macOsDir = join(contentsDir, 'MacOS');
  const resourcesDir = join(contentsDir, 'Resources');
  mkdirFn(macOsDir, { recursive: true });
  mkdirFn(resourcesDir, { recursive: true });

  let hasCopiedIcon = false;
  try {
    const srcResources = join(targetBundle, 'Contents', 'Resources');
    const srcPlistPath = join(targetBundle, 'Contents', 'Info.plist');
    let preferredIconName = '';
    if (existsFn(srcPlistPath)) {
      const srcPlist = String(readFn(srcPlistPath, 'utf8') || '');
      const iconMatch = srcPlist.match(
        /<key>\s*CFBundleIconFile\s*<\/key>\s*<string>\s*([^<\r\n]+?)\s*<\/string>/i
      );
      if (iconMatch && iconMatch[1]) {
        const rawIcon = iconMatch[1].trim();
        preferredIconName = /\.icns$/i.test(rawIcon) ? rawIcon : `${rawIcon}.icns`;
      }
    }
    let srcIconPath =
      preferredIconName && existsFn(join(srcResources, preferredIconName))
        ? join(srcResources, preferredIconName)
        : '';
    if (!srcIconPath && existsFn(srcResources)) {
      const entries = readdirFn(srcResources);
      const icnsEntry = (Array.isArray(entries) ? entries : [])
        .map((e) => (typeof e === 'string' ? e : String(e?.name || '')))
        .find((n) => /\.icns$/i.test(n));
      if (icnsEntry) {
        srcIconPath = join(srcResources, icnsEntry);
      }
    }
    if (srcIconPath && existsFn(srcIconPath)) {
      const iconBuf = readFn(srcIconPath);
      writeFn(join(resourcesDir, 'launcher.icns'), iconBuf);
      hasCopiedIcon = true;
    }
  } catch {
    // 图标复制失败不阻塞启动器生成
  }

  const launcherBinPath = join(macOsDir, 'launcher');
  const launcherScript = [
    '#!/bin/sh',
    `exec /usr/bin/open -a ${shellSingleQuote(targetBundle)} --args ${REMOTE_DEBUG_LAUNCH_FLAG} "$@"`,
    '',
  ].join('\n');
  writeFn(launcherBinPath, launcherScript, 'utf8');
  if (typeof fsOps?.chmodFn === 'function') {
    fsOps.chmodFn(launcherBinPath, 0o755);
  } else {
    try {
      const fsMod = await import('node:fs');
      (fsMod.chmodSync || fsMod.default?.chmodSync)?.(launcherBinPath, 0o755);
    } catch {
      // 忽略沙箱 chmod 异常
    }
  }

  const iconPlistLines = hasCopiedIcon
    ? ['  <key>CFBundleIconFile</key>', '  <string>launcher.icns</string>']
    : [];
  const infoPlist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleExecutable</key>',
    '  <string>launcher</string>',
    '  <key>CFBundleIdentifier</key>',
    `  <string>${escapeXmlPlistText(spec.bundleId)}</string>`,
    '  <key>CFBundleName</key>',
    `  <string>${escapeXmlPlistText(spec.displayName)}</string>`,
    '  <key>CFBundleDisplayName</key>',
    `  <string>${escapeXmlPlistText(spec.displayName)}</string>`,
    '  <key>CFBundlePackageType</key>',
    '  <string>APPL</string>',
    '  <key>CFBundleShortVersionString</key>',
    '  <string>1.0.0</string>',
    '  <key>LSUIElement</key>',
    '  <true/>',
    ...iconPlistLines,
    `  <key>${MACOS_MANAGED_WRAPPER_KEY}</key>`,
    '  <true/>',
    '  <key>com.yuhuan.usageMonitor.targetBundle</key>',
    `  <string>${escapeXmlPlistText(targetBundle)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
  writeFn(join(contentsDir, 'Info.plist'), infoPlist, 'utf8');

  const lsregisterBin =
    '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
  const runner = execFileFn || runLauncherExecFile;
  try {
    if (execFileFn || existsFn(lsregisterBin)) {
      await runner(lsregisterBin, ['-f', spec.wrapperPath], { timeoutMs: 3000 });
    }
  } catch {
    // LaunchServices 索引刷新失败不阻断生成结果
  }

  return {
    ok: true,
    action: 'create_macos_wrapper',
    product: targetKind,
    wrapperPath: spec.wrapperPath,
    wrapperName: spec.wrapperName,
    targetBundle,
  };
}

/**
 * 安全移除 macOS `~/Applications` 下带本插件自管标记的启动器 `.app`（绝不删除无标记目录）。
 *
 * @param {{
 *   product?: 'desktop'|'ide'|'both',
 *   platform?: string,
 *   homeDir?: string,
 *   fsOps?: {
 *     existsFn?: typeof existsSync,
 *     readFn?: typeof readFileSync,
 *     rmFn?: typeof rmSync,
 *   }|null,
 *   allowInTest?: boolean,
 * }} [options]
 */
export function removeMacOsLaunchWrapper({
  product = 'both',
  platform = process.platform,
  homeDir = homedir(),
  fsOps = null,
  allowInTest = false,
} = {}) {
  if (isBlockedInTestSandbox(allowInTest)) {
    return { ok: false, status: 403, error: 'Disabled in test sandbox' };
  }
  if (platform !== 'darwin') {
    return { ok: false, status: 400, error: 'macOS wrapper is only supported on darwin' };
  }
  const existsFn = fsOps?.existsFn || existsSync;
  const readFn = fsOps?.readFn || readFileSync;
  const rmFn = fsOps?.rmFn || rmSync;
  const lstatFn = fsOps?.lstatFn || (fsOps?.existsFn ? null : lstatSync);
  const normProd = normalizeLauncherProduct(product, 'both');
  const kinds = normProd === 'ide' ? ['ide'] : normProd === 'desktop' ? ['desktop'] : ['desktop', 'ide'];
  const removedPaths = [];

  for (const kind of kinds) {
    const spec = getMacOsWrapperBundleSpec(kind, homeDir);
    if (hasSymlinkInWrapperBundle(spec.wrapperPath, lstatFn)) {
      return {
        ok: false,
        status: 409,
        error: 'Refusing to remove symbolic link at wrapper path',
      };
    }
    const plistPath = join(spec.wrapperPath, 'Contents', 'Info.plist');
    try {
      if (!existsFn(plistPath)) continue;
      const plistText = String(readFn(plistPath, 'utf8') || '');
      if (!plistText.includes(`<key>${MACOS_MANAGED_WRAPPER_KEY}</key>`)) continue;
      rmFn(spec.wrapperPath, { recursive: true, force: true });
      removedPaths.push(spec.wrapperPath);
    } catch {
      // 忽略单个删除异常
    }
  }

  return {
    ok: true,
    action: 'remove_macos_wrapper',
    removedPaths,
  };
}

export async function configureLinuxLaunchEntries(enabled, normProd, env, homeDir, ops) {
    const dataHome = env?.XDG_DATA_HOME || join(homeDir, '.local', 'share');
    const configHome = env?.XDG_CONFIG_HOME || join(homeDir, '.config');
    const userAppsDir = join(dataHome, 'applications');
    const userAutostartDir = join(configHome, 'autostart');
    const systemAppsDirs = [];
    const seenSysDirs = new Set([userAppsDir]);
    const addSysAppsDir = (d) => {
      const clean = String(d || '').trim();
      if (!clean || seenSysDirs.has(clean)) return;
      seenSysDirs.add(clean);
      systemAppsDirs.push(clean);
    };
    addSysAppsDir('/usr/share/applications');
    addSysAppsDir('/usr/local/share/applications');
    const rawDataDirs = String(env?.XDG_DATA_DIRS || '').trim();
    if (rawDataDirs) {
      const dataDirParts = /^[A-Za-z]:[\\/]/.test(rawDataDirs)
        ? rawDataDirs.split(';')
        : rawDataDirs.split(':');
      for (const base of dataDirParts) {
        const cleanBase = base.trim();
        if (cleanBase) {
          addSysAppsDir(
            cleanBase.startsWith('/')
              ? `${cleanBase.replace(/\/+$/, '')}/applications`
              : join(cleanBase, 'applications')
          );
        }
      }
    }

    const updatedPaths = [];
    const configuredPaths = [];
    const handledUserFileNames = new Set();

    const readDesktopTextSafe = (filePath) => {
      try {
        const st = ops.statFn(filePath);
        if (st && Number(st.size) > 65536) return '';
      } catch {
        // 允许单测 mock 仅实现 existsFn/readFn 而不提供 statFn
      }
      try {
        return String(ops.readFn(filePath, 'utf8') || '');
      } catch {
        return '';
      }
    };

    const fallbackDesktopNames =
      normProd === 'ide'
        ? ['antigravity-ide.desktop']
        : normProd === 'both'
          ? ['antigravity.desktop', 'antigravity-ide.desktop']
          : ['antigravity.desktop'];

    try {
      const userCandidates = collectLinuxDesktopCandidates(userAppsDir, ops, {
        filterByName: false,
        fallbackNames: fallbackDesktopNames,
      });
      for (const cand of userCandidates) {
        const rawText = readDesktopTextSafe(cand.full);
        if (!rawText) continue;
        const patched = patchLinuxDesktopEntryText(rawText, { enabled, product: normProd });
        if (!patched.matched) continue;
        handledUserFileNames.add(cand.name.toLowerCase());
        if (patched.changed) {
          writeTextFileAtomically(cand.full, patched.text, ops);
          updatedPaths.push(cand.full);
        }
        if (patched.configured) {
          configuredPaths.push(cand.full);
        }
      }

      if (enabled) {
        for (const sysDir of systemAppsDirs) {
          const sysCandidates = collectLinuxDesktopCandidates(sysDir, ops, {
            filterByName: true,
            fallbackNames: fallbackDesktopNames,
          });
          for (const cand of sysCandidates) {
            const nameKey = cand.name.toLowerCase();
            if (handledUserFileNames.has(nameKey)) continue;
            const rawText = readDesktopTextSafe(cand.full);
            if (!rawText) continue;
            const patched = patchLinuxDesktopEntryText(rawText, {
              enabled: true,
              product: normProd,
            });
            if (!patched.matched) continue;
            handledUserFileNames.add(nameKey);
            if (patched.changed) {
              const targetUserFile = join(userAppsDir, cand.name);
              writeTextFileAtomically(targetUserFile, patched.text, ops);
              updatedPaths.push(targetUserFile);
              if (patched.configured) {
                configuredPaths.push(targetUserFile);
              }
            } else if (patched.configured) {
              configuredPaths.push(cand.full);
            }
          }
        }
      }

      const autostartCandidates = collectLinuxDesktopCandidates(userAutostartDir, ops, {
        filterByName: false,
        fallbackNames: fallbackDesktopNames,
      });
      for (const cand of autostartCandidates) {
        const autoRaw = readDesktopTextSafe(cand.full);
        if (!autoRaw) continue;
        const patchedAuto = patchLinuxDesktopEntryText(autoRaw, { enabled, product: normProd });
        if (!patchedAuto.matched) continue;
        if (patchedAuto.changed) {
          writeTextFileAtomically(cand.full, patchedAuto.text, ops);
          updatedPaths.push(cand.full);
        }
        if (patchedAuto.configured) {
          configuredPaths.push(cand.full);
        }
      }

      return {
        checked: true,
        updated: updatedPaths.length > 0,
        alreadyConfigured: updatedPaths.length === 0 && configuredPaths.length > 0,
        configured: configuredPaths.length > 0,
        hasReadOnlyShortcuts: false,
        updatedPaths,
        configuredPaths,
        readOnlyPaths: [],
      };
    } catch (err) {
      return {
        checked: true,
        updated: false,
        alreadyConfigured: false,
        configured: false,
        hasReadOnlyShortcuts: false,
        updatedPaths,
        configuredPaths,
        readOnlyPaths: [],
        reason: 'linux_desktop_error',
        error: err?.message || String(err),
      };
    }
}

export async function relaunchPosixHost(
  spawnFn,
  platform,
  hostInfo,
  targetKind,
  cleanStaleFiles,
  cleanEnv,
  { resolvedProxyProfile = null, includeDebugPort = true } = {}
) {
  const spawner = spawnFn || spawnDetachedProcess;
  const posixProxyEnv = resolvedProxyProfile?.active
    ? {
        AGY_PROXY_URL: resolvedProxyProfile.url,
        AGY_PROXY_BYPASS: resolvedProxyProfile.bypass,
        AGY_PROXY_SPEC: resolvedProxyProfile.specKey,
        AGY_PROXY_CHROME_SERVER: resolvedProxyProfile.chromiumServer,
        AGY_PROXY_CHROME_BYPASS: resolvedProxyProfile.chromiumBypass,
        AGY_PROXY_FORCE_HTTP1: resolvedProxyProfile.forceHttp1 ? '1' : '0',
      }
    : {};

  if (platform === 'darwin') {
    const appTarget = hostInfo.appBundlePath || hostInfo.executablePath;
    const bundleDerivedName = hostInfo.appBundlePath
      ? basename(hostInfo.appBundlePath).replace(/\.app$/i, '').trim()
      : '';
    const appName =
      bundleDerivedName || (targetKind === 'ide' ? 'Antigravity IDE' : 'Antigravity');
    const bundleMacOsPrefix = hostInfo.appBundlePath
      ? `${hostInfo.appBundlePath.replace(/\/+$/, '')}/Contents/MacOS/`
      : '';
    const debugArgPart = includeDebugPort ? '--remote-debugging-port=0' : '';
    const darwinLaunchCmd = resolvedProxyProfile?.active
      ? [
          'p_url="$AGY_PROXY_URL"; p_bypass="$AGY_PROXY_BYPASS"; p_spec="$AGY_PROXY_SPEC"; p_chrome="$AGY_PROXY_CHROME_SERVER"; p_cbypass="$AGY_PROXY_CHROME_BYPASS"; p_h1="$AGY_PROXY_FORCE_HTTP1"',
          'unset AGY_PROXY_URL AGY_PROXY_BYPASS AGY_PROXY_SPEC AGY_PROXY_CHROME_SERVER AGY_PROXY_CHROME_BYPASS AGY_PROXY_FORCE_HTTP1',
          `export HTTP_PROXY="$p_url" HTTPS_PROXY="$p_url" ALL_PROXY="$p_url" http_proxy="$p_url" https_proxy="$p_url" all_proxy="$p_url" NO_PROXY="$p_bypass" no_proxy="$p_bypass" ${NETWORK_PROXY_MANAGED_ENV_KEY}="$p_spec"`,
          'gd_clean=""; old_ifs="$IFS"; IFS=","; for tok in $GODEBUG; do [ -n "$tok" ] && [ "$tok" != "http2client=0" ] && gd_clean="${gd_clean:+$gd_clean,}$tok"; done; IFS="$old_ifs"; if [ "$p_h1" = "1" ]; then gd_clean="${gd_clean:+$gd_clean,}http2client=0"; fi; if [ -n "$gd_clean" ]; then export GODEBUG="$gd_clean"; else unset GODEBUG; fi',
          `set -- --env "HTTP_PROXY=$p_url" --env "HTTPS_PROXY=$p_url" --env "ALL_PROXY=$p_url" --env "http_proxy=$p_url" --env "https_proxy=$p_url" --env "all_proxy=$p_url" --env "NO_PROXY=$p_bypass" --env "no_proxy=$p_bypass" --env "${NETWORK_PROXY_MANAGED_ENV_KEY}=$p_spec"`,
          'if [ -n "$GODEBUG" ]; then set -- "$@" --env "GODEBUG=$GODEBUG"; fi',
          `open -n -a "$AGY_RELAUNCH_APP" "$@" --args ${debugArgPart ? `${debugArgPart} ` : ''}"--proxy-server=$p_chrome" "--proxy-bypass-list=$p_cbypass" >/dev/null 2>&1 || open -n -a "$AGY_RELAUNCH_APP" --args ${debugArgPart ? `${debugArgPart} ` : ''}"--proxy-server=$p_chrome" "--proxy-bypass-list=$p_cbypass" >/dev/null 2>&1`,
        ].join('; ')
      : `open -a "$AGY_RELAUNCH_APP"${debugArgPart ? ` --args ${debugArgPart}` : ''} >/dev/null 2>&1`;
    const shScript = [
      'sleep 0.45',
      'find_main_pids() { if [ -n "$AGY_BUNDLE_MACOS" ]; then ps -axo pid=,command= 2>/dev/null | awk -v self="$$" \'BEGIN { pat = ENVIRON["AGY_BUNDLE_MACOS"] } $1 != self && index($0, pat) > 0 && tolower($0) !~ /helper/ { print $1 }\'; else pgrep -ax "$AGY_APP_NAME" 2>/dev/null || true; fi; }',
      'find_bundle_pids() { if [ -n "$AGY_BUNDLE_MACOS" ]; then ps -axo pid=,command= 2>/dev/null | awk -v self="$$" \'BEGIN { pat = ENVIRON["AGY_BUNDLE_MACOS"] } $1 != self && index($0, pat) > 0 { print $1 }\'; else pgrep -ax "$AGY_APP_NAME" 2>/dev/null || true; fi; }',
      'is_alive() { [ -n "$(find_main_pids)" ]; }',
      'if osascript -e \'on run argv\' -e \'tell application (item 1 of argv) to quit\' -e \'end run\' -- "$AGY_RELAUNCH_APP" >/dev/null 2>&1 || osascript -e \'on run argv\' -e \'tell application (item 1 of argv) to quit\' -e \'end run\' -- "$AGY_APP_NAME" >/dev/null 2>&1; then i=0; while [ $i -lt 25 ] && is_alive; do sleep 0.2; i=$((i+1)); done; fi',
      'if is_alive; then pids="$(find_bundle_pids)"; if [ -n "$pids" ]; then kill -TERM $pids >/dev/null 2>&1 || true; elif [ -z "$AGY_BUNDLE_MACOS" ]; then pkill -TERM -ax "$AGY_APP_NAME" >/dev/null 2>&1 || killall -TERM "$AGY_APP_NAME" >/dev/null 2>&1 || true; fi; j=0; while [ $j -lt 20 ] && is_alive; do sleep 0.2; j=$((j+1)); done; fi',
      'if is_alive; then pids="$(find_bundle_pids)"; if [ -n "$pids" ]; then kill -KILL $pids >/dev/null 2>&1 || true; elif [ -z "$AGY_BUNDLE_MACOS" ]; then pkill -KILL -ax "$AGY_APP_NAME" >/dev/null 2>&1 || killall -KILL "$AGY_APP_NAME" >/dev/null 2>&1 || true; fi; k=0; while [ $k -lt 15 ] && is_alive; do sleep 0.2; k=$((k+1)); done; fi',
      'old_ifs="$IFS"; set -f; IFS=":"; for f in $AGY_STALE_PORT_FILES; do [ -n "$f" ] && rm -f "$f"; done; set +f; IFS="$old_ifs"',
      'sleep 0.4',
      darwinLaunchCmd,
    ].join('; ');
    await spawner('/bin/sh', ['-c', shScript], {
      env: {
        ...cleanEnv,
        ...posixProxyEnv,
        AGY_APP_NAME: appName,
        AGY_RELAUNCH_APP: appTarget,
        AGY_BUNDLE_MACOS: bundleMacOsPrefix,
        AGY_STALE_PORT_FILES: cleanStaleFiles.join(':'),
      },
    });
    return {
      ok: true,
      relaunching: true,
      proxyActive: Boolean(resolvedProxyProfile?.active),
      product: targetKind,
      platform,
      executablePath: appTarget,
    };
  }

  const procLeaf =
    basename(hostInfo.executablePath) || (targetKind === 'ide' ? 'antigravity-ide' : 'antigravity');
  const linuxDebugPart = includeDebugPort ? '--remote-debugging-port=0' : '';
  const linuxLaunchCmd = resolvedProxyProfile?.active
    ? [
        'p_url="$AGY_PROXY_URL"; p_bypass="$AGY_PROXY_BYPASS"; p_spec="$AGY_PROXY_SPEC"; p_chrome="$AGY_PROXY_CHROME_SERVER"; p_cbypass="$AGY_PROXY_CHROME_BYPASS"; p_h1="$AGY_PROXY_FORCE_HTTP1"',
        'unset AGY_PROXY_URL AGY_PROXY_BYPASS AGY_PROXY_SPEC AGY_PROXY_CHROME_SERVER AGY_PROXY_CHROME_BYPASS AGY_PROXY_FORCE_HTTP1',
        `export HTTP_PROXY="$p_url" HTTPS_PROXY="$p_url" ALL_PROXY="$p_url" http_proxy="$p_url" https_proxy="$p_url" all_proxy="$p_url" NO_PROXY="$p_bypass" no_proxy="$p_bypass" ${NETWORK_PROXY_MANAGED_ENV_KEY}="$p_spec"`,
        'gd_clean=""; old_ifs="$IFS"; IFS=","; for tok in $GODEBUG; do [ -n "$tok" ] && [ "$tok" != "http2client=0" ] && gd_clean="${gd_clean:+$gd_clean,}$tok"; done; IFS="$old_ifs"; if [ "$p_h1" = "1" ]; then gd_clean="${gd_clean:+$gd_clean,}http2client=0"; fi; if [ -n "$gd_clean" ]; then export GODEBUG="$gd_clean"; else unset GODEBUG; fi',
        `nohup "$AGY_RELAUNCH_EXE" ${linuxDebugPart ? `${linuxDebugPart} ` : ''}"--proxy-server=$p_chrome" "--proxy-bypass-list=$p_cbypass" >/dev/null 2>&1 &`,
      ].join('; ')
    : `nohup "$AGY_RELAUNCH_EXE"${linuxDebugPart ? ` ${linuxDebugPart}` : ''} >/dev/null 2>&1 &`;
  const linuxScript = [
    'sleep 0.45',
    'uid="$(id -u)"',
    'real_exe="$(readlink -f "$AGY_RELAUNCH_EXE" 2>/dev/null || echo "$AGY_RELAUNCH_EXE")"',
    'collect_pids() { found=""; if [ -d /proc ]; then for d in /proc/[0-9]*; do p="${d#/proc/}"; [ "$p" = "$$" ] && continue; owner="$(stat -c %u "$d" 2>/dev/null || echo "")"; [ -n "$owner" ] && [ "$owner" != "$uid" ] && continue; exe="$(readlink -f "$d/exe" 2>/dev/null || readlink "$d/exe" 2>/dev/null | sed \'s/ (deleted)$//\')"; exe="$(printf "%s" "$exe" | sed \'s/ (deleted)$//\')"; if [ -n "$exe" ] && { [ "$exe" = "$AGY_RELAUNCH_EXE" ] || [ "$exe" = "$real_exe" ]; }; then found="$found $p"; continue; fi; if [ -r "$d/environ" ] && tr \'\\0\' \'\\n\' < "$d/environ" 2>/dev/null | grep -Fx -- "APPIMAGE=$AGY_RELAUNCH_EXE" >/dev/null 2>&1; then found="$found $p"; fi; done; fi; if [ -z "$found" ]; then found="$(pgrep -u "$uid" -f -- "$AGY_RELAUNCH_EXE" 2>/dev/null | grep -vw "$$" || true)"; fi; echo "$found"; }',
    'pids="$(collect_pids)"',
    'if [ -n "$pids" ]; then kill -TERM $pids >/dev/null 2>&1 || true; fi',
    'i=0; while [ $i -lt 25 ]; do pids="$(collect_pids)"; [ -z "$pids" ] && break; sleep 0.2; i=$((i+1)); done',
    'pids="$(collect_pids)"',
    'if [ -n "$pids" ]; then kill -KILL $pids >/dev/null 2>&1 || true; j=0; while [ $j -lt 15 ]; do pids="$(collect_pids)"; [ -z "$pids" ] && break; sleep 0.2; j=$((j+1)); done; fi',
    'old_ifs="$IFS"; set -f; IFS=":"; for f in $AGY_STALE_PORT_FILES; do [ -n "$f" ] && rm -f "$f"; done; set +f; IFS="$old_ifs"',
    linuxLaunchCmd,
  ].join('; ');
  await spawner('/bin/sh', ['-c', linuxScript], {
    env: {
      ...cleanEnv,
      ...posixProxyEnv,
      AGY_RELAUNCH_EXE: hostInfo.executablePath,
      AGY_PROC_NAME: procLeaf,
      AGY_STALE_PORT_FILES: cleanStaleFiles.join(':'),
    },
  });
  return {
    ok: true,
    relaunching: true,
    proxyActive: Boolean(resolvedProxyProfile?.active),
    product: targetKind,
    platform,
    executablePath: hostInfo.executablePath,
  };
}
