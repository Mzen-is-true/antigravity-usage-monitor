/**
 * @fileoverview CloudCode 反代与历史调用方兼容传输层 (`proxy-transport.mjs`)。
 *
 * 底层系统代理发现、绕过匹配与 CONNECT/SOCKS5 隧道已统一收口至 `../proxy/`，
 * 本模块保留 `CC_PROXY_*` 常量、`loadCcProxyNodeModules` 与兼容包装函数。
 */

import {
  detectSystemHttpsProxy,
  normalizeSystemProxyCandidateUrl,
  shouldNetworkProxyBypassHost,
} from '../proxy/system-proxy.mjs';
import { openNetworkProxyTunnelSocket } from '../proxy/tunnel.mjs';

export { detectSystemHttpsProxy };

export const CC_PROXY_SYS_PROXY_CACHE_MS = 15_000;

export const CC_PROXY_DEFAULT_TUNNEL_TIMEOUT_MS = 15_000;

let ccProxyNodeModulesPromise = null;

export async function loadCcProxyNodeModules() {
  if (!ccProxyNodeModulesPromise) {
    ccProxyNodeModulesPromise = Promise.all([
      import('node:http'),
      import('node:https'),
      import('node:net'),
      import('node:tls'),
      import('node:zlib'),
      import('node:child_process'),
      import('node:fs'),
    ]).then(([httpMod, httpsMod, netMod, tlsMod, zlibMod, cpMod, fsMod]) => ({
      http: httpMod.default || httpMod,
      https: httpsMod.default || httpsMod,
      net: netMod.default || netMod,
      tls: tlsMod.default || tlsMod,
      zlib: zlibMod.default || zlibMod,
      execFile: cpMod.execFile,
      openSync: fsMod.openSync,
      readSync: fsMod.readSync,
      closeSync: fsMod.closeSync,
    }));
  }
  return ccProxyNodeModulesPromise;
}

export function isCcProxyLoopbackHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '0.0.0.0';
}

export function shouldCcProxyBypassHost(hostname, noProxyRaw) {
  return shouldNetworkProxyBypassHost(hostname, noProxyRaw);
}

export function normalizeCcProxyCandidateUrl(rawVal) {
  return normalizeSystemProxyCandidateUrl(rawVal);
}

export function openCcProxyTunnelSocket(
  mods,
  targetHost,
  targetPort,
  proxyUrl,
  options = {}
) {
  return openNetworkProxyTunnelSocket(mods, targetHost, targetPort, proxyUrl, options);
}
