/**
 * @fileoverview Account request, local warm-cache, login and saved-quota lifecycle ownership.
 */
import { LOCAL_ENDPOINT_ID, WINDOW_BRIDGE_ENDPOINT_KEY } from '../../../shared/window-bridge-protocol.mjs';
import {
  DEFAULT_ACCOUNT_AUTO_SWITCH_THRESHOLD,
  DEFAULT_ACCOUNT_QUOTA_REFRESH_MINUTES,
  normalizeAccountAutoSwitchThreshold,
  normalizeAccountQuotaRefreshMinutes,
  normalizeQuotaResetTimeFormat,
} from '../../../shared/settings-normalization.mjs';
import { getWindowBridgeConfig } from '../../core/httpClient.js';
import { requestAccounts, requestAccountAction, submitAccountAction } from '../../api/accountApi.js';
import { captureEndpointContext } from '../../store/telemetryActions.js';
import { telemetryStore } from '../../store/telemetryState.js';

let warmAccountCache = null;
const ACTIVE_LOGIN_STATUSES = new Set(['waiting', 'exchanging', 'saving']);
const MAX_DISMISSED_TERMINAL_LOGINS = 32;
const dismissedTerminalLogins = new Set();

function getTerminalLoginKey(session) {
  if (!session?.status || ACTIVE_LOGIN_STATUSES.has(session.status)) return '';
  return `${session.id || ''}:${session.status}:${session.error || ''}`;
}

function rememberDismissedTerminalLogin(termKey) {
  if (!termKey) return;
  if (!dismissedTerminalLogins.has(termKey) && dismissedTerminalLogins.size >= MAX_DISMISSED_TERMINAL_LOGINS) {
    const oldest = dismissedTerminalLogins.values().next().value;
    if (oldest !== undefined) dismissedTerminalLogins.delete(oldest);
  }
  dismissedTerminalLogins.add(termKey);
}

export const ACCOUNT_ERROR_CODES = new Set([
  'unsupported', 'invalidEmail', 'invalidCredential', 'credentialTooLarge', 'notFound',
  'noCurrentCredential', 'busy', 'storeFailed', 'rollbackFailed', 'credentialAccessDenied',
  'credentialChanged', 'credentialRejected', 'identityMismatch', 'oauthClientUnavailable',
  'oauthUnavailable', 'quotaUnavailable',
  'switchStartFailed', 'clientCloseFailed', 'clientRestartFailed',
  'loginStartFailed', 'loginExchangeFailed', 'loginExpired', 'loginDenied',
  'vaultLocked', 'wrongPassword', 'invalidPassword', 'passwordMismatch',
  'passwordRateLimited', 'vaultDecryptFailed', 'passphraseRequired', 'keyringUnavailable',
  'invalidActionNonce', 'riskNotAccepted',
]);

function needsLegacyUltraTierRefresh(cached) {
  if (!cached || cached.tierId || cached.tierMultiplier) return false;
  const name = String(cached.tierName || '');
  return /\bultra\b/i.test(name) && !/\b(?:5x|20x)\b/i.test(name);
}

function normalizeLiveQuotaPools(pools) {
  if (!Array.isArray(pools) || pools.length === 0) return [];
  const out = [];
  for (const pool of pools) {
    const poolKey = String(pool?.poolKey || pool?.family || pool?.poolLabel || '').trim();
    if (!poolKey || poolKey === 'Unknown') continue;
    const has5h = Number.isFinite(pool?.remainingPct);
    const hasWk = Number.isFinite(pool?.weeklyRemainingPct);
    if (!has5h && !hasWk) continue;
    out.push({
      poolKey,
      poolLabel: String(pool?.poolLabel || poolKey),
      ...(has5h ? { remainingPct: pool.remainingPct } : {}),
      ...(hasWk ? { weeklyRemainingPct: pool.weeklyRemainingPct } : {}),
      ...(pool?.resetTime ? { resetTime: pool.resetTime } : {}),
      ...(pool?.weeklyResetTime ? { weeklyResetTime: pool.weeklyResetTime } : {}),
    });
  }
  return out;
}

function mergeClientQuotaSnapshot(prev, incoming) {
  if (!incoming || typeof incoming !== 'object') return prev || null;
  if (!prev || typeof prev !== 'object') return incoming;
  const prevPools = Array.isArray(prev.pools) ? prev.pools : [];
  const nextPools = Array.isArray(incoming.pools) ? incoming.pools : [];
  const prevAt = Number(prev.fetchedAt) || 0;
  const nextAt = Number(incoming.fetchedAt) || 0;
  const preferIncoming =
    (nextPools.length > 0 && prevPools.length === 0) ||
    (nextAt >= prevAt && (nextPools.length > 0 || prevPools.length === 0));
  const primary = preferIncoming ? incoming : prev;
  const secondary = preferIncoming ? prev : incoming;
  const primaryHasTier = Boolean(primary.tierId || primary.tierName);
  const tierSource = primaryHasTier ? primary : secondary;
  const tierId = tierSource.tierId || '';
  const tierName = tierSource.tierName || '';
  const tierMultiplier = tierSource.tierMultiplier || '';
  const planName = primaryHasTier
    ? primary.planName || ''
    : secondary.planName || primary.planName || '';
  return {
    pools: Array.isArray(primary.pools) ? primary.pools : [],
    fetchedAt: Number(primary.fetchedAt) || Number(secondary.fetchedAt) || 0,
    ...(tierId ? { tierId } : {}),
    ...(tierName ? { tierName } : {}),
    ...(tierMultiplier ? { tierMultiplier } : {}),
    ...(planName ? { planName } : {}),
  };
}

export function createAccountController({ initialSettings, onChange, onStatus, onResult, onReset }) {
  function isLocalEndpoint() {
    const endpointId = getWindowBridgeConfig()?.[WINDOW_BRIDGE_ENDPOINT_KEY] || telemetryStore.getState().telemetry?.endpoint?.id || LOCAL_ENDPOINT_ID;
    return endpointId === LOCAL_ENDPOINT_ID;
  }
  const initialCache = isLocalEndpoint() ? warmAccountCache : null;
  const state = {
    account: null,
    quotas: null,
    refreshMinutes: normalizeAccountQuotaRefreshMinutes(
      initialSettings?.accountQuotaRefreshMinutes ?? DEFAULT_ACCOUNT_QUOTA_REFRESH_MINUTES
    ),
    autoSwitchThreshold: initialSettings?.accountSwitchRiskAccepted
      ? normalizeAccountAutoSwitchThreshold(
          initialSettings?.accountAutoSwitchThreshold ?? DEFAULT_ACCOUNT_AUTO_SWITCH_THRESHOLD
        )
      : 0,
    quotaResetTimeFormat: normalizeQuotaResetTimeFormat(initialSettings?.quotaResetTimeFormat),
    draftRiskAccepted: Boolean(initialSettings?.accountSwitchRiskAccepted),
    riskLockedFromServer: initialCache ? Boolean(initialCache.riskLocked) : true,
    accounts: initialCache ? [...initialCache.accounts] : [],
    selectedEmail: initialCache ? initialCache.selectedEmail : '',
    supported: initialCache ? initialCache.supported : null,
    keyringAvailable: initialCache ? initialCache.keyringAvailable !== false : true,
    passphraseRequired: initialCache ? Boolean(initialCache.passphraseRequired) : false,
    vaultSecurity: initialCache?.vaultSecurity
      ? { ...initialCache.vaultSecurity }
      : { enabled: false, unlocked: true },
    quotaHistory: initialCache?.quotaHistory ? { ...initialCache.quotaHistory } : {},
    actionNonce: initialCache?.actionNonce || '',
    operation: '',
    switchState: null,
    disposed: false,
    loginSession: null,
    savedQuotas: new Map(initialCache ? initialCache.savedQuotasEntries : []),
    quotaInFlight: new Set(),
    quotaVisibleLoading: new Set(),
    quotaErrors: new Map(),
  };
  let refreshingSavedQuotas = false;
  let operationEpoch = 0;
  let loginTimer;
  let loginDismissTimer = null;
  let loginGeneration = 0;
  let loginRefreshEmail = '';
  function captureContext(isCurrent = () => true) {
    const epoch = operationEpoch;
    return captureEndpointContext(() => !state.disposed && epoch === operationEpoch && isCurrent());
  }

  function isVaultLocked() {
    return Boolean(state.vaultSecurity?.enabled && !state.vaultSecurity?.unlocked);
  }

  function syncWarmCache() {
    if (state.disposed || !isLocalEndpoint() || state.supported !== true) return;
    warmAccountCache = {
      supported: state.supported,
      keyringAvailable: state.keyringAvailable,
      passphraseRequired: state.passphraseRequired,
      riskLocked: state.riskLockedFromServer,
      accounts: [...state.accounts],
      selectedEmail: state.selectedEmail,
      savedQuotasEntries: [...state.savedQuotas.entries()],
      vaultSecurity: { ...state.vaultSecurity },
      quotaHistory: { ...state.quotaHistory },
      actionNonce: state.actionNonce,
    };
  }

  function clearLoginDismissTimer() {
    if (loginDismissTimer) {
      clearTimeout(loginDismissTimer);
      loginDismissTimer = null;
    }
  }

  function dismissTerminalLoginIfIdle() {
    const termKey = getTerminalLoginKey(state.loginSession);
    if (!termKey) return;
    clearLoginDismissTimer();
    rememberDismissedTerminalLogin(termKey);
    state.loginSession = null;
  }

  function resolveActiveEmail() {
    return state.account?.status === 'signedIn' ? (state.account.email || '').trim().toLowerCase() : '';
  }

  function syncActiveQuotaSnapshot(account, quotas) {
    if (!isLocalEndpoint() || account?.status !== 'signedIn') return;
    const email = String(account.email || '').trim().toLowerCase();
    if (!email) return;
    if (quotas?.meta?.hasOfficialData === false || quotas?.meta?.isStale) return;
    const pools = normalizeLiveQuotaPools(quotas?.pools);
    const tierId = String(account.tierId || '').trim();
    const tierName = String(account.tierName || '').trim();
    const tierMultiplier = String(account.tierMultiplier || '').trim();
    const planName = String(account.planName || '').trim();
    if (pools.length === 0 && !tierId && !tierName && !planName) return;
    const fetchedAt = Number(quotas?.meta?.fetchedAtMs) > 0 ? Number(quotas.meta.fetchedAtMs) : Date.now();
    const incoming = {
      pools,
      fetchedAt,
      ...(tierId ? { tierId } : {}),
      ...(tierName ? { tierName } : {}),
      ...(tierMultiplier ? { tierMultiplier } : {}),
      ...(planName ? { planName } : {}),
    };
    const merged = mergeClientQuotaSnapshot(state.savedQuotas.get(email), incoming);
    if (!merged) return;
    state.savedQuotas.set(email, merged);
    syncWarmCache();
  }

  async function dispatchAccountPost(action, fields, context) {
    const { result, nonce } = await submitAccountAction(action, fields, state.actionNonce, context);
    if (context.isValid()) state.actionNonce = nonce;
    return result;
  }

  async function request(action, fields = {}) {
    if (state.disposed || (action !== 'list' && !state.draftRiskAccepted)) return;
    if (action === 'quota') return refreshQuota(fields.email, Boolean(fields.manual));
    if (state.operation) return;
    const context = captureContext();
    state.operation = action;
    if (action === 'loginStart' || action === 'loginCancel') {
      clearTimeout(loginTimer);
      loginGeneration += 1;
    }
    onStatus('');
    onChange();
    try {
      const result =
        action === 'list'
          ? await requestAccounts(context)
          : await dispatchAccountPost(action, fields, context);
      if (!context.isValid()) return;
      if (typeof result?.actionNonce === 'string' && result.actionNonce) {
        state.actionNonce = result.actionNonce;
      }
      if (result?.quotaHistory && typeof result.quotaHistory === 'object') {
        state.quotaHistory = { ...state.quotaHistory, ...result.quotaHistory };
      }
      if (result?.error) {
        if (result.error === 'unsupported') state.supported = false;
        if (result.error === 'vaultLocked') state.vaultSecurity = { enabled: true, unlocked: false };
        if (result.error === 'passphraseRequired' && !state.vaultSecurity.enabled) {
          state.keyringAvailable = false;
          state.passphraseRequired = true;
        } else if (result.error === 'keyringUnavailable') state.keyringAvailable = false;
        syncWarmCache();
        onResult(action, result, fields);
        return;
      }
      if (action === 'loginStart' || action === 'loginCancel') {
        applyLogin(result.login);
        if (result.login?.status === 'success') loginRefreshEmail = result.login.email;
        return;
      }
      state.supported = result?.supported === true;
      state.riskLockedFromServer = Boolean(result?.riskLocked);
      state.keyringAvailable = result?.keyringAvailable !== false;
      state.passphraseRequired = Boolean(result?.passphraseRequired && !result?.security?.enabled);
      state.accounts = result?.accounts || [];
      state.selectedEmail = result?.selectedEmail || '';
      state.switchState = result?.switchState || null;
      if (result?.security) {
        state.vaultSecurity = {
          enabled: Boolean(result.security.enabled),
          unlocked: result.security.unlocked !== false,
        };
      } else {
        state.vaultSecurity = { enabled: false, unlocked: true };
      }
      if (result.login) {
        applyLogin(result.login);
      } else if (!ACTIVE_LOGIN_STATUSES.has(state.loginSession?.status) && !loginDismissTimer) {
        state.loginSession = null;
      }
      if (action === 'resetVault') {
        state.savedQuotas.clear();
        state.quotaErrors.clear();
      }
      for (const [addr, snapshot] of Object.entries(result?.quotas || {})) {
        const merged = mergeClientQuotaSnapshot(state.savedQuotas.get(addr), snapshot);
        if (merged) state.savedQuotas.set(addr, merged);
      }
      syncWarmCache();
      if (action !== 'switch' && state.draftRiskAccepted && !state.riskLockedFromServer && !isVaultLocked()) {
        void refreshSavedQuotas();
      }
      if (action === 'remove') {
        state.savedQuotas.delete(fields.email);
        state.quotaErrors.delete(fields.email);
        syncWarmCache();
      }
      onResult(action, result, fields);
    } catch (error) {
      if (error?.name !== 'AbortError') console.error('Account action failed', error);
      if (context.isValid()) onStatus('storeFailed', 3200);
    } finally {
      if (context.isValid()) {
        state.operation = '';
        onChange();
        if (loginRefreshEmail) {
          const email = loginRefreshEmail;
          loginRefreshEmail = '';
          void refreshLoginAccount(email);
        }
      }
    }
  }

  async function refreshLoginAccount(email) {
    if (state.disposed || !email || !isLocalEndpoint()) return;
    const context = captureContext();
    if (state.operation) {
      loginRefreshEmail = email;
      return;
    }
    await request('list');
    if (
      context.isValid() &&
      state.refreshMinutes > 0 &&
      state.draftRiskAccepted &&
      !isVaultLocked() &&
      email !== resolveActiveEmail()
    ) {
      void refreshQuota(email, false);
    }
  }

  function applyLogin(session) {
    clearTimeout(loginTimer);
    const termKey = getTerminalLoginKey(session);
    if (termKey && dismissedTerminalLogins.has(termKey)) {
      clearLoginDismissTimer();
      state.loginSession = null;
      return;
    }
    const prevTermKey = getTerminalLoginKey(state.loginSession);
    state.loginSession = session || null;
    if (ACTIVE_LOGIN_STATUSES.has(session?.status)) {
      clearLoginDismissTimer();
      loginTimer = setTimeout(() => pollLogin(session.id, loginGeneration), 1000);
      loginTimer.unref?.();
      return;
    }
    if (termKey) {
      if (prevTermKey === termKey && loginDismissTimer) {
        return;
      }
      clearLoginDismissTimer();
      const isErr =
        session.status === 'error' ||
        session.status === 'expired' ||
        session.error === 'loginDenied';
      const autoHideMs = isErr ? 4500 : 2800;
      loginDismissTimer = setTimeout(() => {
        loginDismissTimer = null;
        rememberDismissedTerminalLogin(termKey);
        if (!state.disposed && getTerminalLoginKey(state.loginSession) === termKey) {
          state.loginSession = null;
          onChange();
        }
      }, autoHideMs);
      loginDismissTimer.unref?.();
    } else {
      clearLoginDismissTimer();
    }
  }

  async function pollLogin(id, generation) {
    const context = captureContext(() => generation === loginGeneration);
    try {
      const result = await requestAccountAction('loginStatus', { id }, state.actionNonce, context, 10000);
      if (!context.isValid()) return;
      if (typeof result?.actionNonce === 'string' && result.actionNonce) {
        state.actionNonce = result.actionNonce;
      }
      if (result.error) throw new Error(result.error);
      applyLogin(result.login);
      if (state.loginSession?.status === 'success') await refreshLoginAccount(state.loginSession.email);
    } catch (error) {
      if (error?.name !== 'AbortError') console.error('Account login status failed', error);
      if (!context.isValid()) return;
      applyLogin({ id, status: 'error', error: 'loginStartFailed' });
    }
    if (context.isValid()) onChange();
  }

  async function refreshSavedQuotas() {
    if (state.disposed || !isLocalEndpoint() || state.refreshMinutes <= 0 || refreshingSavedQuotas || !state.draftRiskAccepted || isVaultLocked()) return;
    const context = captureContext();
    refreshingSavedQuotas = true;
    try {
      const activeEmail = resolveActiveEmail();
      const ttlMs = state.refreshMinutes * 60_000;
      const staleTargets = state.accounts.filter((addr) => {
        if (!addr || addr === activeEmail) return false;
        const cached = state.savedQuotas.get(addr);
        if (needsLegacyUltraTierRefresh(cached)) return true;
        return Date.now() - (cached?.fetchedAt || 0) >= ttlMs;
      });
      const BATCH_SIZE = 3;
      for (let i = 0; i < staleTargets.length; i += BATCH_SIZE) {
        if (
          !context.isValid() ||
          state.refreshMinutes <= 0 ||
          state.operation === 'switch' ||
          !state.draftRiskAccepted ||
          isVaultLocked()
        ) {
          break;
        }
        const batch = staleTargets.slice(i, i + BATCH_SIZE);
        await Promise.all(batch.map((addr) => refreshQuota(addr, false)));
      }
    } finally {
      if (context.isValid()) refreshingSavedQuotas = false;
    }
  }

  async function refreshQuota(addr, manual = false) {
    const context = captureContext();
    const activeEmail = resolveActiveEmail();
    if (
      !isLocalEndpoint() ||
      !addr ||
      addr === activeEmail ||
      (!manual && state.refreshMinutes <= 0) ||
      !state.draftRiskAccepted ||
      isVaultLocked() ||
      state.quotaInFlight.has(addr) ||
      state.disposed
    ) {
      return;
    }
    const hasCachedPools = Boolean(state.savedQuotas.get(addr)?.pools?.length);
    const showSpinner = manual || !hasCachedPools;
    state.quotaInFlight.add(addr);
    if (showSpinner) state.quotaVisibleLoading.add(addr);
    state.quotaErrors.delete(addr);
    if (showSpinner || state.quotaErrors.size > 0) onChange();
    try {
      const result = await requestAccountAction('quota', { email: addr }, state.actionNonce, context);
      if (!context.isValid()) return;
      if (typeof result?.actionNonce === 'string' && result.actionNonce) {
        state.actionNonce = result.actionNonce;
      }
      if (result?.error === 'vaultLocked') {
        state.vaultSecurity = { enabled: true, unlocked: false };
        syncWarmCache();
        return;
      }
      if (result?.error) {
        if (manual || !hasCachedPools) {
          state.quotaErrors.set(addr, ACCOUNT_ERROR_CODES.has(result.error) ? result.error : 'quotaUnavailable');
        }
      } else {
        const prev = state.savedQuotas.get(addr) || {};
        const nextTierId = result.tierId || prev.tierId || '';
        const nextTierName = result.tierName || prev.tierName || '';
        const nextTierMult = result.tierMultiplier || prev.tierMultiplier || '';
        const fetchedAt = result.fetchedAt || Date.now();
        state.savedQuotas.set(addr, {
          pools: result.pools,
          fetchedAt,
          ...(nextTierId ? { tierId: nextTierId } : {}),
          ...(nextTierName ? { tierName: nextTierName } : {}),
          ...(nextTierMult ? { tierMultiplier: nextTierMult } : {}),
        });
        syncWarmCache();
      }
    } catch (error) {
      if (error?.name !== 'AbortError') console.error('Account quota request failed', error);
      if (context.isValid() && (manual || !hasCachedPools)) {
        state.quotaErrors.set(addr, 'quotaUnavailable');
      }
    } finally {
      if (context.isValid()) {
        state.quotaInFlight.delete(addr);
        state.quotaVisibleLoading.delete(addr);
        onChange();
      }
    }
  }

  function markStale() {
    operationEpoch += 1;
    loginGeneration += 1;
    clearTimeout(loginTimer);
    clearLoginDismissTimer();
    state.operation = '';
    state.switchState = null;
    state.loginSession = null;
    loginRefreshEmail = '';
    refreshingSavedQuotas = false;
    state.quotaInFlight.clear();
    state.quotaVisibleLoading.clear();
    state.quotaErrors.clear();
    state.savedQuotas.clear();
    const cached = isLocalEndpoint() ? warmAccountCache : null;
    state.supported = cached ? cached.supported : isLocalEndpoint() ? null : false;
    state.accounts = cached ? [...cached.accounts] : [];
    state.selectedEmail = cached?.selectedEmail || '';
    state.actionNonce = cached?.actionNonce || '';
    state.riskLockedFromServer = cached ? Boolean(cached.riskLocked) : true;
    state.keyringAvailable = cached ? cached.keyringAvailable !== false : true;
    state.passphraseRequired = Boolean(cached?.passphraseRequired);
    state.vaultSecurity = cached?.vaultSecurity ? { ...cached.vaultSecurity } : { enabled: false, unlocked: true };
    state.quotaHistory = cached?.quotaHistory ? { ...cached.quotaHistory } : {};
    for (const [email, snapshot] of cached?.savedQuotasEntries || []) state.savedQuotas.set(email, snapshot);
    onReset();
    onChange();
  }

  const quotaScheduleTimer = setInterval(() => {
    if (
      !state.disposed &&
      state.refreshMinutes > 0 &&
      state.draftRiskAccepted &&
      state.accounts.length > 0 &&
      !state.operation &&
      !isVaultLocked()
    ) {
      void refreshSavedQuotas();
    }
  }, 60_000);
  quotaScheduleTimer.unref?.();

  function destroy() {
    state.disposed = true;
    operationEpoch += 1;
    loginGeneration += 1;
    clearTimeout(loginTimer);
    clearLoginDismissTimer();
    clearInterval(quotaScheduleTimer);
  }
  return { state, captureContext, request, refreshSavedQuotas, syncActiveQuotaSnapshot, dismissTerminalLoginIfIdle, isVaultLocked, resolveActiveEmail, markStale, destroy };
}
