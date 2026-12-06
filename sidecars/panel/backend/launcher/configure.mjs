/** @fileoverview 桌面启动入口配置与平台重拉编排。 */

import { homedir } from 'node:os';
import {
  buildSanitizedDesktopRelaunchEnv,
  discoverRunningHostExecutable,
  isBlockedInTestSandbox,
  normalizeLauncherProduct,
  resolveDesktopHostExecutable,
} from './common.mjs';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { configureWindowsLaunchEntries, relaunchWindowsHost } from './windows.mjs';
import { configureLinuxLaunchEntries, relaunchPosixHost } from './posix.mjs';
import { classifyDevToolsPortProduct } from '../host/devtools-port-probe.mjs';
import { lsRuntimeEndpoint } from '../core/environment.mjs';
import { loadSettings } from '../settings/store.mjs';
import { NETWORK_PROXY_MANAGED_ENV_KEY } from '../proxy/system-proxy.mjs';
import {
  applyOrClearManagedProxyEnv,
  resolveHostLaunchProxyProfileForSettings,
} from '../proxy/host-profile.mjs';

/**
 * 自动同步当前系统下用户空间启动入口（Windows `.lnk` / `HKCU:Run` / `HKCU:Classes`、Linux `.desktop`）中的 `--remote-debugging-port=0`。
 *
 * @param {{
 *   enabled?: boolean,
 *   fastCheckIfActive?: boolean,
 *   env?: Record<string, string|undefined>,
 *   platform?: string,
 *   homeDir?: string,
 *   execFileFn?: ((file: string, args: string[], opts?: object) => Promise<string>)|null,
 *   fsOps?: {
 *     existsFn?: typeof existsSync,
 *     readFn?: typeof readFileSync,
 *     writeFn?: typeof writeFileSync,
 *     mkdirFn?: typeof mkdirSync,
 *     renameFn?: typeof renameSync,
 *     unlinkFn?: typeof unlinkSync,
 *     readdirFn?: typeof readdirSync,
 *     statFn?: typeof statSync,
 *   }|null,
 *   allowInTest?: boolean,
 * }} [options]
 */
export async function ensureDesktopLaunchEntriesConfigured({
  enabled = true,
  fastCheckIfActive = false,
  product = 'desktop',
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  execFileFn = null,
  fsOps = null,
  allowInTest = false,
} = {}) {
  const normProd = normalizeLauncherProduct(product, 'desktop');
  if (isBlockedInTestSandbox(allowInTest)) {
    return {
      checked: false,
      updated: false,
      alreadyConfigured: false,
      configured: false,
      hasReadOnlyShortcuts: false,
      updatedPaths: [],
      configuredPaths: [],
      readOnlyPaths: [],
      reason: 'test_sandbox_skipped',
    };
  }

  const ops = {
    existsFn: fsOps?.existsFn || existsSync,
    readFn: fsOps?.readFn || readFileSync,
    writeFn: fsOps?.writeFn || writeFileSync,
    mkdirFn: fsOps?.mkdirFn || mkdirSync,
    renameFn: fsOps?.renameFn || renameSync,
    unlinkFn: fsOps?.unlinkFn || unlinkSync,
    readdirFn: fsOps?.readdirFn || readdirSync,
    statFn: fsOps?.statFn || statSync,
  };

  if (platform === 'win32') {
    return configureWindowsLaunchEntries(
      enabled, fastCheckIfActive, normProd, env, homeDir, execFileFn, ops
    );
  }

  if (platform === 'linux') {
    return configureLinuxLaunchEntries(enabled, normProd, env, homeDir, ops);
  }

  // macOS `.app` 包具有 Apple 代码签名，不修改签名目录，交由一键重拉 (`open -a ... --args`) 处理
  return {
    checked: true,
    updated: false,
    alreadyConfigured: false,
    configured: false,
    hasReadOnlyShortcuts: false,
    updatedPaths: [],
    configuredPaths: [],
    readOnlyPaths: [],
    reason: 'macos_app_bundle_signed',
  };
}

export async function triggerDesktopHostRelaunch({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  preferredProduct = 'auto',
  stalePortFiles = [],
  readOnlyShortcutPaths = [],
  proxyProfile = undefined,
  includeDebugPort = true,
  execFileFn = null,
  spawnFn = null,
  existsFn = existsSync,
  writeFileFn = writeFileSync,
  mkdirFn = mkdirSync,
  allowInTest = false,
} = {}) {
  if (isBlockedInTestSandbox(allowInTest)) {
    return { ok: false, status: 403, error: 'Disabled in test sandbox' };
  }

  const normPref = String(preferredProduct || 'auto').trim().toLowerCase();
  let hostInfo = { found: false, kind: '', executablePath: '', appBundlePath: '' };
  if (normPref === 'auto') {
    hostInfo = resolveDesktopHostExecutable({
      env,
      platform,
      homeDir,
      existsFn,
      preferredProduct: 'auto',
      envHintsOnly: true,
    });
    if (!hostInfo.found) {
      const desktopStatic = resolveDesktopHostExecutable({
        env,
        platform,
        homeDir,
        existsFn,
        preferredProduct: 'desktop',
      });
      const ideStatic = resolveDesktopHostExecutable({
        env,
        platform,
        homeDir,
        existsFn,
        preferredProduct: 'ide',
      });
      if (desktopStatic.found && ideStatic.found) {
        const runningInfo = await discoverRunningHostExecutable({
          platform,
          env,
          execFileFn,
          preferredProduct: 'auto',
        });
        hostInfo = runningInfo.found ? runningInfo : desktopStatic;
      } else if (desktopStatic.found) {
        hostInfo = desktopStatic;
      } else if (ideStatic.found) {
        hostInfo = ideStatic;
      } else {
        hostInfo = await discoverRunningHostExecutable({
          platform,
          env,
          execFileFn,
          preferredProduct: 'auto',
        });
      }
    }
  } else {
    hostInfo = resolveDesktopHostExecutable({
      env,
      platform,
      homeDir,
      existsFn,
      preferredProduct: normPref,
    });
    if (!hostInfo.found) {
      hostInfo = await discoverRunningHostExecutable({
        platform,
        env,
        execFileFn,
        preferredProduct: normPref,
      });
    }
  }
  if (!hostInfo.found) {
    return {
      ok: false,
      status: 404,
      error: 'Unable to locate Antigravity executable on this machine',
    };
  }

  let resolvedProxyProfile = proxyProfile;
  if (resolvedProxyProfile === undefined) {
    const savedSettings =
      lsRuntimeEndpoint.addr === 'test.invalid' ? { networkProxyMode: 'off' } : loadSettings();
    const resolved = await resolveHostLaunchProxyProfileForSettings(savedSettings, {
      platform,
      env,
      forceRefresh: true,
    });
    resolvedProxyProfile = resolved.profile;
  }

  const hadManagedProxyInEnv = Boolean(String(env?.[NETWORK_PROXY_MANAGED_ENV_KEY] || '').trim());
  const cleanEnv = buildSanitizedDesktopRelaunchEnv(env);
  if (!resolvedProxyProfile?.active) {
    applyOrClearManagedProxyEnv(cleanEnv, resolvedProxyProfile, {
      hadManagedInEnv: hadManagedProxyInEnv,
    });
  }

  const targetKind = hostInfo.kind === 'ide' ? 'ide' : 'desktop';
  const cleanStaleFiles = (Array.isArray(stalePortFiles) ? stalePortFiles : [])
    .map((p) => String(p || '').trim())
    .filter((p) => Boolean(p) && classifyDevToolsPortProduct(p) === targetKind);
  const cleanReadOnlyPaths = (Array.isArray(readOnlyShortcutPaths) ? readOnlyShortcutPaths : [])
    .map((p) => String(p || '').trim())
    .filter(Boolean);

  if (platform === 'win32') {
    return relaunchWindowsHost({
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
      resolvedProxyProfile,
      hadManagedProxyInEnv,
      includeDebugPort,
    });
  }

  return relaunchPosixHost(spawnFn, platform, hostInfo, targetKind, cleanStaleFiles, cleanEnv, {
    resolvedProxyProfile,
    includeDebugPort,
  });
}
