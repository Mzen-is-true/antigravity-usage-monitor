/**
 * @fileoverview In-place bundle hot-reload for Antigravity 2.38+ SafeContentFrame sidebars.
 *
 * When the auxiliary sidebar runs inside a `blob:` / host-injected `SafeContentFrame`,
 * `window.location.reload()` revokes the frame or drops `__ANTIGRAVITY_SIDECAR_CONFIG__`.
 * This module hot-swaps `/styles.css` and `/app.js` inside the authenticated document
 * without tearing down the live UI until the replacement bundle has loaded and taken over.
 */

import {
  canSafelyReloadSidecarWindow,
  fetchSidecarAssetText,
  isWindowOverlayMode,
} from './httpClient.js';

export const SIDEBAR_HOT_RELOAD_RUNTIME_KEY = '__AGUsageMonitorSidebarRuntime';
export const SIDEBAR_HOT_RELOAD_ATTR = 'data-ag-hot-reload';

const STYLESHEET_ASSET_RE = /(?:^|\/)styles\.css(?:[?#]|$)/i;
const SCRIPT_ASSET_RE = /(?:^|\/)app\.js(?:[?#]|$)/i;
const HTTP_URL_RE = /^https?:/i;
const NON_RELOADABLE_URL_RE = /^(?:blob|data|about|javascript):/i;
const FAILED_RETRY_COOLDOWN_MS = 10_000;
const ASSET_LOAD_TIMEOUT_MS = 8_000;

let inFlightReloadPromise = null;
let inFlightReloadVersion = '';
let lastFailedVersion = '';
let lastFailedAtMs = 0;

export function resetSidebarHotReloadState() {
  inFlightReloadPromise = null;
  inFlightReloadVersion = '';
  lastFailedVersion = '';
  lastFailedAtMs = 0;
}

function readElementNonce(el) {
  if (!el) return '';
  return String(el.nonce || el.getAttribute?.('nonce') || '').trim();
}

function queryMatchingElements(doc, selector, attrName, pattern) {
  if (!doc || typeof doc.querySelectorAll !== 'function') return [];
  let list = [];
  try {
    list = Array.from(doc.querySelectorAll(selector) || []);
  } catch {
    return [];
  }
  return list.filter((el) => {
    const raw = String(el?.getAttribute?.(attrName) || el?.[attrName] || '').trim();
    return Boolean(raw) && pattern.test(raw);
  });
}

function buildVersionedSidecarAssetUrl(existingUrl, fallbackPath, version, doc) {
  const ver = String(version || Date.now()).trim();
  const rawExisting = String(existingUrl || '').trim();
  const baseUri = String(doc?.baseURI || '').trim();

  try {
    if (rawExisting && !NON_RELOADABLE_URL_RE.test(rawExisting)) {
      if (HTTP_URL_RE.test(rawExisting)) {
        const parsed = new URL(rawExisting);
        parsed.searchParams.set('v', ver);
        return parsed.toString();
      }
      if (HTTP_URL_RE.test(baseUri)) {
        const parsed = new URL(rawExisting, baseUri);
        parsed.searchParams.set('v', ver);
        return parsed.toString();
      }
    }
    if (HTTP_URL_RE.test(baseUri)) {
      const parsed = new URL(fallbackPath, baseUri);
      parsed.searchParams.set('v', ver);
      return parsed.toString();
    }
  } catch {
    // Fall back to relative versioned path below
  }
  return `${fallbackPath}?v=${encodeURIComponent(ver)}`;
}

function waitForDomElementLoad(el, timeoutMs = ASSET_LOAD_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (el) {
        el.onload = null;
        el.onerror = null;
      }
      resolve(Boolean(ok));
    };
    el.onload = () => finish(true);
    el.onerror = () => finish(false);
    timer = setTimeout(() => finish(false), timeoutMs);
  });
}

function removeDomNodes(nodes, keepNode = null) {
  for (const node of nodes || []) {
    if (!node || node === keepNode) continue;
    try {
      node.remove?.();
    } catch {
      node.parentNode?.removeChild?.(node);
    }
  }
}

async function hotSwapSidebarStylesheet(doc, version, timeoutMs = ASSET_LOAD_TIMEOUT_MS) {
  const head = doc.head || doc.documentElement || doc.body;
  if (!head || typeof doc.createElement !== 'function') return false;

  const existingLinks = queryMatchingElements(doc, 'link', 'href', STYLESHEET_ASSET_RE).filter((el) => {
    const rel = String(el?.getAttribute?.('rel') || el?.rel || '').trim().toLowerCase();
    return !rel || rel === 'stylesheet';
  });
  const existingHotStyles = typeof doc.querySelectorAll === 'function'
    ? Array.from(doc.querySelectorAll(`style[${SIDEBAR_HOT_RELOAD_ATTR}="css"]`) || [])
    : [];
  const referenceLink = existingLinks[existingLinks.length - 1] || null;
  const existingHref = referenceLink?.href || referenceLink?.getAttribute?.('href') || '';
  const nonce = readElementNonce(referenceLink);
  const nextCssUrl = buildVersionedSidecarAssetUrl(existingHref, '/styles.css', version, doc);

  const nextLink = doc.createElement('link');
  nextLink.rel = 'stylesheet';
  nextLink.setAttribute?.('rel', 'stylesheet');
  nextLink.href = nextCssUrl;
  nextLink.setAttribute?.('href', nextCssUrl);
  nextLink.setAttribute?.(SIDEBAR_HOT_RELOAD_ATTR, 'css');
  if (nonce) nextLink.setAttribute?.('nonce', nonce);

  const linkLoadPromise = waitForDomElementLoad(nextLink, timeoutMs);
  head.appendChild(nextLink);
  const loadedViaLink = await linkLoadPromise;
  if (loadedViaLink) {
    removeDomNodes(existingLinks, nextLink);
    removeDomNodes(existingHotStyles, nextLink);
    return true;
  }

  removeDomNodes([nextLink]);

  const cssText = await fetchSidecarAssetText(nextCssUrl, { timeoutMs });
  if (!cssText || /^\s*</.test(cssText)) return false;

  const styleEl = doc.createElement('style');
  styleEl.setAttribute?.(SIDEBAR_HOT_RELOAD_ATTR, 'css');
  if (nonce) styleEl.setAttribute?.('nonce', nonce);
  styleEl.textContent = cssText;
  head.appendChild(styleEl);
  removeDomNodes(existingLinks, styleEl);
  removeDomNodes(existingHotStyles, styleEl);
  return true;
}

async function loadAndVerifyReplacementScript({
  win,
  doc,
  srcUrl,
  nonce,
  prevHandle,
  prevGeneration,
  existingScripts,
  isBlob = false,
  timeoutMs = ASSET_LOAD_TIMEOUT_MS,
}) {
  const mountParent = doc.body || doc.head || doc.documentElement;
  if (!mountParent || typeof doc.createElement !== 'function') return false;

  const scriptEl = doc.createElement('script');
  scriptEl.async = false;
  scriptEl.src = srcUrl;
  scriptEl.setAttribute?.('src', srcUrl);
  scriptEl.setAttribute?.(SIDEBAR_HOT_RELOAD_ATTR, 'js');
  if (nonce) scriptEl.setAttribute?.('nonce', nonce);

  const loadPromise = waitForDomElementLoad(scriptEl, timeoutMs);
  mountParent.appendChild(scriptEl);
  const loaded = await loadPromise;
  if (isBlob) {
    try {
      URL.revokeObjectURL?.(srcUrl);
    } catch {
      // Ignore revoke errors
    }
  }
  if (!loaded) {
    removeDomNodes([scriptEl]);
    return false;
  }

  await Promise.resolve();
  const nextHandle = win[SIDEBAR_HOT_RELOAD_RUNTIME_KEY];
  const handedOff = Boolean(
    nextHandle &&
      nextHandle !== prevHandle &&
      Number(nextHandle.generation || 0) > prevGeneration
  );
  if (!handedOff) {
    removeDomNodes([scriptEl]);
    return false;
  }

  removeDomNodes(existingScripts, scriptEl);
  return true;
}

async function hotSwapSidebarScript(win, doc, version, timeoutMs = ASSET_LOAD_TIMEOUT_MS) {
  const existingScripts = queryMatchingElements(doc, 'script', 'src', SCRIPT_ASSET_RE);
  const referenceScript = existingScripts[existingScripts.length - 1] || null;
  const existingSrc = referenceScript?.src || referenceScript?.getAttribute?.('src') || '';
  const nonce = readElementNonce(referenceScript);
  const nextAppUrl = buildVersionedSidecarAssetUrl(existingSrc, '/app.js', version, doc);

  const prevHandle = win[SIDEBAR_HOT_RELOAD_RUNTIME_KEY] || null;
  const prevGeneration = Number(prevHandle?.generation || 0);
  if (prevHandle && typeof prevHandle === 'object') {
    prevHandle.pendingTargetBundleVersion = String(version || '');
  }

  const clearPendingTarget = () => {
    if (prevHandle && win[SIDEBAR_HOT_RELOAD_RUNTIME_KEY] === prevHandle) {
      prevHandle.pendingTargetBundleVersion = '';
    }
  };

  let handedOff = await loadAndVerifyReplacementScript({
    win,
    doc,
    srcUrl: nextAppUrl,
    nonce,
    prevHandle,
    prevGeneration,
    existingScripts,
    isBlob: false,
    timeoutMs,
  });

  if (!handedOff && win[SIDEBAR_HOT_RELOAD_RUNTIME_KEY] === prevHandle) {
    const jsText = await fetchSidecarAssetText(nextAppUrl, { timeoutMs });
    if (
      jsText &&
      !/^\s*</.test(jsText) &&
      typeof Blob === 'function' &&
      typeof URL?.createObjectURL === 'function'
    ) {
      const blobUrl = URL.createObjectURL(
        new Blob([jsText], { type: 'application/javascript; charset=utf-8' })
      );
      handedOff = await loadAndVerifyReplacementScript({
        win,
        doc,
        srcUrl: blobUrl,
        nonce,
        prevHandle,
        prevGeneration,
        existingScripts,
        isBlob: true,
        timeoutMs,
      });
    }
  }

  if (!handedOff) {
    clearPendingTarget();
  }
  return handedOff;
}

/**
 * 在不支持 `window.location.reload()` 的 `SafeContentFrame` 侧栏文档中原地热替换
 * `/styles.css` 与 `/app.js`。若新资源加载失败，完整保留旧运行态，绝不产生白屏。
 *
 * @param {string | number} targetBundleVersion
 * @param {{ timeoutMs?: number, nowMs?: number }} [options]
 * @returns {Promise<boolean>}
 */
export async function reloadSidecarBundleInPlace(
  targetBundleVersion,
  { timeoutMs = ASSET_LOAD_TIMEOUT_MS, nowMs = Date.now() } = {}
) {
  if (isWindowOverlayMode() || typeof window === 'undefined' || typeof document === 'undefined') {
    return false;
  }
  const versionStr = String(targetBundleVersion || '').trim() || String(nowMs);
  if (inFlightReloadPromise) {
    return inFlightReloadVersion === versionStr ? inFlightReloadPromise : false;
  }
  if (
    lastFailedVersion === versionStr &&
    nowMs - lastFailedAtMs < FAILED_RETRY_COOLDOWN_MS
  ) {
    return false;
  }

  inFlightReloadVersion = versionStr;
  inFlightReloadPromise = (async () => {
    try {
      const cssOk = await hotSwapSidebarStylesheet(document, versionStr, timeoutMs);
      if (!cssOk) return false;
      return await hotSwapSidebarScript(window, document, versionStr, timeoutMs);
    } catch {
      return false;
    }
  })()
    .then((ok) => {
      if (!ok) {
        lastFailedVersion = versionStr;
        lastFailedAtMs = Date.now();
      } else {
        lastFailedVersion = '';
        lastFailedAtMs = 0;
      }
      return ok;
    })
    .finally(() => {
      inFlightReloadPromise = null;
      inFlightReloadVersion = '';
    });

  return inFlightReloadPromise;
}

/**
 * 统一触发侧栏页面重载：普通 http(s) 侧栏直接 `window.location.reload()`，
 * Antigravity 2.38+ `SafeContentFrame` 自动走原地热替换，双栖悬浮窗交由 CDP 桥接处理。
 *
 * @param {string | number} targetBundleVersion
 * @returns {{ mode: 'skip' | 'location' | 'in-place', promise?: Promise<boolean> }}
 */
export function triggerSidecarBundleReload(targetBundleVersion) {
  if (isWindowOverlayMode() || typeof window === 'undefined') {
    return { mode: 'skip' };
  }
  if (canSafelyReloadSidecarWindow()) {
    window.location.reload();
    return { mode: 'location' };
  }
  return {
    mode: 'in-place',
    promise: reloadSidecarBundleInPlace(targetBundleVersion),
  };
}
