/** @fileoverview Windows 快捷方式快检、配置与 PowerShell/UAC/脱离 Job 重拉。 */

import {
  REMOTE_DEBUG_ANY_RE,
  REMOTE_DEBUG_LAUNCH_FLAG,
  ensureRemoteDebugFlagInArgs,
  normalizeLauncherProduct,
  resolveWindowsPowerShellExecutable,
  runLauncherExecFile,
} from './common.mjs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join, win32 as pathWin32 } from 'node:path';
import { WINDOWS_SHORTCUT_SCRIPT_FILE } from '../core/paths.mjs';
import { DATA_DIR } from '../core/environment.mjs';
import {
  MANAGED_PROXY_ENV_KEYS,
  NETWORK_PROXY_MANAGED_ENV_KEY,
} from '../proxy/system-proxy.mjs';

function matchesWindowsExeLeafForProduct(exeLeaf, product = 'desktop') {
  const lower = String(exeLeaf || '').trim().toLowerCase();
  const normProd = normalizeLauncherProduct(product, 'desktop');
  if (normProd === 'ide') return lower === 'antigravity ide.exe';
  if (normProd === 'both') return lower === 'antigravity.exe' || lower === 'antigravity ide.exe';
  return lower === 'antigravity.exe';
}

/**
 * 解析并无损修补 Windows `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 自启命令行字符串。
 * 严格仅匹配目标可执行文件名为 `Antigravity.exe` 的项（排除 `Antigravity IDE.exe` 及无关程序）。
 *
 * @param {unknown} rawValue
 * @param {{ enabled?: boolean }} [options]
 * @returns {{ matched: boolean, changed: boolean, configured: boolean, value: string }}
 */
export function patchWindowsRunRegistryCommand(rawValue, { enabled = true, product = 'desktop' } = {}) {
  const raw = String(rawValue ?? '').trim();
  if (!raw) {
    return { matched: false, changed: false, configured: false, value: raw };
  }
  const m = raw.match(/^\s*(?:"([^"]+)"|([^\s"]+))([\s\S]*)$/);
  if (!m) {
    return { matched: false, changed: false, configured: false, value: raw };
  }
  const exePath = String(m[1] || m[2] || '').trim();
  const exeLeaf = exePath.split(/[\\/]/).pop() || '';
  if (!matchesWindowsExeLeafForProduct(exeLeaf, product)) {
    return { matched: false, changed: false, configured: false, value: raw };
  }
  const quotedExe = m[1] ? `"${exePath}"` : /\s/.test(exePath) ? `"${exePath}"` : exePath;
  const patchedArgs = ensureRemoteDebugFlagInArgs(m[3] || '', { enabled });
  const nextValue = patchedArgs.args ? `${quotedExe} ${patchedArgs.args}` : quotedExe;
  return {
    matched: true,
    changed: nextValue !== raw,
    configured: patchedArgs.configured,
    value: nextValue,
  };
}

/**
 * 解析并无损修补 Windows `HKCU\Software\Classes\...\shell\open\command` 协议与文件关联命令行。
 * 将 `--remote-debugging-port=0` 置于主程序路径之后、原有 `--` 或 `"%1"` 占位符之前，确保 Chromium 将其识别为开关而非文件路径。
 *
 * @param {unknown} rawValue
 * @param {{ enabled?: boolean, product?: 'desktop'|'ide'|'both' }} [options]
 * @returns {{ matched: boolean, changed: boolean, configured: boolean, value: string }}
 */
export function patchWindowsShellOpenCommand(rawValue, { enabled = true, product = 'desktop' } = {}) {
  const raw = String(rawValue ?? '').trim();
  if (!raw) {
    return { matched: false, changed: false, configured: false, value: raw };
  }
  const m = raw.match(/^\s*(?:"([^"]+)"|([^\s"]+))([\s\S]*)$/);
  if (!m) {
    return { matched: false, changed: false, configured: false, value: raw };
  }
  const exePath = String(m[1] || m[2] || '').trim();
  const exeLeaf = exePath.split(/[\\/]/).pop() || '';
  if (!matchesWindowsExeLeafForProduct(exeLeaf, product)) {
    return { matched: false, changed: false, configured: false, value: raw };
  }
  const quotedExe = m[1] ? `"${exePath}"` : /\s/.test(exePath) ? `"${exePath}"` : exePath;
  const rest = String(m[3] || '').trim();

  if (enabled) {
    if (REMOTE_DEBUG_ANY_RE.test(rest)) {
      return { matched: true, changed: false, configured: true, value: raw };
    }
    const nextValue = rest
      ? `${quotedExe} ${REMOTE_DEBUG_LAUNCH_FLAG} ${rest}`
      : `${quotedExe} ${REMOTE_DEBUG_LAUNCH_FLAG}`;
    return {
      matched: true,
      changed: nextValue !== raw,
      configured: true,
      value: nextValue,
    };
  }

  const stripped = ensureRemoteDebugFlagInArgs(rest, { enabled: false });
  const nextValue = stripped.args ? `${quotedExe} ${stripped.args}` : quotedExe;
  return {
    matched: true,
    changed: nextValue !== raw,
    configured: stripped.configured,
    value: nextValue,
  };
}

function isWindowsVendorSubdirName(dirName) {
  const lower = String(dirName || '').trim().toLowerCase();
  if (!lower) return false;
  return lower.includes('antigravity') || /^google(?:\b|[\s_-]|$)/i.test(lower);
}

/**
 * 检查单个 Windows `.lnk` 二进制 Buffer 是否指向 `Antigravity.exe`（排除 `Antigravity IDE.exe`）及是否已包含调试端口参数。
 * 基于 `[MS-SHLLINK]` 原始字节扫描，纯内存耗时 `< 0.1ms`，无需拉起任何外部子进程或 COM 组件。
 *
 * @param {Buffer} buf
 * @returns {{ matched: boolean, hasDebugPort: boolean }}
 */
export function inspectWindowsLnkBuffer(buf, { product = 'desktop' } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 32 || buf.length > 65536) {
    return { matched: false, hasDebugPort: false };
  }
  const normProd = normalizeLauncherProduct(product, 'desktop');
  const ascii = buf.toString('latin1').toLowerCase();
  const utf16 = buf.toString('utf16le').toLowerCase();
  const hasIde =
    ascii.includes('\\antigravity ide.exe') ||
    utf16.includes('\\antigravity ide.exe') ||
    ascii.includes('/antigravity ide.exe') ||
    utf16.includes('/antigravity ide.exe') ||
    ascii.includes('antigravity ide.exe') ||
    utf16.includes('antigravity ide.exe');
  const hasDesktopExe =
    ascii.includes('\\antigravity.exe') ||
    utf16.includes('\\antigravity.exe') ||
    ascii.includes('/antigravity.exe') ||
    utf16.includes('/antigravity.exe');
  if (normProd === 'ide') {
    if (!hasIde) return { matched: false, hasDebugPort: false };
  } else if (normProd === 'both') {
    if (!hasIde && !hasDesktopExe) return { matched: false, hasDebugPort: false };
  } else {
    if (hasIde || !hasDesktopExe) return { matched: false, hasDebugPort: false };
  }
  const hasDebugPort =
    ascii.includes('--remote-debugging-port') || utf16.includes('--remote-debugging-port');
  return { matched: true, hasDebugPort };
}

/**
 * 纯 Node.js 零子进程快速扫描当前机器上的 `Antigravity.exe` / `Antigravity IDE.exe` 快捷方式配置状态（耗时通常 `< 2ms`）。
 * 桌面与任务栏严格仅扫描顶层 `.lnk`（绝不进入用户项目文件夹或 `node_modules`），开始菜单仅检查顶层及 Antigravity/Google 一级厂商子目录。
 *
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   homeDir?: string,
 *   extraDirs?: string[],
 *   product?: 'desktop'|'ide'|'both',
 *   fsOps?: {
 *     readdirFn?: typeof readdirSync,
 *     statFn?: typeof statSync,
 *     readFn?: typeof readFileSync,
 *   }|null,
 * }} [options]
 */
export function probeWindowsShortcutsFast({
  env = process.env,
  homeDir = homedir(),
  extraDirs = [],
  product = 'desktop',
  fsOps = null,
} = {}) {
  const readdirFn = fsOps?.readdirFn || readdirSync;
  const statFn = fsOps?.statFn || statSync;
  const readFn = fsOps?.readFn || readFileSync;

  const zhDesktop = '\u684C\u9762';
  const userProfile = String(env?.USERPROFILE || homeDir || '').trim();
  const appData = String(env?.APPDATA || (homeDir ? pathWin32.join(homeDir, 'AppData', 'Roaming') : '')).trim();
  const publicRoot = String(env?.PUBLIC || 'C:\\Users\\Public').trim();
  const programData = String(env?.ProgramData || 'C:\\ProgramData').trim();

  const flatDirs = [];
  if (Array.isArray(extraDirs)) {
    for (const d of extraDirs) {
      const clean = String(d || '').trim();
      if (clean) flatDirs.push(clean);
    }
  }
  if (userProfile) {
    flatDirs.push(pathWin32.join(userProfile, 'Desktop'), pathWin32.join(userProfile, zhDesktop));
  }
  for (const od of [env?.OneDrive, env?.OneDriveConsumer, env?.OneDriveCommercial]) {
    const cleanOd = String(od || '').trim();
    if (cleanOd) {
      flatDirs.push(pathWin32.join(cleanOd, 'Desktop'), pathWin32.join(cleanOd, zhDesktop));
    }
  }
  if (appData) {
    flatDirs.push(
      pathWin32.join(appData, 'Microsoft', 'Windows', 'Start Menu'),
      pathWin32.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'),
      pathWin32.join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar')
    );
  }
  if (publicRoot) {
    flatDirs.push(pathWin32.join(publicRoot, 'Desktop'), pathWin32.join(publicRoot, zhDesktop));
  }

  const programRoots = [];
  if (appData) {
    programRoots.push(pathWin32.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  }
  if (programData) {
    programRoots.push(pathWin32.join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  }

  const seenDirs = new Set();
  const candidateLnks = [];
  const seenLnks = new Set();

  const collectTopLevelLnks = (dirPath, expandVendorSubdirs = false) => {
    if (!dirPath) return;
    const normDir = dirPath.toLowerCase();
    if (seenDirs.has(normDir)) return;
    seenDirs.add(normDir);
    let entries = [];
    try {
      entries = readdirFn(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const name = String(ent?.name || '');
      if (!name) continue;
      if (ent.isFile?.() && name.toLowerCase().endsWith('.lnk')) {
        const full = pathWin32.join(dirPath, name);
        const key = full.toLowerCase();
        if (!seenLnks.has(key)) {
          seenLnks.add(key);
          candidateLnks.push(full);
        }
      } else if (
        expandVendorSubdirs &&
        ent.isDirectory?.() &&
        isWindowsVendorSubdirName(name)
      ) {
        collectTopLevelLnks(pathWin32.join(dirPath, name), false);
      }
    }
  };

  for (const d of flatDirs) collectTopLevelLnks(d, false);
  for (const p of programRoots) collectTopLevelLnks(p, true);

  const matchedPaths = [];
  const configuredPaths = [];
  const unconfiguredPaths = [];

  for (const lnkPath of candidateLnks) {
    try {
      const st = statFn(lnkPath);
      if (!st || st.size < 32 || st.size > 65536) continue;
      const buf = readFn(lnkPath);
      const res = inspectWindowsLnkBuffer(buf, { product });
      if (!res.matched) continue;
      matchedPaths.push(lnkPath);
      if (res.hasDebugPort) {
        configuredPaths.push(lnkPath);
      } else {
        unconfiguredPaths.push(lnkPath);
      }
    } catch {
      // 忽略单个无权限或损坏的快捷方式文件
    }
  }

  return {
    matchedPaths,
    configuredPaths,
    unconfiguredPaths,
    allConfigured: matchedPaths.length > 0 && unconfiguredPaths.length === 0,
  };
}

let cachedWinShortcutProvisionPs = '';

function getWinShortcutProvisionPs() {
  if (!cachedWinShortcutProvisionPs) {
    cachedWinShortcutProvisionPs = readFileSync(
      WINDOWS_SHORTCUT_SCRIPT_FILE,
      'utf8'
    ).trim();
  }
  return cachedWinShortcutProvisionPs;
}

const cachedDiscoveredWinDirsByHome = new Map();

function getCachedWinDiscoveredDirs(homeDir) {
  const key = String(homeDir || '').trim().toLowerCase();
  return cachedDiscoveredWinDirsByHome.get(key) || [];
}

function rememberWinDiscoveredDirs(homeDir, dirs) {
  if (!Array.isArray(dirs) || dirs.length === 0) return;
  const key = String(homeDir || '').trim().toLowerCase();
  const seen = new Set();
  const list = [];
  for (const d of dirs) {
    const clean = String(d || '').trim();
    if (!clean) continue;
    const norm = clean.toLowerCase();
    if (!seen.has(norm)) {
      seen.add(norm);
      list.push(clean);
    }
  }
  if (list.length > 0) {
    cachedDiscoveredWinDirsByHome.set(key, list);
  }
}

function psSingleQuote(val) {
  return `'${String(val ?? '').replace(/'/g, "''")}'`;
}

/**
 * 构建 Windows 脱离宿主 Job Object 的隐藏重拉内层脚本（写入临时 UTF-8 BOM `.ps1` 文件后拉起）。
 *
 * 权限自适应策略：
 * 1. 若存在 All-Users 只读公共快捷方式（`$readOnlyShortcuts.Count -gt 0`）且当前未提权，先通过 `-Verb RunAs`
 *    请求用户 UAC 授权一次性修补公共 `.lnk`（用户若点取消仍继续执行当次重拉，不阻塞会话恢复）；
 * 2. 先尝试常规温和关闭（`CloseMainWindow` + `Stop-Process`）；
 * 3. 若等待后仍有旧宿主进程存活（例如旧宿主是以管理员身份运行的，普通权限无法关闭），再请求一次 `-Verb RunAs`
 *    关闭旧管理员宿主并以管理员身份带参重开；
 * 4. 若当前脚本自身因提权运行但原宿主并非管理员（`$wasHostElevated -eq $false`），通过 `Shell.Application`
 *    委托桌面 `explorer.exe` 以普通权限启动新客户端，确保资源管理器文件拖拽进窗口不被 UIPI 阻断。
 *
 * @param {string} executablePath
 * @param {string[]} stalePortFiles
 * @param {'desktop'|'ide'|''} kind
 * @param {{ readOnlyShortcutPaths?: string[], psExePath?: string }} [extra]
 * @returns {string}
 */
function buildReadonlyShortcutPatchPsBlock(kind = 'desktop') {
  const normKind = normalizeLauncherProduct(kind, 'desktop');
  const buildExeLeafExpr = (varExpr) =>
    normKind === 'ide'
      ? `([System.IO.Path]::GetFileName(${varExpr}) -ieq 'Antigravity IDE.exe')`
      : normKind === 'both'
        ? `([System.IO.Path]::GetFileName(${varExpr}) -ieq 'Antigravity.exe' -or [System.IO.Path]::GetFileName(${varExpr}) -ieq 'Antigravity IDE.exe')`
        : `([System.IO.Path]::GetFileName(${varExpr}) -ieq 'Antigravity.exe')`;
  const regExeCond = buildExeLeafExpr('$exeCand');
  const lnkExeCond = buildExeLeafExpr('$lnkTarget');
  const coreLines = [
    '$ws = $null',
    'foreach ($item in $targets) {',
    '  if (-not $item) { continue }',
    "  if ($item.StartsWith('HKLM:Run:')) {",
    '    try {',
    '      $restKey = $item.Substring(9)',
    "      $sepIdx = $restKey.IndexOf('|')",
    '      if ($sepIdx -gt 0) {',
    '        $subPath = $restKey.Substring(0, $sepIdx)',
    '        $valName = $restKey.Substring($sepIdx + 1)',
    '        $rk = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($subPath, $false)',
    '        if ($rk) {',
    "          $rawCmd = [string]$rk.GetValue($valName, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
    '          $rk.Close()',
    '          if ($rawCmd -match \'^\\s*(?:"([^"]+)"|([^\\s"]+))(.*)$\') {',
    '            $exeCand = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }',
    '            $restPart = [string]$Matches[3]',
    `            if (${regExeCond} -and $restPart -notmatch '(?:^|\\s)--remote-debugging-port(?:=|\\s|$)') {`,
    '              $qExe = if ($Matches[1] -or $exeCand -match \'\\s\') { \'"\' + $exeCand + \'"\' } else { $exeCand }',
    "              $nextVal = ($qExe + ' ' + ($restPart.Trim() + ' --remote-debugging-port=0').Trim()).Trim()",
    '              $wk = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($subPath, $true)',
    '              if ($wk) { $wk.SetValue($valName, $nextVal, [Microsoft.Win32.RegistryValueKind]::String); $wk.Close() }',
    '            }',
    '          }',
    '        }',
    '      }',
    '    } catch {}',
    '    continue',
    '  }',
    "  if ($item.StartsWith('HKLM:Class:')) {",
    '    try {',
    '      $relKey = $item.Substring(11)',
    '      $rk = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($relKey, $false)',
    '        if ($rk) {',
    "        $rawOpen = [string]$rk.GetValue('', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
    '        $rk.Close()',
    '        if ($rawOpen -match \'^\\s*(?:"([^"]+)"|([^\\s"]+))(.*)$\') {',
    '          $exeCand = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }',
    '          $restOpen = ([string]$Matches[3]).Trim()',
    `          if (${regExeCond} -and $restOpen -notmatch '(?:^|\\s)--remote-debugging-port(?:=|\\s|$)') {`,
    '            $qExe = if ($Matches[1] -or $exeCand -match \'\\s\') { \'"\' + $exeCand + \'"\' } else { $exeCand }',
    "            $nextOpen = if ($restOpen) { $qExe + ' --remote-debugging-port=0 ' + $restOpen } else { $qExe + ' --remote-debugging-port=0' }",
    '            $wk = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($relKey, $true)',
    "            if ($wk) { $wk.SetValue('', $nextOpen, [Microsoft.Win32.RegistryValueKind]::String); $wk.Close() }",
    '          }',
    '        }',
    '      }',
    '    } catch {}',
    '    continue',
    '  }',
    '  if (Test-Path -LiteralPath $item) {',
    '    try {',
    '      if (-not $ws) { $ws = New-Object -ComObject WScript.Shell }',
    '      $sc = $ws.CreateShortcut($item)',
    '      $lnkTarget = [string]$sc.TargetPath',
    '      $cur = [string]$sc.Arguments',
    `      if (${lnkExeCond} -and $cur -notmatch '(?:^|\\s)--remote-debugging-port(?:=|\\s|$)') {`,
    "        $sc.Arguments = ($cur.Trim() + ' --remote-debugging-port=0').Trim()",
    '        $sc.Save()',
    '      }',
    '    } catch {}',
    '  }',
    '}',
  ];
  const fnLines = [
    'function Patch-ShortcutList($targets) {',
    '  if (-not $targets -or $targets.Count -eq 0) { return }',
    ...coreLines.map((line) => `  ${line}`),
    '}',
  ].join('\n');
  const quotedLines = coreLines
    .map((line) => `      '${line.replace(/'/g, "''")}',`)
    .join('\n');
  return { fnLines, quotedLines };
}

export function buildWindowsRelaunchInnerScript(
  executablePath,
  stalePortFiles = [],
  kind = 'desktop',
  extra = {}
) {
  const procName = kind === 'ide' ? 'Antigravity IDE' : 'Antigravity';
  const psExe = String(extra?.psExePath || 'powershell.exe').trim() || 'powershell.exe';
  const proxyProfile = extra?.proxyProfile && typeof extra.proxyProfile === 'object' ? extra.proxyProfile : null;
  const hasActiveProxy = Boolean(proxyProfile?.active && proxyProfile?.url);
  const clearManagedProxy = Boolean(
    extra?.clearManagedProxy || (proxyProfile && !hasActiveProxy && proxyProfile.clearManaged)
  );
  const includeDebugPort = extra?.includeDebugPort !== false;
  const { fnLines, quotedLines } = buildReadonlyShortcutPatchPsBlock(kind);
  const portLiterals = (Array.isArray(stalePortFiles) ? stalePortFiles : [])
    .map((p) => String(p || '').trim())
    .filter(Boolean)
    .map(psSingleQuote)
    .join(', ');
  const roLiterals = (Array.isArray(extra?.readOnlyShortcutPaths) ? extra.readOnlyShortcutPaths : [])
    .map((p) => String(p || '').trim())
    .filter(Boolean)
    .map(psSingleQuote)
    .join(', ');

  const launchArgParts = [];
  if (includeDebugPort) launchArgParts.push(REMOTE_DEBUG_LAUNCH_FLAG);
  if (hasActiveProxy && proxyProfile.chromiumServer) {
    launchArgParts.push(`"--proxy-server=${proxyProfile.chromiumServer}"`);
    if (proxyProfile.chromiumBypass) {
      launchArgParts.push(`"--proxy-bypass-list=${proxyProfile.chromiumBypass}"`);
    }
  }
  const launchArgLine = launchArgParts.join(' ');
  const launchArgPsLiteral = psSingleQuote(launchArgLine);

  const psGodebugMerge = (enable) => [
    "$gdTokens = @(([string]$env:GODEBUG) -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ -and $_ -ne 'http2client=0' })",
    ...(enable ? ["$gdTokens += 'http2client=0'"] : []),
    "if ($gdTokens.Count -gt 0) { $env:GODEBUG = ($gdTokens -join ',') } else { Remove-Item Env:GODEBUG -ErrorAction SilentlyContinue }",
  ];
  const psClearKeysList = [
    ...MANAGED_PROXY_ENV_KEYS,
    NETWORK_PROXY_MANAGED_ENV_KEY,
    'AGY_CLEAR_MANAGED_PROXY',
  ]
    .map((k) => `Env:${k}`)
    .join(',');

  const proxyEnvLines = hasActiveProxy
    ? [
        `$env:HTTP_PROXY = ${psSingleQuote(proxyProfile.url)}`,
        `$env:HTTPS_PROXY = ${psSingleQuote(proxyProfile.url)}`,
        `$env:ALL_PROXY = ${psSingleQuote(proxyProfile.url)}`,
        `$env:http_proxy = ${psSingleQuote(proxyProfile.url)}`,
        `$env:https_proxy = ${psSingleQuote(proxyProfile.url)}`,
        `$env:all_proxy = ${psSingleQuote(proxyProfile.url)}`,
        `$env:NO_PROXY = ${psSingleQuote(proxyProfile.bypass)}`,
        `$env:no_proxy = ${psSingleQuote(proxyProfile.bypass)}`,
        `$env:${NETWORK_PROXY_MANAGED_ENV_KEY} = ${psSingleQuote(proxyProfile.specKey)}`,
        ...psGodebugMerge(Boolean(proxyProfile.forceHttp1)),
      ]
    : clearManagedProxy
      ? [
          `if ($env:${NETWORK_PROXY_MANAGED_ENV_KEY} -or $env:AGY_CLEAR_MANAGED_PROXY -eq '1') {`,
          `  Remove-Item ${psClearKeysList} -ErrorAction SilentlyContinue`,
          ...psGodebugMerge(false).map((line) => `  ${line}`),
          '}',
        ]
      : [];
  const proxyEnvBlock = proxyEnvLines.join('\n');
  const elevProxyLines = proxyEnvLines.map((line) => `    ${psSingleQuote(line)},`).join('\n');

  return `
param([string]$HostElevated = '0')
if ($PSCommandPath) {
  try { [System.IO.File]::WriteAllText(($PSCommandPath + '.ack'), [string]$PID) } catch {}
}
Start-Sleep -Milliseconds 480
$exe = ${psSingleQuote(executablePath)}
$procName = ${psSingleQuote(procName)}
$psExe = ${psSingleQuote(psExe)}
$launchArgLine = ${launchArgPsLiteral}
$hasProxyEnv = ${hasActiveProxy ? '$true' : '$false'}
$staleList = @(${portLiterals})
$readOnlyShortcuts = @(${roLiterals})
$wasHostElevated = ($HostElevated -eq '1') -or ($env:AGY_HOST_WAS_ELEVATED -eq '1')
$isSelfElevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$mySid = (Get-Process -Id $PID).SessionId

if (-not $exe -or -not (Test-Path -LiteralPath $exe)) {
  $livePath = Get-Process -Name $procName -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $mySid -and $_.Path } | Select-Object -First 1 -ExpandProperty Path
  if ($livePath) { $exe = [string]$livePath }
}

${fnLines}

if ($readOnlyShortcuts.Count -gt 0) {
  if ($isSelfElevated) {
    Patch-ShortcutList $readOnlyShortcuts
  } else {
    $elevPatchPs1 = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-monitor-uac-lnk-" + $PID + ".ps1")
    $roJoined = ($readOnlyShortcuts | ForEach-Object { "'" + ($_.Replace("'", "''")) + "'" }) -join ', '
    $elevBody = @(
      ('$targets = @(' + $roJoined + ')'),
${quotedLines}
      'Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue'
    ) -join "\`r\`n"
    try {
      [System.IO.File]::WriteAllText($elevPatchPs1, $elevBody, (New-Object System.Text.UTF8Encoding($true)))
      Start-Process -FilePath $psExe -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $elevPatchPs1) -ErrorAction Stop
    } catch {
      if (Test-Path -LiteralPath $elevPatchPs1) { Remove-Item -LiteralPath $elevPatchPs1 -Force -ErrorAction SilentlyContinue }
    }
  }
}

$findTargets = {
  @(Get-Process -Name $procName -ErrorAction SilentlyContinue | Where-Object {
    $_.SessionId -eq $mySid -and (-not $_.Path -or -not $exe -or [string]::Equals($_.Path, $exe, [System.StringComparison]::OrdinalIgnoreCase))
  })
}

$initial = & $findTargets
foreach ($p in $initial) {
  try {
    if ($p.MainWindowHandle -ne 0) { [void]$p.CloseMainWindow() }
  } catch {}
}
Start-Sleep -Milliseconds 850

$remaining = & $findTargets
foreach ($p in $remaining) {
  try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch {}
}

for ($i = 0; $i -lt 25; $i++) {
  if ((& $findTargets).Count -eq 0) { break }
  Start-Sleep -Milliseconds 200
}

if ((& $findTargets).Count -gt 0 -and -not $isSelfElevated -and $exe -and (Test-Path -LiteralPath $exe)) {
  $elevRelaunchPs1 = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-monitor-uac-relaunch-" + $PID + ".ps1")
  $staleJoined = ($staleList | ForEach-Object { "'" + ($_.Replace("'", "''")) + "'" }) -join ', '
  $exeLit = "'" + $exe.Replace("'", "''") + "'"
  $procLit = "'" + $procName.Replace("'", "''") + "'"
  $argLit = "'" + $launchArgLine.Replace("'", "''") + "'"
  $elevKillBody = @(
    ('$exe = ' + $exeLit),
    ('$procName = ' + $procLit),
    ('$launchArgLine = ' + $argLit),
    ('$staleList = @(' + $staleJoined + ')'),
    '$mySid = (Get-Process -Id $PID).SessionId',
    '$findTargets = { @(Get-Process -Name $procName -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $mySid -and (-not $_.Path -or -not $exe -or [string]::Equals($_.Path, $exe, [System.StringComparison]::OrdinalIgnoreCase)) }) }',
    '& $findTargets | Stop-Process -Force -ErrorAction SilentlyContinue',
    'for ($i = 0; $i -lt 25; $i++) { if ((& $findTargets).Count -eq 0) { break }; Start-Sleep -Milliseconds 200 }',
    'foreach ($fp in $staleList) { if ($fp -and (Test-Path -LiteralPath $fp)) { Remove-Item -LiteralPath $fp -Force -ErrorAction SilentlyContinue } }',
    'foreach ($ev in @(''ELECTRON_RUN_AS_NODE'', ''ELECTRON_NO_ATTACH_CONSOLE'', ''VSCODE_IPC_HOOK'', ''CHROME_CRASHPAD_PIPE_NAME'')) { Remove-Item -Path (''Env:\\'' + $ev) -ErrorAction SilentlyContinue }',
${elevProxyLines}
    '$wd = Split-Path -Parent $exe',
    'if ($launchArgLine) { Start-Process -FilePath $exe -ArgumentList $launchArgLine -WorkingDirectory $wd } else { Start-Process -FilePath $exe -WorkingDirectory $wd }',
    'Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue'
  ) -join "\`r\`n"
  try {
    [System.IO.File]::WriteAllText($elevRelaunchPs1, $elevKillBody, (New-Object System.Text.UTF8Encoding($true)))
    Start-Process -FilePath $psExe -Verb RunAs -WindowStyle Hidden -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $elevRelaunchPs1) -ErrorAction Stop
    if ($PSCommandPath) {
      $ackPath = $PSCommandPath + '.ack'
      if (Test-Path -LiteralPath $ackPath) { Remove-Item -LiteralPath $ackPath -Force -ErrorAction SilentlyContinue }
      if (Test-Path -LiteralPath $PSCommandPath) { Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue }
    }
    exit 0
  } catch {
    if (Test-Path -LiteralPath $elevRelaunchPs1) { Remove-Item -LiteralPath $elevRelaunchPs1 -Force -ErrorAction SilentlyContinue }
  }
}

foreach ($fp in $staleList) {
  if ($fp -and (Test-Path -LiteralPath $fp)) {
    try { Remove-Item -LiteralPath $fp -Force -ErrorAction SilentlyContinue } catch {}
  }
}

${proxyEnvBlock}

if ($exe -and (Test-Path -LiteralPath $exe)) {
  foreach ($ev in @('ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'VSCODE_IPC_HOOK', 'CHROME_CRASHPAD_PIPE_NAME')) {
    Remove-Item -Path ('Env:\\' + $ev) -ErrorAction SilentlyContinue
  }
  $workDir = Split-Path -Parent $exe
  if ($isSelfElevated -and -not $wasHostElevated -and -not $hasProxyEnv) {
    try {
      $shellApp = New-Object -ComObject Shell.Application
      $shellApp.ShellExecute($exe, $launchArgLine, $workDir, 'open', 1)
    } catch {
      if ($launchArgLine) {
        Start-Process -FilePath $exe -ArgumentList $launchArgLine -WorkingDirectory $workDir
      } else {
        Start-Process -FilePath $exe -WorkingDirectory $workDir
      }
    }
  } else {
    if ($launchArgLine) {
      Start-Process -FilePath $exe -ArgumentList $launchArgLine -WorkingDirectory $workDir
    } else {
      Start-Process -FilePath $exe -WorkingDirectory $workDir
    }
  }
}

if ($PSCommandPath) {
  $ackPath = $PSCommandPath + '.ack'
  if (Test-Path -LiteralPath $ackPath) {
    Remove-Item -LiteralPath $ackPath -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path -LiteralPath $PSCommandPath) {
    Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
  }
}
`.trim();
}

const WIN_OUT_OF_JOB_DISPATCH_PS = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$psBin = if ($env:AGY_PS_EXE) { $env:AGY_PS_EXE } else { 'powershell.exe' }
$relaunchPs1 = [string]$env:AGY_RELAUNCH_PS1
$ackFile = if ($relaunchPs1) { $relaunchPs1 + '.ack' } else { '' }
if ($ackFile -and (Test-Path -LiteralPath $ackFile)) {
  Remove-Item -LiteralPath $ackFile -Force -ErrorAction SilentlyContinue
}
$curIdent = [Security.Principal.WindowsIdentity]::GetCurrent()
$isElev = ([Security.Principal.WindowsPrincipal]$curIdent).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$mySid = (Get-Process -Id $PID).SessionId
$elevFlag = if ($isElev) { '1' } else { '0' }
$env:AGY_HOST_WAS_ELEVATED = $elevFlag
$innerArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $relaunchPs1 + '" -HostElevated ' + $elevFlag
$fullCmd = '"' + $psBin + '" ' + $innerArgs

function Wait-RelaunchAck([int]$TimeoutMs = 1600, [int]$CandidatePid = 0) {
  if (-not $ackFile) { return $true }
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
    if (Test-Path -LiteralPath $ackFile) { return $true }
    if ($CandidatePid -gt 0 -and -not (Get-Process -Id $CandidatePid -ErrorAction SilentlyContinue)) {
      Start-Sleep -Milliseconds 60
      return [bool](Test-Path -LiteralPath $ackFile)
    }
    Start-Sleep -Milliseconds 50
  }
  return [bool](Test-Path -LiteralPath $ackFile)
}

$shellPreservesElev = -not $isElev
if ($isElev) {
  try {
    $uacKey = Get-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System' -ErrorAction SilentlyContinue
    $luaOff = ($null -ne $uacKey) -and ($uacKey.EnableLUA -eq 0)
    $isBuiltInAdmin = ($null -ne $curIdent.User) -and $curIdent.User.Value.EndsWith('-500')
    $filterAdmin = ($null -ne $uacKey) -and ($uacKey.FilterAdministratorToken -eq 1)
    if ($luaOff -or ($isBuiltInAdmin -and -not $filterAdmin)) {
      $shellPreservesElev = $true
    }
  } catch {}
}

$triedWmi = $false
if ($isElev -and -not $shellPreservesElev) {
  $triedWmi = $true
  try {
    $wmiRes = ([wmiclass]'Win32_Process').Create($fullCmd)
    if ($wmiRes -and $wmiRes.ReturnValue -eq 0 -and (Wait-RelaunchAck 1600 ([int]$wmiRes.ProcessId))) {
      Write-Output '{"ok":true,"method":"wmi_elevated"}'
      exit 0
    }
  } catch {}
}

if (@(Get-Process -Name 'explorer' -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $mySid }).Count -gt 0) {
  try {
    $shellApp = New-Object -ComObject Shell.Application
    $shellApp.ShellExecute($psBin, $innerArgs, '', 'open', 0)
    if (Wait-RelaunchAck 1800 0) {
      Write-Output '{"ok":true,"method":"shell_application"}'
      exit 0
    }
  } catch {}
}

if (-not $triedWmi) {
  try {
    $wmiRes = ([wmiclass]'Win32_Process').Create($fullCmd)
    if ($wmiRes -and $wmiRes.ReturnValue -eq 0 -and (Wait-RelaunchAck 1600 ([int]$wmiRes.ProcessId))) {
      $wmiMethod = if ($isElev) { 'wmi_elevated' } else { 'wmi_fallback' }
      Write-Output ('{"ok":true,"method":"' + $wmiMethod + '"}')
      exit 0
    }
  } catch {}
}

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $psBin
$psi.Arguments = $innerArgs
$psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
$psi.UseShellExecute = $true
$sp = [System.Diagnostics.Process]::Start($psi)
$spPid = if ($sp) { [int]$sp.Id } else { 0 }
if (Wait-RelaunchAck 1800 $spPid) {
  $mName = if ($isElev) { 'start_process_elevated' } else { 'start_process' }
  Write-Output ('{"ok":true,"method":"' + $mName + '"}')
  exit 0
}
Write-Output '{"ok":false,"error":"relaunch_script_blocked"}'
exit 1
`.trim();

export async function configureWindowsLaunchEntries(
  enabled, fastCheckIfActive, normProd, env, homeDir, execFileFn, ops
) {
    // 稳态零子进程快检：当调试端口已活跃或处于周期复检且所有 `.lnk` 字节内均已含参数时，直接返回（<2ms，不拉起 PowerShell）
    if (!execFileFn && fastCheckIfActive) {
      const fast = probeWindowsShortcutsFast({
        env,
        homeDir,
        extraDirs: getCachedWinDiscoveredDirs(homeDir),
        product: normProd,
        fsOps: ops,
      });
      if (enabled && fast.allConfigured) {
        return {
          checked: true,
          fastPath: true,
          updated: false,
          alreadyConfigured: true,
          configured: true,
          hasReadOnlyShortcuts: false,
          updatedPaths: [],
          configuredPaths: fast.configuredPaths,
          readOnlyPaths: [],
        };
      }
      if (!enabled && fast.configuredPaths.length === 0) {
        return {
          checked: true,
          fastPath: true,
          updated: false,
          alreadyConfigured: false,
          configured: false,
          hasReadOnlyShortcuts: false,
          updatedPaths: [],
          configuredPaths: [],
          readOnlyPaths: [],
        };
      }
    }

    try {
      const runner = execFileFn || runLauncherExecFile;
      const psExe = execFileFn ? 'powershell.exe' : resolveWindowsPowerShellExecutable(env, ops.existsFn);
      const out = await runner(
        psExe,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', getWinShortcutProvisionPs()],
        {
          timeoutMs: 10000,
          env: {
            ...env,
            AGY_LAUNCH_ENABLED: enabled ? '1' : '0',
            AGY_LAUNCH_PRODUCT: normProd,
          },
        }
      );
      const trimmed = String(out || '').trim();
      const jsonLine = trimmed.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{')) || '';
      const parsed = jsonLine ? JSON.parse(jsonLine) : null;
      const updatedPaths = Array.isArray(parsed?.updatedPaths)
        ? parsed.updatedPaths.map(String).filter(Boolean)
        : [];
      const configuredPaths = Array.isArray(parsed?.configuredPaths)
        ? parsed.configuredPaths.map(String).filter(Boolean)
        : [];
      const readOnlyPaths = Array.isArray(parsed?.readOnlyPaths)
        ? parsed.readOnlyPaths.map(String).filter(Boolean)
        : [];
      const hasSplitReadOnly = Boolean(
        Array.isArray(parsed?.readOnlyDesktopPaths) || Array.isArray(parsed?.readOnlyIdePaths)
      );
      const readOnlyDesktopPaths = Array.isArray(parsed?.readOnlyDesktopPaths)
        ? parsed.readOnlyDesktopPaths.map(String).filter(Boolean)
        : [];
      const readOnlyIdePaths = Array.isArray(parsed?.readOnlyIdePaths)
        ? parsed.readOnlyIdePaths.map(String).filter(Boolean)
        : [];
      if (Array.isArray(parsed?.discoveredDirs) && parsed.discoveredDirs.length > 0) {
        rememberWinDiscoveredDirs(homeDir, parsed.discoveredDirs);
      }
      const hasReadOnlyShortcuts = enabled && readOnlyPaths.length > 0;
      return {
        checked: true,
        updated: updatedPaths.length > 0,
        alreadyConfigured: updatedPaths.length === 0 && configuredPaths.length > 0,
        configured: configuredPaths.length > 0,
        hasReadOnlyShortcuts,
        updatedPaths,
        configuredPaths,
        readOnlyPaths,
        readOnlyDesktopPaths,
        readOnlyIdePaths,
        readOnlySplitByProduct: hasSplitReadOnly,
      };
    } catch (err) {
      return {
        checked: true,
        updated: false,
        alreadyConfigured: false,
        configured: false,
        hasReadOnlyShortcuts: false,
        updatedPaths: [],
        configuredPaths: [],
        readOnlyPaths: [],
        reason: 'win_shortcut_error',
        error: err?.message || String(err),
      };
    }
}

export async function relaunchWindowsHost({
  env,
  existsFn,
  execFileFn,
  hostInfo,
  cleanStaleFiles,
  targetKind,
  cleanReadOnlyPaths,
  homeDir,
  mkdirFn,
  writeFileFn,
  cleanEnv,
  platform,
  resolvedProxyProfile = null,
  hadManagedProxyInEnv = false,
  includeDebugPort = true,
}) {
    const psExe = execFileFn ? 'powershell.exe' : resolveWindowsPowerShellExecutable(env, existsFn);
    const innerScript = buildWindowsRelaunchInnerScript(
      hostInfo.executablePath,
      cleanStaleFiles,
      targetKind,
      {
        readOnlyShortcutPaths: cleanReadOnlyPaths,
        psExePath: psExe,
        proxyProfile: resolvedProxyProfile,
        clearManagedProxy: hadManagedProxyInEnv && !resolvedProxyProfile?.active,
        includeDebugPort,
      }
    );
    const tempDir = String(env?.TEMP || env?.TMP || DATA_DIR || homeDir).trim();
    mkdirFn(tempDir, { recursive: true });
    const randomSuffix = randomBytes(6).toString('hex');
    const relaunchPs1Path = join(tempDir, `agy-monitor-relaunch-${process.pid}-${randomSuffix}.ps1`);
    // UTF-8 with BOM ensures Windows PowerShell 5.1 parses non-ASCII paths accurately across all system locales
    writeFileFn(relaunchPs1Path, `\uFEFF${innerScript}\r\n`, 'utf8');

    const runner = execFileFn || runLauncherExecFile;
    try {
      const dispatchOut = await runner(
        psExe,
        [
          '-Sta',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          WIN_OUT_OF_JOB_DISPATCH_PS,
        ],
        {
          timeoutMs: 9000,
          env: {
            ...cleanEnv,
            ...(hadManagedProxyInEnv && !resolvedProxyProfile?.active
              ? { AGY_CLEAR_MANAGED_PROXY: '1' }
              : {}),
            AGY_PS_EXE: psExe,
            AGY_RELAUNCH_PS1: relaunchPs1Path,
          },
        }
      );
      const lastJsonLine =
        String(dispatchOut || '')
          .trim()
          .split(/\r?\n/)
          .reverse()
          .find((l) => l.trim().startsWith('{')) || '';
      if (lastJsonLine) {
        let parsedDispatch = null;
        try {
          parsedDispatch = JSON.parse(lastJsonLine);
        } catch {
          parsedDispatch = null;
        }
        if (parsedDispatch && parsedDispatch.ok === false) {
          throw new Error(parsedDispatch.error || 'Windows relaunch dispatch reported failure');
        }
      }
    } catch (err) {
      try {
        unlinkSync(relaunchPs1Path);
      } catch {
        // Ignore cleanup errors when custom writeFileFn was used in unit tests
      }
      try {
        unlinkSync(`${relaunchPs1Path}.ack`);
      } catch {
        // Ignore missing ack file
      }
      return {
        ok: false,
        status: 500,
        error: err?.message || 'Failed to dispatch Windows host relaunch',
      };
    }
    return {
      ok: true,
      relaunching: true,
      proxyActive: Boolean(resolvedProxyProfile?.active),
      product: targetKind,
      platform,
      executablePath: hostInfo.executablePath,
    };
}
