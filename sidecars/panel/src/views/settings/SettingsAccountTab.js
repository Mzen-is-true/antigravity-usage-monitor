/**
 * @fileoverview Multi-account switcher, quota trajectory chart, risk gate, and passphrase vault UI.
 * Reuses `SegmentedControl`, `CustomSelect`, `AccountQuotaTrendCard`, `.ctx-risk-mask`,
 * `.settings-bridge-notice`, `.status-tag`, `.btn-ghost-sm`, `.btn-danger-confirm`, and `.quota-pool-row`.
 */

import { createAccountController, ACCOUNT_ERROR_CODES as errors } from '../../features/accounts/accountController.js';
import { createAccountVaultPanels } from '../../features/accounts/AccountVaultPanels.js';
import { createAccountList } from '../../features/accounts/AccountList.js';
import { InlineFeedback } from '../../components/ui/InlineFeedback.js';
import { Button } from '../../components/ui/Button.js';
import { defineComponent } from '../../core/component.js';
import {
  h,
  patchAttr,
  patchClasses,
  patchKeyedList,
  patchText,
} from '../../core/domPatch.js';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { CustomSelect } from '../../components/ui/CustomSelect.js';
import { AccountQuotaTrendCard } from '../../components/widgets/AccountQuotaTrendCard.js';
import { formatAccountTierBadge } from '../../components/widgets/QuotaPoolsWidget.js';
import {
  normalizeAccountAutoSwitchThreshold,
  normalizeAccountQuotaRefreshMinutes,
  normalizeQuotaResetTimeFormat,
} from '../../../shared/settings-normalization.mjs';
import { saveSettingsPatch } from '../../store/settingsActions.js';
import { telemetryStore } from '../../store/telemetryState.js';

const key = (name) => `settings.account.${name}`;

const okToastKeys = new Set([
  'saved', 'removed', 'switched',
  'pwdEnabledToast', 'pwdChangedToast', 'pwdDisabledToast',
  'vaultUnlockedToast', 'vaultLockedToast', 'vaultResetToast',
]);

function getAccountRefreshOptions() {
  return [
    { value: 10, label: t(key('refresh10m')) },
    { value: 30, label: t(key('refresh30m')) },
    { value: 60, label: t(key('refresh1h')) },
    { value: 180, label: t(key('refresh3h')) },
    { value: 360, label: t(key('refresh6h')) },
    { value: 720, label: t(key('refresh12h')) },
    { value: 1440, label: t(key('refresh24h')) },
    { value: 0, label: t(key('refreshOff')) },
  ];
}

function getAccountAutoSwitchOptions() {
  return [
    { value: 0, label: t(key('autoSwitchOff')), shortLabel: t(key('refreshOff')) },
    { value: 95, label: t(key('autoSwitch95')), shortLabel: '95%' },
    { value: 98, label: t(key('autoSwitch98')), shortLabel: '98%' },
  ];
}

function isValidVaultPassphrase(raw) {
  return typeof raw === 'string' && raw.length >= 4 && raw.length <= 128 && Boolean(raw.trim());
}

export const SettingsAccountTab = defineComponent({
  name: 'SettingsAccountTab',
  setup({ props, onCleanup }) {
    const initialSettings = telemetryStore.getState().telemetry?.settings;
    const controller = createAccountController({ initialSettings, onChange: render, onStatus: setTransientStatus, onResult: handleRequestResult, onReset: resetUi });
    const state = controller.state;
    const { request, refreshSavedQuotas, dismissTerminalLoginIfIdle, isVaultLocked, resolveActiveEmail } = controller;
    let acceptingRisk = false;
    let status = '';
    let confirmTarget = null;
    let confirmClearTimer = null;
    let importOpen = false;
    let pwdDrawerOpen = false;
    let pwdManageMode = 'change';
    let forgotResetOpen = false;

    const statusFeedback = InlineFeedback({
      onCleanup,
      onChange: (value) => {
        status = value || '';
        if (value === null && !state.disposed) render();
      },
    });

    function resetUi() {
      acceptingRisk = false;
      clearConfirmTarget(false);
      statusFeedback.show('', 0);
      importOpen = false;
      pwdDrawerOpen = false;
      forgotResetOpen = false;
      clearPasswordInputs();
    }

    function handleRequestResult(action, result) {
      if (result.error) {
        if (result.error === 'passphraseRequired' && !state.vaultSecurity.enabled) {
          importOpen = false;
          pwdDrawerOpen = true;
          clearPasswordInputs();
        }
        setTransientStatus(errors.has(result.error) ? result.error : 'storeFailed', 4500);
        return;
      }
      if (state.passphraseRequired && state.draftRiskAccepted && !state.riskLockedFromServer && action === 'list') {
        importOpen = false;
        pwdDrawerOpen = true;
      }
      if (action === 'save' || action === 'capture') {
        importOpen = false;
        setTransientStatus('saved', 2600);
      } else if (action === 'remove') setTransientStatus('removed', 2600);
      else if (action === 'switch') setTransientStatus(result.restarting ? 'restarting' : 'switchStartFailed', result.restarting ? 0 : 4500);
      else if (['setPassword', 'changePassword', 'disablePassword'].includes(action)) {
        pwdDrawerOpen = false;
        setTransientStatus({ setPassword: 'pwdEnabledToast', changePassword: 'pwdChangedToast', disablePassword: 'pwdDisabledToast' }[action], 2600);
      } else if (action === 'unlockVault') {
        forgotResetOpen = false;
        setTransientStatus('vaultUnlockedToast', 2200);
      } else if (action === 'lockVault') {
        pwdDrawerOpen = false;
        importOpen = false;
        setTransientStatus('vaultLockedToast', 2200);
      } else if (action === 'resetVault') {
        forgotResetOpen = false;
        setTransientStatus('vaultResetToast', 2600);
      }
    }

    function clearConfirmTarget(shouldRender = false) {
      if (confirmClearTimer) {
        clearTimeout(confirmClearTimer);
        confirmClearTimer = null;
      }
      if (!confirmTarget) return;
      confirmTarget = null;
      if (shouldRender && !state.disposed) render();
    }

    function armOrRunConfirm(type, targetKey, runFn) {
      if (confirmTarget && confirmTarget.type === type && confirmTarget.key === targetKey) {
        clearConfirmTarget(false);
        runFn();
        return;
      }
      if (confirmClearTimer) clearTimeout(confirmClearTimer);
      confirmTarget = { type, key: targetKey };
      confirmClearTimer = setTimeout(() => clearConfirmTarget(true), 4500);
      render();
    }

    function setTransientStatus(nextStatus, autoClearMs = 0) {
      statusFeedback.show(nextStatus, autoClearMs);
    }

    function clearPasswordInputs() {
      vaultPanels.clearPasswordInputs();
    }

    // --- Section 1: Active Account Card Host ---
    const activeCardHost = h('div', { className: 'account-cards-stack' });

    // --- Section 2: Quota Trend Line Chart Card ---
    const quotaTrendCard = AccountQuotaTrendCard();

    // --- Section 3: Multi-Account Toolbar, Drawers, Backup Cards & Risk Gate ---
    const loginBtnLabel = h('span');
    const loginButton = h(
      'button',
      {
        type: 'button',
        className: 'btn-primary settings-account-login',
        onClick: () => {
          clearConfirmTarget(false);
          void request('loginStart', { language: getEffectiveLocale() });
        },
      },
      [createSvgIcon('plus', { size: 12 }), loginBtnLabel]
    );
    const cancelLogin = h('button', {
      type: 'button',
      className: 'btn-secondary settings-account-login-cancel',
      hidden: true,
      onClick: () => request('loginCancel', { id: state.loginSession?.id }),
    });
    const importToggleLabel = h('span');
    const importToggleBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: () => {
          clearConfirmTarget(false);
          dismissTerminalLoginIfIdle();
          importOpen = !importOpen;
          if (importOpen) {
            pwdDrawerOpen = false;
            clearPasswordInputs();
          }
          render();
          if (importOpen) credential.focus?.();
        },
      },
      [importToggleLabel]
    );

    const pwdToggleIcon = createSvgIcon('lock', { size: 13 });
    const pwdToggleBtn = h(
      'button',
      {
        type: 'button',
        className: 'icon-btn settings-account-pwd-toggle',
        onClick: () => {
          clearConfirmTarget(false);
          dismissTerminalLoginIfIdle();
          pwdDrawerOpen = !pwdDrawerOpen;
          if (pwdDrawerOpen) {
            importOpen = false;
            pwdManageMode = 'change';
            vaultPanels.setPasswordMode('change');
          }
          clearPasswordInputs();
          render();
          if (pwdDrawerOpen) {
            (state.vaultSecurity.enabled ? pwdCurrentInput : pwdNewInput).focus?.();
          }
        },
      },
      [pwdToggleIcon]
    );

    const lockNowLabel = h('span');
    const lockNowBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary settings-account-lock-now',
        hidden: true,
        onClick: () => {
          clearConfirmTarget(false);
          pwdDrawerOpen = false;
          importOpen = false;
          clearPasswordInputs();
          void request('lockVault');
        },
      },
      [createSvgIcon('lock', { size: 12 }), lockNowLabel]
    );

    const feedback = h('span', {
      className: 'settings-action-desc account-status-inline',
      role: 'status',
      hidden: true,
    });
    const autoSwitchSelect = CustomSelect({
      className: 'account-autoswitch-select',
      icon: 'bolt',
      modelValue: state.autoSwitchThreshold,
      options: getAccountAutoSwitchOptions(),
      onUpdateModelValue: async (nextVal) => {
        const nextThreshold = normalizeAccountAutoSwitchThreshold(nextVal);
        state.autoSwitchThreshold = nextThreshold;
        autoSwitchSelect.setValue(nextThreshold);
        patchClasses(autoSwitchSelect.el, { 'is-active': nextThreshold > 0 });
        try {
          await saveSettingsPatch({ accountAutoSwitchThreshold: nextThreshold });
        } catch (error) {
          console.error('Account auto-switch setting failed', error);
        }
      },
    });
    autoSwitchSelect.setProps({
      ariaLabel: t(key('autoSwitchAria')),
      title: t(key('autoSwitchAria')),
    });
    const refreshIntervalSelect = CustomSelect({
      className: 'account-refresh-select',
      icon: 'clock',
      modelValue: state.refreshMinutes,
      options: getAccountRefreshOptions(),
      onUpdateModelValue: async (nextVal) => {
        const nextMins = normalizeAccountQuotaRefreshMinutes(nextVal);
        state.refreshMinutes = nextMins;
        refreshIntervalSelect.setValue(nextMins);
        if (nextMins > 0) {
          void refreshSavedQuotas();
        }
        try {
          await saveSettingsPatch({ accountQuotaRefreshMinutes: nextMins });
        } catch (error) {
          console.error('Account refresh setting failed', error);
        }
      },
    });
    refreshIntervalSelect.setProps({ ariaLabel: t(key('refreshFreqAria')), title: t(key('refreshFreqAria')) });

    const reloadButton = Button({
      variant: 'icon',
      className: 'settings-account-reload',
      onClick: () => request('list'),
      content: [createSvgIcon('refresh', { size: 13 })],
    });
    const reload = reloadButton.el;
    onCleanup(() => reloadButton.destroy());

    const vaultPanels = createAccountVaultPanels({
      state,
      getView: () => ({ importOpen, pwdDrawerOpen, pwdManageMode, forgotResetOpen, confirmTarget }),
      actions: {
        submitUnlock, submitPasswordDrawer, importCredential, armOrRunConfirm, request,
        onForgotToggle: () => { forgotResetOpen = !forgotResetOpen; clearConfirmTarget(false); render(); },
        onPasswordModeChange: (value) => {
          pwdManageMode = value === 'disable' ? 'disable' : 'change';
          vaultPanels.setPasswordMode(pwdManageMode);
          clearPasswordInputs();
          render();
        },
      },
    });
    const { unlockBox, pwdForm, form, refs: { credential, unlockInput, pwdCurrentInput, pwdNewInput, pwdConfirmInput } } = vaultPanels;

    // OAuth Browser Login & Switch Notices (reusing `.settings-bridge-notice`)
    const loginMessage = h('p', {
      className: 'settings-bridge-desc settings-action-desc',
      role: 'status',
      hidden: true,
    });
    const loginLink = h('a', {
      className: 'settings-bridge-relaunch-btn',
      target: '_blank',
      rel: 'noopener noreferrer',
      hidden: true,
    });
    const loginStrip = h(
      'div',
      { className: 'settings-bridge-notice is-restart', hidden: true },
      [loginMessage, h('div', { className: 'settings-bridge-actions' }, [loginLink, cancelLogin])]
    );
    const loginLinkWrap = loginLink.parentElement;

    const pendingDesc = h('p', { className: 'settings-bridge-desc', role: 'status' });
    const pending = h('div', { className: 'settings-bridge-notice', hidden: true }, [pendingDesc]);

    const toolbarPanel = h('section', { className: 'panel account-toolbar-panel' }, [
      h('div', { className: 'account-toolbar-row' }, [
        h('div', { className: 'account-toolbar-left' }, [
          loginButton,
          importToggleBtn,
          lockNowBtn,
        ]),
        h('div', { className: 'account-toolbar-right' }, [
          autoSwitchSelect.el,
          refreshIntervalSelect.el,
          pwdToggleBtn,
          reload,
        ]),
      ]),
      feedback,
      unlockBox,
      pwdForm,
      form,
      loginStrip,
      pending,
    ]);

    const backupCardsHost = h('div', { className: 'account-cards-stack' });
    const emptyPanel = h('section', { className: 'panel account-empty-panel', hidden: true }, [
      h('div', { className: 'settings-action-desc account-empty-text' }),
    ]);
    const emptyTextEl = emptyPanel.firstChild;

    // Risk Gate Stage (100% shared `.ctx-risk-stage` / `.ctx-risk-mask` with `SettingsOtherTab`)
    const riskTitleEl = h('strong', {
      className: 'ctx-risk-title',
      text: t('settings.oth.ctxRiskTitle'),
    });
    const riskBodyEl = h('p', {
      className: 'ctx-risk-desc',
      text: t(key('riskBody')),
    });
    const riskAcceptBtnText = h('span', { text: t('settings.oth.ctxRiskAcceptBtn') });
    const riskAcceptBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary btn-danger-confirm ctx-risk-accept-btn settings-account-risk-accept',
        onClick: async () => {
          if (acceptingRisk || state.draftRiskAccepted) return;
          const context = controller.captureContext();
          acceptingRisk = true;
          state.draftRiskAccepted = true;
          render();
          try {
            await saveSettingsPatch({ accountSwitchRiskAccepted: true });
            if (context.isValid()) await request('list');
          } catch (error) {
            console.error('Account risk setting failed', error);
            if (context.isValid()) {
              state.draftRiskAccepted = false;
              setTransientStatus('storeFailed', 2800);
            }
          } finally {
            if (context.isValid()) {
              acceptingRisk = false;
              render();
            }
          }
        },
      },
      [createSvgIcon('warning', { size: 12 }), riskAcceptBtnText]
    );
    const riskMask = h(
      'div',
      {
        className: 'ctx-risk-mask settings-account-risk-mask',
        role: 'region',
        'aria-label': t('settings.oth.ctxRiskTitle'),
      },
      [
        h('div', { className: 'ctx-risk-head' }, [
          createSvgIcon('warning', { size: 14, className: 'ctx-risk-icon' }),
          riskTitleEl,
        ]),
        riskBodyEl,
        riskAcceptBtn,
      ]
    );
    const managedControlsBody = h('div', { className: 'ctx-controls-body is-locked' }, [
      toolbarPanel,
      backupCardsHost,
    ]);
    const riskStage = h('div', { className: 'ctx-risk-stage' }, [managedControlsBody, riskMask]);

    const accountList = createAccountList({
      clearConfirmTarget, armOrRunConfirm, request, resolveActiveEmail,
      getState: () => ({
        selectedEmail: state.selectedEmail,
        switchState: state.switchState,
        savedQuotas: state.savedQuotas,
        quotaVisibleLoading: state.quotaVisibleLoading,
        confirmTarget,
        supported: state.supported,
        quotas: state.quotas,
        quotaErrors: state.quotaErrors,
        quotaResetTimeFormat: state.quotaResetTimeFormat,
      }),
    });

    function render() {
      const signedIn = state.account?.status === 'signedIn';
      const activeEmail = resolveActiveEmail();
      if (activeEmail && state.selectedEmail === activeEmail && state.switchState?.state !== 'starting') {
        state.selectedEmail = '';
      }
      const riskAccepted = Boolean(state.draftRiskAccepted);
      if (!riskAccepted) {
        autoSwitchSelect.close?.();
        refreshIntervalSelect.close?.();
      }
      const vaultLocked = isVaultLocked();
      const canOperateVault =
        riskAccepted &&
        state.supported === true &&
        !state.operation &&
        status !== 'restarting' &&
        state.switchState?.state !== 'starting';
      const canWrite = canOperateVault && !vaultLocked;
      const locale = getEffectiveLocale();
      const activeTierBadge =
        signedIn && (state.account?.tierName || state.account?.planName)
          ? formatAccountTierBadge(state.account)
          : '';
      const cardCtx = { riskAccepted, canWrite, activeTierBadge };

      // 1. Active Logged-in Account Card
      const activeEntries = activeEmail
        ? [
            {
              email: activeEmail,
              isActive: true,
              isSaved: riskAccepted && state.accounts.includes(activeEmail),
            },
          ]
        : [];
      patchAttr(activeCardHost, 'hidden', activeEntries.length === 0);
      patchKeyedList(activeCardHost, activeEntries, {
        keyFn: (entry) => entry.email,
        sigFn: (entry) =>
          JSON.stringify([
            locale,
            state.quotaResetTimeFormat,
            entry.isSaved,
            riskAccepted,
            canWrite,
            confirmTarget?.key === entry.email ? confirmTarget.type : '',
            state.quotas,
            activeTierBadge,
          ]),
        createRow: accountList.createRow,
        updateRow: (row, entry) => accountList.updateRow(row, entry, cardCtx),
      });

      // 2. Quota Trend Line Chart Card (always visible; locked to activeEmail when !riskAccepted)
      quotaTrendCard.refs.update({
        activeEmail,
        activePools: state.quotas?.pools || [],
        riskAccepted,
        accounts: state.accounts,
        savedQuotas: state.savedQuotas,
        quotaHistory: state.quotaHistory,
      });

      // 3. Risk Gate Stage & Multi-Account Controls
      patchClasses(managedControlsBody, { 'is-locked': !riskAccepted });
      patchAttr(managedControlsBody, 'inert', !riskAccepted);
      patchAttr(managedControlsBody, 'aria-hidden', riskAccepted ? null : 'true');
      patchAttr(riskMask, 'hidden', riskAccepted);
      patchAttr(riskMask, 'aria-label', t('settings.oth.ctxRiskTitle'));
      patchText(riskTitleEl, t('settings.oth.ctxRiskTitle'));
      patchText(riskBodyEl, t(key('riskBody')));
      patchText(riskAcceptBtnText, t('settings.oth.ctxRiskAcceptBtn'));
      patchAttr(riskAcceptBtn, 'disabled', acceptingRisk);

      const loginActive = ['waiting', 'exchanging', 'saving'].includes(state.loginSession?.status);
      patchText(loginBtnLabel, t(key('googleLogin')));
      patchAttr(loginButton, 'disabled', !canWrite || loginActive);
      patchText(cancelLogin, t(key('cancelLogin')));
      patchAttr(cancelLogin, 'hidden', !loginActive);
      patchAttr(cancelLogin, 'disabled', Boolean(state.operation) || state.loginSession?.status === 'saving');

      patchText(importToggleLabel, t(key('importExisting')));
      patchClasses(importToggleBtn, { 'is-open': importOpen });
      patchAttr(importToggleBtn, 'hidden', state.supported === false);
      patchAttr(importToggleBtn, 'disabled', !canWrite);

      const pwdBtnTitle = t(key(state.vaultSecurity.enabled ? 'pwdBtnManage' : 'pwdBtnSet'));
      patchSvgIcon(pwdToggleIcon, state.vaultSecurity.enabled ? 'unlock' : 'lock');
      patchAttr(pwdToggleBtn, 'title', pwdBtnTitle);
      patchAttr(pwdToggleBtn, 'aria-label', pwdBtnTitle);
      patchClasses(pwdToggleBtn, {
        'is-open': pwdDrawerOpen,
        'is-enabled': state.vaultSecurity.enabled,
      });
      patchAttr(pwdToggleBtn, 'hidden', state.supported === false || vaultLocked);
      patchAttr(pwdToggleBtn, 'disabled', !canOperateVault);

      patchText(lockNowLabel, t(key('lockNow')));
      patchAttr(lockNowBtn, 'title', t(key('lockNowTip')));
      patchAttr(lockNowBtn, 'hidden', !state.vaultSecurity.enabled || vaultLocked || state.supported === false);
      patchAttr(lockNowBtn, 'disabled', !canOperateVault);

      vaultPanels.update({ riskAccepted, vaultLocked, canOperateVault, canWrite });

      autoSwitchSelect.setProps({
        modelValue: state.autoSwitchThreshold,
        options: getAccountAutoSwitchOptions(),
        ariaLabel: t(key('autoSwitchAria')),
        title: t(key('autoSwitchAria')),
      });
      patchClasses(autoSwitchSelect.el, { 'is-active': state.autoSwitchThreshold > 0 });
      patchAttr(autoSwitchSelect.el, 'hidden', state.supported === false);

      refreshIntervalSelect.setProps({
        modelValue: state.refreshMinutes,
        options: getAccountRefreshOptions(),
        ariaLabel: t(key('refreshFreqAria')),
        title: t(key('refreshFreqAria')),
      });
      patchAttr(refreshIntervalSelect.el, 'hidden', state.supported === false);

      reloadButton.setProps({ title: t(key('reload')), ariaLabel: t(key('reload')), disabled: Boolean(state.operation) });
      patchClasses(reload, { 'is-spinning': state.operation === 'list' });

      const loginStatusKeys = {
        waiting: 'loginWaiting',
        exchanging: 'loginFinishing',
        saving: 'loginFinishing',
        success: 'loginSuccess',
        cancelled: 'loginCancelled',
        expired: 'loginExpired',
      };
      const hasLoginSession = Boolean(state.loginSession?.status);
      const loginIsError =
        state.loginSession?.status === 'error' ||
        state.loginSession?.status === 'expired' ||
        state.loginSession?.error === 'loginDenied';
      const loginMessageKey =
        state.loginSession?.status === 'error'
          ? errors.has(state.loginSession.error)
            ? state.loginSession.error
            : 'loginExchangeFailed'
          : state.loginSession?.error === 'loginDenied'
            ? 'loginDenied'
            : loginStatusKeys[state.loginSession?.status] || '';
      patchText(loginMessage, loginMessageKey ? t(key(loginMessageKey)) : '');
      patchAttr(loginMessage, 'hidden', !loginMessageKey);

      const authUrl =
        state.loginSession?.status === 'waiting' &&
        state.loginSession.url?.startsWith('https://accounts.google.com/o/oauth2/v2/auth?')
          ? state.loginSession.url
          : '';
      patchText(loginLink, t(key('openLoginPage')));
      patchAttr(loginLink, 'href', authUrl || null);
      patchAttr(loginLink, 'hidden', !authUrl);
      patchAttr(loginLinkWrap, 'hidden', !authUrl && !loginActive);
      patchClasses(loginStrip, { 'is-restart': !loginIsError });
      patchAttr(loginStrip, 'hidden', !hasLoginSession || !loginMessageKey);

      const failedSwitch =
        state.switchState?.state === 'failed' && errors.has(state.switchState.error) ? state.switchState.error : '';
      const message =
        status ||
        failedSwitch ||
        (state.operation === 'switch'
          ? 'switching'
          : state.operation === 'save' || state.operation === 'capture'
            ? 'verifying'
            : '');
      const isFeedbackError = Boolean(errors.has(message));
      const isFeedbackOk = okToastKeys.has(message);
      patchText(feedback, message ? t(key(message)) : '');
      patchAttr(feedback, 'title', message ? t(key(message)) : null);
      patchClasses(feedback, {
        'is-error': isFeedbackError,
        'is-ok': isFeedbackOk,
      });
      patchAttr(feedback, 'hidden', !message);

      const waiting =
        Boolean(state.selectedEmail) &&
        activeEmail !== state.selectedEmail &&
        state.switchState?.state === 'written' &&
        status !== 'restarting';
      patchText(pendingDesc, waiting ? t(key('pending'), { email: state.selectedEmail }) : '');
      patchAttr(pending, 'hidden', !waiting);

      const backupEntries = riskAccepted
        ? state.accounts
            .filter((addr) => addr && addr !== activeEmail)
            .map((addr) => ({ email: addr, isActive: false, isSaved: true }))
        : [];
      patchAttr(backupCardsHost, 'hidden', backupEntries.length === 0);
      patchKeyedList(backupCardsHost, backupEntries, {
        keyFn: (entry) => entry.email,
        sigFn: (entry) =>
          JSON.stringify([
            locale,
            state.quotaResetTimeFormat,
            state.selectedEmail,
            state.switchState?.state || '',
            canWrite,
            confirmTarget?.key === entry.email ? confirmTarget.type : '',
            state.savedQuotas.get(entry.email),
            state.quotaVisibleLoading.has(entry.email),
            state.quotaErrors.get(entry.email),
          ]),
        createRow: accountList.createRow,
        updateRow: (row, entry) => accountList.updateRow(row, entry, cardCtx),
      });

      const showEmpty = !activeEmail && (!riskAccepted || backupEntries.length === 0);
      patchText(
        emptyTextEl,
        t(
          key(
            state.supported === null && !activeEmail
              ? 'loading'
              : state.account?.status === 'signedOut'
                ? 'signedOut'
                : 'empty'
          )
        )
      );
      patchAttr(emptyPanel, 'hidden', !showEmpty);

      props.onLayoutChange?.();
    }

    function submitUnlock(event) {
      event.preventDefault();
      if (state.operation) return;
      const pwd = unlockInput.value;
      unlockInput.value = '';
      if (!isValidVaultPassphrase(pwd)) {
        setTransientStatus('wrongPassword', 3000);
        render();
        return;
      }
      void request('unlockVault', { password: pwd });
    }

    function submitPasswordDrawer(event) {
      event.preventDefault();
      if (state.operation) return;
      const curPwd = pwdCurrentInput.value;
      const nextPwd = pwdNewInput.value;
      const confirmPwd = pwdConfirmInput.value;
      clearPasswordInputs();

      if (!state.vaultSecurity.enabled) {
        if (!isValidVaultPassphrase(nextPwd)) {
          setTransientStatus('invalidPassword', 3200);
          render();
          return;
        }
        if (nextPwd !== confirmPwd) {
          setTransientStatus('passwordMismatch', 3200);
          render();
          return;
        }
        void request('setPassword', { newPassword: nextPwd });
        return;
      }

      if (!isValidVaultPassphrase(curPwd)) {
        setTransientStatus('wrongPassword', 3000);
        render();
        return;
      }
      if (pwdManageMode === 'disable') {
        void request('disablePassword', { currentPassword: curPwd });
        return;
      }
      if (!isValidVaultPassphrase(nextPwd)) {
        setTransientStatus('invalidPassword', 3200);
        render();
        return;
      }
      if (nextPwd !== confirmPwd) {
        setTransientStatus('passwordMismatch', 3200);
        render();
        return;
      }
      void request('changePassword', { currentPassword: curPwd, newPassword: nextPwd });
    }

    function importCredential(event) {
      event.preventDefault();
      if (state.operation) return;
      const input = credential.value;
      credential.value = '';
      void request('save', { credential: input });
    }

    function renderAccount(value, quotaData, settingsData) {
      const nextRefreshMins =
        settingsData?.accountQuotaRefreshMinutes !== undefined
          ? normalizeAccountQuotaRefreshMinutes(settingsData.accountQuotaRefreshMinutes)
          : state.refreshMinutes;
      const nextRiskAccepted =
        acceptingRisk || settingsData?.accountSwitchRiskAccepted === undefined
          ? state.draftRiskAccepted
          : Boolean(settingsData.accountSwitchRiskAccepted);
      const nextAutoSwitchThreshold = !nextRiskAccepted
        ? 0
        : settingsData?.accountAutoSwitchThreshold !== undefined
          ? normalizeAccountAutoSwitchThreshold(settingsData.accountAutoSwitchThreshold)
          : state.autoSwitchThreshold;
      const nextQuotaResetTimeFormat =
        settingsData?.quotaResetTimeFormat !== undefined
          ? normalizeQuotaResetTimeFormat(settingsData.quotaResetTimeFormat)
          : state.quotaResetTimeFormat;
      if (
        state.account === value &&
        state.quotas === quotaData &&
        state.refreshMinutes === nextRefreshMins &&
        state.autoSwitchThreshold === nextAutoSwitchThreshold &&
        state.draftRiskAccepted === nextRiskAccepted &&
        state.quotaResetTimeFormat === nextQuotaResetTimeFormat
      ) {
        return;
      }
      const becameRiskUnlocked = !state.draftRiskAccepted && nextRiskAccepted;
      state.account = value;
      state.quotas = quotaData;
      state.refreshMinutes = nextRefreshMins;
      state.autoSwitchThreshold = nextAutoSwitchThreshold;
      state.draftRiskAccepted = nextRiskAccepted;
      state.quotaResetTimeFormat = nextQuotaResetTimeFormat;
      controller.syncActiveQuotaSnapshot(value, quotaData);
      render();
      if (becameRiskUnlocked && state.riskLockedFromServer && !state.operation) {
        void request('list');
      }
    }

    const root = h('div', { className: 'settings-tab-stack settings-account-root' }, [
      quotaTrendCard.el,
      activeCardHost,
      emptyPanel,
      riskStage,
    ]);
    render();
    onCleanup(() => {
      controller.destroy();
      if (confirmClearTimer) clearTimeout(confirmClearTimer);
      autoSwitchSelect.destroy();
      refreshIntervalSelect.destroy();
      vaultPanels.destroy();
      quotaTrendCard.destroy();
    });
    return {
      el: root,
      refs: {
        markStale: controller.markStale,
        renderAccount,
        refreshLabels: () => {
          quotaTrendCard.refs.refreshLabels();
          render();
        },
        preload: () => (state.supported === null ? request('list') : Promise.resolve()),
        load: () =>
          state.supported === null || (state.draftRiskAccepted && state.riskLockedFromServer)
            ? request('list')
            : state.draftRiskAccepted
              ? refreshSavedQuotas()
              : Promise.resolve(),
      },
    };
  },
});
