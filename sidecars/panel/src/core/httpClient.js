/**
 * @fileoverview Async HTTP client with AbortController cancellation for stale
 * polling requests, concurrent GET deduplication, and dual-mode transport
 * (Sidecar Webview `window.sidecar.fetch` + Main Window Loopback Bridge).
 */

import {
  LOCAL_ENDPOINT_ID,
  WINDOW_BRIDGE_ENDPOINT_HEADER,
  WINDOW_BRIDGE_ENDPOINT_KEY,
  readInjectedWindowBridge,
} from '../../shared/window-bridge-protocol.mjs';

const inFlightGets = new Map();
const activeControllers = new Map();
const scopedInFlightGets = new WeakMap();

export function abortSidecarApiKey(abortKey) {
  if (!abortKey) return;
  const prev = activeControllers.get(abortKey);
  if (prev) {
    activeControllers.delete(abortKey);
    prev.abort();
  }
}

/**
 * 读取主窗口双栖模式下注入的本地桥接配置（`port`、`token`、`bundleVersion`、`stylesCss`）。
 *
 * @returns {{ port: number, token: string, bundleVersion?: string, stylesCss?: string } | null}
 */
export function getWindowBridgeConfig() {
  const br = readInjectedWindowBridge();
  const port = Number(br?.port || 0);
  if (br && Number.isInteger(port) && port > 0 && typeof br.token === 'string' && br.token) {
    return br;
  }
  return null;
}

/**
 * 判断当前脚本是否以双栖悬浮模式运行在宿主主聊天窗口内（而非右侧辅助栏 Webview）。
 *
 * @returns {boolean}
 */
export function isWindowOverlayMode() {
  if (typeof window === 'undefined') return false;
  if (window.sidecar?.fetch) return false;
  return Boolean(getWindowBridgeConfig());
}

/**
 * 判断当前侧栏文档是否允许安全调用 `window.location.reload()`。
 *
 * Antigravity 2.38+ 的 `SafeContentFrame` 在 `blob:` / `about:` 文档中承载侧栏并通过宿主注入
 * `window.__ANTIGRAVITY_SIDECAR_CONFIG__`（`window.location.search` 为空）。此类上下文内调用
 * `location.reload()` 会导航到已吊销的 `blob:` URL 或丢失认证令牌导致侧栏永久白屏。
 *
 * @returns {boolean}
 */
export function canSafelyReloadSidecarWindow() {
  if (isWindowOverlayMode() || typeof window === 'undefined') return false;
  if (typeof window.location?.reload !== 'function') return false;
  const proto = String(window.location?.protocol || '').trim().toLowerCase();
  if (proto && proto !== 'http:' && proto !== 'https:') return false;
  const href = String(window.location?.href || '').trim();
  if (/^(blob|about|data|file):/i.test(href)) return false;
  const hasHostInjectedConfig =
    typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object' &&
    window.__ANTIGRAVITY_SIDECAR_CONFIG__ !== null;
  if (hasHostInjectedConfig && !String(window.location?.search || '').trim()) {
    return false;
  }
  return true;
}

/**
 * 以 `no-store` 方式拉取同源 Sidecar 静态资源文本（用于 `SafeContentFrame` 原地热更新兜底）。
 *
 * @param {string} url
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<string | null>}
 */
export async function fetchSidecarAssetText(url, { timeoutMs = 8000 } = {}) {
  if (typeof window === 'undefined' || !url) return null;
  const fetchers = [];
  if (typeof window.sidecar?.fetch === 'function') {
    fetchers.push((target, init) => window.sidecar.fetch(target, init));
  }
  if (typeof window.fetch === 'function') {
    fetchers.push((target, init) => window.fetch(target, init));
  } else if (typeof fetch === 'function') {
    fetchers.push((target, init) => fetch(target, init));
  }
  for (const runFetch of fetchers) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const res = await runFetch(url, {
        method: 'GET',
        cache: 'no-store',
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (res && res.ok && typeof res.text === 'function') {
        return await res.text();
      }
    } catch {
      // 尝试下一个可用传输通道
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return null;
}

/**
 * 接收 Sidecar 通过 CDP `Runtime.evaluate` 批量投递的 RPC 响应，完成因 CSP/代理解除 HTTP 直连时的兜底请求。
 *
 * @param {Array<{ id: string, ok: boolean, status?: number, data?: any, error?: string }>} responses
 * @returns {number}
 */
export function deliverCdpBridgeResponses(responses) {
  const br = getWindowBridgeConfig();
  if (!br || !(br.rpcPending instanceof Map) || !Array.isArray(responses)) return 0;
  let delivered = 0;
  for (const item of responses) {
    const entry = br.rpcPending.get(item?.id);
    if (!entry) continue;
    br.rpcPending.delete(item.id);
    delivered += 1;
    if (item.ok) {
      entry.resolve(item.data);
    } else {
      const cdpErr = new Error(item.error || `HTTP ${item.status || 500}`);
      if (item.status) cdpErr.httpStatus = item.status;
      if (item.data !== undefined) cdpErr.data = item.data;
      entry.reject(cdpErr);
    }
  }
  return delivered;
}

function callViaCdpBridge(bridge, path, { method, body, signal, cdpTimeoutMs, context }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error('Request aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }
    if (!Array.isArray(bridge.rpcQueue)) bridge.rpcQueue = [];
    if (!(bridge.rpcPending instanceof Map)) bridge.rpcPending = new Map();

    const reqId = `rpc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const cleanupQueueItem = () => {
      if (!Array.isArray(bridge.rpcQueue)) return;
      const idx = bridge.rpcQueue.findIndex((item) => item?.id === reqId);
      if (idx >= 0) bridge.rpcQueue.splice(idx, 1);
    };

    const timeoutId = setTimeout(() => {
      bridge.rpcPending.delete(reqId);
      cleanupQueueItem();
      if (signal) signal.removeEventListener('abort', onAbort);
      const error = new Error('CDP bridge timeout');
      error.code = 'CDP_TIMEOUT';
      reject(error);
    }, cdpTimeoutMs);

    const onAbort = () => {
      clearTimeout(timeoutId);
      bridge.rpcPending.delete(reqId);
      cleanupQueueItem();
      const abortErr = new Error('Request aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    bridge.rpcPending.set(reqId, {
      endpointBound: Boolean(context),
      method,
      resolve: (data) => {
        clearTimeout(timeoutId);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(data);
      },
      reject: (err) => {
        clearTimeout(timeoutId);
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    });

    if (bridge.rpcQueue.length >= 16) {
      const dropped = bridge.rpcQueue.shift();
      if (dropped?.id) {
        const stale = bridge.rpcPending.get(dropped.id);
        bridge.rpcPending.delete(dropped.id);
        const error = new Error('CDP queue superseded');
        error.code = 'CDP_QUEUE_SUPERSEDED';
        stale?.reject(error);
      }
    }
    bridge.rpcQueue.push({ id: reqId, path, method, body });
  });
}

export function isUnregisteredRouteError(error) {
  if (Number(error?.httpStatus) !== 404 || error.data?.ok === false) return false;
  const evidence = error.responseText ?? error.data?.error ?? error.message;
  return /^(?:not found|unknown route)$/i.test(String(evidence || '').trim());
}

export function preservePreviousRequestError(error, previous) {
  if (!previous || error === previous) return;
  if (error.cause === undefined) error.cause = previous;
  else error.previousErrors = [...(error.previousErrors || []), previous];
}

function isFetchNetworkError(error) {
  if (error?.name === 'SecurityError') return true;
  if (error?.name !== 'TypeError') return false;
  const message = String(error.message || '');
  if (
    message === 'Failed to fetch' ||
    message === 'Load failed' ||
    /^NetworkError when attempting to fetch resource\.?$/i.test(message)
  ) {
    return true;
  }
  return (
    message === 'fetch failed' &&
    /^(?:ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)$/.test(
      error.cause?.code || ''
    )
  );
}

/**
 * Validate the owner of a request before each dispatch without importing UI state.
 * @param {{ isValid: () => boolean }|undefined} context
 */
export function assertRequestContext(context) {
  if (context && !context.isValid()) {
    const error = new Error('Request context expired');
    error.name = 'AbortError';
    throw error;
  }
}

export async function callSidecarApi(path, {
  method = 'GET', body, abortKey = '', cdpTimeoutMs = 10000, context,
} = {}) {
  assertRequestContext(context);
  const upperMethod = method.toUpperCase();
  const activeEndpointId =
    String(getWindowBridgeConfig()?.[WINDOW_BRIDGE_ENDPOINT_KEY] || LOCAL_ENDPOINT_ID).trim() || LOCAL_ENDPOINT_ID;
  let gets = inFlightGets;
  if (context) {
    const scope = context.scope || context;
    if (!scopedInFlightGets.has(scope)) scopedInFlightGets.set(scope, new Map());
    gets = scopedInFlightGets.get(scope);
  }
  const dedupKey = upperMethod === 'GET' && !abortKey
    ? activeEndpointId + '::' + (context?.epoch ?? '') + '::' + path : '';
  if (dedupKey && gets.has(dedupKey)) return gets.get(dedupKey);

  let signal;
  let requestController = null;
  if (abortKey && typeof AbortController !== 'undefined') {
    activeControllers.get(abortKey)?.abort();
    requestController = new AbortController();
    activeControllers.set(abortKey, requestController);
    signal = requestController.signal;
  }
  let networkError = null;
  const ensureActive = (targetBridge) => {
    assertRequestContext(context);
    if (signal?.aborted) {
      const error = new Error('Request aborted');
      error.name = 'AbortError';
      throw error;
    }
    if (targetBridge) {
      const currentEndpointId = String(targetBridge[WINDOW_BRIDGE_ENDPOINT_KEY] || LOCAL_ENDPOINT_ID).trim() || LOCAL_ENDPOINT_ID;
      if (currentEndpointId !== activeEndpointId) {
        const error = new Error('Bridge endpoint switched');
        error.name = 'AbortError';
        throw error;
      }
    }
  };

  const execHttpOnce = async (activeBridge) => {
    ensureActive(activeBridge);
    const sidecar = typeof window !== 'undefined' ? window.sidecar : null;
    const fetchFn = sidecar?.fetch ? sidecar.fetch.bind(sidecar)
      : typeof window !== 'undefined' && typeof window.fetch === 'function'
        ? window.fetch.bind(window) : globalThis.fetch.bind(globalThis);
    const requestUrl = activeBridge ? 'http://127.0.0.1:' + activeBridge.port + path : path;
    const headers = {};
    if (body !== undefined || !activeBridge) headers['Content-Type'] = 'application/json';
    if (activeBridge) {
      headers['X-Usage-Monitor-Token'] = activeBridge.token;
      const endpointId = String(activeBridge[WINDOW_BRIDGE_ENDPOINT_KEY] || '').trim();
      if (endpointId && endpointId !== LOCAL_ENDPOINT_ID) headers[WINDOW_BRIDGE_ENDPOINT_HEADER] = endpointId;
    }
    const options = { method: upperMethod, headers, body: body === undefined ? undefined : JSON.stringify(body), signal };
    let res;
    try {
      res = await fetchFn(requestUrl, options);
    } catch (error) {
      if (isFetchNetworkError(error)) networkError = error;
      throw error;
    }
    if (signal?.aborted) ensureActive();
    const responseText = !res.ok && res.status === 404 && typeof res.text === 'function' ? await res.text() : undefined;
    let data;
    try {
      data = responseText === undefined ? await res.json() : JSON.parse(responseText);
    } catch (error) {
      error.httpStatus = res.status;
      error.requestPath = path;
      if (res.ok) throw error;
      const httpError = new Error('HTTP ' + res.status, { cause: error });
      httpError.httpStatus = res.status;
      httpError.responseText = responseText;
      throw httpError;
    }
    if (signal?.aborted) ensureActive();
    if (!res.ok) {
      const error = new Error(data?.error || 'HTTP ' + res.status);
      error.httpStatus = res.status;
      error.retryable = Boolean(data?.retryable);
      error.data = data;
      throw error;
    }
    if (activeBridge) activeBridge.transportMode = 'http';
    return data;
  };

  const viaCdp = async (initialBridge, firstError) => {
    ensureActive(initialBridge);
    initialBridge.transportMode = 'cdp';
    try {
      return await callViaCdpBridge(initialBridge, path, { method: upperMethod, body, signal, cdpTimeoutMs, context });
    } catch (error) {
      preservePreviousRequestError(error, firstError);
      try {
        ensureActive(initialBridge);
      } catch (scopeError) {
        preservePreviousRequestError(scopeError, error);
        throw scopeError;
      }
      if (upperMethod !== 'GET' || !['CDP_TIMEOUT', 'CDP_QUEUE_SUPERSEDED'].includes(error.code)) throw error;
      const latestBridge = getWindowBridgeConfig() || initialBridge;
      ensureActive(latestBridge);
      if (typeof window !== 'undefined' && window.location?.protocol === 'https:') {
        throw error;
      }
      latestBridge.transportMode = 'http';
      try {
        return await execHttpOnce(latestBridge);
      } catch (httpError) {
        preservePreviousRequestError(httpError, error);
        throw httpError;
      }
    }
  };

  const runRequest = async () => {
    const sidecar = typeof window !== 'undefined' ? window.sidecar : null;
    const bridge = !sidecar?.fetch ? getWindowBridgeConfig() : null;
    const mustUseCdp = Boolean(
      bridge &&
        (bridge.transportMode === 'cdp' ||
          (bridge.isRemoteEndpoint &&
            typeof window !== 'undefined' &&
            window.location?.protocol === 'https:'))
    );
    if (mustUseCdp) return viaCdp(bridge);
    try {
      return await execHttpOnce(bridge);
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      if (!bridge) {
        if (upperMethod !== 'GET' || (error !== networkError && error?.retryable !== true)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 180));
        ensureActive();
        try {
          return await execHttpOnce(null);
        } catch (retryError) {
          preservePreviousRequestError(retryError, error);
          throw retryError;
        }
      }
      const tokenRejected = error?.httpStatus === 403 && error.data?.error === 'Invalid bridge token';
      if (!tokenRejected && !(upperMethod === 'GET' && error === networkError)) throw error;
      return viaCdp(bridge, error);
    }
  };
  const promise = runRequest().finally(() => {
    if (dedupKey && gets.get(dedupKey) === promise) gets.delete(dedupKey);
    if (abortKey && activeControllers.get(abortKey) === requestController) activeControllers.delete(abortKey);
  });
  if (dedupKey) gets.set(dedupKey, promise);
  return promise;
}

export async function callSidecarApiWithCompatibility(
  path,
  {
    method = 'POST',
    body,
    compatibilityBody = null,
    context,
    cdpTimeoutMs,
    businessResult = false,
  } = {}
) {
  try {
    return await callSidecarApi(path, { method, body, context, cdpTimeoutMs });
  } catch (error) {
    if (!compatibilityBody || !isUnregisteredRouteError(error)) {
      if (businessResult && error.httpStatus !== 404 && error.data?.ok === false) return error.data;
      throw error;
    }
    try {
      return await callSidecarApi('/api/settings', {
        method: 'POST',
        body: compatibilityBody,
        context,
        cdpTimeoutMs,
      });
    } catch (compatibilityError) {
      if (
        businessResult &&
        compatibilityError.httpStatus !== 404 &&
        compatibilityError.data?.ok === false
      ) {
        return compatibilityError.data;
      }
      preservePreviousRequestError(compatibilityError, error);
      throw compatibilityError;
    }
  }
}
