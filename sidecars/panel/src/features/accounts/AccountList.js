/**
 * @fileoverview Keyed account cards and quota meters shared by active and saved account lists.
 */
import { h, patchAttr, patchClasses, patchKeyedList, patchStyleVar, patchText } from '../../core/domPatch.js';
import { formatAlternateResetTime, formatCountdown } from '../../core/formatters.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { formatAccountTierBadge } from '../../components/widgets/QuotaPoolsWidget.js';

const key = (name) => `settings.account.${name}`;
const fmtPct = (v) => String(+Number(v).toFixed(1));

function formatValidCountdown(isoTime, quotaResetTimeFormat = 'relative', nowMs = Date.now()) {
  if (!isoTime) return '';
  const ms = Date.parse(isoTime);
  if (!Number.isFinite(ms) || ms <= nowMs) return '';
  return formatCountdown(isoTime, nowMs, { format: quotaResetTimeFormat });
}

function syncRemainingMeter(
  wrapEl,
  quotaLabelEl,
  resetEl,
  fillEl,
  hasData,
  labelText,
  remVal,
  resetTime,
  quotaResetTimeFormat = 'relative'
) {
  patchAttr(wrapEl, 'hidden', !hasData);
  if (!hasData) return;
  const clamped = Math.max(0, Math.min(100, Number(remVal) || 0));
  patchText(quotaLabelEl, labelText);
  const nowMs = Date.now();
  const cd = formatValidCountdown(resetTime, quotaResetTimeFormat, nowMs);
  const altTip = cd ? formatAlternateResetTime(resetTime, quotaResetTimeFormat, nowMs) : '';
  patchText(resetEl, cd);
  patchAttr(resetEl, 'title', altTip || null);
  patchAttr(resetEl, 'hidden', !cd);
  patchStyleVar(fillEl, '--fill-w', `${+clamped.toFixed(1)}%`);
  patchClasses(fillEl, {
    'tone-warn': clamped > 15 && clamped <= 30,
    'tone-danger': clamped <= 15,
  });
}

function renderQuotaRows(container, quotaPools, quotaResetTimeFormat = 'relative') {
  const locale = getEffectiveLocale();
  const effResetFormat = quotaResetTimeFormat === 'exact' ? 'exact' : 'relative';
  const pools = (Array.isArray(quotaPools) ? quotaPools : []).filter(
    (pool) => Number.isFinite(pool?.remainingPct) || Number.isFinite(pool?.weeklyRemainingPct)
  );
  patchKeyedList(container, pools, {
    keyFn: (pool) => pool.poolKey || pool.poolLabel,
    sigFn: (pool, idx) =>
      JSON.stringify([
        idx > 0,
        locale,
        effResetFormat,
        pool.poolLabel,
        pool.remainingPct,
        pool.weeklyRemainingPct,
        pool.resetTime,
        pool.weeklyResetTime,
      ]),
    createRow: () => {
      const poolTitle = h('div', { className: 'account-pool-label' });

      const label5h = h('span', { className: 'quota-win-title settings-account-quota text-mono' });
      const reset5h = h('span', { className: 'panel-meta quota-win-meta text-mono', hidden: true });
      const fill5h = h('div', { className: 'progress-fill' });
      const meter5h = h('div', { className: 'account-meter-col' }, [
        h('div', { className: 'panel-header quota-win-head' }, [
          h('span', { className: 'quota-win-left' }, [label5h]),
          reset5h,
        ]),
        h('div', { className: 'progress-track' }, [fill5h]),
      ]);

      const labelWk = h('span', { className: 'quota-win-title settings-account-quota text-mono' });
      const resetWk = h('span', { className: 'panel-meta quota-win-meta text-mono', hidden: true });
      const fillWk = h('div', { className: 'progress-fill' });
      const meterWk = h('div', { className: 'account-meter-col' }, [
        h('div', { className: 'panel-header quota-win-head' }, [
          h('span', { className: 'quota-win-left' }, [labelWk]),
          resetWk,
        ]),
        h('div', { className: 'progress-track' }, [fillWk]),
      ]);

      const gridEl = h('div', { className: 'account-pool-meters' }, [meter5h, meterWk]);
      const el = h('div', { className: 'quota-pool-row' }, [poolTitle, gridEl]);
      return {
        el,
        refs: { el, poolTitle, gridEl, meter5h, label5h, reset5h, fill5h, meterWk, labelWk, resetWk, fillWk },
      };
    },
    updateRow: (refs, pool, idx) => {
      patchClasses(refs.el, { 'has-divider': idx > 0 });
      patchText(refs.poolTitle, pool.poolLabel || pool.poolKey);
      const has5h = Number.isFinite(pool.remainingPct);
      const hasWk = Number.isFinite(pool.weeklyRemainingPct);
      patchClasses(refs.gridEl, { 'is-single': (has5h ? 1 : 0) + (hasWk ? 1 : 0) <= 1 });

      syncRemainingMeter(
        refs.meter5h,
        refs.label5h,
        refs.reset5h,
        refs.fill5h,
        has5h,
        has5h ? t(key('quota5h'), { percent: fmtPct(pool.remainingPct) }) : '',
        pool.remainingPct,
        pool.resetTime,
        effResetFormat
      );
      syncRemainingMeter(
        refs.meterWk,
        refs.labelWk,
        refs.resetWk,
        refs.fillWk,
        hasWk,
        hasWk ? t(key('quotaWeekly'), { percent: fmtPct(pool.weeklyRemainingPct) }) : '',
        pool.weeklyRemainingPct,
        pool.weeklyResetTime,
        effResetFormat
      );
    },
  });
  patchAttr(container, 'hidden', pools.length === 0);
  return pools.length;
}

export function createAccountList({ getState, clearConfirmTarget, armOrRunConfirm, request, resolveActiveEmail }) {
  function createAccountCardDom(entry) {
    const emailEl = h('span', {
      className: 'settings-account-identity account-card-email',
      text: entry.email,
      title: entry.email,
    });
    const tierPill = h('span', { className: 'status-tag state-synced', hidden: true });
    const statePill = h('span', { className: 'status-tag', hidden: true });
  
    const captureBtn = h('button', {
      type: 'button',
      className: 'btn-ghost-sm',
      hidden: true,
      onClick: () => {
        clearConfirmTarget(false);
        void request('capture');
      },
    });
    const selectBtn = h('button', {
      type: 'button',
      className: 'btn-ghost-sm',
      hidden: true,
      onClick: () => {
        armOrRunConfirm('switch', entry.email, () => {
          const curActive = resolveActiveEmail();
          void request('switch', {
            email: entry.email,
            ...(curActive ? { activeEmail: curActive } : {}),
          });
        });
      },
    });
    const loadQuotaBtn = h(
      'button',
      {
        type: 'button',
        className: 'icon-btn settings-account-load-quota',
        hidden: true,
        onClick: () => {
          clearConfirmTarget(false);
          void request('quota', { email: entry.email, manual: true });
        },
      },
      [createSvgIcon('refresh', { size: 12 })]
    );
    const removeBtn = h(
      'button',
      {
        type: 'button',
        className: 'icon-btn slot-remove-btn settings-account-remove',
        hidden: true,
        onClick: () => {
          armOrRunConfirm('remove', entry.email, () => {
            void request('remove', { email: entry.email });
          });
        },
      },
      [createSvgIcon('close', { size: 12 })]
    );
    const removeConfirmBtn = h('button', {
      type: 'button',
      className: 'btn-ghost-sm btn-danger-confirm settings-account-remove-confirm',
      hidden: true,
      onClick: () => {
        armOrRunConfirm('remove', entry.email, () => {
          void request('remove', { email: entry.email });
        });
      },
    });
  
    const actionsWrap = h('div', { className: 'account-card-actions' }, [
      captureBtn,
      selectBtn,
      loadQuotaBtn,
      removeBtn,
      removeConfirmBtn,
    ]);
    const poolsWrap = h('div', { className: 'account-pools-stack' });
    const noteEl = h('div', { className: 'settings-action-desc account-card-note', hidden: true });
  
    const cardEl = h('section', { className: 'panel account-card' }, [
      h('div', { className: 'panel-header account-card-head' }, [
        h('div', { className: 'account-card-meta' }, [emailEl, tierPill, statePill]),
        actionsWrap,
      ]),
      poolsWrap,
      noteEl,
    ]);
    return {
      el: cardEl,
      refs: {
        cardEl,
        emailEl,
        tierPill,
        statePill,
        actionsWrap,
        captureBtn,
        selectBtn,
        loadQuotaBtn,
        removeBtn,
        removeConfirmBtn,
        poolsWrap,
        noteEl,
      },
    };
  }
  
  function updateAccountCardDom(row, entry, ctx) {
    const {
      selectedEmail,
      switchState,
      savedQuotas,
      quotaVisibleLoading,
      confirmTarget,
      supported,
      quotas,
      quotaErrors,
      quotaResetTimeFormat,
    } = getState();
    const addr = entry.email;
    const active = entry.isActive;
    const isSaved = entry.isSaved;
    const written = addr === selectedEmail && !active && switchState?.state === 'written';
    const cached = active ? null : savedQuotas.get(addr);
    const tierText = active
      ? ctx.activeTierBadge
      : cached?.tierName || cached?.tierId || cached?.planName
        ? formatAccountTierBadge({
            tierId: cached.tierId,
            tierName: cached.tierName,
            tierMultiplier: cached.tierMultiplier,
            planName: cached.planName,
          })
        : '';
    const isSpinning = !active && quotaVisibleLoading.has(addr);
    const canSwitch = !active && isSaved && ctx.riskAccepted;
    const armedSwitch = confirmTarget?.type === 'switch' && confirmTarget.key === addr;
    const armedRemove = confirmTarget?.type === 'remove' && confirmTarget.key === addr;
  
    patchClasses(row.cardEl, { 'is-active-account': active });
    patchText(row.emailEl, addr);
    patchAttr(row.emailEl, 'title', addr);
  
    patchText(row.tierPill, tierText);
    patchAttr(row.tierPill, 'hidden', !tierText);
  
    patchText(row.statePill, active ? t(key('active')) : written ? t(key('written')) : '');
    patchClasses(row.statePill, { 'state-warn': written && !active });
    patchAttr(row.statePill, 'hidden', !active && !written);
  
    const showCapture = active && !isSaved && ctx.riskAccepted && supported !== false;
    const showRemove = isSaved && ctx.riskAccepted;
    const showQuotaRefresh = !active && isSaved && ctx.riskAccepted;
    const hasAnyAction = showCapture || canSwitch || showQuotaRefresh || showRemove;
    patchAttr(row.actionsWrap, 'hidden', !hasAnyAction);
  
    patchText(row.captureBtn, t(key('capture')));
    patchAttr(row.captureBtn, 'hidden', !showCapture);
    patchAttr(row.captureBtn, 'disabled', !ctx.canWrite);
  
    patchText(row.selectBtn, t(key(armedSwitch ? 'switchConfirm' : 'switch')));
    patchAttr(row.selectBtn, 'title', t(key('switchHint')));
    patchClasses(row.selectBtn, {
      'settings-account-switch': canSwitch,
      'btn-danger-confirm': armedSwitch,
    });
    patchAttr(row.selectBtn, 'hidden', !canSwitch);
    patchAttr(row.selectBtn, 'disabled', !ctx.canWrite);
  
    patchAttr(row.loadQuotaBtn, 'title', t(key(isSpinning ? 'loadingQuota' : 'loadQuota')));
    patchAttr(row.loadQuotaBtn, 'aria-label', t(key('loadQuota')));
    patchClasses(row.loadQuotaBtn, { 'is-spinning': isSpinning });
    patchAttr(row.loadQuotaBtn, 'hidden', !showQuotaRefresh);
    patchAttr(row.loadQuotaBtn, 'disabled', !ctx.canWrite || isSpinning);
  
    patchAttr(row.removeBtn, 'title', t(key('remove')));
    patchAttr(row.removeBtn, 'aria-label', t(key('remove')));
    patchAttr(row.removeBtn, 'hidden', !showRemove || armedRemove);
    patchAttr(row.removeBtn, 'disabled', !ctx.canWrite);
  
    patchText(row.removeConfirmBtn, t(key('removeConfirm')));
    patchAttr(row.removeConfirmBtn, 'hidden', !showRemove || !armedRemove);
    patchAttr(row.removeConfirmBtn, 'disabled', !ctx.canWrite);
  
    const displayedPools = active ? quotas?.pools || [] : cached?.pools || [];
    const poolCount = renderQuotaRows(row.poolsWrap, displayedPools, quotaResetTimeFormat);
    const quotaError = active ? '' : quotaErrors.get(addr);
  
    let noteText = '';
    if (quotaError) {
      noteText = t(key(quotaError));
    } else if (active && poolCount > 0 && quotas?.meta?.isStale) {
      noteText = t(key('quotaStale'));
    } else if (active && poolCount === 0) {
      noteText = t(key('noQuota'));
    } else if (!active && cached && poolCount === 0) {
      noteText = t(key('emptyCredentialQuota'));
    }
    patchText(row.noteEl, noteText);
    patchClasses(row.noteEl, { 'is-error': Boolean(quotaError) });
    patchAttr(row.noteEl, 'hidden', !noteText);
  }
  
    return { createRow: createAccountCardDom, updateRow: updateAccountCardDom };
}
