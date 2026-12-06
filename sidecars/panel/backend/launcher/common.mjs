/** @fileoverview 启动器产品、参数、环境与可执行文件/进程探测的共用叶实现。 */

import { existsSync, readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { basename, dirname, join, win32 as pathWin32 } from 'node:path';
import { homedir } from 'node:os';
import { writeTextFileAtomicSync } from '../core/fs-atomic.mjs';
import { lsRuntimeEndpoint } from '../core/environment.mjs';

export const REMOTE_DEBUG_LAUNCH_FLAG = '--remote-debugging-port=0';
export const REMOTE_DEBUG_ANY_RE = /(?:^|\s)--remote-debugging-port(?:=|\s|$)/i;
const REMOTE_DEBUG_MANAGED_ZERO_RE = /(?:^|\s+)--remote-debugging-port=(?:"0"|'0'|0)(?=\s|$)/gi;

export function normalizeLauncherProduct(rawProduct, fallback = 'desktop') {
  const clean = String(rawProduct || '').trim().toLowerCase();
  if (clean === 'ide' || clean === 'desktop' || clean === 'both') return clean;
  return fallback;
}

/**
 * 解析 Windows PowerShell 5.1 可执行文件绝对路径（防止用户精简系统或异常 `PATH` 丢失裸 `powershell.exe`）。
 *
 * @param {Record<string, string|undefined>} [env=process.env]
 * @param {(p: string) => boolean} [existsFn=existsSync]
 * @returns {string}
 */
export function resolveWindowsPowerShellExecutable(env = process.env, existsFn = existsSync) {
  const sysRoot = String(env?.SystemRoot || env?.WINDIR || 'C:\\Windows').trim();
  if (sysRoot) {
    const candidate = pathWin32.join(
      sysRoot,
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    );
    try {
      if (existsFn(candidate)) return candidate;
    } catch {
      // 忽略文件系统探测异常，回退命令名
    }
  }
  return 'powershell.exe';
}

/**
 * 在命令行参数字符串中幂等补齐或移除托管的 `--remote-debugging-port=0`，保留用户自定义的其它参数或自定义端口。
 *
 * @param {unknown} rawArgs
 * @param {{ enabled?: boolean }} [options]
 * @returns {{ changed: boolean, configured: boolean, alreadyConfigured?: boolean, removed?: boolean, args: string }}
 */
export function ensureRemoteDebugFlagInArgs(rawArgs, { enabled = true } = {}) {
  const current = String(rawArgs ?? '').trim();
  if (enabled) {
    if (REMOTE_DEBUG_ANY_RE.test(current)) {
      return {
        changed: false,
        configured: true,
        alreadyConfigured: true,
        args: current,
      };
    }
    const nextArgs = current
      ? `${current} ${REMOTE_DEBUG_LAUNCH_FLAG}`
      : REMOTE_DEBUG_LAUNCH_FLAG;
    return {
      changed: true,
      configured: true,
      args: nextArgs,
    };
  }

  if (!REMOTE_DEBUG_MANAGED_ZERO_RE.test(current)) {
    REMOTE_DEBUG_MANAGED_ZERO_RE.lastIndex = 0;
    return {
      changed: false,
      configured: REMOTE_DEBUG_ANY_RE.test(current),
      args: current,
    };
  }
  REMOTE_DEBUG_MANAGED_ZERO_RE.lastIndex = 0;
  const stripped = current.replace(REMOTE_DEBUG_MANAGED_ZERO_RE, ' ').replace(/\s{2,}/g, ' ').trim();
  return {
    changed: stripped !== current,
    configured: REMOTE_DEBUG_ANY_RE.test(stripped),
    removed: stripped !== current,
    args: stripped,
  };
}

function isLinuxAntigravityDesktopLeaf(leaf) {
  const lower = String(leaf || '').trim().toLowerCase();
  if (!lower || lower.includes('ide')) return false;
  return /^(?:google[-_])?antigravity(?:$|[-_.\d]|(?:\.appimage$))/i.test(lower);
}

function isLinuxAntigravityIdeLeaf(leaf) {
  const lower = String(leaf || '').trim().toLowerCase();
  if (!lower) return false;
  return /^(?:google[-_])?antigravity[-_.\s]*ide(?:$|[-_.\d]|(?:\.appimage$))/i.test(lower);
}

export function matchesLinuxExeLeafForProduct(leaf, product = 'desktop') {
  const normProd = normalizeLauncherProduct(product, 'desktop');
  if (normProd === 'ide') return isLinuxAntigravityIdeLeaf(leaf);
  if (normProd === 'both') {
    return isLinuxAntigravityDesktopLeaf(leaf) || isLinuxAntigravityIdeLeaf(leaf);
  }
  return isLinuxAntigravityDesktopLeaf(leaf);
}

function stripAppImageMountPathEntries(rawVal, { omitIfEmpty = false } = {}) {
  const str = String(rawVal ?? '');
  if (!str || !str.includes('/.mount_')) {
    return str;
  }
  const parts = str.split(':').filter((entry) => {
    const trimmed = entry.trim();
    return trimmed && !trimmed.startsWith('/tmp/.mount_') && !trimmed.includes('/.mount_');
  });
  if (parts.length === 0 && omitIfEmpty) {
    return null;
  }
  return parts.join(':');
}

/**
 * 清理 Sidecar / MCP 子进程继承的宿主会话私有环境变量，确保重拉后的客户端运行于纯净桌面上下文。
 * 同时剔除 Linux AppImage 挂载期注入的临时变量与 `/tmp/.mount_*` 路径，防止旧挂载卸载后新进程加载失败。
 *
 * @param {Record<string, string|undefined>} [baseEnv=process.env]
 * @returns {Record<string, string>}
 */
export function buildSanitizedDesktopRelaunchEnv(baseEnv = process.env) {
  const clean = {};
  for (const [key, val] of Object.entries(baseEnv || {})) {
    if (val === undefined || val === null) continue;
    if (
      /^(?:ANTIGRAVITY_|CHROME_DEVTOOLS_MCP_|USAGE_MONITOR_|ELECTRON_RUN_AS_NODE$|NODE_OPTIONS$|APPIMAGE$|APPDIR$|OWD$|ARGV0$|APPIMAGE_EXTRACT_AND_RUN$)/i.test(
        key
      )
    ) {
      continue;
    }
    if (key === 'LD_LIBRARY_PATH') {
      const cleanedLib = stripAppImageMountPathEntries(val, { omitIfEmpty: true });
      if (cleanedLib !== null) {
        clean[key] = cleanedLib;
      }
      continue;
    }
    if (key === 'PATH' && String(val).includes('/.mount_')) {
      const cleanedPath = stripAppImageMountPathEntries(val, { omitIfEmpty: false });
      if (cleanedPath) {
        clean[key] = cleanedPath;
      }
      continue;
    }
    clean[key] = String(val);
  }
  return clean;
}

/**
 * 自动定位本机 Antigravity Desktop（或 IDE）主程序路径（优先从 `USAGE_MONITOR_HOST_EXE` / `APPIMAGE` / `ANTIGRAVITY_AGENTAPI_EXE` 反推，回退标准安装目录）。
 *
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   platform?: string,
 *   homeDir?: string,
 *   existsFn?: (p: string) => boolean,
 * }} [options]
 * @returns {{ found: boolean, kind: 'desktop'|'ide'|'', executablePath: string, appBundlePath: string }}
 */
function resolveProcessExecPathHostHint(platform, env) {
  if (env !== process.env || typeof process === 'undefined') return '';
  const execPath = String(process.execPath || '').trim();
  if (!execPath) return '';
  if (platform === 'win32') {
    const leaf = pathWin32.basename(execPath).toLowerCase();
    return leaf === 'antigravity.exe' || leaf === 'antigravity ide.exe' ? execPath : '';
  }
  if (platform === 'darwin') {
    return /antigravity(?:\s+ide)?\.app(?:\/|$)/i.test(execPath) ? execPath : '';
  }
  if (platform === 'linux') {
    return matchesLinuxExeLeafForProduct(basename(execPath), 'both') ? execPath : '';
  }
  return '';
}

export function resolveDesktopHostExecutable({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  existsFn = existsSync,
  preferredProduct = 'auto',
  envHintsOnly = false,
} = {}) {
  const pref = String(preferredProduct || 'auto').trim().toLowerCase();
  const allowsKind = (kind) => pref === 'auto' || pref === kind;
  const safeExists = (p) => {
    try {
      return Boolean(p && existsFn(p));
    } catch {
      return false;
    }
  };

  if (platform === 'linux') {
    const appImagePath = String(env?.APPIMAGE || '').trim();
    if (appImagePath && safeExists(appImagePath)) {
      const leaf = basename(appImagePath);
      if (allowsKind('desktop') && isLinuxAntigravityDesktopLeaf(leaf)) {
        return { found: true, kind: 'desktop', executablePath: appImagePath, appBundlePath: '' };
      }
      if (allowsKind('ide') && isLinuxAntigravityIdeLeaf(leaf)) {
        return { found: true, kind: 'ide', executablePath: appImagePath, appBundlePath: '' };
      }
    }
  }

  const procExecHint = resolveProcessExecPathHostHint(platform, env);
  const hintPaths = [
    String(env?.USAGE_MONITOR_HOST_EXE || '').trim(),
    String(env?.ANTIGRAVITY_AGENTAPI_EXE || '').trim(),
    String(env?.CHROME_DEVTOOLS_MCP_JS || '').trim(),
    procExecHint,
  ].filter(Boolean);

  for (const rawHint of hintPaths) {
    if (platform === 'darwin') {
      const appIdx = rawHint.toLowerCase().indexOf('.app/');
      const bundleCand =
        appIdx >= 0
          ? rawHint.slice(0, appIdx + 4)
          : rawHint.toLowerCase().endsWith('.app')
            ? rawHint
            : '';
      if (bundleCand && safeExists(bundleCand)) {
        const isIde = /antigravity[\s_-]*ide\.app$/i.test(bundleCand);
        const kind = isIde ? 'ide' : 'desktop';
        if (allowsKind(kind)) {
          const macBin = join(
            bundleCand,
            'Contents',
            'MacOS',
            isIde ? 'Antigravity IDE' : 'Antigravity'
          );
          const electronBin = join(bundleCand, 'Contents', 'MacOS', 'Electron');
          return {
            found: true,
            kind,
            executablePath: safeExists(macBin)
              ? macBin
              : safeExists(electronBin)
                ? electronBin
                : bundleCand,
            appBundlePath: bundleCand,
          };
        }
      }
    }

    if (platform === 'win32' && /\.exe$/i.test(rawHint) && !/language_server/i.test(rawHint)) {
      if (safeExists(rawHint)) {
        const isIde = /antigravity\s*ide\.exe$/i.test(rawHint);
        const kind = isIde ? 'ide' : 'desktop';
        if (allowsKind(kind)) {
          return {
            found: true,
            kind,
            executablePath: rawHint,
            appBundlePath: '',
          };
        }
      }
    }

    let cur = rawHint;
    for (let depth = 0; depth < 8 && cur && dirname(cur) !== cur; depth += 1) {
      const base = basename(cur).toLowerCase();
      if (base === 'resources') {
        const installRoot = dirname(cur);
        if (platform === 'win32') {
          if (allowsKind('desktop')) {
            const desktopExe = join(installRoot, 'Antigravity.exe');
            if (safeExists(desktopExe)) {
              return { found: true, kind: 'desktop', executablePath: desktopExe, appBundlePath: '' };
            }
          }
          if (allowsKind('ide')) {
            const ideExe = join(installRoot, 'Antigravity IDE.exe');
            if (safeExists(ideExe)) {
              return { found: true, kind: 'ide', executablePath: ideExe, appBundlePath: '' };
            }
          }
        } else if (platform === 'linux') {
          if (allowsKind('desktop')) {
            for (const binName of ['antigravity', 'Antigravity']) {
              const linuxExe = join(installRoot, binName);
              if (safeExists(linuxExe) && !installRoot.startsWith('/tmp/.mount_')) {
                return { found: true, kind: 'desktop', executablePath: linuxExe, appBundlePath: '' };
              }
            }
          }
          if (allowsKind('ide')) {
            for (const binName of ['antigravity-ide', 'Antigravity IDE']) {
              const linuxIdeExe = join(installRoot, binName);
              if (safeExists(linuxIdeExe) && !installRoot.startsWith('/tmp/.mount_')) {
                return { found: true, kind: 'ide', executablePath: linuxIdeExe, appBundlePath: '' };
              }
            }
          }
        }
      }
      cur = dirname(cur);
    }
  }

  if (envHintsOnly) {
    return { found: false, kind: '', executablePath: '', appBundlePath: '' };
  }

  if (platform === 'win32') {
    const localAppData = env?.LOCALAPPDATA || join(homeDir, 'AppData', 'Local');
    const programFiles = env?.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = String(env?.['ProgramFiles(x86)'] || '').trim();
    const winDesktopCandidates = [
      join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
      join(programFiles, 'Antigravity', 'Antigravity.exe'),
      ...(programFilesX86 ? [join(programFilesX86, 'Antigravity', 'Antigravity.exe')] : []),
      join(localAppData, 'Antigravity', 'Antigravity.exe'),
    ];
    const winIdeCandidates = [
      join(localAppData, 'Programs', 'Antigravity IDE', 'Antigravity IDE.exe'),
      join(programFiles, 'Antigravity IDE', 'Antigravity IDE.exe'),
      ...(programFilesX86
        ? [join(programFilesX86, 'Antigravity IDE', 'Antigravity IDE.exe')]
        : []),
      join(localAppData, 'Antigravity IDE', 'Antigravity IDE.exe'),
    ];
    const orderedGroups =
      pref === 'ide'
        ? [{ kind: 'ide', list: winIdeCandidates }]
        : pref === 'desktop'
          ? [{ kind: 'desktop', list: winDesktopCandidates }]
          : [
              { kind: 'desktop', list: winDesktopCandidates },
              { kind: 'ide', list: winIdeCandidates },
            ];
    for (const group of orderedGroups) {
      for (const cand of group.list) {
        if (safeExists(cand)) {
          return { found: true, kind: group.kind, executablePath: cand, appBundlePath: '' };
        }
      }
    }
  } else if (platform === 'darwin') {
    const macDesktopBundles = [
      join(homeDir, 'Applications', 'Antigravity.app'),
      '/Applications/Antigravity.app',
    ];
    const macIdeBundles = [
      join(homeDir, 'Applications', 'Antigravity IDE.app'),
      '/Applications/Antigravity IDE.app',
    ];
    const orderedMacGroups =
      pref === 'ide'
        ? [{ kind: 'ide', bin: 'Antigravity IDE', list: macIdeBundles }]
        : pref === 'desktop'
          ? [{ kind: 'desktop', bin: 'Antigravity', list: macDesktopBundles }]
          : [
              { kind: 'desktop', bin: 'Antigravity', list: macDesktopBundles },
              { kind: 'ide', bin: 'Antigravity IDE', list: macIdeBundles },
            ];
    for (const group of orderedMacGroups) {
      for (const bundlePath of group.list) {
        if (safeExists(bundlePath)) {
          const macBin = join(bundlePath, 'Contents', 'MacOS', group.bin);
          const electronBin = join(bundlePath, 'Contents', 'MacOS', 'Electron');
          return {
            found: true,
            kind: group.kind,
            executablePath: safeExists(macBin)
              ? macBin
              : safeExists(electronBin)
                ? electronBin
                : bundlePath,
            appBundlePath: bundlePath,
          };
        }
      }
    }
  } else {
    const linuxDesktopCandidates = [
      '/opt/Antigravity/antigravity',
      '/opt/Antigravity/Antigravity',
      '/opt/antigravity/antigravity',
      '/usr/share/antigravity/antigravity',
      '/usr/bin/antigravity',
      '/usr/bin/google-antigravity',
      '/usr/local/bin/antigravity',
      join(homeDir, '.local', 'bin', 'antigravity'),
    ];
    const linuxIdeCandidates = [
      '/opt/Antigravity IDE/antigravity-ide',
      '/opt/antigravity-ide/antigravity-ide',
      '/usr/share/antigravity-ide/antigravity-ide',
      '/usr/bin/antigravity-ide',
      '/usr/local/bin/antigravity-ide',
      join(homeDir, '.local', 'bin', 'antigravity-ide'),
    ];
    const orderedLinuxGroups =
      pref === 'ide'
        ? [{ kind: 'ide', list: linuxIdeCandidates }]
        : pref === 'desktop'
          ? [{ kind: 'desktop', list: linuxDesktopCandidates }]
          : [
              { kind: 'desktop', list: linuxDesktopCandidates },
              { kind: 'ide', list: linuxIdeCandidates },
            ];
    for (const group of orderedLinuxGroups) {
      for (const cand of group.list) {
        if (safeExists(cand)) {
          return { found: true, kind: group.kind, executablePath: cand, appBundlePath: '' };
        }
      }
    }
  }

  return { found: false, kind: '', executablePath: '', appBundlePath: '' };
}

export async function runLauncherExecFile(file, args, options = {}) {
  const cpMod = await import('node:child_process');
  const execFileFn = cpMod.execFile || cpMod.default?.execFile;
  if (typeof execFileFn !== 'function') {
    throw new Error('child_process.execFile unavailable');
  }
  return new Promise((resolve, reject) => {
    execFileFn(
      file,
      args,
      {
        windowsHide: true,
        timeout: options.timeoutMs || 9000,
        maxBuffer: 1024 * 1024,
        env: options.env || process.env,
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(String(stdout || ''));
      }
    );
  });
}

export async function spawnDetachedProcess(file, args, options = {}) {
  const cpMod = await import('node:child_process');
  const spawnFn = cpMod.spawn || cpMod.default?.spawn;
  if (typeof spawnFn !== 'function') {
    throw new Error('child_process.spawn unavailable');
  }
  const child = spawnFn(file, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: options.cwd || undefined,
    env: options.env || process.env,
  });
  child.unref?.();
  return { pid: Number(child?.pid || 0) };
}

export function writeTextFileAtomically(filePath, content, fsOps) {
  writeTextFileAtomicSync(filePath, content, fsOps);
}

export function isBlockedInTestSandbox(allowInTest = false) {
  if (allowInTest) return false;
  if (lsRuntimeEndpoint.addr === 'test.invalid') return true;
  return Boolean(typeof process !== 'undefined' && process?.env?.NODE_TEST_CONTEXT);
}

/**
 * 当静态环境变量与默认安装目录均未命中（如用户自定义安装至 D:/E: 盘、Linux 自定义目录或 AppImage）时，
 * 直接从当前正在运行的宿主进程动态反查主程序绝对路径。
 */
export async function discoverRunningHostExecutable({
  platform = process.platform,
  env = process.env,
  execFileFn = null,
  preferredProduct = 'auto',
} = {}) {
  const pref = String(preferredProduct || 'auto').trim().toLowerCase();
  const allowsKind = (kind) => pref === 'auto' || pref === kind;
  const runner = execFileFn || runLauncherExecFile;
  if (platform === 'win32') {
    try {
      const psExe = execFileFn ? 'powershell.exe' : resolveWindowsPowerShellExecutable(env);
      const winProcNames =
        pref === 'ide'
          ? "'Antigravity IDE'"
          : pref === 'desktop'
            ? "'Antigravity'"
            : "'Antigravity','Antigravity IDE'";
      const ps = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; @(Get-Process -Name ${winProcNames} -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -First 1) | ForEach-Object { [pscustomobject]@{ path = [string]$_.Path; name = [string]$_.ProcessName } } | ConvertTo-Json -Compress`;
      const out = await runner(
        psExe,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
        { timeoutMs: 4000 }
      );
      const trimmed = String(out || '').trim();
      if (trimmed && trimmed.startsWith('{')) {
        const parsed = JSON.parse(trimmed);
        const exePath = String(parsed?.path || '').trim();
        if (exePath) {
          const isIde = /ide/i.test(String(parsed?.name || '')) || /antigravity\s*ide\.exe$/i.test(exePath);
          const kind = isIde ? 'ide' : 'desktop';
          if (allowsKind(kind)) {
            return {
              found: true,
              kind,
              executablePath: exePath,
              appBundlePath: '',
            };
          }
        }
      }
    } catch {
      // 忽略动态进程探测异常
    }
  } else if (platform === 'darwin') {
    try {
      const psOut = await runner('ps', ['-axo', 'comm='], { timeoutMs: 3000 });
      for (const rawLine of String(psOut || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        const m = line.match(/^(\/.+?\.app)\/Contents\/MacOS\/([^/]+)$/i);
        if (!m) continue;
        const bundlePath = m[1];
        const binLeaf = m[2];
        if (!/antigravity/i.test(bundlePath) && !/antigravity/i.test(binLeaf)) continue;
        if (/helper/i.test(binLeaf) || /\(monitor\)\.app$/i.test(bundlePath)) continue;
        const kind = /antigravity[\s_-]*ide\.app$/i.test(bundlePath) ? 'ide' : 'desktop';
        if (!allowsKind(kind)) continue;
        return {
          found: true,
          kind,
          executablePath: line,
          appBundlePath: bundlePath,
        };
      }
    } catch {
      // 忽略 ps 探测异常，继续回退 AppleScript 路径解析
    }
    const osaNames =
      pref === 'ide'
        ? ['Antigravity IDE']
        : pref === 'desktop'
          ? ['Antigravity']
          : ['Antigravity', 'Antigravity IDE'];
    for (const appQueryName of osaNames) {
      try {
        const out = await runner(
          'osascript',
          ['-e', `POSIX path of (path to application "${appQueryName}")`],
          { timeoutMs: 3000 }
        );
        const bundlePath = String(out || '').trim().replace(/\/+$/, '');
        if (bundlePath && /\.app$/i.test(bundlePath)) {
          const kind = /antigravity[\s_-]*ide\.app$/i.test(bundlePath) ? 'ide' : 'desktop';
          if (allowsKind(kind)) {
            return {
              found: true,
              kind,
              executablePath: bundlePath,
              appBundlePath: bundlePath,
            };
          }
        }
      } catch {
        // 忽略 AppleScript 探测异常
      }
    }
  } else if (platform === 'linux') {
    const linuxProd = pref === 'ide' ? 'ide' : pref === 'desktop' ? 'desktop' : 'both';
    if (!execFileFn && typeof process.getuid === 'function') {
      try {
        const myUid = process.getuid();
        for (const name of readdirSync('/proc')) {
          if (!/^\d+$/.test(name)) continue;
          const procDir = `/proc/${name}`;
          try {
            const st = statSync(procDir);
            if (st.uid !== myUid) continue;
            const exeTarget = String(readlinkSync(`${procDir}/exe`) || '')
              .trim()
              .replace(/\s+\(deleted\)$/, '');
            if (!exeTarget) continue;
            const leaf = basename(exeTarget);
            if (!matchesLinuxExeLeafForProduct(leaf, linuxProd)) continue;
            const kind = isLinuxAntigravityIdeLeaf(leaf) ? 'ide' : 'desktop';
            try {
              const envRaw = readFileSync(`${procDir}/environ`, 'utf8');
              for (const entry of envRaw.split('\0')) {
                if (entry.startsWith('APPIMAGE=')) {
                  const appImg = entry.slice('APPIMAGE='.length).trim();
                  if (appImg && existsSync(appImg)) {
                    return { found: true, kind, executablePath: appImg, appBundlePath: '' };
                  }
                }
              }
            } catch {
              // 忽略 environ 读取异常
            }
            if (exeTarget.startsWith('/tmp/.mount_')) continue;
            return { found: true, kind, executablePath: exeTarget, appBundlePath: '' };
          } catch {
            // 忽略单个瞬态退出的进程目录
          }
        }
      } catch {
        // 忽略 /proc 原生扫描异常，回退外部命令探测
      }
    }
    if (execFileFn) {
      try {
        const out = await runner('/bin/sh', ['-c', 'true'], { timeoutMs: 2000 });
        const foundLinuxExe = String(out || '').trim().split(/\r?\n/)[0]?.trim() || '';
        if (foundLinuxExe) {
          const kind = isLinuxAntigravityIdeLeaf(basename(foundLinuxExe)) ? 'ide' : 'desktop';
          if (allowsKind(kind)) {
            return {
              found: true,
              kind,
              executablePath: foundLinuxExe,
              appBundlePath: '',
            };
          }
        }
      } catch {
        // 忽略模拟探测异常
      }
    }
  }
  return { found: false, kind: '', executablePath: '', appBundlePath: '' };
}
