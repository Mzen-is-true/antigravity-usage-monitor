/** @fileoverview 应用独立网络代理查询、连通性测试与宿主重拉/直连恢复 API 动作 (`network-proxy.mjs`)。 */

import { join } from 'node:path';
import {
  isValidNetworkProxyBypass,
  isValidNetworkProxyUrl,
} from '../../shared/settings-normalization.mjs';
import {
  NETWORK_PROXY_RELAUNCH_STATE_FILE,
  lsRuntimeEndpoint,
} from '../core/environment.mjs';
import { isPlainObject } from '../core/http-helpers.mjs';
import {
  isContextWindowFeatureActive,
  normalizeNetworkProxyAutoRelaunch,
  normalizeNetworkProxyBypass,
  normalizeNetworkProxyForceHttp1,
  normalizeNetworkProxyMode,
  normalizeNetworkProxyUrl,
} from '../settings/schema.mjs';
import { loadSettings } from '../settings/store.mjs';
import { loadJson, saveJson } from '../storage/cache/json-files.mjs';
import {
  buildEndpointErrorResponse,
  resolveActionEndpoint,
  stripEndpointField,
} from '../upstream/endpoints.mjs';
import {
  NETWORK_PROXY_MANAGED_ENV_KEY,
  detectOsSystemProxySnapshot,
} from '../proxy/system-proxy.mjs';
import {
  checkNetworkProxyPortOpen,
  probeNetworkProxyDiagnostics,
} from '../proxy/tunnel.mjs';
import {
  inspectNetworkProxyRuntime,
  resolveHostLaunchProxyProfileForSettings,
} from '../proxy/host-profile.mjs';
import { getDefaultWindowBridgeStatus } from '../bridge/controller.mjs';
import { resolveDevToolsPortCandidates } from '../bridge/targets.mjs';
import {
  ensureDesktopLaunchEntriesConfigured,
  triggerDesktopHostRelaunch,
} from '../launcher/configure.mjs';
import { resolveDesktopHostExecutable } from '../launcher/common.mjs';
import { ensureIdeRemoteDebuggingArgv } from '../launcher/ide-argv.mjs';
import { executeSettingsAction } from './settings.mjs';

let networkProxyRelaunchCooldownUntil = 0;
const NETWORK_PROXY_AUTO_RELAUNCH_COOLDOWN_MS = 120_000;
const NETWORK_PROXY_AUTO_RELAUNCH_MAX_CONSECUTIVE = 2;

function resolveProxyRelaunchStateFile({ stateFilePath = '', dataDir = '' } = {}) {
  const explicitPath = String(stateFilePath || '').trim();
  if (explicitPath) return explicitPath;
  const explicitDir = String(dataDir || '').trim();
  if (explicitDir) return join(explicitDir, 'network-proxy-relaunch-state.json');
  return NETWORK_PROXY_RELAUNCH_STATE_FILE;
}

function canPersistProxyRelaunchState({ stateFilePath = '', dataDir = '' } = {}) {
  return Boolean(
    String(stateFilePath || '').trim() ||
      String(dataDir || '').trim() ||
      lsRuntimeEndpoint.addr !== 'test.invalid'
  );
}

function isRemoteHostEnv(env = process.env) {
  return Boolean(
    String(env?.SSH_CONNECTION || env?.SSH_CLIENT || env?.SSH_TTY || '').trim() ||
      String(env?.ANTIGRAVITY_REMOTE || '').trim() === '1'
  );
}

/**
 * 代理已成功在宿主运行时生效后复位连续自动重启失败熔断计数。
 *
 * @param {{ stateFilePath?: string, dataDir?: string }} [options]
 */
export function recordNetworkProxyReady({ stateFilePath = '', dataDir = '' } = {}) {
  if (!canPersistProxyRelaunchState({ stateFilePath, dataDir })) return;
  const filePath = resolveProxyRelaunchStateFile({ stateFilePath, dataDir });
  const prev = loadJson(filePath, null);
  if (!prev || typeof prev !== 'object' || !(Number(prev.consecutiveAutoRelaunches || 0) > 0)) {
    return;
  }
  saveJson(filePath, { ...prev, consecutiveAutoRelaunches: 0 });
}

function recordNetworkProxyManualRelaunch({
  stateFilePath = '',
  dataDir = '',
  env = process.env,
  now = Date.now(),
} = {}) {
  if (!canPersistProxyRelaunchState({ stateFilePath, dataDir })) return;
  const filePath = resolveProxyRelaunchStateFile({ stateFilePath, dataDir });
  const prev = loadJson(filePath, {}) || {};
  const lsAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  saveJson(filePath, {
    ...prev,
    lastRelaunchAt: now,
    ...(lsAddr ? { lastRelaunchLsAddress: lsAddr } : {}),
    consecutiveAutoRelaunches: 0,
  });
}

async function launchHostWithNetworkProxyProfile({
  nextSettings,
  profile,
  env = process.env,
  platform = process.platform,
  rawProduct = 'auto',
  relaunchFn = null,
} = {}) {
  const bridgeSnap = getDefaultWindowBridgeStatus();
  const cleanProd = String(rawProduct || 'auto').trim().toLowerCase();
  // 应用代理重启必须锁定当前承载插件的宿主（不能复用 bridgeSnap.targetProduct，
  // 后者代表「尚未接通 CDP / 端口陈旧的另一端产品」，双装 Desktop + IDE 时会指向相反宿主）。
  let preferredProduct =
    cleanProd === 'ide' || cleanProd === 'desktop' ? cleanProd : 'auto';
  if (preferredProduct === 'auto') {
    const envHost = resolveDesktopHostExecutable({
      env,
      platform,
      preferredProduct: 'auto',
      envHintsOnly: true,
    });
    if (envHost?.found && (envHost.kind === 'desktop' || envHost.kind === 'ide')) {
      preferredProduct = envHost.kind;
    }
  }

  const needsBridgeCdp =
    nextSettings.windowMountMode !== 'sidebar' ||
    isContextWindowFeatureActive(nextSettings) ||
    Boolean(bridgeSnap?.active);
  const shouldProvisionLaunchers = nextSettings.autoConfigureLaunch !== false && needsBridgeCdp;

  let readOnlyShortcutPaths = [];
  if (
    shouldProvisionLaunchers &&
    typeof relaunchFn !== 'function' &&
    lsRuntimeEndpoint.addr !== 'test.invalid'
  ) {
    if (preferredProduct !== 'desktop') {
      ensureIdeRemoteDebuggingArgv({ enabled: true });
    }
    const launchProduct =
      preferredProduct === 'ide' ? 'ide' : preferredProduct === 'desktop' ? 'desktop' : 'both';
    const launchConfig = await ensureDesktopLaunchEntriesConfigured({
      enabled: true,
      product: launchProduct,
    }).catch(() => null);
    readOnlyShortcutPaths = launchConfig?.readOnlyPaths || [];
  }

  const doRelaunch = typeof relaunchFn === 'function' ? relaunchFn : triggerDesktopHostRelaunch;
  return doRelaunch({
    env,
    platform,
    preferredProduct,
    stalePortFiles: resolveDevToolsPortCandidates(),
    readOnlyShortcutPaths,
    includeDebugPort: needsBridgeCdp,
    proxyProfile: profile,
  });
}

/**
 * 判断当前冷启动是否满足自动重启接管宿主代理的全部安全守卫：
 * - 必须为首次冷启动（非 Worker 热重载）、非 SSH 远程、非无头/测试沙箱；
 * - 用户已显式开启 `networkProxyAutoRelaunch` 且代理模式非 `off`；
 * - 宿主尚未带代理（`runtime.state === 'not_applied'`）；
 * - 同一 `ANTIGRAVITY_LS_ADDRESS` 会话仅尝试一次，带 120 秒冷却与连续失败 2 次自动熔断。
 */
export function shouldAutoRelaunchNetworkProxy({
  settings = null,
  runtime = null,
  env = process.env,
  isRemote = false,
  isInitialBoot = true,
  stateFilePath = '',
  dataDir = '',
  now = Date.now(),
} = {}) {
  if (isInitialBoot === false) return { relaunch: false, reason: 'not_initial_boot' };
  if (isRemote || isRemoteHostEnv(env)) return { relaunch: false, reason: 'ssh_remote' };
  const lsAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  if (
    !lsAddr ||
    lsAddr === 'test.invalid' ||
    String(env?.ELECTRON_OZONE_PLATFORM_HINT || '').trim() === 'headless' ||
    String(env?.USAGE_MONITOR_NO_AUTO_RELAUNCH || '').trim() === '1'
  ) {
    return { relaunch: false, reason: 'non_interactive' };
  }
  if (!normalizeNetworkProxyAutoRelaunch(settings?.networkProxyAutoRelaunch)) {
    return { relaunch: false, reason: 'auto_relaunch_disabled' };
  }
  const mode = normalizeNetworkProxyMode(settings?.networkProxyMode);
  if (mode === 'off') return { relaunch: false, reason: 'proxy_off' };
  if (!runtime?.configured) return { relaunch: false, reason: 'proxy_unconfigured' };
  if (runtime.state !== 'not_applied') {
    return { relaunch: false, reason: runtime.state || 'already_applied' };
  }
  if (canPersistProxyRelaunchState({ stateFilePath, dataDir })) {
    const state = loadJson(resolveProxyRelaunchStateFile({ stateFilePath, dataDir }), {}) || {};
    if (state.lastAutoRelaunchLsAddress && state.lastAutoRelaunchLsAddress === lsAddr) {
      return { relaunch: false, reason: 'already_attempted_session' };
    }
    const lastAutoAt = Number(state.lastAutoRelaunchAt || 0);
    const lastManualAt = Number(state.lastRelaunchAt || 0);
    if (
      (lastAutoAt > 0 && now - lastAutoAt >= 0 && now - lastAutoAt < NETWORK_PROXY_AUTO_RELAUNCH_COOLDOWN_MS) ||
      (lastManualAt > 0 && now - lastManualAt >= 0 && now - lastManualAt < NETWORK_PROXY_AUTO_RELAUNCH_COOLDOWN_MS)
    ) {
      return { relaunch: false, reason: 'cooldown' };
    }
    if (Number(state.consecutiveAutoRelaunches || 0) >= NETWORK_PROXY_AUTO_RELAUNCH_MAX_CONSECUTIVE) {
      return { relaunch: false, reason: 'circuit_open' };
    }
  }
  return { relaunch: true, reason: 'ready' };
}

/**
 * Antigravity 冷启动时检查代理运行态，满足安全条件且代理端口可达时自动平滑重启一次接管宿主代理。
 */
export async function maybeAutoRelaunchNetworkProxy({
  settings = null,
  env = process.env,
  platform = process.platform,
  isRemote = false,
  isInitialBoot = true,
  stateFilePath = '',
  dataDir = '',
  now = Date.now(),
  detectSystemProxyFn = null,
  checkPortFn = null,
  relaunchFn = null,
} = {}) {
  if (isInitialBoot === false) return { relaunched: false, reason: 'not_initial_boot' };
  if (isRemote || isRemoteHostEnv(env)) return { relaunched: false, reason: 'ssh_remote' };
  const lsAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  if (
    !lsAddr ||
    lsAddr === 'test.invalid' ||
    String(env?.ELECTRON_OZONE_PLATFORM_HINT || '').trim() === 'headless' ||
    String(env?.USAGE_MONITOR_NO_AUTO_RELAUNCH || '').trim() === '1'
  ) {
    return { relaunched: false, reason: 'non_interactive' };
  }

  const curSettings = settings && typeof settings === 'object' ? settings : loadSettings();
  const autoEnabled = normalizeNetworkProxyAutoRelaunch(curSettings.networkProxyAutoRelaunch);
  const hadManagedSpec = Boolean(String(env?.[NETWORK_PROXY_MANAGED_ENV_KEY] || '').trim());
  if (!autoEnabled && !hadManagedSpec) {
    return { relaunched: false, reason: 'auto_relaunch_disabled' };
  }
  const mode = normalizeNetworkProxyMode(curSettings.networkProxyMode);
  if (mode === 'off') {
    return { relaunched: false, reason: 'proxy_off' };
  }

  const { profile, systemProxyUrl } = await resolveHostLaunchProxyProfileForSettings(curSettings, {
    platform,
    env,
    forceRefresh: true,
    detectSystemProxyFn,
  });
  const runtime = inspectNetworkProxyRuntime(curSettings, {
    env,
    platform,
    systemProxyUrl,
    isRemote: false,
  });
  if (runtime.state === 'active') {
    recordNetworkProxyReady({ stateFilePath, dataDir });
    return { relaunched: false, reason: 'active' };
  }

  const decision = shouldAutoRelaunchNetworkProxy({
    settings: curSettings,
    runtime,
    env,
    isRemote: false,
    isInitialBoot,
    stateFilePath,
    dataDir,
    now,
  });
  if (!decision.relaunch) {
    return { relaunched: false, reason: decision.reason };
  }

  const portChecker = typeof checkPortFn === 'function' ? checkPortFn : checkNetworkProxyPortOpen;
  let portCheck = null;
  try {
    portCheck = await portChecker(profile.url, 900);
  } catch {
    portCheck = { ok: false, error: 'port_probe_error' };
  }
  if (!portCheck?.ok) {
    return {
      relaunched: false,
      reason: 'proxy_unreachable',
      error: portCheck?.error || '',
    };
  }

  if (canPersistProxyRelaunchState({ stateFilePath, dataDir })) {
    const filePath = resolveProxyRelaunchStateFile({ stateFilePath, dataDir });
    const prev = loadJson(filePath, {}) || {};
    saveJson(filePath, {
      ...prev,
      lastAutoRelaunchAt: now,
      lastAutoRelaunchLsAddress: lsAddr,
      consecutiveAutoRelaunches: (Number(prev.consecutiveAutoRelaunches) || 0) + 1,
    });
  }

  try {
    const launched = await launchHostWithNetworkProxyProfile({
      nextSettings: curSettings,
      profile,
      env,
      platform,
      rawProduct: 'auto',
      relaunchFn,
    });
    if (launched?.ok) {
      networkProxyRelaunchCooldownUntil = Date.now() + 10_000;
      return { relaunched: true, reason: 'scheduled', proxyActive: Boolean(profile.active) };
    }
    return {
      relaunched: false,
      reason: 'launch_failed',
      error: launched?.error || '',
    };
  } catch (err) {
    return {
      relaunched: false,
      reason: 'launch_failed',
      error: err?.message || 'launch_failed',
    };
  }
}

export async function executeNetworkProxyGetAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  const settings = loadSettings();
  const forceRefresh =
    data?.refresh === true || data?.refresh === '1' || data?.refresh === 'true';
  const env = opts?.env || process.env;
  const platform = opts?.platform || process.platform;
  const isRemoteHost = Boolean(epCtx.isRemote && !epCtx.endpoint?.isLocalVsCode);
  let systemProxyUrl = '';
  if (!isRemoteHost) {
    const canProbeOs =
      typeof opts?.detectSystemProxyFn === 'function' ||
      typeof opts?.execFileFn === 'function' ||
      lsRuntimeEndpoint.addr !== 'test.invalid';
    if (canProbeOs) {
      const snap =
        typeof opts?.detectSystemProxyFn === 'function'
          ? await opts.detectSystemProxyFn({ platform, env, forceRefresh })
          : await detectOsSystemProxySnapshot({
              platform,
              env,
              execFileFn: opts?.execFileFn || null,
              forceRefresh,
            }).catch(() => ({ url: '' }));
      systemProxyUrl = typeof snap === 'string' ? snap : String(snap?.url || '');
    }
  }
  const runtime = inspectNetworkProxyRuntime(settings, {
    env,
    platform,
    systemProxyUrl,
    isRemote: isRemoteHost,
  });
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({
      ok: true,
      ...runtime,
      relaunching: Date.now() < networkProxyRelaunchCooldownUntil,
    }),
  };
}

export async function executeNetworkProxyPostAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  const respond = (status, payload) => ({
    status,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(payload),
  });
  const isRemoteHost = Boolean(epCtx.isRemote && !epCtx.endpoint?.isLocalVsCode);
  if (isRemoteHost) {
    return respond(400, { ok: false, error: 'unsupported_remote' });
  }

  const cleanData = isPlainObject(data) ? stripEndpointField(data) : {};
  const action = String(cleanData.action || '').trim().toLowerCase();
  const env = opts?.env || process.env;
  const platform = opts?.platform || process.platform;
  const currentSettings = loadSettings();

  const resolveLiveSystemProxyUrl = async (forceRefresh = true) => {
    if (typeof opts?.detectSystemProxyFn === 'function') {
      const snap = await opts.detectSystemProxyFn({ platform, env, forceRefresh });
      return typeof snap === 'string' ? snap : String(snap?.url || '');
    }
    if (lsRuntimeEndpoint.addr === 'test.invalid' && !opts?.execFileFn) {
      return '';
    }
    const snap = await detectOsSystemProxySnapshot({
      platform,
      env,
      execFileFn: opts?.execFileFn || null,
      forceRefresh,
    }).catch(() => ({ url: '' }));
    return String(snap?.url || '');
  };

  if (action === 'test') {
    const mode =
      cleanData.mode !== undefined
        ? normalizeNetworkProxyMode(cleanData.mode)
        : normalizeNetworkProxyMode(currentSettings.networkProxyMode);
    let targetProxyUrl = '';
    if (mode === 'system') {
      targetProxyUrl = await resolveLiveSystemProxyUrl(true);
      if (!targetProxyUrl) {
        return respond(200, {
          ok: false,
          stage: 'system',
          tcpOk: false,
          tunnelOk: false,
          errorCode: 'system_proxy_unavailable',
          error: 'No OS system proxy detected',
        });
      }
    } else {
      targetProxyUrl =
        typeof cleanData.proxyUrl === 'string'
          ? cleanData.proxyUrl
          : String(currentSettings.networkProxyUrl || '');
    }
    const probeFn =
      typeof opts?.probeProxyFn === 'function' ? opts.probeProxyFn : probeNetworkProxyDiagnostics;
    const probed = await probeFn(targetProxyUrl, {
      ...(opts?.targetHost ? { targetHost: String(opts.targetHost) } : {}),
      ...(opts?.targetPort ? { targetPort: Number(opts.targetPort) } : {}),
    });
    return respond(200, probed);
  }

  if (action === 'relaunch' || action === 'restore_direct') {
    const nowMs = Date.now();
    if (opts?.skipCooldown !== true && nowMs < networkProxyRelaunchCooldownUntil) {
      return respond(429, {
        ok: false,
        error: 'relaunch_cooldown',
        errorCode: 'relaunch_cooldown',
      });
    }

    if (action === 'restore_direct') {
      const saved = executeSettingsAction({ networkProxyMode: 'off' });
      if (!saved.ok) return respond(saved.status || 500, { ok: false, error: 'save_failed' });
    } else if (isPlainObject(cleanData.settingsPatch)) {
      const allowedPatch = {};
      if (cleanData.settingsPatch.networkProxyMode !== undefined) {
        allowedPatch.networkProxyMode = normalizeNetworkProxyMode(
          cleanData.settingsPatch.networkProxyMode
        );
      }
      if (cleanData.settingsPatch.networkProxyUrl !== undefined) {
        const rawUrl = cleanData.settingsPatch.networkProxyUrl;
        if (!isValidNetworkProxyUrl(rawUrl)) {
          return respond(400, {
            ok: false,
            error: 'invalid_proxy_url',
            errorCode: 'invalid_proxy_url',
          });
        }
        allowedPatch.networkProxyUrl = normalizeNetworkProxyUrl(rawUrl);
      }
      if (cleanData.settingsPatch.networkProxyBypass !== undefined) {
        const rawBypass = cleanData.settingsPatch.networkProxyBypass;
        if (!isValidNetworkProxyBypass(rawBypass)) {
          return respond(400, {
            ok: false,
            error: 'invalid_proxy_bypass',
            errorCode: 'invalid_proxy_bypass',
          });
        }
        allowedPatch.networkProxyBypass = normalizeNetworkProxyBypass(rawBypass);
      }
      if (cleanData.settingsPatch.networkProxyForceHttp1 !== undefined) {
        allowedPatch.networkProxyForceHttp1 = normalizeNetworkProxyForceHttp1(
          cleanData.settingsPatch.networkProxyForceHttp1
        );
      }
      if (cleanData.settingsPatch.networkProxyAutoRelaunch !== undefined) {
        allowedPatch.networkProxyAutoRelaunch = normalizeNetworkProxyAutoRelaunch(
          cleanData.settingsPatch.networkProxyAutoRelaunch
        );
      }
      if (Object.keys(allowedPatch).length > 0) {
        const saved = executeSettingsAction(allowedPatch);
        if (!saved.ok) return respond(saved.status || 500, { ok: false, error: 'save_failed' });
      }
    }

    const nextSettings = loadSettings();
    const effectiveMode =
      action === 'restore_direct'
        ? 'off'
        : normalizeNetworkProxyMode(nextSettings.networkProxyMode);
    const { profile } = await resolveHostLaunchProxyProfileForSettings(
      action === 'restore_direct' ? { ...nextSettings, networkProxyMode: 'off' } : nextSettings,
      {
        platform,
        env,
        forceRefresh: true,
        detectSystemProxyFn: () => resolveLiveSystemProxyUrl(true),
      }
    );

    if (effectiveMode === 'system' && !profile.active && cleanData.force !== true) {
      return respond(200, {
        ok: false,
        systemProxyUnavailable: true,
        errorCode: 'system_proxy_unavailable',
        error: 'No OS system proxy detected',
      });
    }

    if (profile.active && cleanData.force !== true) {
      const checkPortFn =
        typeof opts?.checkPortFn === 'function' ? opts.checkPortFn : checkNetworkProxyPortOpen;
      const portCheck = await checkPortFn(profile.url, 900);
      if (!portCheck?.ok) {
        return respond(200, {
          ok: false,
          portUnreachable: true,
          host: portCheck?.host || '',
          port: portCheck?.port || 0,
          errorCode: portCheck?.errorCode || 'port_error',
          error: portCheck?.error || 'Proxy port is not reachable',
        });
      }
    }

    const launched = await launchHostWithNetworkProxyProfile({
      nextSettings,
      profile,
      env,
      platform,
      rawProduct: cleanData.product || 'auto',
      relaunchFn: opts?.relaunchFn,
    });
    if (launched?.ok) {
      networkProxyRelaunchCooldownUntil = Date.now() + 10_000;
      recordNetworkProxyManualRelaunch({
        env,
        stateFilePath: opts?.stateFilePath,
        dataDir: opts?.dataDir,
      });
    }
    return respond(launched?.ok ? 200 : Number(launched?.status || 500), {
      ...launched,
      proxyActive: Boolean(profile.active),
    });
  }

  return respond(400, { ok: false, error: 'unsupported_action' });
}
