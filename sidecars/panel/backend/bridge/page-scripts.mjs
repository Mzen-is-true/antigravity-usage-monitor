/** @fileoverview 桥接 DOM 路由、主题、分类、心跳和卸载页面表达式。 */

import {
  BRIDGE_ROUTE_PING_PATH,
  CONTEXT_WINDOWS_GLOBAL_KEY,
  LOCAL_ENDPOINT_ID,
  WINDOW_BRIDGE_ENDPOINT_KEY,
  WINDOW_BRIDGE_KEY,
  WINDOW_BRIDGE_ROUTE_KEY,
  WINDOW_OVERLAY_KEY,
  WINDOW_OVERLAY_METHODS,
} from '../../shared/window-bridge-protocol.mjs';
import { HOST_I18N_GLOBAL_KEY } from '../../shared/host-i18n-protocol.mjs';
import { HOST_THEME_CSS_VARS } from '../../shared/host-theme.mjs';

const windowBridgeRef = `window[${JSON.stringify(WINDOW_BRIDGE_KEY)}]`;
export const windowOverlayRef = `window[${JSON.stringify(WINDOW_OVERLAY_KEY)}]`;
const windowContextWindowsRef = `window[${JSON.stringify(CONTEXT_WINDOWS_GLOBAL_KEY)}]`;
const windowHostI18nRef = `window[${JSON.stringify(HOST_I18N_GLOBAL_KEY)}]`;
const windowBridgeRouteKey = JSON.stringify(WINDOW_BRIDGE_ROUTE_KEY);
const windowBridgeEndpointKey = JSON.stringify(WINDOW_BRIDGE_ENDPOINT_KEY);
export const overlayMethods = Object.fromEntries(
  Object.entries(WINDOW_OVERLAY_METHODS).map(([method, key]) => [method, JSON.stringify(key)])
);

const WINDOW_VISIBLE_EXPR = `Boolean(
  (window.innerWidth === undefined || Number(window.innerWidth) > 80) &&
  (window.innerHeight === undefined || Number(window.innerHeight) > 80) &&
  !(typeof document !== 'undefined' && document?.hidden === true)
)`;

/**
 * 构建单一事实来源的页面内会话路由提取 IIFE 片段，供常规保活探测与 IDE 聊天 iframe 路由探测共用：
 * 优先解析 `/c/<uuid>`，其次在非隐藏且非零尺寸的 `conversation-view` 中按聚焦态、选中行交集及首个可见视图裁决。
 *
 * @returns {string}
 */
export function buildDomRouteCascadeIdSnippet() {
  return `(() => {
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const isExtView = /[?&]extension(?:View|Variant)=/i.test(String(window.location?.search || ''));
    const pathMatch = String(window.location?.pathname || '').match(/^\\/c\\/([0-9a-f-]{36})(?:\\/|$)/i);
    const pathId = pathMatch && uuidRe.test(pathMatch[1]) ? pathMatch[1] : '';
    if (!isExtView && pathId) return pathId;
    if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
      const selectedRow = document.querySelector(
        '[data-testid^="conversation-row-"][data-selected="true"][data-cascade-id]'
      );
      const selectedRowId = String(selectedRow?.getAttribute?.('data-cascade-id') || '').trim();
      if (typeof document.querySelectorAll === 'function') {
        const views = document.querySelectorAll('[data-testid="conversation-view"][data-cascade-id]');
        const visibleIds = [];
        let focusedId = '';
        const activeEl = document.activeElement || null;
        for (const viewEl of views) {
          const cid = String(viewEl?.getAttribute?.('data-cascade-id') || '').trim();
          if (!uuidRe.test(cid)) continue;
          if (viewEl.hasAttribute?.('hidden')) continue;
          if (viewEl.getBoundingClientRect) {
            const r = viewEl.getBoundingClientRect();
            if (r.width <= 0 && r.height <= 0) continue;
          }
          visibleIds.push(cid);
          if (activeEl && viewEl.contains?.(activeEl)) {
            focusedId = cid;
          }
        }
        if (focusedId) return focusedId;
        if (
          selectedRowId &&
          uuidRe.test(selectedRowId) &&
          visibleIds.some((id) => id.toLowerCase() === selectedRowId.toLowerCase())
        ) {
          return selectedRowId;
        }
        if (visibleIds.length > 0) return visibleIds[0];
      }
      const singleView = document.querySelector('[data-testid="conversation-view"][data-cascade-id]');
      const singleViewId = String(singleView?.getAttribute?.('data-cascade-id') || '').trim();
      if (uuidRe.test(singleViewId)) return singleViewId;
      if (uuidRe.test(selectedRowId)) return selectedRowId;
    }
    if (pathId) return pathId;
    return '';
  })()`;
}

/**
 * 构建运行在宿主主窗口（Antigravity 2.0 或 Antigravity IDE）内的只读主题令牌采集 IIFE 片段。
 * 优先提取原生 `--background` / `--card` / `--foreground` 等 CSS 变量，IDE 环境下自动映射 `--vscode-*`，
 * 并通过显式类名属性或实际渲染色探针判定 `'dark' | 'light'` 极性。
 *
 * @returns {string}
 */
export function buildHostThemeProbeSnippet() {
  const varNamesJson = JSON.stringify(HOST_THEME_CSS_VARS);
  return `(() => {
    try {
      if (typeof document === 'undefined' || typeof window === 'undefined') return null;
      const root = document.documentElement;
      const body = document.body;
      const wb = typeof document.querySelector === 'function' ? document.querySelector('.monaco-workbench') : null;
      const getCs = (el) => {
        if (!el || typeof window.getComputedStyle !== 'function') return null;
        try { return window.getComputedStyle(el); } catch { return null; }
      };
      const rootCs = getCs(root);
      const bodyCs = getCs(body);
      const wbCs = getCs(wb);
      const readCssVar = (name) => {
        for (const cs of [rootCs, bodyCs, wbCs]) {
          const v = String(cs?.getPropertyValue?.(name) || '').trim();
          if (v) return v;
        }
        return '';
      };
      const vars = {};
      for (const name of ${varNamesJson}) {
        const val = readCssVar(name);
        if (val) vars[name] = val;
      }
      const pick = (...names) => {
        for (const n of names) {
          const v = readCssVar(n);
          if (v) return v;
        }
        return '';
      };
      if (!vars['--background']) {
        const mapped = [
          ['--background', pick('--vscode-sideBar-background', '--vscode-editor-background', '--vscode-panel-background')],
          ['--card', pick('--vscode-editorWidget-background', '--vscode-sideBar-background', '--vscode-editor-background')],
          ['--foreground', pick('--vscode-foreground', '--vscode-editor-foreground')],
          ['--muted-foreground', pick('--vscode-descriptionForeground', '--vscode-sideBarTitle-foreground')],
          ['--border', pick('--vscode-widget-border', '--vscode-panel-border', '--vscode-commandCenter-border', '--vscode-contrastBorder')],
          ['--primary', pick('--vscode-textLink-foreground', '--vscode-button-background', '--vscode-focusBorder')],
          ['--destructive', pick('--vscode-errorForeground', '--vscode-editorError-foreground')],
        ];
        for (const [k, v] of mapped) {
          if (v && !vars[k]) vars[k] = v;
        }
      }
      const isUsableFont = (raw) => {
        const v = String(raw || '').trim();
        if (!v) return false;
        const bare = v.replace(/["']/g, '').trim();
        return !/^(?:initial|inherit|unset|revert|serif|sans-serif|monospace|times new roman|arial)$/i.test(bare);
      };
      if (!vars['--font-sans']) {
        const bodyFont = String(bodyCs?.fontFamily || '').trim();
        const rootFont = String(rootCs?.fontFamily || '').trim();
        const mappedSans =
          (isUsableFont(vars['--font-family']) ? vars['--font-family'] : '') ||
          pick('--vscode-font-family') ||
          (isUsableFont(bodyFont) ? bodyFont : '') ||
          (isUsableFont(rootFont) ? rootFont : '');
        if (mappedSans) vars['--font-sans'] = mappedSans;
      }
      if (!vars['--font-mono']) {
        const mappedMono =
          (isUsableFont(vars['--editor-font-family']) ? vars['--editor-font-family'] : '') ||
          pick('--vscode-editor-font-family', '--font-code');
        if (mappedMono) vars['--font-mono'] = mappedMono;
      }

      let colorScheme = '';
      const lightClasses = { light: 1, 'vs-light': 1, 'vscode-light': 1, 'hc-light': 1, 'vscode-high-contrast-light': 1 };
      const darkClasses = { dark: 1, 'vs-dark': 1, 'vscode-dark': 1, 'hc-black': 1, 'vscode-high-contrast': 1 };
      for (const el of [body, root, wb]) {
        if (!el || colorScheme) continue;
        const vk = String(el.getAttribute?.('data-vscode-theme-kind') || '').trim().toLowerCase();
        if (vk) {
          if (vk.includes('light')) { colorScheme = 'light'; break; }
          if (vk.includes('dark') || vk.includes('high-contrast')) { colorScheme = 'dark'; break; }
        }
        const dt = String(el.getAttribute?.('data-theme') || el.getAttribute?.('data-color-mode') || '').trim().toLowerCase();
        if (dt === 'light' || dt.endsWith('-light')) { colorScheme = 'light'; break; }
        if (dt === 'dark' || dt.endsWith('-dark')) { colorScheme = 'dark'; break; }
        const cls = typeof el.className === 'string' ? el.className.trim().toLowerCase().split(/\\s+/) : [];
        for (const tok of cls) {
          if (lightClasses[tok]) { colorScheme = 'light'; break; }
          if (darkClasses[tok]) { colorScheme = 'dark'; break; }
        }
      }

      if (!colorScheme && typeof document.createElement === 'function' && typeof window.getComputedStyle === 'function') {
        const probeColor = vars['--background'] || vars['--card'] || String(bodyCs?.backgroundColor || rootCs?.backgroundColor || '').trim();
        if (probeColor && root && typeof root.appendChild === 'function') {
          let probe = null;
          try {
            probe = document.createElement('span');
            probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;color:' + probeColor;
            root.appendChild(probe);
            const resolved = String(window.getComputedStyle(probe)?.color || '').trim().toLowerCase();
            probe.remove();
            probe = null;
            const nums = (resolved.match(/[\\d.]+/g) || []).map(Number);
            if (nums.length >= 3) {
              const scale = resolved.startsWith('color(') ? 1 : 255;
              const r = nums[0] / scale;
              const g = nums[1] / scale;
              const b = nums[2] / scale;
              const lum = 0.299 * r + 0.587 * g + 0.114 * b;
              if (Number.isFinite(lum)) colorScheme = lum > 0.52 ? 'light' : 'dark';
            }
          } catch {
            try { probe?.remove?.(); } catch {}
          }
        }
      }

      if (!colorScheme && !vars['--background'] && !vars['--foreground'] && !vars['--card']) {
        return null;
      }
      return { colorScheme, vars, source: 'cdp' };
    } catch {
      return null;
    }
  })()`;
}

export function buildDesktopClassifyExpression(includeThemeProbe, hostThemeProbeExpr) {
  return `(() => {
      try {
        const cfg = typeof window !== 'undefined' && window.__APP_CONFIG__ && typeof window.__APP_CONFIG__ === 'object'
          ? window.__APP_CONFIG__
          : null;
        const observedCsrf = String(
          (typeof window !== 'undefined' && window[${JSON.stringify(CONTEXT_WINDOWS_GLOBAL_KEY)}]?.observedCsrfToken) || ''
        ).trim();
        return {
          origin: String((typeof window !== 'undefined' && window.location?.origin) || '').trim(),
          title: String((typeof document !== 'undefined' && document?.title) || '').trim(),
          csrfToken: String(cfg?.csrfToken || '').trim(),
          observedCsrfToken: observedCsrf,
          hostTheme: ${includeThemeProbe ? hostThemeProbeExpr : 'null'},
          windowBounds: typeof window !== 'undefined' ? {
            x: Number(window.screenX),
            y: Number(window.screenY),
            width: Number(window.outerWidth),
            height: Number(window.outerHeight),
          } : null,
          appConfig: cfg ? {
            isRemoteControl: cfg.isRemoteControl === true,
            isRemote: cfg.isRemote === true,
            isSsh: cfg.isSsh === true,
            connectionType: String(cfg.connectionType || ''),
            windowMode: String(cfg.windowMode || ''),
            sshHost: String(cfg.sshHost || ''),
            sshHostName: String(cfg.sshHostName || ''),
            sshAlias: String(cfg.sshAlias || ''),
            sshTarget: String(cfg.sshTarget || ''),
            remoteHost: String(cfg.remoteHost || ''),
            remoteAuthority: String(cfg.remoteAuthority || ''),
            remoteName: String(cfg.remoteName || ''),
          } : null,
        };
      } catch {
        return { origin: '', title: '', csrfToken: '', observedCsrfToken: '', hostTheme: null, appConfig: null };
      }
    })()`;
}

export function buildIdeClassifyExpression(hostThemeProbeExpr) {
  return `(() => {
      try {
        const vsCfg = typeof window !== 'undefined' && typeof window.vscode?.context?.configuration === 'function'
          ? window.vscode.context.configuration()
          : null;
        const appCfg = typeof window !== 'undefined' && window.__APP_CONFIG__ && typeof window.__APP_CONFIG__ === 'object'
          ? window.__APP_CONFIG__
          : null;
        const rawFolderObj =
          vsCfg?.folderUri ||
          vsCfg?.workspace?.uri ||
          vsCfg?.workspace?.configPath ||
          vsCfg?.workspace ||
          null;
        let ideFolderUri = '';
        if (typeof rawFolderObj === 'string') {
          ideFolderUri = rawFolderObj.trim();
        } else if (rawFolderObj && typeof rawFolderObj === 'object') {
          const directUri = String(rawFolderObj.external || rawFolderObj._formatted || '').trim();
          if (directUri) {
            ideFolderUri = directUri;
          } else {
            const scheme = String(rawFolderObj.scheme || '').trim();
            const auth = String(rawFolderObj.authority || '').trim();
            const uriPath = String(rawFolderObj.path || '').trim();
            if (scheme && uriPath) {
              ideFolderUri = scheme + '://' + auth + (uriPath.startsWith('/') ? uriPath : '/' + uriPath);
            } else {
              ideFolderUri = String(uriPath || rawFolderObj._fsPath || rawFolderObj.fsPath || '').trim();
            }
          }
        }
        return {
          ideRemoteAuthority: String(vsCfg?.remoteAuthority || appCfg?.remoteAuthority || '').trim(),
          ideFolderUri,
          title: String((typeof document !== 'undefined' && document?.title) || '').trim(),
          hostTheme: ${hostThemeProbeExpr},
        };
      } catch {
        return { ideRemoteAuthority: '', ideFolderUri: '', title: '', hostTheme: null };
      }
    })()`;
}

export function buildRemoteChatClassifyExpression() {
  return `(() => {
      try {
        const cfg = typeof window !== 'undefined' && window.__APP_CONFIG__ && typeof window.__APP_CONFIG__ === 'object'
          ? window.__APP_CONFIG__
          : null;
        const observedCsrf = String(
          (typeof window !== 'undefined' && window[${JSON.stringify(CONTEXT_WINDOWS_GLOBAL_KEY)}]?.observedCsrfToken) || ''
        ).trim();
        return {
          origin: String((typeof window !== 'undefined' && window.location?.origin) || '').trim(),
          csrfToken: String(cfg?.csrfToken || '').trim(),
          observedCsrfToken: observedCsrf,
        };
      } catch {
        return { origin: '', csrfToken: '', observedCsrfToken: '' };
      }
    })()`;
}

export function buildOverlayDisposeExpression() {
  return `(() => {
      try {
        const existed = Boolean(${windowOverlayRef} || ${windowBridgeRef} || window.__agUsageMonitorRouteWatcher);
        window.__agUsageMonitorRouteWatcher?.dispose?.();
        ${windowOverlayRef}?.[${overlayMethods.dispose}]?.();
        delete ${windowOverlayRef};
        delete ${windowBridgeRef};
        return existed;
      } catch {
        return false;
      }
    })()`;
}

export function buildOverlayProbeExpression(domRouteExpr) {
  return `(() => {
      try {
        const ov = ${windowOverlayRef};
        const br = ${windowBridgeRef};
        const alive = Boolean(ov && typeof ov[${overlayMethods.ensureAlive}] === 'function' && ov[${overlayMethods.ensureAlive}]());
        const dockKind = String(ov?.[${overlayMethods.getDockKind}]?.() || '');
        const clientMountMode = String(ov?.[${overlayMethods.getMountMode}]?.() || '');
        const visible = ${WINDOW_VISIBLE_EXPR};
        const rpcBatch = Array.isArray(br?.rpcQueue) && br.rpcQueue.length > 0
          ? br.rpcQueue.splice(0, 8)
          : [];
        const routeCascadeId = !alive ? ${domRouteExpr} : '';
        return {
          alive,
          dockKind,
          clientMountMode,
          visible,
          bundleVersion: String(ov?.bundleVersion || ''),
          bridgePort: Number(br?.port || 0),
          hasToken: Boolean(br?.token),
          transportMode: String(br?.transportMode || 'http'),
          isVsCodeHost: Boolean(br?.isVsCodeHost),
          forceTopbarMode: Boolean(br?.forceTopbarMode),
          endpointId: String(br?.[${windowBridgeEndpointKey}] || ${JSON.stringify(LOCAL_ENDPOINT_ID)}),
          endpointLabel: String(br?.endpointLabel || ''),
          hostRouteCascadeId: String(br?.[${windowBridgeRouteKey}] || ''),
          routeCascadeId,
          rpcBatch,
        };
      } catch {
        return { alive: false, dockKind: '', visible: true, bundleVersion: '', bridgePort: 0, hasToken: false, transportMode: 'http', isVsCodeHost: false, forceTopbarMode: false, endpointId: ${JSON.stringify(LOCAL_ENDPOINT_ID)}, endpointLabel: '', hostRouteCascadeId: '', routeCascadeId: '', rpcBatch: [] };
      }
    })()`;
}

export function buildIdeChatRouteProbeExpression(port, token, domRouteExpr) {
  return `(() => {
      try {
        const readRouteId = () => ${domRouteExpr};
        const visible = ${WINDOW_VISIBLE_EXPR};
        const focused = Boolean(
          typeof document !== 'undefined' && typeof document.hasFocus === 'function' && document.hasFocus()
        );
        const routeCascadeId = readRouteId();
        try {
          const bridgePort = ${Number(port) || 0};
          const bridgeToken = ${JSON.stringify(String(token || ''))};
          const routePingPath = ${JSON.stringify(BRIDGE_ROUTE_PING_PATH)};
          if (bridgePort > 0 && bridgeToken && typeof window !== 'undefined' && typeof fetch === 'function') {
            const existing = window.__agUsageMonitorRouteWatcher;
            if (existing && typeof existing === 'object') {
              existing.port = bridgePort;
              existing.token = bridgeToken;
              existing.lastRouteId = routeCascadeId;
            } else {
              const watcher = {
                port: bridgePort,
                token: bridgeToken,
                lastRouteId: routeCascadeId,
                timer: null,
                origPush: null,
                origReplace: null,
                wrappedPush: null,
                wrappedReplace: null,
                ping(force = false) {
                  try {
                    const nextId = force ? null : readRouteId();
                    if (!force && nextId === watcher.lastRouteId) return;
                    if (!force) watcher.lastRouteId = nextId;
                    fetch('http://127.0.0.1:' + watcher.port + routePingPath, {
                      method: 'POST',
                      headers: { 'X-Usage-Monitor-Token': watcher.token },
                      keepalive: true,
                    }).catch(() => {});
                  } catch {
                    // 忽略路由通知异常
                  }
                },
                schedule(delayMs = 140, reset = true) {
                  if (typeof setTimeout !== 'function') return;
                  if (watcher.timer) {
                    if (!reset) return;
                    clearTimeout(watcher.timer);
                  }
                  watcher.timer = setTimeout(() => {
                    watcher.timer = null;
                    watcher.ping(false);
                  }, delayMs);
                },
                dispose() {
                  if (watcher.timer) {
                    clearTimeout(watcher.timer);
                    watcher.timer = null;
                  }
                  try { watcher.observer?.disconnect?.(); } catch {}
                  try {
                    if (typeof history !== 'undefined' && history) {
                      if (watcher.wrappedPush && history.pushState === watcher.wrappedPush && watcher.origPush) {
                        history.pushState = watcher.origPush;
                      }
                      if (watcher.wrappedReplace && history.replaceState === watcher.wrappedReplace && watcher.origReplace) {
                        history.replaceState = watcher.origReplace;
                      }
                      delete history.__agRouteWrapped;
                    }
                  } catch {}
                  try {
                    if (typeof window.removeEventListener === 'function') {
                      window.removeEventListener('popstate', watcher.onRoute);
                      window.removeEventListener('hashchange', watcher.onRoute);
                      window.removeEventListener('pagehide', watcher.onHide);
                    }
                    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
                      document.removeEventListener('visibilitychange', watcher.onRoute);
                    }
                  } catch {}
                  delete window.__agUsageMonitorRouteWatcher;
                },
              };
              watcher.onRoute = () => watcher.schedule(60, true);
              watcher.onHide = () => watcher.ping(true);
              if (typeof window.addEventListener === 'function') {
                window.addEventListener('popstate', watcher.onRoute);
                window.addEventListener('hashchange', watcher.onRoute);
                window.addEventListener('pagehide', watcher.onHide);
              }
              if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
                document.addEventListener('visibilitychange', watcher.onRoute);
              }
              if (typeof history !== 'undefined' && history && !history.__agRouteWrapped) {
                try {
                  const origPush = history.pushState;
                  const origReplace = history.replaceState;
                  if (typeof origPush === 'function') {
                    watcher.origPush = origPush;
                    watcher.wrappedPush = function (...args) {
                      const out = origPush.apply(this, args);
                      window.__agUsageMonitorRouteWatcher?.schedule?.(40, true);
                      return out;
                    };
                    history.pushState = watcher.wrappedPush;
                  }
                  if (typeof origReplace === 'function') {
                    watcher.origReplace = origReplace;
                    watcher.wrappedReplace = function (...args) {
                      const out = origReplace.apply(this, args);
                      window.__agUsageMonitorRouteWatcher?.schedule?.(40, true);
                      return out;
                    };
                    history.replaceState = watcher.wrappedReplace;
                  }
                  history.__agRouteWrapped = true;
                } catch {}
              }
              if (
                typeof MutationObserver === 'function' &&
                typeof document !== 'undefined' &&
                document.documentElement
              ) {
                try {
                  const mo = new MutationObserver((records) => {
                    if (!Array.isArray(records) || records.length === 0) return;
                    let hasAttr = false;
                    let hasElemChild = false;
                    for (let i = 0; i < records.length; i += 1) {
                      const rec = records[i];
                      if (rec.type === 'attributes') {
                        hasAttr = true;
                        break;
                      }
                      if (!hasElemChild && !watcher.timer) {
                        const added = rec.addedNodes;
                        for (let j = 0; added && j < added.length; j += 1) {
                          if (added[j]?.nodeType === 1) {
                            hasElemChild = true;
                            break;
                          }
                        }
                        if (!hasElemChild) {
                          const removed = rec.removedNodes;
                          for (let j = 0; removed && j < removed.length; j += 1) {
                            if (removed[j]?.nodeType === 1) {
                              hasElemChild = true;
                              break;
                            }
                          }
                        }
                      }
                    }
                    if (hasAttr) {
                      watcher.schedule(60, true);
                    } else if (hasElemChild) {
                      watcher.schedule(160, false);
                    }
                  });
                  mo.observe(document.documentElement, {
                    subtree: true,
                    childList: true,
                    attributes: true,
                    attributeFilter: ['data-cascade-id', 'data-selected', 'hidden'],
                  });
                  watcher.observer = mo;
                } catch {}
              }
              window.__agUsageMonitorRouteWatcher = watcher;
            }
          }
        } catch {
          // 忽略被动路由监听挂载异常
        }
        return { routeCascadeId, visible, focused };
      } catch {
        return { routeCascadeId: '', visible: false, focused: false };
      }
    })()`;
}

export function buildOverlayRebindExpression(port, token, targetIsVsCodeHost, targetForceTopbarMode, targetEndpointId, targetIsRemote, targetEndpointLabel) {
  return `${windowOverlayRef}?.[${overlayMethods.updateBridge}]?.(${JSON.stringify({
                port,
                token,
                isVsCodeHost: targetIsVsCodeHost,
                forceTopbarMode: targetForceTopbarMode,
                [WINDOW_BRIDGE_ENDPOINT_KEY]: targetEndpointId,
                isRemoteEndpoint: targetIsRemote,
                endpointLabel: targetEndpointLabel,
              })})`;
}

export function buildOverlayMountModeExpression(targetMountMode) {
  return `(() => {
                const overlay = ${windowOverlayRef};
                overlay?.[${overlayMethods.applyMountMode}]?.(${JSON.stringify(targetMountMode)});
                return String(overlay?.[${overlayMethods.getDockKind}]?.() || '');
              })()`;
}

export function buildOverlayApplySettingsExpression(settingsObj) {
  return `Boolean(${windowOverlayRef}?.[${overlayMethods.applySettings}]?.(${JSON.stringify(settingsObj)}))`;
}

export function buildOverlayHostRouteExpression(ideRouteId) {
  return `(() => {
                const bridge = ${windowBridgeRef};
                if (bridge) bridge[${windowBridgeRouteKey}] = ${JSON.stringify(ideRouteId)};
                ${windowOverlayRef}?.[${overlayMethods.syncHostRoute}]?.();
              })()`;
}

export function buildOverlayInjectionExpression(isIdeChatFrame, bridgeConfigJson, cachedAssets) {
  return `(() => {
        ${isIdeChatFrame ? 'window.__agUsageMonitorRouteWatcher?.dispose?.();' : ''}
        ${windowBridgeRef} = ${bridgeConfigJson};
      })();
      ${cachedAssets.appJs}
      (() => {
        const ov = ${windowOverlayRef};
        const alive = Boolean(ov?.[${overlayMethods.ensureAlive}]?.());
        const visible = Boolean(
          (window.innerWidth === undefined || Number(window.innerWidth) > 80) &&
          (window.innerHeight === undefined || Number(window.innerHeight) > 80) &&
          !(typeof document !== 'undefined' && document?.hidden === true)
        );
        return { alive, dockKind: String(ov?.[${overlayMethods.getDockKind}]?.() || ''), visible };
      })();`;
}

export function buildBridgeStopDisposeExpression() {
  return `(() => {
              try {
                window.__agUsageMonitorRouteWatcher?.dispose?.();
                ${windowHostI18nRef}?.dispose?.();
                ${windowContextWindowsRef}?.dispose?.();
                ${windowOverlayRef}?.[${overlayMethods.dispose}]?.();
                delete ${windowOverlayRef};
                delete ${windowBridgeRef};
                return true;
              } catch {
                return false;
              }
            })()`;
}
