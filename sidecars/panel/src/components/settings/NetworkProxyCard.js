/**
 * @fileoverview Application Proxy card (`NetworkProxyCard.js`).
 *
 * Mounted inside `SettingsOtherTab` directly above Runtime Settings.
 * Supports:
 * - Compact dual runtime status pills for both this plugin and the Antigravity host,
 * - Three modes: `off` / `system` (OS auto-detect) / `manual` (protocol + host + port),
 * - Loopback-protected `NO_PROXY` bypass list & optional `GODEBUG=http2client=0` HTTP/1.1 mitigation,
 * - Two-stage connectivity diagnostics (TCP port + Google CloudCode tunnel) displayed inline in the header row,
 * - Safe host relaunch with active-turn and port-reachability inline confirmation guards.
 */

import {
  DEFAULT_NETWORK_PROXY_BYPASS,
  formatNetworkProxyHost,
  isValidNetworkProxyBypass,
  maskNetworkProxyUrl,
  normalizeNetworkProxyBypass,
  normalizeNetworkProxyMode,
  normalizeNetworkProxyUrl,
} from '../../../shared/settings-normalization.mjs';
import { detectCurrentAntigravityHostProduct } from '../../../shared/window-bridge-protocol.mjs';
import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { isWindowOverlayMode } from '../../core/httpClient.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { t } from '../../i18n/index.js';
import {
  fetchNetworkProxyStatus,
  relaunchHostWithNetworkProxy,
  testNetworkProxyConnectivity,
} from '../../store/networkProxyActions.js';
import { saveSettingsPatch } from '../../store/settingsActions.js';
import { telemetryStore } from '../../store/telemetryState.js';
import { CustomSelect } from '../ui/CustomSelect.js';
import { SegmentedControl } from '../ui/SegmentedControl.js';
import { ToggleSwitch } from '../ui/ToggleSwitch.js';

function defaultPortForProtocol(proto) {
  if (proto === 'https:') return '443';
  if (proto === 'socks5:' || proto === 'socks5h:') return '1080';
  return '80';
}

function parseProxyDraftParts(rawUrl, fallbackProtocol = 'http:') {
  const trimmed = String(rawUrl || '').trim();
  const safeFallback =
    fallbackProtocol === 'socks5:' || fallbackProtocol === 'https:' ? fallbackProtocol : 'http:';
  if (!trimmed) {
    return { protocol: safeFallback, host: '', port: '', auth: '', parsed: false };
  }
  const hasExplicitScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  let candidate = trimmed;
  if (hasExplicitScheme && /^socks:\/\//i.test(candidate)) {
    candidate = `socks5://${candidate.slice('socks://'.length)}`;
  }
  try {
    const u = new URL(hasExplicitScheme ? candidate : `${safeFallback}//${candidate}`);
    const rawProto = u.protocol.toLowerCase();
    if (
      hasExplicitScheme &&
      rawProto !== 'http:' &&
      rawProto !== 'https:' &&
      rawProto !== 'socks5:' &&
      rawProto !== 'socks5h:'
    ) {
      return { protocol: safeFallback, host: trimmed, port: '', auth: '', parsed: false };
    }
    const protocol = hasExplicitScheme
      ? rawProto === 'socks5:' || rawProto === 'socks5h:'
        ? 'socks5:'
        : rawProto === 'https:'
          ? 'https:'
          : 'http:'
      : safeFallback;
    const auth =
      u.username || u.password
        ? `${u.username}${u.password ? `:${u.password}` : ''}@`
        : '';
    const host = u.hostname.replace(/^\[|\]$/g, '');
    let port = u.port || '';
    if (!port && (hasExplicitScheme || /:\d{1,5}\/?$/.test(trimmed))) {
      // WHATWG URL strips default ports (:80 for http, :443 for https)
      port = defaultPortForProtocol(protocol);
    }
    return { protocol, host, port, auth, parsed: Boolean(host) };
  } catch {
    return { protocol: safeFallback, host: trimmed, port: '', auth: '', parsed: false };
  }
}

function looksLikeCompleteProxyPaste(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (/^(?:https?|socks5h?|socks):\/\/.+/i.test(trimmed)) return true;
  if (/^\[[0-9a-fA-F:.]+\]:\d{1,5}$/.test(trimmed)) return true;
  if (/^(?:[^:@/\s]+(?::[^@/\s]*)?@)?[^:/\s]+:\d{1,5}$/.test(trimmed)) return true;
  return false;
}

function getProxyModeOptions() {
  return [
    { value: 'off', label: t('settings.oth.proxyModeOff') },
    { value: 'system', label: t('settings.oth.proxyModeSystem') },
    { value: 'manual', label: t('settings.oth.proxyModeManual') },
  ];
}

const PROXY_PROTOCOL_OPTIONS = Object.freeze([
  { value: 'http:', label: 'HTTP' },
  { value: 'socks5:', label: 'SOCKS5' },
  { value: 'https:', label: 'HTTPS' },
]);

export const NetworkProxyCard = defineComponent({
  name: 'NetworkProxyCard',
  setup({ getProps, onCleanup }) {
    let latestSettings = null;
    let latestStatus = null;
    let latestHostPlatform = 'win32';
    let draftMode = 'system';
    let draftProtocol = 'http:';
    let draftHost = '';
    let draftPort = '';
    let draftAuth = '';
    let draftAuthHost = '';
    let draftBypass = DEFAULT_NETWORK_PROXY_BYPASS;
    let draftAutoRelaunch = false;
    let draftForceHttp1 = false;
    let hasEditedMode = false;
    let hasEditedManual = false;
    let hasEditedBypass = false;
    let loadedInitialStatus = false;
    let isSaving = false;
    let isTesting = false;
    let isRelaunching = false;
    let isRefreshingSys = false;
    let isForceRefreshingSys = false;
    let lastExplicitStatusAtMs = 0;
    let confirmMode = ''; // '' | 'running_turn' | 'port_unreachable'
    let confirmRestoreDirect = false;
    let feedbackTone = ''; // '' | 'ok' | 'warn' | 'error'
    let feedbackText = '';
    let feedbackTimer = null;
    let headerStatusTimer = null;
    let destroyed = false;

    // Memoized control sync markers to avoid redundant DOM/geometry churn on 2s polls
    let lastModeRenderedValue = null;
    let lastModeRenderedLabelsKey = '';
    let lastProtoRenderedValue = null;
    let lastProtoRenderedAria = '';
    let lastLayoutSig = '';

    const titleEl = h('span', { text: t('settings.oth.proxyTitle') });
    const headerStatusEl = h('span', {
      className: 'text-muted settings-panel-status proxy-header-status',
      text: '',
    });
    const subtitleEl = h('span', {
      className: 'settings-hint-text',
      text: t('settings.oth.proxySubtitle'),
    });

    function clearFeedbackTimer() {
      if (feedbackTimer) {
        clearTimeout(feedbackTimer);
        feedbackTimer = null;
      }
    }

    function clearHeaderStatusTimer() {
      if (headerStatusTimer) {
        clearTimeout(headerStatusTimer);
        headerStatusTimer = null;
      }
    }

    function showHeaderStatus(text, autoClearMs = 0, tone = '') {
      clearHeaderStatusTimer();
      const str = String(text || '');
      patchText(headerStatusEl, str);
      patchAttr(headerStatusEl, 'title', str || null);
      patchClasses(headerStatusEl, {
        'is-ok': Boolean(str) && tone === 'ok',
        'is-warn': Boolean(str) && tone === 'warn',
        'is-error': Boolean(str) && tone === 'error',
      });
      if (str && autoClearMs > 0) {
        headerStatusTimer = setTimeout(() => {
          headerStatusTimer = null;
          if (!destroyed && headerStatusEl.textContent === str) {
            patchText(headerStatusEl, '');
            patchAttr(headerStatusEl, 'title', null);
            patchClasses(headerStatusEl, { 'is-ok': false, 'is-warn': false, 'is-error': false });
          }
        }, autoClearMs);
      }
    }

    function setFeedback(
      text,
      { tone = '', autoClearMs = 0, confirm = '', restoreDirect = false } = {}
    ) {
      clearFeedbackTimer();
      const str = String(text || '');
      if (!confirm) {
        feedbackText = '';
        feedbackTone = '';
        confirmMode = '';
        confirmRestoreDirect = false;
        renderFeedback({ notifyLayout: true });
        showHeaderStatus(str, autoClearMs, tone);
        return;
      }
      feedbackText = str;
      feedbackTone = tone;
      confirmMode = confirm;
      confirmRestoreDirect = Boolean(confirm && restoreDirect);
      renderFeedback({ notifyLayout: true });
      if (feedbackText && autoClearMs > 0) {
        feedbackTimer = setTimeout(() => {
          feedbackTimer = null;
          if (!destroyed) {
            feedbackText = '';
            feedbackTone = '';
            confirmMode = '';
            confirmRestoreDirect = false;
            renderFeedback({ notifyLayout: true });
          }
        }, autoClearMs);
      }
    }

    function applySmartSplitIfComplete(rawText) {
      if (!looksLikeCompleteProxyPaste(rawText)) return false;
      const parsed = parseProxyDraftParts(rawText, draftProtocol);
      if (!parsed.parsed || !parsed.host) return false;
      draftProtocol = parsed.protocol;
      draftHost = parsed.host;
      if (parsed.port) {
        draftPort = parsed.port;
      } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(String(rawText || '').trim())) {
        draftPort = defaultPortForProtocol(parsed.protocol);
      }
      draftAuth = parsed.auth;
      draftAuthHost = parsed.auth ? parsed.host : '';
      hostInput.value = draftHost;
      portInput.value = draftPort;
      hasEditedManual = true;
      return true;
    }

    function composeManualUrl() {
      let hostRaw = String(draftHost || '').trim();
      let proto = draftProtocol;
      let portStr = String(draftPort || '').trim();
      let auth = draftAuth;

      if (looksLikeCompleteProxyPaste(hostRaw)) {
        const parsed = parseProxyDraftParts(hostRaw, draftProtocol);
        if (parsed.parsed && parsed.host) {
          proto = parsed.protocol;
          hostRaw = parsed.host;
          if (parsed.port) portStr = parsed.port;
          auth = parsed.auth;
        }
      }

      const host = hostRaw.replace(/^\[|\]$/g, '');
      if (!host && !portStr) return { url: '', errorKey: '' };
      if (!host || /[\x00-\x1f\x7f\s'"`\\;$|&<>\/]/.test(host)) {
        return { url: '', errorKey: 'settings.oth.proxyErrInvalidHost' };
      }
      if (!/^\d{1,5}$/.test(portStr)) {
        return { url: '', errorKey: 'settings.oth.proxyErrInvalidPort' };
      }
      const portNum = Number(portStr);
      if (portNum < 1 || portNum > 65535) {
        return { url: '', errorKey: 'settings.oth.proxyErrInvalidPort' };
      }
      const formattedHost = formatNetworkProxyHost(host);
      const candidate = `${proto}//${auth}${formattedHost}:${portNum}`;
      const normalized = normalizeNetworkProxyUrl(candidate);
      if (!normalized) {
        return { url: '', errorKey: 'settings.oth.proxyErrInvalidHost' };
      }
      return { url: normalized, errorKey: '' };
    }

    function isDraftDirty() {
      if (!latestSettings) return false;
      const savedMode = normalizeNetworkProxyMode(latestSettings.networkProxyMode);
      const savedUrl = normalizeNetworkProxyUrl(latestSettings.networkProxyUrl);
      const savedBypass = normalizeNetworkProxyBypass(latestSettings.networkProxyBypass);
      const built = composeManualUrl();
      if (draftMode !== savedMode) return true;
      if (draftMode === 'manual' && built.url !== savedUrl) return true;
      if (draftMode !== 'off') {
        if (!isValidNetworkProxyBypass(draftBypass)) return true;
        if (normalizeNetworkProxyBypass(draftBypass) !== savedBypass) return true;
      }
      return false;
    }

    function hasActiveRunningTurn() {
      const running = telemetryStore.getState().telemetry?.runningConversations;
      return Array.isArray(running) && running.length > 0;
    }

    // --- Dual Runtime Status Strip (Plugin + Antigravity Host) ---
    const pluginPillDotEl = h('span', { className: 'proxy-status-pill-dot' });
    const pluginPillTextEl = h('span', { className: 'proxy-status-pill-text' });
    const pluginPillEl = h('div', { className: 'proxy-status-pill' }, [
      pluginPillDotEl,
      pluginPillTextEl,
    ]);

    const hostPillDotEl = h('span', { className: 'proxy-status-pill-dot' });
    const hostPillTextEl = h('span', { className: 'proxy-status-pill-text' });
    const hostPillEl = h('div', { className: 'proxy-status-pill' }, [
      hostPillDotEl,
      hostPillTextEl,
    ]);

    const runtimePillsEl = h('div', { className: 'proxy-runtime-pills' }, [
      pluginPillEl,
      hostPillEl,
    ]);

    // --- Actionable Status Banner (warnings / remote / restore direct) ---
    const statusDotEl = h('span', { className: 'proxy-status-dot' });
    const statusBannerTextEl = h('span', { className: 'proxy-status-text' });
    const restoreDirectBtnText = h('span', { text: t('settings.oth.proxyRestoreBtn') });
    const restoreDirectBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-primary proxy-inline-btn',
        hidden: true,
        onClick: () => {
          void handleRelaunch({ restoreDirect: true, force: false });
        },
      },
      [restoreDirectBtnText]
    );
    const statusBannerEl = h('div', { className: 'proxy-status-banner', hidden: true }, [
      h('div', { className: 'proxy-status-lead' }, [statusDotEl, statusBannerTextEl]),
      restoreDirectBtn,
    ]);

    // --- Mode Selector ---
    const modeLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.proxyModeLabel'),
    });
    const modeSwitch = SegmentedControl({
      ariaLabel: t('settings.oth.proxyModeLabel'),
      modelValue: 'system',
      options: getProxyModeOptions(),
      onUpdateModelValue: async (nextVal) => {
        if (isSaving || isRelaunching || destroyed) return;
        const prevMode = draftMode;
        const prevEditedMode = hasEditedMode;
        const nextMode = normalizeNetworkProxyMode(nextVal);
        draftMode = nextMode;
        hasEditedMode = nextMode === 'manual';
        setFeedback('');
        syncView();
        if (nextMode === 'system') {
          void refreshRuntimeStatus(true);
        }
        if (nextMode === 'off' || nextMode === 'system') {
          isSaving = true;
          showHeaderStatus(t('settings.saving'), 0);
          try {
            const saved = await saveSettingsPatch({ networkProxyMode: nextMode });
            if (saved && typeof saved === 'object') {
              latestSettings = { ...(latestSettings || {}), ...saved };
            }
            hasEditedMode = false;
            showHeaderStatus(t('settings.saved'), 1500);
            void refreshRuntimeStatus(nextMode === 'system');
          } catch {
            draftMode = prevMode;
            hasEditedMode = prevEditedMode;
            showHeaderStatus(t('settings.saveFailed'), 2500);
          } finally {
            isSaving = false;
            if (!destroyed) syncView();
          }
        }
      },
    });
    const modeRowEl = h('div', { className: 'form-row' }, [modeLabelEl, modeSwitch.el]);

    // --- Manual Server Grid ---
    const serverLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.proxyServerLabel'),
    });
    const serverPreviewEl = h('span', { className: 'text-muted proxy-url-preview' });
    const clearAuthBtnText = h('span', { text: t('settings.oth.proxyClearAuthBtn') });
    const clearAuthBtn = h(
      'button',
      {
        type: 'button',
        className: 'proxy-clear-auth-btn',
        hidden: true,
        onClick: () => {
          draftAuth = '';
          draftAuthHost = '';
          hasEditedManual = true;
          setFeedback('');
          syncView();
        },
      },
      [clearAuthBtnText]
    );
    const protocolSelect = CustomSelect({
      ariaLabel: t('settings.oth.proxyProtocolAria'),
      className: 'proxy-protocol-select',
      modelValue: 'http:',
      options: [...PROXY_PROTOCOL_OPTIONS],
      onUpdateModelValue: (val) => {
        draftProtocol = val || 'http:';
        hasEditedManual = true;
        setFeedback('');
        syncView();
      },
    });
    const hostInput = h('input', {
      type: 'text',
      className: 'settings-text-input proxy-host-input',
      maxLength: 200,
      placeholder: t('settings.oth.proxyHostPlaceholder'),
      'aria-label': t('settings.oth.proxyServerLabel'),
    });
    hostInput.addEventListener?.('paste', (e) => {
      const pasted = e?.clipboardData?.getData?.('text') || '';
      if (pasted && applySmartSplitIfComplete(pasted)) {
        e?.preventDefault?.();
        setFeedback('');
        syncView();
      }
    });
    hostInput.addEventListener?.('input', () => {
      const raw = String(hostInput.value || '');
      const trimmed = raw.trim();
      hasEditedManual = true;
      setFeedback('');
      if (draftAuth && trimmed !== draftAuthHost) {
        draftAuth = '';
        draftAuthHost = '';
      }
      draftHost = raw;
      syncView();
    });
    hostInput.addEventListener?.('blur', () => {
      const raw = String(hostInput.value || '').trim();
      if (raw && applySmartSplitIfComplete(raw)) {
        setFeedback('');
        syncView();
      }
    });
    const portInput = h('input', {
      type: 'text',
      inputMode: 'numeric',
      className: 'settings-text-input proxy-port-input',
      maxLength: 5,
      placeholder: t('settings.oth.proxyPortPlaceholder'),
      'aria-label': t('settings.oth.proxyPortPlaceholder'),
    });
    portInput.addEventListener?.('input', () => {
      const cleaned = String(portInput.value || '').replace(/[^\d]/g, '').slice(0, 5);
      if (portInput.value !== cleaned) portInput.value = cleaned;
      draftPort = cleaned;
      hasEditedManual = true;
      setFeedback('');
      syncView();
    });
    const manualGroupEl = h('div', { className: 'proxy-field-group', hidden: true }, [
      h('div', { className: 'proxy-field-head' }, [
        serverLabelEl,
        h('div', { className: 'proxy-preview-wrap' }, [serverPreviewEl, clearAuthBtn]),
      ]),
      h('div', { className: 'proxy-server-grid' }, [protocolSelect.el, hostInput, portInput]),
    ]);

    // --- Bypass & Force HTTP/1.1 ---
    const bypassLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.proxyBypassLabel'),
    });
    const bypassInput = h('input', {
      type: 'text',
      className: 'settings-text-input proxy-bypass-input',
      maxLength: 512,
      placeholder: DEFAULT_NETWORK_PROXY_BYPASS,
      'aria-label': t('settings.oth.proxyBypassLabel'),
    });
    bypassInput.addEventListener?.('input', () => {
      draftBypass = String(bypassInput.value || '');
      hasEditedBypass = true;
      setFeedback('');
      syncView();
    });
    const bypassHintEl = h('span', {
      className: 'settings-hint-text is-error',
      hidden: true,
      text: '',
    });
    const bypassGroupEl = h('div', { className: 'proxy-field-group', hidden: true }, [
      bypassLabelEl,
      bypassInput,
      bypassHintEl,
    ]);

    const autoRelaunchLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.proxyAutoRelaunchLabel'),
    });
    const autoRelaunchDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.proxyAutoRelaunchDesc'),
    });
    const autoRelaunchToggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.oth.proxyAutoRelaunchLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        if (isSaving || destroyed) return;
        const nextVal = val === 'on';
        const prevVal = draftAutoRelaunch;
        draftAutoRelaunch = nextVal;
        autoRelaunchToggle.setProps({ modelValue: nextVal ? 'on' : 'off' });
        isSaving = true;
        showHeaderStatus(t('settings.saving'), 0);
        try {
          const saved = await saveSettingsPatch({ networkProxyAutoRelaunch: nextVal });
          if (saved && typeof saved === 'object') {
            latestSettings = { ...(latestSettings || {}), ...saved };
          }
          showHeaderStatus(t('settings.saved'), 1500);
        } catch {
          draftAutoRelaunch = prevVal;
          autoRelaunchToggle.setProps({ modelValue: prevVal ? 'on' : 'off' });
          showHeaderStatus(t('settings.saveFailed'), 2500);
        } finally {
          isSaving = false;
          if (!destroyed) syncView();
        }
      },
    });
    const autoRelaunchRowEl = h('div', { className: 'settings-action-block proxy-h1-row', hidden: true }, [
      h('div', { className: 'settings-action-info' }, [autoRelaunchLabelEl, autoRelaunchDescEl]),
      autoRelaunchToggle.el,
    ]);

    const forceHttp1LabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.proxyForceHttp1Label'),
    });
    const forceHttp1DescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.proxyForceHttp1Desc'),
    });
    const forceHttp1Toggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.oth.proxyForceHttp1Label',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        if (isSaving || destroyed) return;
        const nextVal = val === 'on';
        const prevVal = draftForceHttp1;
        draftForceHttp1 = nextVal;
        forceHttp1Toggle.setProps({ modelValue: nextVal ? 'on' : 'off' });
        isSaving = true;
        showHeaderStatus(t('settings.saving'), 0);
        try {
          const saved = await saveSettingsPatch({ networkProxyForceHttp1: nextVal });
          if (saved && typeof saved === 'object') {
            latestSettings = { ...(latestSettings || {}), ...saved };
          }
          showHeaderStatus(t('settings.saved'), 1500);
          void refreshRuntimeStatus(false);
        } catch {
          draftForceHttp1 = prevVal;
          forceHttp1Toggle.setProps({ modelValue: prevVal ? 'on' : 'off' });
          showHeaderStatus(t('settings.saveFailed'), 2500);
        } finally {
          isSaving = false;
          if (!destroyed) syncView();
        }
      },
    });
    const forceHttp1RowEl = h('div', { className: 'settings-action-block', hidden: true }, [
      h('div', { className: 'settings-action-info' }, [forceHttp1LabelEl, forceHttp1DescEl]),
      forceHttp1Toggle.el,
    ]);

    // --- Actions Row ---
    const testBtnText = h('span', { text: t('settings.oth.proxyTestBtn') });
    const testBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: () => {
          void handleTest();
        },
      },
      [createSvgIcon('pulse', { size: 12 }), testBtnText]
    );

    const saveBtnText = h('span', { text: t('settings.oth.proxySaveBtn') });
    const saveBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        hidden: true,
        onClick: () => {
          void handleSaveDraft();
        },
      },
      [saveBtnText]
    );

    const applyBtnText = h('span', { text: t('settings.oth.proxyApplyBtn') });
    const applyBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-primary',
        onClick: () => {
          void handleRelaunch({ force: false, saveFirst: true });
        },
      },
      [applyBtnText]
    );

    const actionsRowEl = h('div', { className: 'proxy-actions-row', hidden: true }, [
      h('div', { className: 'proxy-actions-left' }, [testBtn, saveBtn]),
      applyBtn,
    ]);

    // --- Diagnostic & Confirmation Feedback Box ---
    const feedbackTextEl = h('span', { className: 'proxy-feedback-text' });
    const forceConfirmBtnText = h('span', { text: t('settings.oth.proxyForceBtn') });
    const forceConfirmBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary btn-danger-confirm proxy-inline-btn',
        hidden: true,
        onClick: () => {
          const isPortForce = confirmMode === 'port_unreachable';
          const restore = confirmRestoreDirect;
          void handleRelaunch({
            restoreDirect: restore,
            force: isPortForce || restore,
            skipTurnCheck: true,
            saveFirst: false,
          });
        },
      },
      [forceConfirmBtnText]
    );
    const feedbackBoxEl = h('div', { className: 'proxy-feedback-box', hidden: true, role: 'status' }, [
      feedbackTextEl,
      forceConfirmBtn,
    ]);

    function renderFeedback({ notifyLayout = true } = {}) {
      patchAttr(feedbackBoxEl, 'hidden', !feedbackText);
      patchClasses(feedbackBoxEl, {
        'is-ok': feedbackTone === 'ok',
        'is-warn': feedbackTone === 'warn',
        'is-error': feedbackTone === 'error',
      });
      patchText(feedbackTextEl, feedbackText);
      patchAttr(forceConfirmBtn, 'hidden', !confirmMode);
      patchText(forceConfirmBtnText, t('settings.oth.proxyForceBtn'));
      if (notifyLayout) {
        getProps().onLayoutChange?.();
      }
    }

    async function refreshRuntimeStatus(forceRefresh = false) {
      if (isRefreshingSys || destroyed) return;
      isRefreshingSys = true;
      isForceRefreshingSys = Boolean(forceRefresh);
      try {
        const res = await fetchNetworkProxyStatus({ refresh: forceRefresh });
        if (!destroyed && res && typeof res === 'object' && res.state) {
          latestStatus = res;
          lastExplicitStatusAtMs = Date.now();
          syncView();
        }
      } catch {
        // Ignore transient probe errors (e.g. unit-test DOM sandbox without fetch)
      } finally {
        isRefreshingSys = false;
        isForceRefreshingSys = false;
        if (!destroyed) {
          syncView();
        }
      }
    }

    async function handleSaveDraft() {
      if (isSaving || destroyed) return false;
      if (draftMode !== 'off' && !isValidNetworkProxyBypass(draftBypass)) {
        setFeedback(t('settings.oth.proxyErrInvalidBypass'), { tone: 'error' });
        return false;
      }
      const patch = {
        networkProxyMode: draftMode,
        networkProxyBypass: normalizeNetworkProxyBypass(draftBypass),
        networkProxyAutoRelaunch: Boolean(draftAutoRelaunch),
        networkProxyForceHttp1: Boolean(draftForceHttp1),
      };
      if (draftMode === 'manual') {
        applySmartSplitIfComplete(hostInput.value);
        const built = composeManualUrl();
        if (built.errorKey || !built.url) {
          setFeedback(t(built.errorKey || 'settings.oth.proxyErrInvalidHost'), { tone: 'error' });
          return false;
        }
        patch.networkProxyUrl = built.url;
      }
      isSaving = true;
      showHeaderStatus(t('settings.saving'), 0);
      syncView();
      try {
        const saved = await saveSettingsPatch(patch);
        if (saved && typeof saved === 'object') {
          latestSettings = { ...(latestSettings || {}), ...saved };
        }
        hasEditedMode = false;
        hasEditedManual = false;
        hasEditedBypass = false;
        showHeaderStatus(t('settings.saved'), 1800);
        void refreshRuntimeStatus(draftMode === 'system');
        return true;
      } catch {
        showHeaderStatus(t('settings.saveFailed'), 2500);
        return false;
      } finally {
        isSaving = false;
        if (!destroyed) syncView();
      }
    }

    async function handleTest() {
      if (isTesting || destroyed) return;
      const reqPayload = { mode: draftMode };
      if (draftMode === 'manual') {
        applySmartSplitIfComplete(hostInput.value);
        const built = composeManualUrl();
        if (built.errorKey || !built.url) {
          setFeedback(t(built.errorKey || 'settings.oth.proxyErrInvalidHost'), { tone: 'error' });
          return;
        }
        reqPayload.proxyUrl = built.url;
      }
      isTesting = true;
      setFeedback('');
      syncView();
      try {
        const res = await testNetworkProxyConnectivity(reqPayload);
        if (destroyed) return;
        if (res?.ok) {
          setFeedback(
            t('settings.oth.proxyTestOk', {
              tcpMs: Number(res.tcpLatencyMs ?? 0),
              tunnelMs: Number(res.tunnelLatencyMs ?? 0),
            }),
            { tone: 'ok' }
          );
        } else if (res?.errorCode === 'system_proxy_unavailable') {
          setFeedback(t('settings.oth.proxySystemMissing'), { tone: 'warn' });
        } else if (res?.errorCode === 'auth_required_407') {
          setFeedback(t('settings.oth.proxyTestAuth407'), { tone: 'error' });
        } else if (res?.tcpOk && !res?.tunnelOk) {
          setFeedback(
            t('settings.oth.proxyTestTunnelFail', {
              tcpMs: Number(res.tcpLatencyMs ?? 0),
              detail: res.error || res.errorCode || 'tunnel failed',
            }),
            { tone: 'error' }
          );
        } else {
          setFeedback(
            t('settings.oth.proxyTestPortFail', {
              detail: res?.error || res?.errorCode || 'unreachable',
            }),
            { tone: 'error' }
          );
        }
      } catch (err) {
        if (!destroyed) {
          setFeedback(
            t('settings.oth.proxyTestPortFail', { detail: err?.message || 'error' }),
            { tone: 'error' }
          );
        }
      } finally {
        isTesting = false;
        if (!destroyed) syncView();
      }
    }

    async function handleRelaunch({
      force = false,
      saveFirst = false,
      skipTurnCheck = false,
      restoreDirect = false,
    } = {}) {
      if (isRelaunching || destroyed) return;
      if (!restoreDirect && saveFirst && isDraftDirty()) {
        const ok = await handleSaveDraft();
        if (!ok) return;
      }
      if (!force && !skipTurnCheck && hasActiveRunningTurn()) {
        setFeedback(t('settings.oth.proxyWarnRunningTurn'), {
          tone: 'warn',
          confirm: 'running_turn',
          restoreDirect,
        });
        return;
      }
      isRelaunching = true;
      setFeedback('');
      syncView();
      try {
        const currentProduct = isWindowOverlayMode()
          ? detectCurrentAntigravityHostProduct()
          : 'auto';
        const res = await relaunchHostWithNetworkProxy({
          action: restoreDirect ? 'restore_direct' : 'relaunch',
          force: Boolean(force),
          ...(currentProduct === 'desktop' || currentProduct === 'ide'
            ? { product: currentProduct }
            : {}),
        });
        if (destroyed) return;
        if (res?.systemProxyUnavailable) {
          setFeedback(t('settings.oth.proxySystemMissing'), { tone: 'warn' });
        } else if (res?.portUnreachable) {
          setFeedback(
            t('settings.oth.proxyWarnPortDown', {
              host: res.host || '127.0.0.1',
              port: res.port || '',
            }),
            { tone: 'warn', confirm: 'port_unreachable' }
          );
        } else if (res?.errorCode === 'relaunch_cooldown' || res?.error === 'relaunch_cooldown') {
          setFeedback(t('settings.oth.proxyErrCooldown'), { tone: 'warn', autoClearMs: 3000 });
        } else if (res?.ok && res?.relaunching) {
          setFeedback(t('settings.oth.proxyRelaunchSent'), { tone: 'ok' });
        } else {
          setFeedback(res?.error || t('settings.oth.proxyRelaunchFailed'), { tone: 'error' });
        }
      } catch (err) {
        if (!destroyed) {
          const msg =
            err?.data?.errorCode === 'relaunch_cooldown' || err?.message === 'relaunch_cooldown'
              ? t('settings.oth.proxyErrCooldown')
              : err?.message || t('settings.oth.proxyRelaunchFailed');
          setFeedback(msg, { tone: 'error' });
        }
      } finally {
        isRelaunching = false;
        if (!destroyed) syncView();
      }
    }

    function syncView() {
      const st = latestStatus || {};
      const isRemote = st.state === 'unsupported_remote' || st.supported === false;
      patchAttr(panelEl, 'hidden', false);

      const dirty = isDraftDirty();
      const built = composeManualUrl();
      const activeMode = draftMode;
      const bypassInvalid = activeMode !== 'off' && !isValidNetworkProxyBypass(draftBypass);

      const modeOpts = getProxyModeOptions();
      const modeLabelsKey = `${t('settings.oth.proxyModeLabel')}|${modeOpts.map((o) => o.label).join('|')}`;
      if (lastModeRenderedValue !== activeMode || lastModeRenderedLabelsKey !== modeLabelsKey) {
        lastModeRenderedValue = activeMode;
        lastModeRenderedLabelsKey = modeLabelsKey;
        modeSwitch.setProps({
          ariaLabel: t('settings.oth.proxyModeLabel'),
          modelValue: activeMode,
          options: modeOpts,
        });
      }
      const protoAria = t('settings.oth.proxyProtocolAria');
      if (lastProtoRenderedValue !== draftProtocol || lastProtoRenderedAria !== protoAria) {
        lastProtoRenderedValue = draftProtocol;
        lastProtoRenderedAria = protoAria;
        protocolSelect.setProps({
          ariaLabel: protoAria,
          modelValue: draftProtocol,
          options: [...PROXY_PROTOCOL_OPTIONS],
        });
      }
      if (hostInput.value !== draftHost) hostInput.value = draftHost;
      if (portInput.value !== draftPort) portInput.value = draftPort;
      if (bypassInput.value !== draftBypass) bypassInput.value = draftBypass;
      autoRelaunchToggle.setProps({ modelValue: draftAutoRelaunch ? 'on' : 'off' });
      forceHttp1Toggle.setProps({ modelValue: draftForceHttp1 ? 'on' : 'off' });

      const previewUrl = built.url ? maskNetworkProxyUrl(built.url) : '';
      patchText(serverPreviewEl, previewUrl);
      patchAttr(clearAuthBtn, 'hidden', !draftAuth);
      patchAttr(bypassHintEl, 'hidden', !bypassInvalid);
      patchText(bypassHintEl, bypassInvalid ? t('settings.oth.proxyErrInvalidBypass') : '');

      // Dual Runtime Status Pills (Plugin + Antigravity Host)
      patchAttr(runtimePillsEl, 'hidden', isRemote);
      if (!isRemote) {
        const pluginUrl = String(
          st.pluginUrl ||
            (st.pluginActive === undefined
              ? activeMode === 'manual'
                ? st.configuredUrl || ''
                : st.systemProxyDetected || ''
              : '')
        ).trim();
        const pluginActive =
          typeof st.pluginActive === 'boolean' ? st.pluginActive : Boolean(pluginUrl);
        let pluginTone = 'idle';
        let pluginLabel = t('settings.oth.proxyPluginDirect');
        if (pluginActive && pluginUrl) {
          pluginTone = 'active';
          pluginLabel = t('settings.oth.proxyPluginActive', { url: pluginUrl });
        } else if (activeMode === 'system' && st.state === 'system_unavailable') {
          pluginTone = 'warn';
          pluginLabel = t('settings.oth.proxyPluginSystemMissing');
        }
        patchClasses(pluginPillEl, {
          'is-active': pluginTone === 'active',
          'is-warn': pluginTone === 'warn',
        });
        patchText(pluginPillTextEl, pluginLabel);
        patchAttr(pluginPillEl, 'title', pluginLabel);

        const hostState =
          st.hostState ||
          (st.state === 'active'
            ? 'active'
            : st.state === 'not_applied'
              ? 'pending_relaunch'
              : st.state === 'config_changed'
                ? 'config_changed'
                : st.state === 'needs_restore'
                  ? 'needs_restore'
                  : 'direct');
        const hostUrl = String(st.hostUrl || st.activeUrl || st.configuredUrl || '').trim();
        const h1Suffix = st.activeForceHttp1 ? ' · HTTP/1.1' : '';
        let hostTone = 'idle';
        let hostLabel = t('settings.oth.proxyHostDirect');
        if (hostState === 'active' && hostUrl) {
          hostTone = 'active';
          hostLabel = t('settings.oth.proxyHostActive', { url: `${hostUrl}${h1Suffix}` });
        } else if (hostState === 'pending_relaunch') {
          hostTone = 'warn';
          hostLabel = t('settings.oth.proxyHostPending');
        } else if (hostState === 'config_changed') {
          hostTone = 'warn';
          hostLabel = t('settings.oth.proxyHostChanged');
        } else if (hostState === 'needs_restore') {
          hostTone = 'warn';
          hostLabel = t('settings.oth.proxyHostNeedsRestore');
        }
        patchClasses(hostPillEl, {
          'is-active': hostTone === 'active',
          'is-warn': hostTone === 'warn',
        });
        patchText(hostPillTextEl, hostLabel);
        patchAttr(hostPillEl, 'title', hostLabel);
      }

      // Actionable Status Banner (only when remote or host needs explicit restore-direct button)
      let bannerMsg = '';
      let bannerState = 'idle';
      let showRestore = false;
      if (isRemote) {
        bannerMsg = t('settings.oth.proxyStatusRemote');
        bannerState = 'muted';
      } else if (st.state === 'needs_restore') {
        bannerMsg =
          activeMode === 'system'
            ? t('settings.oth.proxyStatusSystemLost')
            : t('settings.oth.proxyStatusNeedsRestore');
        bannerState = 'warn';
        showRestore = st.canRelaunch !== false;
      }

      patchAttr(subtitleEl, 'hidden', false);
      patchAttr(statusBannerEl, 'hidden', !bannerMsg);
      patchClasses(statusBannerEl, {
        'is-active': bannerState === 'active',
        'is-warn': bannerState === 'warn',
      });
      patchText(statusBannerTextEl, bannerMsg);
      patchAttr(restoreDirectBtn, 'hidden', !showRestore);
      patchAttr(restoreDirectBtn, 'disabled', isRelaunching);
      patchText(
        restoreDirectBtnText,
        isRelaunching ? t('settings.oth.proxyRelaunchingBtn') : t('settings.oth.proxyRestoreBtn')
      );

      // Manual / Bypass / HTTP1 / Actions visibility
      const showManual = !isRemote && activeMode === 'manual';
      const showSharedConfig = !isRemote && activeMode !== 'off';
      patchAttr(modeRowEl, 'hidden', isRemote);
      patchAttr(manualGroupEl, 'hidden', !showManual);
      patchAttr(bypassGroupEl, 'hidden', !showSharedConfig);
      patchAttr(autoRelaunchRowEl, 'hidden', !showSharedConfig);
      patchAttr(forceHttp1RowEl, 'hidden', !showSharedConfig);
      patchAttr(actionsRowEl, 'hidden', !showSharedConfig);

      if (showSharedConfig) {
        const canTest =
          !isTesting &&
          !isRelaunching &&
          (activeMode === 'system' || Boolean(built.url && !built.errorKey));
        patchAttr(testBtn, 'disabled', !canTest);
        patchText(
          testBtnText,
          isTesting ? t('settings.oth.proxyTestingBtn') : t('settings.oth.proxyTestBtn')
        );

        patchAttr(saveBtn, 'hidden', !dirty);
        patchAttr(
          saveBtn,
          'disabled',
          isSaving || isRelaunching || bypassInvalid || (activeMode === 'manual' && Boolean(built.errorKey))
        );

        const hostAlreadySynced = st.state === 'active' && !st.mismatch;
        const showApplyBtn = isRelaunching || dirty || !hostAlreadySynced;
        patchAttr(applyBtn, 'hidden', !showApplyBtn);
        const canApply =
          !isSaving &&
          !isRelaunching &&
          !bypassInvalid &&
          st.canRelaunch !== false &&
          (activeMode === 'system' || Boolean(built.url && !built.errorKey));
        patchAttr(applyBtn, 'disabled', !canApply);
        patchText(
          applyBtnText,
          isRelaunching
            ? t('settings.oth.proxyRelaunchingBtn')
            : dirty
              ? t('settings.oth.proxyApplyBtn')
              : t('settings.oth.proxyRelaunchBtn')
        );
      }

      renderFeedback({ notifyLayout: false });
      const nextLayoutSig = `${isRemote ? 1 : 0}|${activeMode}|${bannerMsg ? 1 : 0}|${showRestore ? 1 : 0}|${showManual ? 1 : 0}|${showSharedConfig ? 1 : 0}|${bypassInvalid ? 1 : 0}|${feedbackText ? 1 : 0}|${confirmMode}`;
      if (nextLayoutSig !== lastLayoutSig) {
        lastLayoutSig = nextLayoutSig;
        getProps().onLayoutChange?.();
      }
    }

    const panelEl = h('section', { className: 'panel settings-proxy-panel' }, [
      h('div', { className: 'panel-header settings-panel-header' }, [
        h('span', { className: 'panel-title' }, [
          createSvgIcon('globe', { size: 13 }),
          titleEl,
        ]),
        headerStatusEl,
      ]),
      subtitleEl,
      runtimePillsEl,
      statusBannerEl,
      modeRowEl,
      manualGroupEl,
      bypassGroupEl,
      autoRelaunchRowEl,
      forceHttp1RowEl,
      actionsRowEl,
      feedbackBoxEl,
    ]);

    function update({ settings, networkProxy, hostPlatform } = {}) {
      if (hostPlatform) latestHostPlatform = hostPlatform;
      if (networkProxy !== undefined && networkProxy !== null) {
        const recentExplicit =
          lastExplicitStatusAtMs > 0 && Date.now() - lastExplicitStatusAtMs < 2500;
        const preserveFreshSys =
          (isForceRefreshingSys || recentExplicit) &&
          Boolean(String(latestStatus?.systemProxyDetected || latestStatus?.pluginUrl || '').trim()) &&
          !String(networkProxy?.systemProxyDetected || networkProxy?.pluginUrl || '').trim() &&
          (networkProxy?.state === 'system_unavailable' || networkProxy?.mode === 'system');
        if (!preserveFreshSys) {
          latestStatus = networkProxy;
        }
      }
      if (settings) {
        latestSettings = settings;
        if (!isSaving) {
          if (!hasEditedMode) {
            draftMode = normalizeNetworkProxyMode(settings.networkProxyMode);
          }
          draftAutoRelaunch = Boolean(settings.networkProxyAutoRelaunch);
          draftForceHttp1 = Boolean(settings.networkProxyForceHttp1);
          if (!hasEditedManual) {
            const parts = parseProxyDraftParts(settings.networkProxyUrl);
            draftProtocol = parts.protocol;
            draftHost = parts.host;
            draftPort = parts.port;
            draftAuth = parts.auth;
            draftAuthHost = parts.auth ? parts.host : '';
          }
          if (!hasEditedBypass) {
            draftBypass = normalizeNetworkProxyBypass(settings.networkProxyBypass);
          }
        }
        if (!loadedInitialStatus) {
          loadedInitialStatus = true;
          void refreshRuntimeStatus(false);
        }
      }
      syncView();
    }

    function refreshLabels() {
      patchText(titleEl, t('settings.oth.proxyTitle'));
      patchText(subtitleEl, t('settings.oth.proxySubtitle'));
      patchText(modeLabelEl, t('settings.oth.proxyModeLabel'));
      patchText(serverLabelEl, t('settings.oth.proxyServerLabel'));
      patchText(clearAuthBtnText, t('settings.oth.proxyClearAuthBtn'));
      patchAttr(hostInput, 'placeholder', t('settings.oth.proxyHostPlaceholder'));
      patchAttr(hostInput, 'aria-label', t('settings.oth.proxyServerLabel'));
      patchAttr(portInput, 'placeholder', t('settings.oth.proxyPortPlaceholder'));
      patchAttr(portInput, 'aria-label', t('settings.oth.proxyPortPlaceholder'));
      patchText(bypassLabelEl, t('settings.oth.proxyBypassLabel'));
      patchAttr(bypassInput, 'aria-label', t('settings.oth.proxyBypassLabel'));
      patchText(autoRelaunchLabelEl, t('settings.oth.proxyAutoRelaunchLabel'));
      patchText(autoRelaunchDescEl, t('settings.oth.proxyAutoRelaunchDesc'));
      patchText(forceHttp1LabelEl, t('settings.oth.proxyForceHttp1Label'));
      patchText(forceHttp1DescEl, t('settings.oth.proxyForceHttp1Desc'));
      patchText(saveBtnText, t('settings.oth.proxySaveBtn'));
      syncView();
    }

    onCleanup(() => {
      destroyed = true;
      clearFeedbackTimer();
      clearHeaderStatusTimer();
      modeSwitch.destroy();
      protocolSelect.destroy();
      autoRelaunchToggle.destroy();
      forceHttp1Toggle.destroy();
    });

    return {
      el: panelEl,
      refs: {
        modeSwitch,
        protocolSelect,
        hostInput,
        portInput,
        bypassInput,
        clearAuthBtn,
        autoRelaunchToggle,
        forceHttp1Toggle,
        testBtn,
        saveBtn,
        applyBtn,
        restoreDirectBtn,
        headerStatusEl,
        runtimePillsEl,
        pluginPillEl,
        hostPillEl,
        statusBannerEl,
        feedbackBoxEl,
        update,
        refreshLabels,
      },
    };
  },
});
