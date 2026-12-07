/**
 * @fileoverview Standalone decoupled Session Used Quota Widget (`SessionUsedQuotaWidget.js`).
 * Displays quota consumed per quota pool by the active session (including subagents)
 * strictly within the current 5h/weekly reset windows (Semantic A), omitting any unused quota groups.
 */

import { defineComponent } from '../../core/component.js';
import {
  applyStageColorVars,
  h,
  patchAttr,
  patchClasses,
  patchKeyedList,
  patchStyleVar,
  patchText,
} from '../../core/domPatch.js';
import {
  formatSecondaryCostApprox,
  formatTokens,
  formatUsd,
  resolveMetricStageStyle,
} from '../../core/formatters.js';
import { createHoverPopover } from '../ui/HoverPopover.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { normalizeDisplayCurrency } from '../../../shared/currency-catalog.mjs';
import { createPoolQuotaRow } from './QuotaPoolsWidget.js';

const usedQuotaHoverMetaMap = new WeakMap();

/**
 * 构建当前会话「已使用额度」展示项列表（仅包含本会话实际调用过的配额分组，未使用的分组绝不列出）。
 *
 * @param {object|null|undefined} sessionUsed
 * @param {{ settings?: object|null, displayCurrency?: string, fxStatus?: object|null }} [options]
 * @returns {Array<object>}
 */
export function buildSessionUsedQuotaItems(
  sessionUsed,
  { settings = null, displayCurrency = 'auto', fxStatus = null } = {}
) {
  const rawPools = Array.isArray(sessionUsed?.pools) ? sessionUsed.pools : [];
  return rawPools
    .filter((p) => Number(p?.calls || 0) > 0 || Number(p?.totalTokens || 0) > 0)
    .map((p) => ({
      key: p.poolKey || p.family || p.poolLabel || 'Other',
      poolLabel: p.poolLabel || p.family || p.poolKey || 'Other',
      poolData: p,
      settings,
      displayCurrency: normalizeDisplayCurrency(displayCurrency),
      fxStatus,
    }));
}

function formatUsedQuotaPctLabel(pct, source, observedPct) {
  if (pct == null || !Number.isFinite(Number(pct))) {
    return t('usedQuota.pctUntracked');
  }
  const num = Number(pct);
  if (source === 'observed') return t('usedQuota.pctObserved', { pct: num.toFixed(1) });
  if (source === 'mixed') {
    return t('usedQuota.pctMixed', {
      pct: num.toFixed(1),
      obs: Number(observedPct || 0).toFixed(1),
    });
  }
  if (source === 'estimated') return t('usedQuota.pctEstimated', { pct: num.toFixed(1) });
  return t('usedQuota.pctUsed', { pct: num.toFixed(1) });
}

function clearOverlayFillBar(el, cssVar = '--fill-w') {
  if (!el) return;
  el.hidden = true;
  patchAttr(el, 'hidden', true);
  patchClasses(el, { 'is-active': false, 'has-sep': false });
  patchStyleVar(el, cssVar, '0%');
}

function hideElement(el) {
  if (!el) return;
  el.hidden = true;
  patchAttr(el, 'hidden', true);
}

function applyUsedQuotaStageStyle(fillEl, hasPct, pctVal, barPct, settings) {
  if (!fillEl) return;
  const stage = hasPct ? resolveMetricStageStyle('quota', pctVal, settings) : null;
  const stageTone = stage?.toneClass || '';
  const customHex = stage?.customHex || '';
  patchClasses(fillEl, {
    'is-active': barPct > 0,
    'tone-good': stageTone === 'tone-good',
    'tone-info': stageTone === 'tone-info',
    'tone-warn': stageTone === 'tone-warn',
    'tone-danger': stageTone === 'tone-danger',
    'tone-accent': stageTone === 'tone-accent',
    'tone-violet': stageTone === 'tone-violet',
    'tone-rose': stageTone === 'tone-rose',
  });
  applyStageColorVars(fillEl, customHex);
}

function buildUsedQuotaHoverNodes(meta) {
  if (!meta) return null;
  const tipText = t('usedQuota.poolTooltip', {
    pool: meta.poolLabel,
    calls: meta.calls,
    tok: formatTokens(meta.totalTok),
    cost: formatUsd(meta.costUsd),
  });
  const lines = String(tipText || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const nodes = lines.map((line, i) =>
    h('div', {
      className: i === 0 ? 'quota-seg-tip-line' : 'quota-seg-tip-sub',
      text: line,
    })
  );
  if (meta.costUsd != null && Number.isFinite(Number(meta.costUsd)) && Number(meta.costUsd) > 0) {
    const secStr = formatSecondaryCostApprox(Number(meta.costUsd), {
      displayCurrency: meta.displayCurrency || 'auto',
      fxStatus: meta.fxStatus || null,
    });
    if (secStr) {
      nodes.splice(
        1,
        0,
        h('div', {
          className: 'quota-seg-tip-sub text-mono',
          text: `${formatUsd(meta.costUsd)} · ${secStr}`,
        })
      );
    }
  }
  return nodes;
}

/**
 * 同步当前会话在单个已使用配额池中的 5h 与每周消耗进度条（严格当期窗口口径，语义 A）。
 */
export function syncUsedPoolQuotaRow(refs, item, idx, rowEl) {
  const { poolData, poolLabel, settings = null, displayCurrency = 'auto', fxStatus = null } = item;
  patchClasses(rowEl, {
    'quota-pool-row': true,
    'has-divider': idx > 0,
  });

  const has5h = Boolean(poolData?.has5h);
  const hasWk = Boolean(poolData?.hasWeekly);
  const show5h = has5h;
  const showWk = hasWk || !has5h;

  refs.row5h.hidden = !show5h;
  patchAttr(refs.row5h, 'hidden', !show5h);
  refs.rowWk.hidden = !showWk;
  patchAttr(refs.rowWk, 'hidden', !showWk);
  hideElement(refs.poolTitleEl);
  hideElement(refs.usage5h);
  hideElement(refs.usageWk);
  hideElement(refs.pace5h);
  hideElement(refs.paceWk);
  hideElement(refs.ringRow5h);
  hideElement(refs.ringRowWk);
  clearOverlayFillBar(refs.fillSafety5h, '--safety-w');
  clearOverlayFillBar(refs.fillExternal5h, '--external-w');
  clearOverlayFillBar(refs.fillReserved5h, '--reserved-w');
  clearOverlayFillBar(refs.fillSafetyWk, '--safety-w');
  clearOverlayFillBar(refs.fillExternalWk, '--external-w');
  clearOverlayFillBar(refs.fillReservedWk, '--reserved-w');

  const calls = Number(poolData?.calls || 0);
  const totalTok = Number(poolData?.totalTokens || 0);
  const costUsd =
    poolData?.unpricedCalls > 0 && Number(poolData?.costUsd || 0) === 0
      ? null
      : (poolData?.costUsd ?? 0);

  patchAttr(rowEl, 'title', null);
  usedQuotaHoverMetaMap.set(rowEl, {
    poolLabel,
    calls,
    totalTok,
    costUsd,
    displayCurrency,
    fxStatus,
  });

  if (show5h) {
    const pct5hRaw = poolData?.used5hPct;
    const hasPct5h = pct5hRaw != null && Number.isFinite(Number(pct5hRaw));
    const pct5hVal = hasPct5h ? Math.max(0, Number(pct5hRaw)) : 0;
    const pctText5h = formatUsedQuotaPctLabel(
      pct5hRaw,
      poolData?.source5h,
      poolData?.observed5hPct
    );
    const calls5h = Number(poolData?.win5hCalls || 0);
    const tok5h = Number(poolData?.win5hTokens || 0);
    const cost5h =
      calls5h > 0
        ? poolData?.unpricedCalls > 0 &&
          Number(poolData?.win5hCostUsd || 0) === 0 &&
          Number(poolData?.costUsd || 0) === 0
          ? null
          : (poolData?.win5hCostUsd ?? 0)
        : 0;

    patchText(refs.title5h, t('usedQuota.win5hTitle', { pool: poolLabel }));
    patchText(
      refs.meta5h,
      hasWk
        ? `${pctText5h} · ${formatTokens(tok5h)} (${formatUsd(cost5h)})`
        : `${pctText5h} · ${formatTokens(tok5h)} (${formatUsd(cost5h)}) · ${t('usedQuota.callsInline', { calls: calls5h })}`
    );
    const bar5hPct = hasPct5h && pct5hVal > 0 ? Math.min(100, Math.max(1.2, pct5hVal)) : 0;
    patchStyleVar(refs.fill5h, '--fill-w', `${bar5hPct}%`);
    applyUsedQuotaStageStyle(refs.fill5h, hasPct5h, pct5hVal, bar5hPct, settings);
  }

  if (showWk) {
    const isOfflineFallback = !has5h && !hasWk;
    const pctWkRaw = poolData?.usedWeeklyPct;
    const hasPctWk = pctWkRaw != null && Number.isFinite(Number(pctWkRaw));
    const pctWkVal = hasPctWk ? Math.max(0, Number(pctWkRaw)) : 0;
    const pctTextWk = isOfflineFallback
      ? t('usedQuota.pctNoCycle')
      : formatUsedQuotaPctLabel(pctWkRaw, poolData?.sourceWeekly, poolData?.observedWeeklyPct);
    const callsWk = isOfflineFallback ? calls : Number(poolData?.winWeeklyCalls || 0);
    const tokWk = isOfflineFallback ? totalTok : Number(poolData?.winWeeklyTokens || 0);
    const costWk = isOfflineFallback
      ? costUsd
      : callsWk > 0
        ? poolData?.unpricedCalls > 0 &&
          Number(poolData?.winWeeklyCostUsd || 0) === 0 &&
          Number(poolData?.costUsd || 0) === 0
          ? null
          : (poolData?.winWeeklyCostUsd ?? 0)
        : 0;

    patchText(
      refs.titleWk,
      isOfflineFallback
        ? t('usedQuota.winFallbackTitle', { pool: poolLabel })
        : t('usedQuota.winWkTitle', { pool: poolLabel })
    );
    patchText(
      refs.metaWk,
      `${pctTextWk} · ${formatTokens(tokWk)} (${formatUsd(costWk)}) · ${t('usedQuota.callsInline', { calls: callsWk })}`
    );
    const barWkPct = hasPctWk && pctWkVal > 0 ? Math.min(100, Math.max(1.2, pctWkVal)) : 0;
    patchStyleVar(refs.fillWk, '--fill-w', `${barWkPct}%`);
    applyUsedQuotaStageStyle(refs.fillWk, hasPctWk, pctWkVal, barWkPct, settings);
  }
}

export function usedQuotaPoolRowSig(item, idx) {
  const p = item.poolData || {};
  const quotaStageSig = JSON.stringify(item.settings?.metricStageRules?.quota || null);
  return `${getEffectiveLocale()}:${idx}:${item.key}:${item.poolLabel}:${item.displayCurrency || 'auto'}:${quotaStageSig}:${p.calls}:${p.totalTokens}:${p.costUsd}:${p.unpricedCalls}:${Boolean(p.has5h)}:${Boolean(p.hasWeekly)}:${p.used5hPct}:${p.observed5hPct}:${p.source5h}:${p.win5hTokens}:${p.win5hCostUsd}:${p.win5hCalls}:${p.usedWeeklyPct}:${p.observedWeeklyPct}:${p.sourceWeekly}:${p.winWeeklyTokens}:${p.winWeeklyCostUsd}:${p.winWeeklyCalls}`;
}

export const SessionUsedQuotaWidget = defineComponent({
  name: 'SessionUsedQuotaWidget',
  setup({ props, onCleanup }) {
    const compactHover = Boolean(props.compactHover);
    const enableRichHover = !compactHover || Boolean(props.hoverInteractive);
    const titleTextEl = h('span', { text: t('module.used_quotas') });
    const usedMetaBadge = h('span', {
      className: 'panel-meta',
      text: t('usedQuota.metaBadge', { count: 0 }),
    });
    const usedEmptyEl = h('div', {
      className: 'text-muted used-quota-empty',
      text: t('usedQuota.empty'),
    });
    const usedPoolsListEl = h(
      'div',
      compactHover
        ? { className: 'wm-hover-quota-pools', hidden: true }
        : { className: 'quota-pools-list', hidden: true }
    );
    const usedFootLeft = h('span', {
      className: 'text-muted',
      text: t('usedQuota.footTotal', { tok: '0', cost: '$0.00' }),
    });
    const usedFootRight = h('span', {
      className: 'text-muted',
      text: t('usedQuota.footCalls', { calls: 0 }),
    });

    let panel = null;
    const hoverPopover = enableRichHover
      ? createHoverPopover({
          getHostEl: () => panel,
          className: 'quota-hover-popover',
          onCleanup,
        })
      : null;

    const showPoolHoverForEl = (rowEl, ev = null) => {
      if (!hoverPopover || !rowEl) return;
      const meta = usedQuotaHoverMetaMap.get(rowEl);
      const nodes = buildUsedQuotaHoverNodes(meta);
      if (!nodes) {
        hoverPopover.hide();
        return;
      }
      const pointerX = Number.isFinite(Number(ev?.clientX)) ? Number(ev.clientX) : null;
      hoverPopover.show({
        anchorEl: rowEl,
        contentNodes: nodes,
        interactive: false,
        pointerX,
        preferAbove: true,
        align: 'center',
        gap: 6,
      });
    };

    const createRowBound = () => {
      const row = createPoolQuotaRow();
      if (hoverPopover && row?.el) {
        row.el.addEventListener?.('mouseenter', (ev) => showPoolHoverForEl(row.el, ev));
        row.el.addEventListener?.('mouseleave', () => {
          if (hoverPopover.getAnchorEl() === row.el) {
            hoverPopover.hide();
          }
        });
      }
      return row;
    };

    const panelChildren = [
      h('div', { className: 'panel-header' }, [
        h('span', { className: 'panel-title' }, [
          createSvgIcon('pulse', { size: 13 }),
          titleTextEl,
        ]),
        usedMetaBadge,
      ]),
      usedEmptyEl,
      usedPoolsListEl,
      h(
        'div',
        {
          className: compactHover
            ? 'panel-header wm-hover-quota-foot quota-card-foot'
            : 'panel-header quota-card-foot used-quota-foot',
        },
        [usedFootLeft, usedFootRight]
      ),
    ];
    if (hoverPopover) {
      panelChildren.push(hoverPopover.el);
    }

    panel = h('section', { className: 'panel quota-panel used-quota-panel' }, panelChildren);

    function update({ data } = {}) {
      patchText(titleTextEl, t('module.used_quotas'));
      patchText(usedEmptyEl, t('usedQuota.empty'));
      if (!data) {
        hoverPopover?.hide();
        return;
      }

      const quotas = data.quotas || {};
      const active = data.activeConversation || {};
      const hasSubagents = Boolean(active.hasSubagents);
      const sessionUsed = quotas.sessionUsed || {};
      const displayCurrency = normalizeDisplayCurrency(data.settings?.displayCurrency);
      const usedPoolItems = buildSessionUsedQuotaItems(sessionUsed, {
        settings: data.settings || null,
        displayCurrency,
        fxStatus: data.fxStatus || null,
      });
      const hasUsedPools = usedPoolItems.length > 0;

      patchAttr(usedEmptyEl, 'hidden', hasUsedPools);
      patchAttr(usedPoolsListEl, 'hidden', !hasUsedPools);
      patchText(
        usedMetaBadge,
        hasUsedPools && hasSubagents
          ? t('usedQuota.metaWithSubs', { count: usedPoolItems.length })
          : t('usedQuota.metaBadge', { count: usedPoolItems.length })
      );

      patchKeyedList(usedPoolsListEl, usedPoolItems, {
        keyFn: (item) => item.key,
        sigFn: usedQuotaPoolRowSig,
        createRow: createRowBound,
        updateRow: syncUsedPoolQuotaRow,
      });

      if (hoverPopover?.isOpen()) {
        const activeAnchor = hoverPopover.getAnchorEl();
        if (activeAnchor && usedPoolsListEl.contains?.(activeAnchor)) {
          showPoolHoverForEl(activeAnchor);
        } else {
          hoverPopover.hide();
        }
      }

      const usedTotalTok =
        Number(sessionUsed.totalTokens || 0) + Number(sessionUsed.unknownPoolTokens || 0);
      const usedTotalCalls =
        Number(sessionUsed.totalCalls || 0) + Number(sessionUsed.unknownPoolCalls || 0);
      const usedTotalCost = active.sessionCostUsd ?? sessionUsed.totalCostUsd ?? 0;

      patchText(
        usedFootLeft,
        t('usedQuota.footTotal', {
          tok: formatTokens(usedTotalTok),
          cost: formatUsd(usedTotalCost),
        })
      );
      patchText(
        usedFootRight,
        sessionUsed.unknownPoolCalls > 0
          ? t('usedQuota.footCallsUnknown', {
              calls: usedTotalCalls,
              unk: sessionUsed.unknownPoolCalls,
            })
          : hasSubagents
            ? t('usedQuota.footCallsSub', { calls: usedTotalCalls })
            : t('usedQuota.footCalls', { calls: usedTotalCalls })
      );
    }

    return {
      el: panel,
      refs: {
        update,
        usedPoolsListEl,
        ...(hoverPopover ? { hoverPopoverEl: hoverPopover.el } : {}),
      },
    };
  },
});
