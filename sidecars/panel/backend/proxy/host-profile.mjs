/**
 * @fileoverview 宿主启动代理规格 (`HostLaunchProxyProfile`)、环境变量编排与运行时状态比对 (`host-profile.mjs`)。
 *
 * 职责边界：
 * - 生成脱敏的 Chromium `--proxy-server` / `--proxy-bypass-list` 参数与 `agy` CLI 终端复制片段；
 * - 按 token 粒度安全合并/移除 `GODEBUG=http2client=0` 与托管代理环境变量；
 * - 比对当前偏好设置、OS 真实系统代理与当前宿主运行环境，生成面向 UI 展示的脱敏状态对象。
 */

import { createHash } from 'node:crypto';
import {
  DEFAULT_NETWORK_PROXY_BYPASS,
  formatNetworkProxyHost,
  maskNetworkProxyUrl,
  normalizeNetworkProxyBypass,
  normalizeNetworkProxyMode,
  normalizeNetworkProxyUrl,
} from '../../shared/settings-normalization.mjs';
import {
  MANAGED_PROXY_ENV_KEYS,
  NETWORK_PROXY_MANAGED_ENV_KEY,
  detectOsSystemProxySnapshot,
  normalizeSystemProxyCandidateUrl,
} from './system-proxy.mjs';

/**
 * 生成 Chromium `--proxy-server` 与 `--proxy-bypass-list` 参数数组。
 * - 自动剥离认证信息（Chromium 命令行参数不接受明文凭据）；
 * - 将 `socks5h://` 转为 Chromium 识别的 `socks5://`；
 * - 将 IPv6 `::1` 转为 `[::1]` 并以 `;` 拼接。
 *
 * @param {string} proxyUrl
 * @param {string} [bypassList=DEFAULT_NETWORK_PROXY_BYPASS]
 * @returns {{ server: string, bypassList: string, args: string[] }}
 */
export function buildChromiumProxyArgs(proxyUrl, bypassList = DEFAULT_NETWORK_PROXY_BYPASS) {
  const normalized = normalizeNetworkProxyUrl(proxyUrl);
  if (!normalized) {
    return { server: '', bypassList: '', args: [] };
  }
  const parsed = new URL(normalized);
  const scheme = parsed.protocol === 'socks5h:' ? 'socks5:' : parsed.protocol;
  const host = formatNetworkProxyHost(parsed.hostname);
  const port = parsed.port ? `:${parsed.port}` : '';
  const server = `${scheme}//${host}${port}`;
  const cleanBypass = normalizeNetworkProxyBypass(bypassList);
  const chromiumBypass = cleanBypass
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => (item === '::1' ? '[::1]' : item))
    .join(';');
  return {
    server,
    bypassList: chromiumBypass,
    args: [`--proxy-server=${server}`, `--proxy-bypass-list=${chromiumBypass}`],
  };
}

function npHasHttp2ClientDisabled(godebug = '') {
  return String(godebug || '')
    .split(',')
    .map((tok) => tok.trim())
    .includes('http2client=0');
}

/**
 * 按逗号 token 粒度安全合并或移除 `GODEBUG` 中的 `http2client=0`，绝不覆盖用户已有的其他 `GODEBUG` 项。
 *
 * @param {string} [existingGodebug='']
 * @param {boolean} [enable=false]
 * @returns {string}
 */
export function mergeGodebugForceHttp1(existingGodebug = '', enable = false) {
  const tokens = String(existingGodebug || '')
    .split(',')
    .map((tok) => tok.trim())
    .filter((tok) => tok && tok !== 'http2client=0');
  if (enable) {
    tokens.push('http2client=0');
  }
  return tokens.join(',');
}

/**
 * 在目标环境对象上统一应用或清理托管代理环境变量（复用在桌面重拉、切号与 git 更新链路）。
 *
 * @param {Record<string, string|undefined>} targetEnv
 * @param {ReturnType<typeof buildHostLaunchProxyProfile>|null|undefined} profile
 * @param {{ hadManagedInEnv?: boolean }} [options]
 */
export function applyOrClearManagedProxyEnv(
  targetEnv,
  profile,
  { hadManagedInEnv = false } = {}
) {
  if (!targetEnv || typeof targetEnv !== 'object') return targetEnv;
  if (profile?.active && profile?.url) {
    const nextGodebug = mergeGodebugForceHttp1(targetEnv.GODEBUG, Boolean(profile.forceHttp1));
    for (const [k, v] of Object.entries(profile.envSet || {})) {
      if (k === 'GODEBUG') continue;
      targetEnv[k] = String(v);
    }
    if (nextGodebug) {
      targetEnv.GODEBUG = nextGodebug;
    } else {
      delete targetEnv.GODEBUG;
    }
    return targetEnv;
  }
  if (profile?.clearManaged && hadManagedInEnv) {
    for (const key of MANAGED_PROXY_ENV_KEYS) {
      delete targetEnv[key];
    }
    delete targetEnv[NETWORK_PROXY_MANAGED_ENV_KEY];
    const nextGodebug = mergeGodebugForceHttp1(targetEnv.GODEBUG, false);
    if (nextGodebug) {
      targetEnv.GODEBUG = nextGodebug;
    } else {
      delete targetEnv.GODEBUG;
    }
  }
  return targetEnv;
}

/**
 * 统一从配置对象解析当前宿主启动代理规格（在 `system` 模式下按需即时探测真实系统代理）。
 *
 * @param {Record<string, unknown>|null|undefined} settings
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string|undefined>,
 *   execFileFn?: Function|null,
 *   forceRefresh?: boolean,
 *   detectSystemProxyFn?: Function|null,
 * }} [options]
 */
export async function resolveHostLaunchProxyProfileForSettings(
  settings = {},
  {
    platform = process.platform,
    env = process.env,
    execFileFn = null,
    forceRefresh = true,
    detectSystemProxyFn = null,
  } = {}
) {
  let systemProxyUrl = '';
  if (normalizeNetworkProxyMode(settings?.networkProxyMode) === 'system') {
    const snap =
      typeof detectSystemProxyFn === 'function'
        ? await detectSystemProxyFn({ platform, env, forceRefresh }).catch(() => null)
        : await detectOsSystemProxySnapshot({
            platform,
            env,
            execFileFn,
            forceRefresh,
          }).catch(() => null);
    systemProxyUrl = typeof snap === 'string' ? snap : String(snap?.url || '');
  }
  const profile = buildHostLaunchProxyProfile(settings, { systemProxyUrl });
  return { profile, systemProxyUrl };
}

function npHashProxyUrlForSpec(effectiveUrl) {
  return createHash('sha256').update(String(effectiveUrl || '')).digest('hex').slice(0, 16);
}

function npPsSingleQuote(val) {
  return `'${String(val ?? '').replace(/'/g, "''")}'`;
}

function npShSingleQuote(val) {
  return `'${String(val ?? '').replace(/'/g, "'\\''")}'`;
}

/**
 * 构建 `agy` CLI 终端可一键复制的代理环境变量导出片段（PowerShell 与 POSIX Bash/Zsh）。
 *
 * @param {{ active: boolean, displayUrl: string, bypass: string, forceHttp1: boolean }} profile
 * @returns {{ powershell: string, bash: string }|null}
 */
export function buildCliProxyEnvSnippets(profile) {
  if (!profile?.active || !profile.displayUrl) return null;
  const u = profile.displayUrl;
  const b = profile.bypass || DEFAULT_NETWORK_PROXY_BYPASS;
  const psLines = [
    `$env:HTTP_PROXY=${npPsSingleQuote(u)}`,
    `$env:HTTPS_PROXY=${npPsSingleQuote(u)}`,
    `$env:ALL_PROXY=${npPsSingleQuote(u)}`,
    `$env:NO_PROXY=${npPsSingleQuote(b)}`,
    ...(profile.forceHttp1 ? ["$env:GODEBUG='http2client=0'"] : []),
  ];
  const shExports = [
    `HTTP_PROXY=${npShSingleQuote(u)}`,
    `HTTPS_PROXY=${npShSingleQuote(u)}`,
    `ALL_PROXY=${npShSingleQuote(u)}`,
    `NO_PROXY=${npShSingleQuote(b)}`,
    ...(profile.forceHttp1 ? ["GODEBUG='http2client=0'"] : []),
  ];
  return {
    powershell: psLines.join('; '),
    bash: `export ${shExports.join(' ')}`,
  };
}

/**
 * 根据偏好设置与系统代理快照构建统一的宿主启动代理规格 (`HostLaunchProxyProfile`)。
 *
 * @param {Record<string, unknown>|null|undefined} settings
 * @param {{ systemProxyUrl?: string }} [options]
 */
export function buildHostLaunchProxyProfile(settings = {}, { systemProxyUrl = '' } = {}) {
  const mode = normalizeNetworkProxyMode(settings?.networkProxyMode);
  const bypass = normalizeNetworkProxyBypass(settings?.networkProxyBypass);
  const forceHttp1 = Boolean(settings?.networkProxyForceHttp1 === true);
  const manualUrl = normalizeNetworkProxyUrl(settings?.networkProxyUrl);
  const resolvedSysUrl = normalizeSystemProxyCandidateUrl(systemProxyUrl);

  const effectiveUrl = mode === 'manual' ? manualUrl : mode === 'system' ? resolvedSysUrl : '';
  const active = Boolean(mode !== 'off' && effectiveUrl);

  if (!active) {
    return {
      active: false,
      clearManaged: true,
      mode,
      url: '',
      displayUrl: '',
      bypass,
      forceHttp1: false,
      specKey: '',
      chromiumServer: '',
      chromiumBypass: '',
      chromiumArgs: [],
      envSet: {},
      clearGodebugIfHttp1: true,
    };
  }

  const chromium = buildChromiumProxyArgs(effectiveUrl, bypass);
  const specKey = `${mode}|${npHashProxyUrlForSpec(effectiveUrl)}|${bypass}|${forceHttp1 ? 'h1' : 'auto'}`;
  const envSet = {
    HTTP_PROXY: effectiveUrl,
    HTTPS_PROXY: effectiveUrl,
    ALL_PROXY: effectiveUrl,
    http_proxy: effectiveUrl,
    https_proxy: effectiveUrl,
    all_proxy: effectiveUrl,
    NO_PROXY: bypass,
    no_proxy: bypass,
    [NETWORK_PROXY_MANAGED_ENV_KEY]: specKey,
    ...(forceHttp1 ? { GODEBUG: 'http2client=0' } : {}),
  };

  return {
    active: true,
    clearManaged: false,
    mode,
    url: effectiveUrl,
    displayUrl: maskNetworkProxyUrl(effectiveUrl),
    bypass,
    forceHttp1,
    specKey,
    chromiumServer: chromium.server,
    chromiumBypass: chromium.bypassList,
    chromiumArgs: chromium.args,
    envSet,
    clearGodebugIfHttp1: !forceHttp1,
  };
}

/**
 * 比对当前保存的代理配置、操作系统真实系统代理以及当前宿主的运行环境变量，
 * 产出面向 UI 展示与状态横幅的纯净脱敏状态对象。
 *
 * @param {Record<string, unknown>|null|undefined} settings
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   platform?: string,
 *   systemProxyUrl?: string,
 *   isRemote?: boolean,
 * }} [options]
 */
export function inspectNetworkProxyRuntime(
  settings = {},
  { env = process.env, platform = process.platform, systemProxyUrl = '', isRemote = false } = {}
) {
  const mode = normalizeNetworkProxyMode(settings?.networkProxyMode);
  const normalizedSysUrl = normalizeSystemProxyCandidateUrl(systemProxyUrl);
  const profile = buildHostLaunchProxyProfile(settings, { systemProxyUrl: normalizedSysUrl });
  const managedSpec = String(env?.[NETWORK_PROXY_MANAGED_ENV_KEY] || '').trim();
  const managedByPlugin = Boolean(managedSpec);
  const rawActiveUrl =
    env?.HTTPS_PROXY ||
    env?.https_proxy ||
    env?.HTTP_PROXY ||
    env?.http_proxy ||
    env?.ALL_PROXY ||
    env?.all_proxy ||
    '';
  const activeUrlNormalized = normalizeSystemProxyCandidateUrl(rawActiveUrl);
  const activeForceHttp1 = npHasHttp2ClientDisabled(env?.GODEBUG || '');

  // 插件自身出站代理运行态（与 resolveEffectivePluginProxyUrl 保持一致，保存即生效，无需重启宿主）
  let pluginUrlRaw = '';
  let pluginSource = 'direct';
  if (mode === 'manual') {
    const manualUrl = normalizeNetworkProxyUrl(settings?.networkProxyUrl);
    if (manualUrl) {
      pluginUrlRaw = manualUrl;
      pluginSource = 'manual';
    }
  } else if (mode === 'system') {
    if (normalizedSysUrl) {
      pluginUrlRaw = normalizedSysUrl;
      pluginSource = 'system';
    }
  } else {
    const fallbackUrl = normalizedSysUrl || (!managedByPlugin ? activeUrlNormalized : '');
    if (fallbackUrl) {
      pluginUrlRaw = fallbackUrl;
      pluginSource = 'system_fallback';
    }
  }
  const pluginActive = Boolean(pluginUrlRaw);
  const pluginUrl = maskNetworkProxyUrl(pluginUrlRaw);

  const base = {
    supported: !isRemote,
    canRelaunch: !isRemote,
    platform,
    mode,
    configured: profile.active,
    configuredUrl: profile.displayUrl,
    configuredBypass: profile.bypass,
    configuredForceHttp1: profile.forceHttp1,
    systemProxyDetected: maskNetworkProxyUrl(normalizedSysUrl),
    pluginActive,
    pluginUrl,
    pluginSource,
    active: Boolean(activeUrlNormalized),
    activeUrl: maskNetworkProxyUrl(activeUrlNormalized),
    activeForceHttp1,
    hostActive: Boolean(activeUrlNormalized),
    hostUrl: maskNetworkProxyUrl(activeUrlNormalized),
    managedByPlugin,
    cliSnippets: buildCliProxyEnvSnippets(profile),
  };

  if (isRemote) {
    return { ...base, state: 'unsupported_remote', hostState: 'unsupported_remote', mismatch: false };
  }

  if (mode === 'system' && !normalizedSysUrl) {
    return {
      ...base,
      state: managedByPlugin ? 'needs_restore' : 'system_unavailable',
      hostState: managedByPlugin ? 'needs_restore' : activeUrlNormalized ? 'config_changed' : 'direct',
      mismatch: managedByPlugin,
    };
  }

  if (!profile.active) {
    if (managedByPlugin) {
      return {
        ...base,
        hostActive: Boolean(activeUrlNormalized || managedByPlugin),
        state: 'needs_restore',
        hostState: 'needs_restore',
        mismatch: true,
      };
    }
    return {
      ...base,
      state: 'disabled',
      hostState: activeUrlNormalized ? 'active' : 'direct',
      mismatch: false,
    };
  }

  const exactManagedMatch = managedByPlugin && managedSpec === profile.specKey;
  const externalEnvMatch =
    !managedByPlugin &&
    Boolean(activeUrlNormalized) &&
    activeUrlNormalized === profile.url &&
    (!profile.forceHttp1 || activeForceHttp1);

  if (exactManagedMatch || externalEnvMatch) {
    const resolvedActiveUrl = maskNetworkProxyUrl(activeUrlNormalized || profile.url);
    return {
      ...base,
      active: true,
      activeUrl: resolvedActiveUrl,
      hostActive: true,
      hostUrl: resolvedActiveUrl,
      activeForceHttp1: managedByPlugin ? profile.forceHttp1 : activeForceHttp1,
      state: 'active',
      hostState: 'active',
      mismatch: false,
    };
  }

  const state = managedByPlugin || activeUrlNormalized ? 'config_changed' : 'not_applied';
  return {
    ...base,
    state,
    hostState: state === 'config_changed' ? 'config_changed' : 'pending_relaunch',
    mismatch: true,
  };
}
