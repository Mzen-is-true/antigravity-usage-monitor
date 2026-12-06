/** @fileoverview WSL, Secret Service and macOS Keychain adapters and platform probe caches. */

import {
  DARWIN_SECURITY_STDIN_MAX_RAW_BYTES,
  compactCredentialBufferForDarwin,
  decodeDarwinKeychainStdout,
  unwrapGoKeyringBase64,
} from './credentials.mjs';
import { existsSync, readFileSync } from 'node:fs';

export const HOST_CREDENTIAL_SERVICE = 'gemini';
export const HOST_CREDENTIAL_ACCOUNT = 'antigravity';
export const HOST_CREDENTIAL_TARGET = 'gemini:antigravity';
export const MONITOR_VAULT_SERVICE = 'antigravity-usage-monitor';
export const MONITOR_MASTER_KEY_ACCOUNT = 'vault-master-key';
const UNSUPPORTED_PROBE_TTL_MS = 15_000;
export const MAX_CACHED_POSIX_ENTRIES = 16;

let cachedHostProcVersion = null;
const cachedPlatformProbes = new Map();
function setCachedPlatformProbe(cacheKey, info) {
  if (!cacheKey) return;
  if (!cachedPlatformProbes.has(cacheKey) && cachedPlatformProbes.size >= MAX_CACHED_POSIX_ENTRIES) {
    const oldestKey = cachedPlatformProbes.keys().next().value;
    if (oldestKey !== undefined) cachedPlatformProbes.delete(oldestKey);
  }
  cachedPlatformProbes.set(cacheKey, { info, at: Date.now() });
}

function isSecretServiceMissingStderr(stderr) {
  return /org\.freedesktop\.secrets|not provided by any \.service|serviceunknown|cannot autolaunch|unable to autolaunch|dbus-launch|no such interface/i.test(
    String(stderr || '')
  );
}

export function isAccountPlatformSupported(platform = process.platform) {
  return platform === 'win32' || platform === 'darwin' || platform === 'linux';
}

export function isWslEnvironment({
  platform = process.platform,
  env = process.env,
  readProcVersion = null,
} = {}) {
  if (platform !== 'linux') return false;
  if (env?.WSL_DISTRO_NAME || env?.WSL_INTEROP) return true;
  if (typeof readProcVersion === 'function') {
    try {
      return /microsoft|wsl/i.test(String(readProcVersion() || ''));
    } catch {
      return false;
    }
  }
  if (process.platform !== 'linux' || env !== process.env) return false;
  if (cachedHostProcVersion === null) {
    try {
      cachedHostProcVersion = existsSync('/proc/version')
        ? String(readFileSync('/proc/version', 'utf8') || '')
        : '';
    } catch {
      cachedHostProcVersion = '';
    }
  }
  return /microsoft|wsl/i.test(cachedHostProcVersion);
}

export function appendWslBridgeEnv(baseEnv = {}, keys = []) {
  const existing = String(baseEnv.WSLENV || '')
    .split(':')
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set(existing.map((entry) => entry.split('/')[0]));
  for (const rawKey of keys) {
    const cleanKey = String(rawKey || '').split('/')[0];
    if (cleanKey && !seen.has(cleanKey)) {
      seen.add(cleanKey);
      existing.push(rawKey);
    }
  }
  return { ...baseEnv, WSLENV: existing.join(':') };
}

function sanitizeWslDistroSlug(env = process.env) {
  const raw = String(env?.WSL_DISTRO_NAME || 'default').trim();
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48) || 'default';
}

const WSL_WINCRED_PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class UmWslWinCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public long LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredReadW(string target, uint type, int flags, out IntPtr credPtr);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredWriteW([In] ref CREDENTIAL userCred, uint flags);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredDeleteW(string target, uint type, int flags);

  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr cred);
}
"@
$op = $env:UM_CRED_OP
$target = $env:UM_CRED_TARGET
$user = if ([string]::IsNullOrEmpty($env:UM_CRED_USER)) { 'antigravity' } else { $env:UM_CRED_USER }
if ($op -eq 'probe') {
  Write-Output '{"ok":true}'
} elseif ($op -eq 'read') {
  $ptr = [IntPtr]::Zero
  if ([UmWslWinCred]::CredReadW($target, 1, 0, [ref]$ptr)) {
    [byte[]]$bytes = $null
    try {
      $c = [Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [Type][UmWslWinCred+CREDENTIAL])
      $sz = [int]$c.CredentialBlobSize
      $bytes = New-Object byte[] $sz
      if ($sz -gt 0 -and $c.CredentialBlob -ne [IntPtr]::Zero) {
        [Runtime.InteropServices.Marshal]::Copy($c.CredentialBlob, $bytes, 0, $sz)
      }
      Write-Output ('{"ok":true,"exists":true,"data":"' + [Convert]::ToBase64String($bytes) + '"}')
    } finally {
      if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
      [UmWslWinCred]::CredFree($ptr)
    }
  } else {
    $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    if ($err -eq 1168) { Write-Output '{"ok":true,"exists":false,"data":""}' }
    else { Write-Output ('{"ok":false,"error":"wincred_read_' + $err + '"}'); exit 1 }
  }
} elseif ($op -eq 'write') {
  $b64 = [Console]::In.ReadToEnd().Trim()
  [byte[]]$bytes = $null
  $blobPtr = [IntPtr]::Zero
  try {
    $bytes = [Convert]::FromBase64String($b64)
    if ($bytes.Length -gt 2560) {
      Write-Output '{"ok":false,"error":"credentialTooLarge"}'; exit 1
    }
    if ($bytes.Length -gt 0) {
      $blobPtr = [Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)
      [Runtime.InteropServices.Marshal]::Copy($bytes, 0, $blobPtr, $bytes.Length)
    }
    $cred = New-Object UmWslWinCred+CREDENTIAL
    $cred.Type = 1
    $cred.TargetName = $target
    $cred.CredentialBlobSize = [uint32]$bytes.Length
    $cred.CredentialBlob = $blobPtr
    $cred.Persist = 2
    $cred.UserName = $user
    if (-not [UmWslWinCred]::CredWriteW([ref]$cred, 0)) {
      $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
      Write-Output ('{"ok":false,"error":"wincred_write_' + $err + '"}'); exit 1
    }
    Write-Output '{"ok":true}'
  } finally {
    if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
    if ($blobPtr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::FreeHGlobal($blobPtr) }
  }
} elseif ($op -eq 'delete') {
  if (-not [UmWslWinCred]::CredDeleteW($target, 1, 0)) {
    $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    if ($err -ne 1168) { Write-Output ('{"ok":false,"error":"wincred_del_' + $err + '"}'); exit 1 }
  }
  Write-Output '{"ok":true}'
} else {
  Write-Output '{"ok":false,"error":"unknown_op"}'; exit 1
}
`.trim();

export function defaultRunSpawnSyncFactory(cpMod) {
  const spawnSyncFn = cpMod?.spawnSync || cpMod?.default?.spawnSync;
  return (cmd, args, opts = {}) => {
    if (typeof spawnSyncFn !== 'function') {
      return { status: 1, error: new Error('spawnSync unavailable'), stdout: '', stderr: '' };
    }
    return spawnSyncFn(cmd, args, opts);
  };
}

function runWslWinCredOp(runSpawn, env, op, target, { user = 'antigravity', inputB64 = undefined } = {}) {
  const bridgeEnv = appendWslBridgeEnv(
    {
      ...env,
      UM_CRED_OP: op,
      UM_CRED_TARGET: target,
      UM_CRED_USER: user,
    },
    ['UM_CRED_OP', 'UM_CRED_TARGET', 'UM_CRED_USER']
  );
  const res = runSpawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', WSL_WINCRED_PS_SCRIPT],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
      env: bridgeEnv,
      ...(inputB64 !== undefined
        ? { input: inputB64, stdio: ['pipe', 'pipe', 'pipe'] }
        : { stdio: ['ignore', 'pipe', 'pipe'] }),
    }
  );
  const lastLine =
    String(res?.stdout || '')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .at(-1) || '';
  try {
    const parsed = JSON.parse(lastLine);
    if (res?.status === 0 && parsed?.ok) return parsed;
    const rawErr = String(parsed?.error || '');
    if (/^wincred_(?:read|write|del)_(?:5|1312)$/.test(rawErr)) {
      return { ok: false, error: 'credentialAccessDenied' };
    }
    return { ok: false, error: rawErr || 'storeFailed' };
  } catch {
    return { ok: false, error: res?.error?.message || 'storeFailed' };
  }
}

export function resolveWslWindowsAppDataPosix(runSpawn, env = process.env) {
  try {
    const cmdRes = runSpawn('cmd.exe', ['/d', '/c', 'echo %APPDATA%'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 4000,
      env,
    });
    if (cmdRes?.error || cmdRes?.status !== 0) return '';
    const winPath =
      String(cmdRes.stdout || '')
        .trim()
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean) || '';
    if (!winPath || winPath.toUpperCase() === '%APPDATA%') return '';
    const wslRes = runSpawn('wslpath', ['-u', winPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      env,
    });
    if (!wslRes?.error && wslRes?.status === 0) {
      const converted = String(wslRes.stdout || '').trim();
      if (converted) return converted;
    }
    const m = winPath.match(/^([A-Za-z]):[\\/](.*)$/);
    return m ? `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}` : '';
  } catch {
    return '';
  }
}

export function createPosixKeyringAdapter({
  platform = process.platform,
  env = process.env,
  wslMode = isWslEnvironment({ platform, env }),
  runSpawn = null,
  useGlobalCache = false,
  forcePassphraseOnly = false,
  onDegradePassphraseOnly = null,
} = {}) {
  const wslDistro = wslMode ? sanitizeWslDistroSlug(env) : '';
  const wslMasterKeyTarget = `AntigravityUsageMonitor:wsl:${wslDistro}:master-key`;
  const cacheKey = `${platform}|${wslMode ? `wsl:${wslDistro}` : 'native'}`;
  let instanceProbe = forcePassphraseOnly
    ? {
        supported: true,
        backend: 'linux-passphrase-only',
        keyringAvailable: false,
        requiresPassphrase: true,
      }
    : null;

  function probe({ force = false } = {}) {
    if (!force && instanceProbe) {
      return instanceProbe;
    }
    if (!force && useGlobalCache && cachedPlatformProbes.has(cacheKey)) {
      const cached = cachedPlatformProbes.get(cacheKey);
      if (cached && (cached.info.keyringAvailable || Date.now() - cached.at < UNSUPPORTED_PROBE_TTL_MS)) {
        instanceProbe = cached.info;
        return cached.info;
      }
      cachedPlatformProbes.delete(cacheKey);
    }
    let info;
    if (platform === 'darwin') {
      info = {
        supported: true,
        backend: 'darwin-keychain',
        keyringAvailable: true,
        requiresPassphrase: false,
      };
    } else if (platform === 'linux' && wslMode && typeof runSpawn === 'function') {
      const wslProbe = runWslWinCredOp(runSpawn, env, 'probe', '');
      if (wslProbe?.ok) {
        info = {
          supported: true,
          backend: 'wsl-wincred',
          keyringAvailable: true,
          requiresPassphrase: false,
        };
      }
    }
    if (!info && platform === 'linux' && typeof runSpawn === 'function') {
      const hasSession = Boolean(
        env?.DBUS_SESSION_BUS_ADDRESS || env?.DISPLAY || env?.WAYLAND_DISPLAY
      );
      if (hasSession) {
        const res = runSpawn('secret-tool', ['--version'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 3000,
          env,
        });
        if (!res?.error && res?.status === 0) {
          info = {
            supported: true,
            backend: 'linux-secret-service',
            keyringAvailable: true,
            requiresPassphrase: false,
          };
        }
      }
      if (!info) {
        info = {
          supported: true,
          backend: 'linux-passphrase-only',
          keyringAvailable: false,
          requiresPassphrase: true,
        };
      }
    }
    if (!info) {
      info = {
        supported: false,
        backend: 'unsupported',
        keyringAvailable: false,
        requiresPassphrase: false,
      };
    }
    instanceProbe = info;
    if (useGlobalCache && info.supported) {
      setCachedPlatformProbe(cacheKey, info);
    }
    return info;
  }

  function degradeToPassphraseOnly() {
    const degraded = {
      supported: true,
      backend: 'linux-passphrase-only',
      keyringAvailable: false,
      requiresPassphrase: true,
    };
    instanceProbe = degraded;
    if (useGlobalCache) {
      setCachedPlatformProbe(cacheKey, degraded);
    }
    onDegradePassphraseOnly?.();
    return degraded;
  }

  function readSecret(service, account) {
    const cap = probe();
    if (!cap.keyringAvailable) return { ok: false, exists: false, error: 'keyringUnavailable' };
    if (cap.backend === 'darwin-keychain') {
      const res = runSpawn(
        '/usr/bin/security',
        ['find-generic-password', '-s', service, '-a', account, '-w'],
        { timeout: 8000, env, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      if (res?.status === 44) return { ok: true, exists: false, value: '' };
      if (res?.status !== 0 || !res?.stdout) {
        const stderr = String(res?.stderr || '');
        if (/could not be found|SecKeychainSearchCopyNext/i.test(stderr)) {
          return { ok: true, exists: false, value: '' };
        }
        return { ok: false, exists: false, error: 'credentialAccessDenied' };
      }
      const value = decodeDarwinKeychainStdout(res.stdout);
      return { ok: true, exists: Boolean(value), value };
    }
    if (cap.backend === 'wsl-wincred') {
      const target =
        service === HOST_CREDENTIAL_SERVICE && account === HOST_CREDENTIAL_ACCOUNT
          ? HOST_CREDENTIAL_TARGET
          : wslMasterKeyTarget;
      const res = runWslWinCredOp(runSpawn, env, 'read', target);
      if (!res?.ok) return { ok: false, exists: false, error: 'credentialAccessDenied' };
      if (!res.exists || !res.data) return { ok: true, exists: false, value: '' };
      const buf = Buffer.from(res.data, 'base64');
      try {
        return { ok: true, exists: true, value: buf.toString('utf8') };
      } finally {
        buf.fill(0);
      }
    }
    if (cap.backend === 'linux-secret-service') {
      const res = runSpawn('secret-tool', ['lookup', 'service', service, 'username', account], {
        timeout: 8000,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const stderr = String(res?.stderr || '').trim();
      if (res?.error?.code === 'ENOENT' || isSecretServiceMissingStderr(stderr)) {
        degradeToPassphraseOnly();
        return { ok: false, exists: false, error: 'keyringUnavailable' };
      }
      if (res?.status !== 0 || !res?.stdout) {
        if (stderr && /denied|locked|dbus/i.test(stderr)) {
          return { ok: false, exists: false, error: 'credentialAccessDenied' };
        }
        return { ok: true, exists: false, value: '' };
      }
      const value = unwrapGoKeyringBase64(Buffer.from(res.stdout).toString('utf8'));
      return { ok: true, exists: Boolean(value), value };
    }
    return { ok: false, exists: false, error: 'unsupported' };
  }

  function writeSecret(service, account, utf8Value, { label = 'Antigravity Usage Monitor' } = {}) {
    const cap = probe();
    if (!cap.keyringAvailable) return { ok: false, error: 'keyringUnavailable' };
    const rawBuf = Buffer.from(String(utf8Value ?? ''), 'utf8');
    let darwinBuf = null;
    try {
      if (rawBuf.length > 2560) {
        return { ok: false, error: 'credentialTooLarge' };
      }
      if (cap.backend === 'darwin-keychain') {
        darwinBuf = compactCredentialBufferForDarwin(rawBuf);
        if (darwinBuf.length > DARWIN_SECURITY_STDIN_MAX_RAW_BYTES) {
          return { ok: false, error: 'credentialTooLarge' };
        }
        // Pipe `-X <hex>` over `/usr/bin/security -i` stdin so secret bytes never leak to `ps` argv.
        const hex = darwinBuf.toString('hex');
        const cmd = `add-generic-password -U -s ${JSON.stringify(service)} -a ${JSON.stringify(account)} -X ${hex}\n`;
        const res = runSpawn('/usr/bin/security', ['-i'], {
          input: cmd,
          stdio: ['pipe', 'ignore', 'pipe'],
          timeout: 8000,
          env,
        });
        if (res?.status !== 0) {
          return { ok: false, error: 'credentialAccessDenied' };
        }
        return { ok: true };
      }
      if (cap.backend === 'wsl-wincred') {
        const target =
          service === HOST_CREDENTIAL_SERVICE && account === HOST_CREDENTIAL_ACCOUNT
            ? HOST_CREDENTIAL_TARGET
            : wslMasterKeyTarget;
        const res = runWslWinCredOp(runSpawn, env, 'write', target, {
          user: account,
          inputB64: rawBuf.toString('base64'),
        });
        return res?.ok ? { ok: true } : { ok: false, error: res?.error || 'storeFailed' };
      }
      if (cap.backend === 'linux-secret-service') {
        const res = runSpawn(
          'secret-tool',
          ['store', `--label=${label}`, 'service', service, 'username', account],
          {
            input: rawBuf,
            stdio: ['pipe', 'ignore', 'pipe'],
            timeout: 8000,
            env,
          }
        );
        if (res?.error?.code === 'ENOENT' || isSecretServiceMissingStderr(res?.stderr)) {
          degradeToPassphraseOnly();
          return { ok: false, error: 'keyringUnavailable' };
        }
        if (res?.status !== 0) {
          return { ok: false, error: 'credentialAccessDenied' };
        }
        return { ok: true };
      }
      return { ok: false, error: 'unsupported' };
    } finally {
      if (darwinBuf && darwinBuf !== rawBuf) darwinBuf.fill(0);
      rawBuf.fill(0);
    }
  }

  function deleteSecret(service, account) {
    const cap = probe();
    if (!cap.keyringAvailable) return { ok: true };
    if (cap.backend === 'darwin-keychain') {
      const res = runSpawn(
        '/usr/bin/security',
        ['delete-generic-password', '-s', service, '-a', account],
        { stdio: 'ignore', timeout: 8000, env }
      );
      return { ok: res?.status === 0 || res?.status === 44 };
    }
    if (cap.backend === 'wsl-wincred') {
      const target =
        service === HOST_CREDENTIAL_SERVICE && account === HOST_CREDENTIAL_ACCOUNT
          ? HOST_CREDENTIAL_TARGET
          : wslMasterKeyTarget;
      return runWslWinCredOp(runSpawn, env, 'delete', target);
    }
    if (cap.backend === 'linux-secret-service') {
      const res = runSpawn('secret-tool', ['clear', 'service', service, 'username', account], {
        stdio: 'ignore',
        timeout: 8000,
        env,
      });
      return { ok: res?.status === 0 };
    }
    return { ok: false };
  }

  return {
    probe,
    readSecret,
    writeSecret,
    deleteSecret,
    wslMode,
    wslMasterKeyTarget,
  };
}


export function clearCachedAccountPlatformProbes() {
  cachedPlatformProbes.clear();
}
