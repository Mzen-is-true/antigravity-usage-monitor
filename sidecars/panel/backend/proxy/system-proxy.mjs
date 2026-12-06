/**
 * @fileoverview 跨平台系统代理探测、NO_PROXY 绕过匹配与插件出站代理策略 (`system-proxy.mjs`)。
 *
 * 职责边界：
 * - 跨平台系统代理探测（Windows 注册表 Internet Settings、macOS `scutil --proxy`、Linux `gsettings` 与外部环境变量）；
 * - 15 秒短 TTL 缓存与并发请求去重，支持在托管代理窗口内忽略自身注入的环境变量以读取真实 OS 系统代理；
 * - 统一出站代理决议（`resolveEffectivePluginProxyUrl`）供 `cloudcode-proxy`、`accounts/oauth/http`、`host-i18n`、`updater`、`pricing/fx-rates` 复用。
 */

import {
  formatNetworkProxyHost,
  normalizeNetworkProxyBypass,
  normalizeNetworkProxyMode,
  normalizeNetworkProxyUrl,
} from '../../shared/settings-normalization.mjs';

export const NETWORK_PROXY_MANAGED_ENV_KEY = 'USAGE_MONITOR_PROXY_SPEC';
export const MANAGED_PROXY_ENV_KEYS = Object.freeze([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
]);

const NP_SYS_PROXY_CACHE_MS = 15_000;

let npSysCpModulePromise = null;

async function loadNpSysCpModule() {
  if (!npSysCpModulePromise) {
    npSysCpModulePromise = import('node:child_process').then((cpMod) => ({
      execFile: cpMod.execFile,
    }));
  }
  return npSysCpModulePromise;
}

function npIsLoopbackHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '0.0.0.0';
}

function npParseIpv4Uint32(host) {
  const parts = String(host || '').split('.');
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    acc = ((acc << 8) | n) >>> 0;
  }
  return acc;
}

function npMatchIpv4Cidr(targetHost, cidrRule) {
  const slashIdx = cidrRule.indexOf('/');
  if (slashIdx === -1) return false;
  const targetNum = npParseIpv4Uint32(targetHost);
  if (targetNum === null) return false;
  const netNum = npParseIpv4Uint32(cidrRule.slice(0, slashIdx));
  const prefix = Number(cidrRule.slice(slashIdx + 1));
  if (netNum === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (targetNum & mask) === (netNum & mask);
}

/**
 * 判断目标主机名是否命中 `NO_PROXY` / Windows `ProxyOverride` / macOS `ExceptionsList` 绕过规则。
 *
 * @param {string} hostname
 * @param {string} noProxyRaw
 * @returns {boolean}
 */
export function shouldNetworkProxyBypassHost(hostname, noProxyRaw) {
  const target = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const list = String(noProxyRaw || '').trim();
  if (!target || !list) return false;
  for (const part of list.split(/[;,\s]+/)) {
    const raw = part.trim().toLowerCase();
    if (!raw) continue;
    if (raw === '*') return true;
    if (raw === '<local>') {
      if (npIsLoopbackHost(target) || (!target.includes('.') && !target.includes(':'))) {
        return true;
      }
      continue;
    }
    if (raw.includes('/') && npMatchIpv4Cidr(target, raw)) {
      return true;
    }
    const strippedPort = raw.startsWith('[')
      ? raw.replace(/^\[([^\]]+)\](?::\d+)?$/, '$1')
      : raw.includes(':') && raw.indexOf(':') === raw.lastIndexOf(':')
        ? raw.replace(/:\d+$/, '')
        : raw;
    if (!strippedPort) continue;
    if (
      strippedPort.includes('*') &&
      !(strippedPort.startsWith('*.') && !strippedPort.slice(2).includes('*'))
    ) {
      const collapsed = strippedPort.replace(/\*+/g, '*');
      const pattern = `^${collapsed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`;
      if (new RegExp(pattern, 'i').test(target)) return true;
      continue;
    }
    const rule = strippedPort.replace(/^\*\./, '.');
    if (!rule) continue;
    if (rule.startsWith('.')) {
      if (target.endsWith(rule) || target === rule.slice(1)) return true;
    } else if (target === rule || target.endsWith(`.${rule}`)) {
      return true;
    }
  }
  return false;
}

/**
 * 宽松归一化系统代理候选项（兼容无协议前缀的 `host:port` 与 `socks://` 简写）。
 *
 * @param {unknown} rawVal
 * @returns {string}
 */
export function normalizeSystemProxyCandidateUrl(rawVal) {
  let s = String(rawVal || '').trim();
  if (!s) return '';
  if (/^socks:\/\//i.test(s)) {
    s = `socks5://${s.slice('socks://'.length)}`;
  }
  const hasExplicitScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s);
  if (hasExplicitScheme && !/^(?:https?|socks5h?):\/\//i.test(s)) {
    return '';
  }
  const candidate = hasExplicitScheme ? s : `http://${s}`;
  return normalizeNetworkProxyUrl(candidate);
}

export function parseWindowsProxyServerValue(rawVal) {
  const srv = String(rawVal || '').trim();
  if (!srv) return '';
  if (srv.includes('=')) {
    const parts = srv
      .split(';')
      .map((p) => p.trim())
      .filter(Boolean);
    const httpsPart = parts.find((p) => p.toLowerCase().startsWith('https='));
    const httpPart = parts.find((p) => p.toLowerCase().startsWith('http='));
    const socksPart = parts.find((p) => p.toLowerCase().startsWith('socks='));
    const chosen = httpsPart || httpPart || socksPart || '';
    if (!chosen) return '';
    const rawHostPort = chosen.slice(chosen.indexOf('=') + 1).trim();
    if (!rawHostPort) return '';
    if (chosen === socksPart && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawHostPort)) {
      return normalizeSystemProxyCandidateUrl(`socks5://${rawHostPort}`);
    }
    return normalizeSystemProxyCandidateUrl(rawHostPort);
  }
  return normalizeSystemProxyCandidateUrl(srv);
}

/**
 * 解析 macOS `scutil --proxy` 文本输出。
 *
 * @param {string} rawText
 * @returns {{ url: string, bypass: string }}
 */
export function parseDarwinScutilProxyOutput(rawText) {
  const text = String(rawText || '');
  if (!text.trim()) return { url: '', bypass: '' };
  const kv = new Map();
  const exceptions = [];
  let inExceptions = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^ExceptionsList\s*:\s*<array>/i.test(line)) {
      inExceptions = true;
      continue;
    }
    if (inExceptions) {
      if (line === '}') {
        inExceptions = false;
        continue;
      }
      const itemMatch = line.match(/^\d+\s*:\s*(.+)$/);
      if (itemMatch && itemMatch[1]) {
        exceptions.push(itemMatch[1].trim());
      }
      continue;
    }
    const m = line.match(/^([A-Za-z0-9_]+)\s*:\s*(.+)$/);
    if (m) {
      kv.set(m[1], m[2].trim());
    }
  }
  const formatHostPort = (scheme, hostRaw, portRaw) => {
    const formattedHost = formatNetworkProxyHost(hostRaw);
    const port = String(portRaw || '').trim();
    if (!formattedHost) return '';
    const portPart = /^\d+$/.test(port) && Number(port) > 0 && Number(port) <= 65535 ? `:${port}` : '';
    return normalizeSystemProxyCandidateUrl(`${scheme}://${formattedHost}${portPart}`);
  };
  let url = '';
  if (kv.get('HTTPSEnable') === '1') {
    url = formatHostPort('http', kv.get('HTTPSProxy'), kv.get('HTTPSPort'));
  }
  if (!url && kv.get('HTTPEnable') === '1') {
    url = formatHostPort('http', kv.get('HTTPProxy'), kv.get('HTTPPort'));
  }
  if (!url && kv.get('SOCKSEnable') === '1') {
    url = formatHostPort('socks5', kv.get('SOCKSProxy'), kv.get('SOCKSPort'));
  }
  return { url, bypass: exceptions.join(',') };
}

const npOsProxyMemo = {
  platform: '',
  url: '',
  bypass: '',
  fetchedAtMs: 0,
  inFlight: null,
};

function readExternalEnvProxyUrl(env = process.env) {
  if (String(env?.[NETWORK_PROXY_MANAGED_ENV_KEY] || '').trim()) {
    return '';
  }
  for (const rawCand of [
    env?.HTTPS_PROXY,
    env?.https_proxy,
    env?.HTTP_PROXY,
    env?.http_proxy,
    env?.ALL_PROXY,
    env?.all_proxy,
  ]) {
    const normalized = normalizeSystemProxyCandidateUrl(rawCand);
    if (normalized) return normalized;
  }
  return '';
}

export function clearOsSystemProxyCache() {
  npOsProxyMemo.platform = '';
  npOsProxyMemo.url = '';
  npOsProxyMemo.bypass = '';
  npOsProxyMemo.fetchedAtMs = 0;
  npOsProxyMemo.inFlight = null;
}

export function getCachedOsSystemProxyUrl(
  platform = process.platform,
  {
    env = process.env,
    triggerRefresh = false,
    fallbackExternalEnv = true,
    execFileFn = null,
    writeSharedCache = false,
  } = {}
) {
  const hasCached = npOsProxyMemo.platform === platform && npOsProxyMemo.fetchedAtMs > 0;
  const isFresh = hasCached && Date.now() - npOsProxyMemo.fetchedAtMs < NP_SYS_PROXY_CACHE_MS;
  if (triggerRefresh && !isFresh && !npOsProxyMemo.inFlight) {
    void detectOsSystemProxySnapshot({
      platform,
      env,
      execFileFn,
      forceRefresh: false,
      fallbackExternalEnv,
      writeSharedCache,
    }).catch(() => {});
  }
  if (hasCached && npOsProxyMemo.url) {
    return npOsProxyMemo.url;
  }
  if (fallbackExternalEnv) {
    return readExternalEnvProxyUrl(env);
  }
  return '';
}

function npExecFileResult(execFileFn, cmd, args, timeoutMs = 2500) {
  return new Promise((resolveOut) => {
    try {
      execFileFn(
        cmd,
        args,
        { encoding: 'utf8', timeout: timeoutMs, windowsHide: true },
        (err, stdout) => {
          resolveOut({
            ok: !err,
            stdout: err ? '' : String(stdout || ''),
          });
        }
      );
    } catch {
      resolveOut({ ok: false, stdout: '' });
    }
  });
}

async function queryWindowsRegistryProxy(execFileFn) {
  const res = await npExecFileResult(execFileFn, 'reg', [
    'query',
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
  ]);
  if (!res.ok) {
    return { ok: false, url: '', bypass: '' };
  }
  const out = res.stdout;
  if (!out || !/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out)) {
    return { ok: true, url: '', bypass: '' };
  }
  const overrideMatch = out.match(/ProxyOverride\s+REG_(?:EXPAND_)?SZ\s+([^\r\n]+)/i);
  const serverMatch = out.match(/ProxyServer\s+REG_(?:EXPAND_)?SZ\s+([^\r\n]+)/i);
  return {
    ok: true,
    url: serverMatch ? parseWindowsProxyServerValue(serverMatch[1]) : '',
    bypass: overrideMatch ? String(overrideMatch[1] || '').trim() : '',
  };
}

async function queryDarwinScutilProxy(execFileFn) {
  const res = await npExecFileResult(execFileFn, 'scutil', ['--proxy']);
  if (!res.ok) {
    return { ok: false, url: '', bypass: '' };
  }
  return { ok: true, ...parseDarwinScutilProxyOutput(res.stdout) };
}

/**
 * 解析 Linux GNOME `gsettings list-recursively org.gnome.system.proxy` 输出。
 * 自动处理 GVariant 类型前缀（例如空列表 `@as []`）。
 *
 * @param {string} rawText
 * @returns {{ url: string, bypass: string }}
 */
export function parseLinuxGsettingsProxyOutput(rawText) {
  const text = String(rawText || '');
  if (!text.trim()) return { url: '', bypass: '' };
  const map = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const m = rawLine.trim().match(/^(\S+)\s+(\S+)\s+(.*)$/);
    if (m) {
      map.set(`${m[1]}::${m[2]}`, m[3].trim());
    }
  }
  const stripQuotes = (v) => String(v || '').trim().replace(/^['"]|['"]$/g, '');
  if (stripQuotes(map.get('org.gnome.system.proxy::mode')) !== 'manual') {
    return { url: '', bypass: '' };
  }
  const tryScheme = (schema, scheme) => {
    const formattedHost = formatNetworkProxyHost(stripQuotes(map.get(`${schema}::host`)));
    const portNum = Number(stripQuotes(map.get(`${schema}::port`)));
    if (!formattedHost || !Number.isInteger(portNum) || portNum <= 0 || portNum > 65535) return '';
    return normalizeSystemProxyCandidateUrl(`${scheme}://${formattedHost}:${portNum}`);
  };
  const url =
    tryScheme('org.gnome.system.proxy.https', 'http') ||
    tryScheme('org.gnome.system.proxy.http', 'http') ||
    tryScheme('org.gnome.system.proxy.socks', 'socks5');
  const rawIgnore = String(map.get('org.gnome.system.proxy::ignore-hosts') || '')
    .trim()
    .replace(/^@[a-z]+\s+/i, '');
  const innerList = rawIgnore.replace(/^\[|\]$/g, '').trim();
  const bypass = innerList
    ? innerList
        .split(',')
        .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
        .filter(Boolean)
        .join(',')
    : '';
  return { url, bypass };
}

async function queryLinuxGsettingsProxy(execFileFn) {
  const res = await npExecFileResult(
    execFileFn,
    'gsettings',
    ['list-recursively', 'org.gnome.system.proxy'],
    2200
  );
  if (!res.ok) {
    return { ok: false, url: '', bypass: '' };
  }
  return { ok: true, ...parseLinuxGsettingsProxyOutput(res.stdout) };
}

/**
 * 读取当前操作系统的真实系统代理快照（Windows 注册表 / macOS `scutil` / Linux `gsettings`）。
 * 支持按需绕过缓存（如用户点击刷新或打开代理卡片时）。
 *
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string|undefined>,
 *   execFileFn?: Function|null,
 *   forceRefresh?: boolean,
 *   fallbackExternalEnv?: boolean,
 *   writeSharedCache?: boolean,
 * }} [options]
 * @returns {Promise<{ url: string, bypass: string, source: 'os'|'env'|'none' }>}
 */
export async function detectOsSystemProxySnapshot({
  platform = process.platform,
  env = process.env,
  execFileFn = null,
  forceRefresh = false,
  fallbackExternalEnv = true,
  writeSharedCache = false,
} = {}) {
  const useSharedCache = (!execFileFn && platform === process.platform) || Boolean(writeSharedCache);
  const nowMs = Date.now();
  let osEntry = null;

  if (
    useSharedCache &&
    !forceRefresh &&
    npOsProxyMemo.platform === platform &&
    npOsProxyMemo.fetchedAtMs > 0 &&
    nowMs - npOsProxyMemo.fetchedAtMs < NP_SYS_PROXY_CACHE_MS
  ) {
    osEntry = { url: npOsProxyMemo.url, bypass: npOsProxyMemo.bypass };
  } else if (useSharedCache && !forceRefresh && npOsProxyMemo.inFlight) {
    osEntry = await npOsProxyMemo.inFlight;
  } else {
    const runQuery = async () => {
      try {
        const runner = execFileFn || (await loadNpSysCpModule()).execFile;
        if (typeof runner !== 'function') return { ok: false, url: '', bypass: '' };
        if (platform === 'win32') return await queryWindowsRegistryProxy(runner);
        if (platform === 'darwin') return await queryDarwinScutilProxy(runner);
        if (platform === 'linux') return await queryLinuxGsettingsProxy(runner);
        return { ok: true, url: '', bypass: '' };
      } catch {
        return { ok: false, url: '', bypass: '' };
      }
    };
    if (useSharedCache) {
      const prevPlatform = npOsProxyMemo.platform;
      const prevUrl = npOsProxyMemo.url;
      const prevBypass = npOsProxyMemo.bypass;
      const prevFetchedAtMs = npOsProxyMemo.fetchedAtMs;
      npOsProxyMemo.inFlight = runQuery()
        .then((res) => {
          const queryOk = res?.ok !== false;
          if (!queryOk && !forceRefresh && prevPlatform === platform && prevFetchedAtMs > 0 && prevUrl) {
            npOsProxyMemo.fetchedAtMs = Date.now();
            return { url: prevUrl, bypass: prevBypass };
          }
          npOsProxyMemo.platform = platform;
          npOsProxyMemo.url = res?.url || '';
          npOsProxyMemo.bypass = res?.bypass || '';
          npOsProxyMemo.fetchedAtMs = Date.now();
          return { url: npOsProxyMemo.url, bypass: npOsProxyMemo.bypass };
        })
        .finally(() => {
          npOsProxyMemo.inFlight = null;
        });
      osEntry = await npOsProxyMemo.inFlight;
    } else {
      osEntry = await runQuery();
    }
  }

  if (osEntry?.url) {
    return { url: osEntry.url, bypass: osEntry.bypass || '', source: 'os' };
  }

  if (fallbackExternalEnv) {
    const envUrl = readExternalEnvProxyUrl(env);
    if (envUrl) {
      return {
        url: envUrl,
        bypass: String(env?.NO_PROXY || env?.no_proxy || '').trim(),
        source: 'env',
      };
    }
  }

  return { url: '', bypass: '', source: 'none' };
}

/**
 * 探测指向 `targetHostname` 应使用的系统/环境变量 HTTPS 代理（兼容旧 `detectSystemHttpsProxy` 契约）。
 *
 * @param {string} [targetHostname='']
 * @param {{ env?: Record<string, string|undefined>, platform?: string, execFileFn?: Function|null, forceRefresh?: boolean }} [options]
 * @returns {Promise<string>}
 */
export async function detectSystemHttpsProxy(
  targetHostname = '',
  { env = process.env, platform = process.platform, execFileFn = null, forceRefresh = false } = {}
) {
  const managedByPlugin = Boolean(String(env?.[NETWORK_PROXY_MANAGED_ENV_KEY] || '').trim());
  if (!managedByPlugin) {
    const noProxy = env?.NO_PROXY || env?.no_proxy || '';
    if (shouldNetworkProxyBypassHost(targetHostname, noProxy)) return '';
    for (const rawCandidate of [
      env?.HTTPS_PROXY,
      env?.https_proxy,
      env?.ALL_PROXY,
      env?.all_proxy,
    ]) {
      const normalized = normalizeSystemProxyCandidateUrl(rawCandidate);
      if (normalized) return normalized;
    }
  }
  const osSnap = await detectOsSystemProxySnapshot({
    platform,
    env,
    execFileFn,
    forceRefresh,
    fallbackExternalEnv: false,
  });
  if (!osSnap.url) return '';
  if (osSnap.bypass && shouldNetworkProxyBypassHost(targetHostname, osSnap.bypass)) {
    return '';
  }
  return osSnap.url;
}

/**
 * 解析插件自身出站请求应使用的有效代理地址（统一供 `cloudcode-proxy`、`accounts/oauth/http`、`host-i18n`、`updater`、`pricing/fx-rates` 复用）。
 *
 * @param {string} [targetHostname='']
 * @param {{
 *   settings?: Record<string, unknown>|null,
 *   env?: Record<string, string|undefined>,
 *   platform?: string,
 *   execFileFn?: Function|null,
 * }} [options]
 * @returns {Promise<string>}
 */
export async function resolveEffectivePluginProxyUrl(
  targetHostname = '',
  { settings = null, env = process.env, platform = process.platform, execFileFn = null } = {}
) {
  if (settings && typeof settings === 'object') {
    const mode = normalizeNetworkProxyMode(settings?.networkProxyMode);
    const bypass = normalizeNetworkProxyBypass(settings?.networkProxyBypass);
    if (mode === 'manual') {
      const manualUrl = normalizeNetworkProxyUrl(settings?.networkProxyUrl);
      if (manualUrl) {
        if (shouldNetworkProxyBypassHost(targetHostname, bypass)) return '';
        return manualUrl;
      }
    } else if (mode === 'system') {
      if (shouldNetworkProxyBypassHost(targetHostname, bypass)) return '';
      const snap = await detectOsSystemProxySnapshot({ platform, env, execFileFn });
      if (!snap.url) return '';
      if (snap.bypass && shouldNetworkProxyBypassHost(targetHostname, snap.bypass)) return '';
      return snap.url;
    }
  }
  return detectSystemHttpsProxy(targetHostname, { env, platform, execFileFn });
}
