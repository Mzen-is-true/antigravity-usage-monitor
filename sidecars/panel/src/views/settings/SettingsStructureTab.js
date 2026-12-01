/**
 * @fileoverview Preferences Tab 2: `SettingsStructureTab.js` ("结构").
 * Organizes the 4 structure settings panes under a dedicated 3rd-level menu bar,
 * renders live 1:1 previews powered by the decoupled real UI components
 * (`CapsuleBarWidget`, `createDynamicWidgetHost` in `hover` / `overview` modes,
 * `StepTableWidget`, and CLI statusline preview) with pure-canvas direct editing:
 * drag to reorder, corner-drag to resize Bento cards, light-click any item to
 * open the shared `CanvasSlotMenu` (replace, swap, or remove), and dashed `+`
 * add slots whenever more items can be added.
 */

import { defineComponent } from '../../core/component.js';
import {
  areSlotListsEqual,
  createClickSuppressor,
  createDropSettleAnimator,
  h,
  patchAttr,
  patchClasses,
  patchKeyedList,
  patchStyleVar,
  patchText,
  startLinearDragReorder,
} from '../../core/domPatch.js';
import { formatMetric, formatTokens, formatUsd } from '../../core/formatters.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import {
  getCapsuleMetricOptions,
  getOverviewMetricOptions,
  hasArgonWeeklyQuotaPool,
  resolveSpecificQuotaSlotSummary,
} from '../../registries/metricRegistry.js';
import { getStepColumnOptions } from '../../registries/stepColumnRegistry.js';
import {
  OVERVIEW_WIDGET_KEYS,
  createDynamicWidgetHost,
  getOverviewModuleOptions,
} from '../../registries/widgetRegistry.js';
import {
  DEFAULT_CLIENT_CONTEXT_AGENT_MODE,
  DEFAULT_CLIENT_HOVER_METRICS,
  DEFAULT_CLIENT_HOVER_METRIC_ROWS,
  DEFAULT_CLIENT_HOVER_METRIC_SIZES,
  DEFAULT_CLIENT_HOVER_METRIC_TEXT_MODE,
  DEFAULT_CLIENT_HOVER_MODULES,
  DEFAULT_CLIENT_HOVER_SYNC_OVERVIEW_METRICS,
  DEFAULT_CLIENT_OVERVIEW_METRICS,
  DEFAULT_CLIENT_OVERVIEW_METRIC_ROWS,
  DEFAULT_CLIENT_OVERVIEW_METRIC_SIZES,
  DEFAULT_CLIENT_OVERVIEW_METRIC_TEXT_MODE,
  DEFAULT_CLIENT_OVERVIEW_MODULES,
  DEFAULT_CLIENT_POPOVER_WIDTH,
  DEFAULT_CLIENT_QUOTA_DISPLAY_MODE,
  DEFAULT_CLIENT_STEP_COLUMNS,
  DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT,
  DEFAULT_CLIENT_TOPBAR_MULTI_SESSION_MODE,
  DEFAULT_CLIENT_TOPBAR_SLOTS,
  MAX_CLIENT_OVERVIEW_METRICS,
  MAX_CLIENT_POPOVER_WIDTH,
  MIN_CLIENT_POPOVER_WIDTH,
  deriveClientMetricCardStyle,
  isClientTopbarMultiSessionVisible,
  normalizeClientCliStatusLineSlots,
  normalizeClientContextAgentMode,
  normalizeClientHoverMetricRows,
  normalizeClientHoverMetricSizes,
  normalizeClientHoverMetricTextMode,
  normalizeClientHoverMetrics,
  normalizeClientHoverModules,
  normalizeClientHoverSyncOverviewMetrics,
  normalizeClientOverviewMetricRows,
  normalizeClientOverviewMetricSizes,
  normalizeClientOverviewMetricTextMode,
  normalizeClientOverviewMetrics,
  normalizeClientOverviewModules,
  normalizeClientPopoverWidth,
  normalizeClientPopoverWidthMode,
  normalizeClientQuotaDisplayMode,
  normalizeClientStepColumns,
  normalizeClientStepTokenComboFormat,
  normalizeClientTopbarMultiSessionMode,
  normalizeClientTopbarSlots,
  normalizeClientVsCodeMountMode,
  normalizeClientWindowMountMode,
  packClientMetricBentoLayout,
  resolveEffectiveClientCliStatusLineSlots,
  resolveOverlayCtxInspectorAgentId,
  resolveScopedConversation,
  saveSettingsPatch,
  triggerCliStatusLineAction,
} from '../../store/telemetryStore.js';
import { getVisibleMonitorView, uiStore } from '../../store/uiStore.js';
import {
  isForceTopbarOverlay,
  isVsCodeExtensionHost,
} from '../../../shared/window-bridge-protocol.mjs';
import { BridgeStatusNotice } from '../../components/settings/BridgeStatusNotice.js';
import {
  CanvasSlotMenu,
  applyCanvasSlotSelection,
} from '../../components/settings/CanvasSlotMenu.js';
import { CollapsibleSection } from '../../components/settings/CollapsibleSection.js';
import { buildStructurePreviewTelemetry } from '../../components/settings/structurePreviewMock.js';
import { CustomNumberInput } from '../../components/ui/CustomNumberInput.js';
import { CustomSelect } from '../../components/ui/CustomSelect.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch.js';
import {
  CapsuleBarWidget,
  buildCapsuleSlotContext,
} from '../../components/widgets/CapsuleBarWidget.js';
import { StepTableWidget } from '../../components/widgets/StepTableWidget.js';

const STRUCTURE_THIRD_TABS = Object.freeze([
  { key: 'mount', icon: 'dock', labelKey: 'settings.str.tabMount' },
  { key: 'hover', icon: 'layers', labelKey: 'settings.str.tabHover' },
  { key: 'overview', icon: 'pulse', labelKey: 'settings.str.tabOverview' },
  { key: 'steps', icon: 'table', labelKey: 'settings.str.tabSteps' },
]);

function normalizeStructureTabKey(raw) {
  const k = String(raw || '').trim();
  return k === 'hover' || k === 'overview' || k === 'steps' ? k : 'mount';
}

function getMountModeOptions() {
  if (isVsCodeExtensionHost()) {
    const lockedTopbar = isForceTopbarOverlay();
    return [
      {
        value: 'composer',
        label: t('settings.str.mountVsCodeComposer'),
        disabled: lockedTopbar,
      },
      { value: 'dual', label: t('settings.str.mountVsCodeTopbar') },
    ];
  }
  return [
    { value: 'dual', label: t('settings.str.mountDual') },
    { value: 'composer', label: t('settings.str.mountComposer') },
    { value: 'sidebar', label: t('settings.str.mountSidebar') },
  ];
}

function getPopoverWidthModeOptions() {
  return [
    { value: 'auto', label: t('settings.str.popoverWidthAuto') },
    { value: 'custom', label: t('settings.str.popoverWidthCustom') },
  ];
}

function getContextAgentModeOptions() {
  return [
    { value: 'main', label: t('settings.str.contextAgentMain') },
    { value: 'auto', label: t('settings.str.contextAgentAuto') },
  ];
}

function getMultiSessionModeOptions() {
  return [
    { value: 'show', label: t('settings.str.show') },
    { value: 'running_only', label: t('settings.str.runningOnly') },
    { value: 'hide', label: t('settings.str.hide') },
  ];
}

function getMetricRowsOptions() {
  return [
    { value: '1', label: t('settings.str.metricRows1') },
    { value: '2', label: t('settings.str.metricRows2') },
  ];
}

function getMetricTextModeOptions() {
  return [
    { value: 'both', label: t('settings.str.metricTextBoth') },
    { value: 'title', label: t('settings.str.metricTextTitle') },
    { value: 'sub', label: t('settings.str.metricTextSub') },
    { value: 'none', label: t('settings.str.metricTextNone') },
  ];
}

function getQuotaDisplayModeOptions() {
  return [
    { value: 'used', label: t('settings.str.quotaDisplayUsed') },
    { value: 'remaining', label: t('settings.str.quotaDisplayRemaining') },
  ];
}

function isSameList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isSameSizeMap(a, b) {
  const left = a && typeof a === 'object' ? a : {};
  const right = b && typeof b === 'object' ? b : {};
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (const k of keys) {
    if (left[k] !== right[k]) return false;
  }
  return true;
}

function hasUnusedOption(items, options) {
  const used = new Set(Array.isArray(items) ? items : []);
  return (Array.isArray(options) ? options : []).some((opt) => !opt.disabled && !used.has(opt.value));
}

function createCanvasAddSlot({ dataTarget = '', className = '', onClick }) {
  const iconEl = createSvgIcon('plus', { size: 13, className: 'canvas-add-plus' });
  const labelEl = h('span', { className: 'canvas-add-label', hidden: true, text: '' });
  const btn = h(
    'button',
    {
      type: 'button',
      className: `canvas-add-slot${className ? ` ${className}` : ''}`,
      'data-canvas-add': dataTarget,
      hidden: true,
      onClick: (e) => {
        e?.stopPropagation?.();
        onClick?.(btn);
      },
    },
    [iconEl, labelEl]
  );
  return {
    el: btn,
    setState({ visible = false, ariaLabel = '', label = '', emptyState = false } = {}) {
      patchAttr(btn, 'hidden', !visible);
      patchAttr(btn, 'aria-label', ariaLabel || label || null);
      patchAttr(btn, 'title', ariaLabel || label || null);
      patchText(labelEl, label || '');
      patchAttr(labelEl, 'hidden', !label);
      patchClasses(btn, {
        'has-label': Boolean(label),
        'is-empty-state': Boolean(emptyState),
      });
    },
  };
}

function createMetricOverflowStrip({ dataTarget = '', onClickChip }) {
  const tagEl = h('span', {
    className: 'canvas-overflow-tag',
    text: t('settings.str.metricOverflowTag'),
  });
  const chipsWrapEl = h('div', { className: 'canvas-overflow-chips' });
  const stripEl = h(
    'div',
    {
      className: 'canvas-overflow-strip',
      'data-overflow-strip': dataTarget,
      hidden: true,
    },
    [tagEl, chipsWrapEl]
  );

  function update({ visible = false, overflowKeys = [], options = [] } = {}) {
    const keys = visible && Array.isArray(overflowKeys) ? overflowKeys : [];
    patchAttr(stripEl, 'hidden', keys.length === 0);
    if (keys.length === 0) return;
    patchText(tagEl, t('settings.str.metricOverflowTag'));
    const labelByKey = new Map((options || []).map((opt) => [opt.value, opt.label]));
    const chipHint = t('settings.str.canvasOverflowChipHint');
    patchKeyedList(chipsWrapEl, keys, {
      keyFn: (k) => k,
      sigFn: (k) => `${k}:${labelByKey.get(k) || k}:${chipHint}`,
      createRow: (k) => {
        const textSpan = h('span', { text: labelByKey.get(k) || k });
        const chipBtn = h(
          'button',
          {
            type: 'button',
            className: 'canvas-overflow-chip',
            'data-metric-key': k,
            onClick: (e) => {
              e?.stopPropagation?.();
              const curKey = chipBtn.getAttribute('data-metric-key') || k;
              onClickChip?.(curKey, chipBtn);
            },
          },
          [textSpan]
        );
        return { el: chipBtn, refs: { chipBtn, textSpan } };
      },
      updateRow: (refs, k) => {
        patchAttr(refs.chipBtn, 'data-metric-key', k);
        patchAttr(refs.chipBtn, 'title', chipHint);
        patchText(refs.textSpan, labelByKey.get(k) || k);
      },
    });
  }

  return { el: stripEl, update };
}

function formatCliPreviewSlot(slotKey, slotCtx) {
  const safeCtx = slotCtx || {};
  const quotas = safeCtx.quotas || {};
  const wkCompact = t('fmt.weekCompact');
  const quotaPct = (key, fallback) => {
    const summary = resolveSpecificQuotaSlotSummary(quotas, key);
    return summary && Number.isFinite(summary.roundedPct) ? summary.roundedPct : fallback;
  };
  switch (slotKey) {
    case 'tps': {
      const val = Number.isFinite(Number(safeCtx.tps)) ? Number(safeCtx.tps).toFixed(1) : '68.4';
      return { prefix: '', text: `${val} t/s`, tone: 'good', pillPct: null };
    }
    case 'avg_tps': {
      const val = Number.isFinite(Number(safeCtx.avgTps)) ? Number(safeCtx.avgTps).toFixed(1) : '59.6';
      return {
        prefix: '',
        text: t('fmt.cliAvg', { val }),
        tone: 'info',
        pillPct: null,
      };
    }
    case 'ttft': {
      const val = Number.isFinite(Number(safeCtx.ttft)) ? formatMetric(Number(safeCtx.ttft), 's') : '1.1s';
      return { prefix: '', text: val, tone: 'good', pillPct: null };
    }
    case 'cost': {
      const num = Number.isFinite(Number(safeCtx.stepCost)) ? Number(safeCtx.stepCost) : 0.042;
      return { prefix: '', text: `$${num.toFixed(3)}`, tone: 'normal', pillPct: null };
    }
    case 'session_cost': {
      const num = Number.isFinite(Number(safeCtx.sessionCost)) ? Number(safeCtx.sessionCost) : 1.28;
      return { prefix: '', text: formatUsd(num), tone: 'normal', pillPct: null };
    }
    case 'cache_hit': {
      const pct = Number.isFinite(Number(safeCtx.cacheHitPct))
        ? Math.round(Number(safeCtx.cacheHitPct))
        : 95;
      return {
        prefix: '',
        text: t('fmt.cliCache', { pct }),
        tone: 'good',
        pillPct: null,
      };
    }
    case 'session_tokens': {
      const tokStr = Number.isFinite(Number(safeCtx.sessionTokens))
        ? formatTokens(Number(safeCtx.sessionTokens))
        : '1.8M';
      return { prefix: '', text: `${tokStr} tok`, tone: 'muted', pillPct: null };
    }
    case 'quota_auto': {
      const pct = quotaPct('quota_auto', 64);
      return {
        prefix: t('fmt.cliQuotaAuto'),
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'gemini_5h': {
      const pct = quotaPct('gemini_5h', 64);
      return {
        prefix: 'G5h ',
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'gemini_weekly': {
      const pct = quotaPct('gemini_weekly', 52);
      return {
        prefix: `G${wkCompact} `,
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'argon_weekly': {
      const pct = quotaPct('argon_weekly', 42);
      return {
        prefix: `A${wkCompact} `,
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'claude_5h': {
      const pct = quotaPct('claude_5h', 32);
      return {
        prefix: 'C5h ',
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'claude_weekly': {
      const pct = quotaPct('claude_weekly', 59);
      return {
        prefix: `C${wkCompact} `,
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'context':
    default: {
      const pct = Number.isFinite(Number(safeCtx.usedPct))
        ? Math.round(Number(safeCtx.usedPct))
        : 56;
      return {
        prefix: t('fmt.cliCtx'),
        text: `${pct}%`,
        tone: 'accent',
        pillPct: pct,
      };
    }
  }
}

export const SettingsStructureTab = defineComponent({
  name: 'SettingsStructureTab',
  setup({ props, onCleanup }) {
    let activeThirdTab = normalizeStructureTabKey(uiStore.getState().settingsStructureTab);
    let draftWindowMountMode = isVsCodeExtensionHost()
      ? isForceTopbarOverlay()
        ? 'dual'
        : 'composer'
      : 'dual';
    let draftPopoverWidthMode = 'auto';
    let draftPopoverWidth = DEFAULT_CLIENT_POPOVER_WIDTH;
    let draftEnableCliStatusLine = true;
    let draftCliStatusLineSlots = null;
    let draftTopbarMultiSessionMode = DEFAULT_CLIENT_TOPBAR_MULTI_SESSION_MODE;
    let draftContextAgentMode = DEFAULT_CLIENT_CONTEXT_AGENT_MODE;
    let draftTopbarSlots = [...DEFAULT_CLIENT_TOPBAR_SLOTS];
    let draftHoverModules = [...DEFAULT_CLIENT_HOVER_MODULES];
    let draftHoverSyncOverview = DEFAULT_CLIENT_HOVER_SYNC_OVERVIEW_METRICS;
    let draftHoverMetricRows = DEFAULT_CLIENT_HOVER_METRIC_ROWS;
    let draftHoverMetricSizes = { ...DEFAULT_CLIENT_HOVER_METRIC_SIZES };
    let draftHoverMetricTextMode = DEFAULT_CLIENT_HOVER_METRIC_TEXT_MODE;
    let draftHoverMetrics = [...DEFAULT_CLIENT_HOVER_METRICS];
    let draftOverviewModules = [...DEFAULT_CLIENT_OVERVIEW_MODULES];
    let draftOverviewMetricRows = DEFAULT_CLIENT_OVERVIEW_METRIC_ROWS;
    let draftOverviewMetricSizes = { ...DEFAULT_CLIENT_OVERVIEW_METRIC_SIZES };
    let draftOverviewMetricTextMode = DEFAULT_CLIENT_OVERVIEW_METRIC_TEXT_MODE;
    let draftOverviewMetrics = [...DEFAULT_CLIENT_OVERVIEW_METRICS];
    let draftQuotaDisplayMode = DEFAULT_CLIENT_QUOTA_DISPLAY_MODE;
    let draftShowStepTurnRail = false;
    let draftShowStepAgentBadge = true;
    let draftShowStepSpeedColor = false;
    let draftShowStepFilterToolbar = false;
    let draftShowStepSafetyReview = false;
    let draftStepTokenComboFormat = DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT;
    let rawStepTokenComboText = DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT;
    let draftStepColumns = [...DEFAULT_CLIENT_STEP_COLUMNS];
    let latestSettings = null;
    let latestWindowBridge = null;
    let latestCliStatusLine = null;
    let latestHostPlatform = 'win32';
    let latestQuotas = null;

    let rootEl = null;
    const canvasMenu = CanvasSlotMenu({
      getHostEl: () => rootEl,
    });
    const closeCanvasMenu = () => canvasMenu.close();

    function getEffectiveDraftCliSlots() {
      return resolveEffectiveClientCliStatusLineSlots({
        cliStatusLineSlots: draftCliStatusLineSlots,
        topbarCapsuleSlots: draftTopbarSlots,
      });
    }

    function isStructureVisible() {
      const st = uiStore.getState();
      return getVisibleMonitorView(st) === 'settings' && st.settingsSubTab === 'structure';
    }

    function buildDraftTelemetry() {
      const effectiveCliSlots = getEffectiveDraftCliSlots();
      const includeArgonPool =
        hasArgonWeeklyQuotaPool(latestQuotas) ||
        draftTopbarSlots.includes('argon_weekly') ||
        effectiveCliSlots.includes('argon_weekly');
      const hoverStyle = deriveClientMetricCardStyle(
        draftHoverMetricRows,
        draftHoverMetrics,
        draftHoverMetricSizes
      );
      const overviewStyle = deriveClientMetricCardStyle(
        draftOverviewMetricRows,
        draftOverviewMetrics,
        draftOverviewMetricSizes
      );
      const vsCodeHost = isVsCodeExtensionHost();
      return buildStructurePreviewTelemetry(
        latestSettings,
        {
          ...(vsCodeHost
            ? { vsCodeMountMode: normalizeClientVsCodeMountMode(draftWindowMountMode) }
            : {
                windowMountMode: draftWindowMountMode,
                enableWindowOverlay: draftWindowMountMode !== 'sidebar',
              }),
          popoverWidthMode: draftPopoverWidthMode,
          popoverWidth: draftPopoverWidth,
          enableCliStatusLine: draftEnableCliStatusLine,
          topbarMultiSessionMode: draftTopbarMultiSessionMode,
          showTopbarMultiSession: draftTopbarMultiSessionMode !== 'hide',
          contextAgentMode: draftContextAgentMode,
          topbarCapsuleSlots: draftTopbarSlots,
          hoverModules: draftHoverModules,
          hoverSyncOverviewMetrics: draftHoverSyncOverview,
          hoverMetricRows: draftHoverMetricRows,
          hoverMetricSizes: { ...draftHoverMetricSizes },
          hoverMetricTextMode: draftHoverMetricTextMode,
          hoverMetricStyle: hoverStyle,
          hoverMetrics: draftHoverMetrics,
          overviewModules: draftOverviewModules,
          overviewMetricRows: draftOverviewMetricRows,
          overviewMetricSizes: { ...draftOverviewMetricSizes },
          overviewMetricTextMode: draftOverviewMetricTextMode,
          overviewMetricStyle: overviewStyle,
          overviewMetrics: draftOverviewMetrics,
          quotaDisplayMode: draftQuotaDisplayMode,
          showStepTurnRail: draftShowStepTurnRail,
          showStepAgentBadge: draftShowStepAgentBadge,
          showStepSpeedColor: draftShowStepSpeedColor,
          showStepFilterToolbar: draftShowStepFilterToolbar,
          showStepSafetyReview: draftShowStepSafetyReview,
          stepTokenComboFormat: draftStepTokenComboFormat,
          stepTableColumns: draftStepColumns,
        },
        { includeArgonPool }
      );
    }

    async function persistStructurePatch(sectionComp, patchObj, successKey = 'settings.saved') {
      sectionComp.refs.showStatus(t('settings.saving'), 0);
      try {
        await saveSettingsPatch(patchObj);
        sectionComp.refs.showStatus(t(successKey), 1500);
      } catch {
        if (latestSettings) {
          renderSettings(latestSettings);
        }
        sectionComp.refs.showStatus(t('settings.saveFailed'), 2500);
      }
    }

    // --- 3rd-Level Navigation Bar ---
    const thirdNavBtnMap = new Map();
    const thirdNavBtns = STRUCTURE_THIRD_TABS.map((item) => {
      const labelEl = h('span', {
        className: 'structure-thirdnav-label',
        text: t(item.labelKey),
      });
      const btn = h(
        'button',
        {
          type: 'button',
          className: `structure-thirdnav-btn${item.key === activeThirdTab ? ' is-active' : ''}`,
          role: 'tab',
          'aria-selected': item.key === activeThirdTab ? 'true' : 'false',
          'data-structure-tab': item.key,
          onClick: () => {
            applyActiveThirdTab(item.key);
            if (uiStore.getState().settingsStructureTab !== item.key) {
              uiStore.setState({ settingsStructureTab: item.key });
            }
          },
          onKeydown: (e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              const curIdx = Math.max(
                0,
                STRUCTURE_THIRD_TABS.findIndex((it) => it.key === item.key)
              );
              const delta = e.key === 'ArrowRight' ? 1 : -1;
              const nextIdx =
                (curIdx + delta + STRUCTURE_THIRD_TABS.length) % STRUCTURE_THIRD_TABS.length;
              const nextItem = STRUCTURE_THIRD_TABS[nextIdx];
              if (nextItem) {
                applyActiveThirdTab(nextItem.key);
                if (uiStore.getState().settingsStructureTab !== nextItem.key) {
                  uiStore.setState({ settingsStructureTab: nextItem.key });
                }
                thirdNavBtnMap.get(nextItem.key)?.btn?.focus?.();
              }
            }
          },
        },
        [createSvgIcon(item.icon, { size: 12 }), labelEl]
      );
      thirdNavBtnMap.set(item.key, { btn, labelEl, labelKey: item.labelKey });
      return btn;
    });

    const thirdNavGlider = h('div', { className: 'thirdnav-glider', 'aria-hidden': 'true' });
    const thirdNavBar = h(
      'div',
      {
        className: 'settings-thirdnav-bar',
        role: 'tablist',
        'aria-label': t('settings.str.thirdTabAria'),
      },
      [thirdNavGlider, ...thirdNavBtns]
    );
    patchStyleVar(
      thirdNavBar,
      '--active-third-index',
      Math.max(
        0,
        STRUCTURE_THIRD_TABS.findIndex((it) => it.key === activeThirdTab)
      )
    );

    // --- Pane 1: 挂载与胶囊栏 (`mount`) ---
    function commitTopbarSlots(nextSlots) {
      draftTopbarSlots = normalizeClientTopbarSlots(nextSlots);
      syncMountSectionMeta();
      props.onLayoutChange?.();
      void persistStructurePatch(mountSection, { topbarCapsuleSlots: draftTopbarSlots });
    }

    function openTopbarSlotMenu(slotIdx, slotKey, anchorEl) {
      const options = getCapsuleMetricOptions({
        quotas: latestQuotas,
        selectedSlots: draftTopbarSlots,
      });
      canvasMenu.open({
        anchorEl,
        mode: 'replace',
        title: t('settings.str.canvasSwitchMetricTitle'),
        currentValue: slotKey,
        items: draftTopbarSlots,
        options,
        canRemove: draftTopbarSlots.length > 1,
        minRemoveHint: t('settings.slot.minReached', { min: 1 }),
        onSelect: (nextVal) => {
          const next = applyCanvasSlotSelection(draftTopbarSlots, slotIdx, nextVal);
          if (next) commitTopbarSlots(next);
        },
        onRemove: () => {
          if (draftTopbarSlots.length <= 1) return;
          commitTopbarSlots(draftTopbarSlots.filter((_, idx) => idx !== slotIdx));
        },
      });
    }

    const capsulePreviewWidget = CapsuleBarWidget({
      onDragStart: closeCanvasMenu,
      onClickSlot: (slotIdx, slotKey, slotEl) => openTopbarSlotMenu(slotIdx, slotKey, slotEl),
      onPreviewSlots: (previewKeys) => {
        draftTopbarSlots = normalizeClientTopbarSlots(previewKeys);
        refreshCliPreview();
      },
      onReorderSlots: commitTopbarSlots,
    });

    const mountAddSlot = createCanvasAddSlot({
      dataTarget: 'topbar-slot',
      onClick: (btnEl) => {
        if (draftTopbarSlots.length >= 5) return;
        const options = getCapsuleMetricOptions({
          quotas: latestQuotas,
          selectedSlots: draftTopbarSlots,
        });
        canvasMenu.open({
          anchorEl: btnEl,
          mode: 'add',
          align: 'center',
          title: t('settings.str.canvasAddCapsuleTitle'),
          items: draftTopbarSlots,
          options,
          onSelect: (nextVal) => {
            if (draftTopbarSlots.length >= 5 || draftTopbarSlots.includes(nextVal)) return;
            commitTopbarSlots([...draftTopbarSlots, nextVal]);
          },
        });
      },
    });

    const mountPreviewCanvas = h('div', { className: 'structure-preview-canvas' }, [
      capsulePreviewWidget.el,
      mountAddSlot.el,
    ]);

    const mountModeLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.mountMode'),
    });
    const popoverWidthLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.popoverWidthLabel'),
    });
    const multiToggleLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.multiToggle'),
    });
    const contextAgentModeLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.contextAgentModeLabel'),
    });
    const cliCapsuleLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.cliCapsuleToggle'),
    });
    const cliStatusHintEl = h('span', {
      className: 'settings-hint-text cli-status-hint',
    });
    let cliActionBusy = false;
    let activeCliStatusAction = '';
    const cliStatusActionBtn = h('button', {
      type: 'button',
      className: 'cli-status-action-btn',
      hidden: true,
      text: t('settings.str.cliRestoreBtn'),
      onClick: async () => {
        if (cliActionBusy || !activeCliStatusAction) return;
        cliActionBusy = true;
        const actionToRun = activeCliStatusAction;
        patchAttr(cliStatusActionBtn, 'disabled', true);
        patchText(cliStatusActionBtn, t('settings.str.cliRestoringBtn'));
        cliSection.refs.showStatus(t('settings.saving'), 0);
        try {
          const res = await triggerCliStatusLineAction(actionToRun);
          if (res?.cliStatusLine) {
            latestCliStatusLine = res.cliStatusLine;
          }
          if (res?.settings && typeof res.settings === 'object') {
            latestSettings = { ...(latestSettings || {}), ...res.settings };
            draftEnableCliStatusLine = latestSettings.enableCliStatusLine !== false;
          }
          cliSection.refs.showStatus(
            res?.ok === false ? t('settings.saveFailed') : t('settings.saved'),
            1800
          );
        } catch {
          cliSection.refs.showStatus(t('settings.saveFailed'), 2500);
        } finally {
          cliActionBusy = false;
          patchAttr(cliStatusActionBtn, 'disabled', false);
          syncCliSectionMeta();
          props.onLayoutChange?.();
        }
      },
    });

    const windowMountSelect = CustomSelect({
      modelValue: draftWindowMountMode,
      icon: 'dock',
      options: getMountModeOptions(),
      onUpdateModelValue: (val) => {
        if (isVsCodeExtensionHost()) {
          if (isForceTopbarOverlay()) {
            draftWindowMountMode = 'dual';
            syncMountSectionMeta();
            return;
          }
          const nextVsMode = normalizeClientVsCodeMountMode(val);
          draftWindowMountMode = nextVsMode;
          syncMountSectionMeta();
          props.onLayoutChange?.();
          void persistStructurePatch(mountSection, {
            vsCodeMountMode: nextVsMode,
          });
          return;
        }
        const nextMode = normalizeClientWindowMountMode(val);
        draftWindowMountMode = nextMode;
        syncMountSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(mountSection, {
          windowMountMode: nextMode,
          enableWindowOverlay: nextMode !== 'sidebar',
        });
      },
    });

    const popoverWidthStepper = CustomNumberInput({
      modelValue: draftPopoverWidth,
      min: MIN_CLIENT_POPOVER_WIDTH,
      max: MAX_CLIENT_POPOVER_WIDTH,
      step: 10,
      ariaLabel: t('settings.str.popoverWidthLabel'),
      onUpdateModelValue: (val) => {
        const nextWidth = normalizeClientPopoverWidth(val);
        draftPopoverWidth = nextWidth;
        syncMountSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(mountSection, {
          popoverWidthMode: draftPopoverWidthMode,
          popoverWidth: draftPopoverWidth,
        });
      },
    });

    const popoverWidthNumWrap = h(
      'span',
      { className: 'settings-number-wrap', hidden: draftPopoverWidthMode !== 'custom' },
      [popoverWidthStepper.el, h('span', { className: 'settings-number-unit', text: 'px' })]
    );

    const popoverWidthModeToggle = SegmentedControl({
      ariaLabel: t('settings.str.popoverWidthLabel'),
      modelValue: draftPopoverWidthMode,
      options: getPopoverWidthModeOptions(),
      onUpdateModelValue: (val) => {
        draftPopoverWidthMode = normalizeClientPopoverWidthMode(val);
        syncMountSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(mountSection, {
          popoverWidthMode: draftPopoverWidthMode,
          popoverWidth: draftPopoverWidth,
        });
      },
    });

    const multiSessionToggle = SegmentedControl({
      ariaLabel: t('settings.str.multiToggle'),
      modelValue: draftTopbarMultiSessionMode,
      options: getMultiSessionModeOptions(),
      onUpdateModelValue: (val) => {
        const nextMode = normalizeClientTopbarMultiSessionMode(val);
        draftTopbarMultiSessionMode = nextMode;
        syncMountSectionMeta();
        void persistStructurePatch(mountSection, {
          topbarMultiSessionMode: nextMode,
          showTopbarMultiSession: nextMode !== 'hide',
        });
      },
    });

    const contextAgentModeToggle = SegmentedControl({
      ariaLabel: t('settings.str.contextAgentModeLabel'),
      modelValue: draftContextAgentMode,
      options: getContextAgentModeOptions(),
      onUpdateModelValue: (val) => {
        const nextMode = normalizeClientContextAgentMode(val);
        draftContextAgentMode = nextMode;
        uiStore.setState({ ctxInspectorAgentId: nextMode });
        syncMountSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(mountSection, {
          contextAgentMode: nextMode,
        });
      },
    });

    // --- CLI Statusline interactive preview (drag-reorder + click-to-switch + dashed add) ---
    function commitCliSlots(nextSlots) {
      draftCliStatusLineSlots = normalizeClientCliStatusLineSlots(nextSlots);
      syncCliSectionMeta();
      props.onLayoutChange?.();
      void persistStructurePatch(cliSection, {
        cliStatusLineSlots: draftCliStatusLineSlots,
      });
    }

    function openCliSlotMenu(slotIdx, slotKey, anchorEl) {
      const effectiveSlots = getEffectiveDraftCliSlots();
      const options = getCapsuleMetricOptions({
        quotas: latestQuotas,
        selectedSlots: effectiveSlots,
      });
      canvasMenu.open({
        anchorEl,
        mode: 'replace',
        title: t('settings.str.canvasSwitchMetricTitle'),
        currentValue: slotKey,
        items: effectiveSlots,
        options,
        canRemove: effectiveSlots.length > 1,
        minRemoveHint: t('settings.slot.minReached', { min: 1 }),
        onSelect: (nextVal) => {
          const next = applyCanvasSlotSelection(effectiveSlots, slotIdx, nextVal);
          if (next) commitCliSlots(next);
        },
        onRemove: () => {
          if (effectiveSlots.length <= 1) return;
          commitCliSlots(effectiveSlots.filter((_, idx) => idx !== slotIdx));
        },
      });
    }

    const cliCapsuleToggle = ToggleSwitch({
      ariaLabelKey: 'settings.str.cliCapsuleToggle',
      preset: 'enable',
      modelValue: 'on',
      onUpdateModelValue: (val) => {
        closeCanvasMenu();
        draftEnableCliStatusLine = val !== 'off';
        syncCliSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(cliSection, {
          enableCliStatusLine: draftEnableCliStatusLine,
        });
      },
    });

    const cliPreviewMultiTextEl = h('span', {
      text: t('settings.str.cliPreviewRunning', { count: 1 }),
    });
    const cliPreviewMultiEl = h('span', { className: 'cli-preview-multi' }, [
      h('span', { className: 'cli-preview-dot', 'aria-hidden': 'true', text: '●' }),
      cliPreviewMultiTextEl,
    ]);
    const cliPreviewSlotParts = [];
    const cliPreviewSepEls = [];
    const cliPreviewChildren = [cliPreviewMultiEl];
    let activeCliDrag = null;
    const cliSettleAnimator = createDropSettleAnimator('is-settling', ' scale(1.04)');
    const cliClickSuppressor = createClickSuppressor();

    function resetCliDragVisuals() {
      patchClasses(cliPreviewEl, { 'is-dragging-cli': false });
      for (const parts of cliPreviewSlotParts) {
        patchClasses(parts.slotEl, { 'is-dragging': false, 'is-drag-sibling': false });
        if (parts.slotEl?.style) {
          parts.slotEl.style.transition = '';
          parts.slotEl.style.transform = '';
        }
      }
      for (const sep of cliPreviewSepEls) {
        patchClasses(sep, { 'is-drag-sep': false });
        if (sep?.style) {
          sep.style.transition = '';
          sep.style.transform = '';
        }
      }
    }

    function teardownActiveCliDrag({ revert = false } = {}) {
      if (!activeCliDrag) return;
      const { startSlots, getWorkingSlots, session } = activeCliDrag;
      const moved = session.isMoved();
      activeCliDrag = null;
      session.cancel(true);
      resetCliDragVisuals();
      if (revert && moved && !areSlotListsEqual(startSlots, getWorkingSlots())) {
        draftCliStatusLineSlots = normalizeClientCliStatusLineSlots(startSlots);
        refreshCliPreview();
      }
    }

    function startCliSlotDrag(e, startIdx) {
      if (e && e.button != null && e.button !== 0) return;
      const effectiveSlots = getEffectiveDraftCliSlots();
      if (effectiveSlots.length <= 1 || startIdx < 0 || startIdx >= effectiveSlots.length) return;
      e?.preventDefault?.();
      e?.stopPropagation?.();
      if (activeCliDrag) teardownActiveCliDrag({ revert: false });
      cliSettleAnimator.clear();

      const startSlots = [...effectiveSlots];
      const count = startSlots.length;
      const slotEls = cliPreviewSlotParts.slice(0, count).map((p) => p.slotEl);

      const session = startLinearDragReorder(e, {
        axis: 'x',
        items: startSlots,
        startIdx,
        itemEls: slotEls,
        containerEl: cliPreviewEl,
        fallbackSize: 56,
        fallbackGap: 18,
        threshold: 3,
        rubberBandMax: 12,
        crossMax: 4,
        crossRatio: 0.14,
        dragScale: ' scale(1.04)',
        onStart: () => {
          closeCanvasMenu();
          patchClasses(cliPreviewEl, { 'is-dragging-cli': true });
          for (let k = 0; k < count; k += 1) {
            patchClasses(slotEls[k], {
              'is-dragging': k === startIdx,
              'is-drag-sibling': k !== startIdx,
            });
          }
          for (let s = 0; s < count - 1; s += 1) {
            patchClasses(cliPreviewSepEls[s], { 'is-drag-sep': true });
          }
        },
        onPreview: (working) => {
          draftCliStatusLineSlots = normalizeClientCliStatusLineSlots(working);
        },
        onCancel: () => teardownActiveCliDrag({ revert: true }),
        onFinish: ({ moved, changed, targetIdx, finalItems, residualX, residualY }) => {
          const shouldEmitClick = !moved;
          cliClickSuppressor.arm();
          teardownActiveCliDrag({ revert: false });
          if (changed) {
            commitCliSlots(finalItems);
          } else if (shouldEmitClick) {
            openCliSlotMenu(startIdx, startSlots[startIdx], cliPreviewSlotParts[startIdx].slotEl);
          }
          if (moved && cliPreviewSlotParts[targetIdx]?.slotEl) {
            cliSettleAnimator.trigger(cliPreviewSlotParts[targetIdx].slotEl, residualX, residualY);
          }
        },
      });

      activeCliDrag = { startSlots, getWorkingSlots: session.getWorkingItems, session };
    }

    for (let i = 0; i < 6; i += 1) {
      if (i > 0) {
        const sepEl = h('span', {
          className: 'cli-preview-sep',
          'aria-hidden': 'true',
          text: '|',
        });
        cliPreviewSepEls.push(sepEl);
        cliPreviewChildren.push(sepEl);
      }
      const prefixEl = h('span', { className: 'cli-preview-prefix' });
      const valueEl = h('span', { className: 'cli-preview-val' });
      const slotEl = h(
        'span',
        {
          className: 'cli-preview-slot',
          'data-cli-slot-idx': String(i),
          onPointerdown: (e) => startCliSlotDrag(e, i),
          onClick: (e) => {
            if (cliClickSuppressor.consume()) return;
            const effectiveSlots = getEffectiveDraftCliSlots();
            if (i < 0 || i >= effectiveSlots.length) return;
            e?.stopPropagation?.();
            openCliSlotMenu(i, effectiveSlots[i], slotEl);
          },
        },
        [prefixEl, valueEl]
      );
      cliPreviewSlotParts.push({ slotEl, prefixEl, valueEl });
      cliPreviewChildren.push(slotEl);
    }
    const cliPreviewEl = h('div', { className: 'cli-status-preview' }, cliPreviewChildren);

    const cliAddSlot = createCanvasAddSlot({
      dataTarget: 'cli-slot',
      onClick: (btnEl) => {
        const effectiveSlots = getEffectiveDraftCliSlots();
        if (effectiveSlots.length >= 6) return;
        const options = getCapsuleMetricOptions({
          quotas: latestQuotas,
          selectedSlots: effectiveSlots,
        });
        canvasMenu.open({
          anchorEl: btnEl,
          mode: 'add',
          align: 'center',
          title: t('settings.str.canvasAddCliTitle'),
          items: effectiveSlots,
          options,
          onSelect: (nextVal) => {
            if (effectiveSlots.length >= 6 || effectiveSlots.includes(nextVal)) return;
            commitCliSlots([...effectiveSlots, nextVal]);
          },
        });
      },
    });

    const cliStatusFooterEl = h('div', { className: 'cli-status-footer', hidden: true }, [
      cliStatusHintEl,
      cliStatusActionBtn,
    ]);

    const cliStatusDetailEl = h('div', { className: 'cli-statusline-detail' }, [
      cliPreviewEl,
      cliAddSlot.el,
      cliStatusFooterEl,
    ]);

    const cliSection = CollapsibleSection({
      collapsible: false,
      icon: 'terminal',
      title: t('settings.str.cliSection'),
      badgeText: t('settings.str.cliBadge', { count: getEffectiveDraftCliSlots().length }),
      onReset: () => {
        closeCanvasMenu();
        draftEnableCliStatusLine = true;
        draftCliStatusLineSlots = null;
        syncCliSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(
          cliSection,
          {
            enableCliStatusLine: true,
            cliStatusLineSlots: null,
          },
          'settings.resetDone'
        );
      },
      children: [
        h('div', { className: 'settings-inline-row' }, [cliCapsuleLabelEl, cliCapsuleToggle.el]),
        cliStatusDetailEl,
      ],
    });
    patchClasses(cliSection.el, { 'cli-statusline-group': true });
    patchAttr(cliSection.el, 'hidden', true);
    const cliStatusGroupEl = cliSection.el;

    const mountBridgeNotice = BridgeStatusNotice({});

    const mountSection = CollapsibleSection({
      collapsible: false,
      icon: 'dock',
      title: t('settings.str.mountSection'),
      badgeText: t('settings.str.mountBadge', { count: draftTopbarSlots.length }),
      onReset: () => {
        closeCanvasMenu();
        const vsCodeHost = isVsCodeExtensionHost();
        const forceTopbar = vsCodeHost && isForceTopbarOverlay();
        draftWindowMountMode = vsCodeHost ? (forceTopbar ? 'dual' : 'composer') : 'dual';
        draftPopoverWidthMode = 'auto';
        draftPopoverWidth = DEFAULT_CLIENT_POPOVER_WIDTH;
        popoverWidthStepper.setProps({ modelValue: DEFAULT_CLIENT_POPOVER_WIDTH });
        draftTopbarMultiSessionMode = DEFAULT_CLIENT_TOPBAR_MULTI_SESSION_MODE;
        draftContextAgentMode = DEFAULT_CLIENT_CONTEXT_AGENT_MODE;
        draftTopbarSlots = [...DEFAULT_CLIENT_TOPBAR_SLOTS];
        uiStore.setState({ ctxInspectorAgentId: DEFAULT_CLIENT_CONTEXT_AGENT_MODE });
        syncMountSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(
          mountSection,
          {
            ...(vsCodeHost
              ? forceTopbar
                ? {}
                : { vsCodeMountMode: 'composer' }
              : { windowMountMode: 'dual', enableWindowOverlay: true }),
            popoverWidthMode: 'auto',
            popoverWidth: DEFAULT_CLIENT_POPOVER_WIDTH,
            topbarMultiSessionMode: DEFAULT_CLIENT_TOPBAR_MULTI_SESSION_MODE,
            showTopbarMultiSession: true,
            contextAgentMode: DEFAULT_CLIENT_CONTEXT_AGENT_MODE,
            topbarCapsuleSlots: [...DEFAULT_CLIENT_TOPBAR_SLOTS],
          },
          'settings.resetDone'
        );
      },
      children: [
        mountPreviewCanvas,
        h('div', { className: 'settings-divider' }),
        h('div', { className: 'form-row' }, [mountModeLabelEl, windowMountSelect.el]),
        mountBridgeNotice.el,
        h('div', { className: 'settings-inline-row' }, [
          popoverWidthLabelEl,
          h('div', { className: 'settings-inline-controls' }, [
            popoverWidthModeToggle.el,
            popoverWidthNumWrap,
          ]),
        ]),
        h('div', { className: 'settings-inline-row' }, [
          multiToggleLabelEl,
          multiSessionToggle.el,
        ]),
        h('div', { className: 'settings-inline-row' }, [
          contextAgentModeLabelEl,
          contextAgentModeToggle.el,
        ]),
      ],
    });

    function refreshCliPreview(previewData = null) {
      const effectiveSlots = getEffectiveDraftCliSlots();
      const isEn = getEffectiveLocale() === 'en-US';
      const mockData = previewData || buildDraftTelemetry();
      const { scopedConv, ctxAgent, aggregated } = resolveScopedConversation(
        mockData,
        'all',
        resolveOverlayCtxInspectorAgentId(mockData, 'auto')
      );
      const slotCtx = buildCapsuleSlotContext(mockData, { scopedConv, ctxAgent, aggregated });
      const runningCount = Math.max(
        1,
        Array.isArray(mockData?.runningConversations) ? mockData.runningConversations.length : 1
      );
      patchAttr(
        cliPreviewMultiEl,
        'hidden',
        !isClientTopbarMultiSessionVisible(draftTopbarMultiSessionMode, runningCount)
      );
      patchText(cliPreviewMultiTextEl, t('settings.str.cliPreviewRunning', { count: runningCount }));
      const canReorderCli = effectiveSlots.length > 1;
      patchClasses(cliPreviewEl, {
        'is-cli-reorderable': canReorderCli,
        'is-cli-clickable': effectiveSlots.length >= 1,
      });
      const cliSlotHint = canReorderCli
        ? t('settings.str.capsuleEditHint')
        : t('settings.str.canvasClickSwitchHint');
      for (let i = 0; i < cliPreviewSlotParts.length; i += 1) {
        const parts = cliPreviewSlotParts[i];
        const sepEl = i > 0 ? cliPreviewSepEls[i - 1] : null;
        const key = effectiveSlots[i];
        const visible = Boolean(key);
        patchAttr(parts.slotEl, 'hidden', !visible);
        if (sepEl) patchAttr(sepEl, 'hidden', !visible);
        if (visible) {
          const item = formatCliPreviewSlot(key, slotCtx, isEn);
          const isPill = Number.isFinite(item.pillPct);
          patchAttr(parts.slotEl, 'data-metric', key);
          patchAttr(parts.slotEl, 'title', cliSlotHint);
          patchText(parts.prefixEl, item.prefix || '');
          patchText(parts.valueEl, item.text || '');
          patchStyleVar(parts.slotEl, '--cli-pill-pct', isPill ? `${item.pillPct}%` : '');
          patchClasses(parts.slotEl, {
            'is-pill': isPill,
            'tone-good': item.tone === 'good',
            'tone-info': item.tone === 'info',
            'tone-accent': item.tone === 'accent',
            'tone-muted': item.tone === 'muted',
          });
        }
      }
    }

    function refreshMountPreview() {
      if (!isStructureVisible() || activeThirdTab !== 'mount') return;
      const mockData = buildDraftTelemetry();
      capsulePreviewWidget.refs.update({ data: mockData });
      refreshCliPreview(mockData);
    }

    function syncCliSectionVisibility() {
      const cliInstalled = Boolean(latestCliStatusLine?.installed);
      patchAttr(cliSection.el, 'hidden', !(activeThirdTab === 'mount' && cliInstalled));
    }

    function syncCliSectionMeta() {
      const cliInstalled = Boolean(latestCliStatusLine?.installed);
      syncCliSectionVisibility();
      cliCapsuleToggle.setProps({
        modelValue: draftEnableCliStatusLine ? 'on' : 'off',
      });
      patchAttr(cliStatusDetailEl, 'hidden', !draftEnableCliStatusLine);
      const effectiveCliSlots = getEffectiveDraftCliSlots();
      const cliOptions = getCapsuleMetricOptions({
        quotas: latestQuotas,
        selectedSlots: effectiveCliSlots,
      });
      cliAddSlot.setState({
        visible:
          draftEnableCliStatusLine &&
          effectiveCliSlots.length < 6 &&
          hasUnusedOption(effectiveCliSlots, cliOptions),
        ariaLabel: t('settings.str.addCliSlot', { count: effectiveCliSlots.length, max: 6 }),
      });
      cliSection.refs.setBadge(
        draftEnableCliStatusLine
          ? t('settings.str.cliBadge', { count: effectiveCliSlots.length })
          : t('settings.str.cliBadgeOff')
      );
      cliSection.refs.setResetDisabled(
        draftEnableCliStatusLine === true && draftCliStatusLineSlots === null
      );
      const preservedCustom = Boolean(latestCliStatusLine?.preservedCustom);
      const isConfigured = Boolean(latestCliStatusLine?.configured);
      const hasInlineSlotFlags = /(?:^|\s)--(?:slots|preset)(?:=|\s|$)/i.test(
        String(latestCliStatusLine?.managedFlags || '')
      );
      const isPausedInCli =
        cliInstalled && !preservedCustom && !isConfigured && draftEnableCliStatusLine;
      const cliHintText = preservedCustom
        ? t('settings.str.cliCustomCmdHint')
        : isPausedInCli
          ? t('settings.str.cliPausedHint')
          : hasInlineSlotFlags
            ? t('settings.str.cliFlagsOverrideHint')
            : '';
      patchAttr(cliStatusFooterEl, 'hidden', !cliHintText);
      patchClasses(cliStatusHintEl, { 'is-warn': preservedCustom || isPausedInCli });
      patchText(cliStatusHintEl, cliHintText);
      activeCliStatusAction =
        preservedCustom || isPausedInCli
          ? 'force_install'
          : hasInlineSlotFlags
            ? 'clear_flags'
            : '';
      patchAttr(cliStatusActionBtn, 'hidden', !activeCliStatusAction);
      patchClasses(cliStatusActionBtn, { 'is-warn': preservedCustom });
      if (!cliActionBusy && activeCliStatusAction) {
        patchText(
          cliStatusActionBtn,
          preservedCustom
            ? t('settings.str.cliRestoreBtn')
            : isPausedInCli
              ? t('settings.str.cliEnableBtn')
              : t('settings.str.cliClearFlagsBtn')
        );
      }
      refreshCliPreview();
    }

    function syncMountSectionMeta() {
      const vsCodeHost = isVsCodeExtensionHost();
      const forceTopbar = vsCodeHost && isForceTopbarOverlay();
      const effectiveDraftMountMode = forceTopbar ? 'dual' : draftWindowMountMode;
      windowMountSelect.setProps({
        modelValue: effectiveDraftMountMode,
        options: getMountModeOptions(),
      });
      mountBridgeNotice.refs.update({
        visible: !vsCodeHost && draftWindowMountMode !== 'sidebar',
        windowBridge: latestWindowBridge,
        hostPlatform: latestHostPlatform,
      });
      popoverWidthModeToggle.setProps({
        modelValue: draftPopoverWidthMode,
        options: getPopoverWidthModeOptions(),
      });
      patchAttr(popoverWidthNumWrap, 'hidden', draftPopoverWidthMode !== 'custom');
      if (document?.activeElement !== popoverWidthStepper.refs.textField) {
        popoverWidthStepper.setProps({
          modelValue: draftPopoverWidth,
          ariaLabel: t('settings.str.popoverWidthLabel'),
        });
      }
      multiSessionToggle.setProps({
        modelValue: draftTopbarMultiSessionMode,
        options: getMultiSessionModeOptions(),
        ariaLabel: t('settings.str.multiToggle'),
      });
      contextAgentModeToggle.setProps({
        modelValue: draftContextAgentMode,
        options: getContextAgentModeOptions(),
        ariaLabel: t('settings.str.contextAgentModeLabel'),
      });
      const capsuleOptions = getCapsuleMetricOptions({
        quotas: latestQuotas,
        selectedSlots: draftTopbarSlots,
      });
      mountAddSlot.setState({
        visible:
          draftTopbarSlots.length < 5 && hasUnusedOption(draftTopbarSlots, capsuleOptions),
        ariaLabel: t('settings.str.addCapsuleSlot', { count: draftTopbarSlots.length, max: 5 }),
      });
      mountSection.refs.setBadge(
        t('settings.str.mountBadge', { count: draftTopbarSlots.length })
      );
      const expectedDefaultMount = vsCodeHost ? (forceTopbar ? 'dual' : 'composer') : 'dual';
      const isDefault =
        effectiveDraftMountMode === expectedDefaultMount &&
        draftPopoverWidthMode === 'auto' &&
        draftPopoverWidth === DEFAULT_CLIENT_POPOVER_WIDTH &&
        draftTopbarMultiSessionMode === DEFAULT_CLIENT_TOPBAR_MULTI_SESSION_MODE &&
        draftContextAgentMode === DEFAULT_CLIENT_CONTEXT_AGENT_MODE &&
        isSameList(draftTopbarSlots, DEFAULT_CLIENT_TOPBAR_SLOTS);
      mountSection.refs.setResetDisabled(isDefault);
      refreshMountPreview();
    }

    // --- Pane 2: 鼠标悬浮窗 (`hover`) ---
    const hoverWidgetsContainerEl = h('div', { className: 'wm-hover-widgets' });
    const hoverPreviewTipEl = h('div', { className: 'wm-hover-tip is-preview' }, [
      hoverWidgetsContainerEl,
    ]);

    function getEffectiveHoverMetricRows() {
      return draftHoverSyncOverview ? draftOverviewMetricRows : draftHoverMetricRows;
    }

    function getEffectiveHoverMetricSizes() {
      return draftHoverSyncOverview ? draftOverviewMetricSizes : draftHoverMetricSizes;
    }

    function getEffectiveHoverMetricTextMode() {
      return draftHoverSyncOverview ? draftOverviewMetricTextMode : draftHoverMetricTextMode;
    }

    function getEffectiveHoverMetrics() {
      return draftHoverSyncOverview ? draftOverviewMetrics : draftHoverMetrics;
    }

    function getEffectiveHoverLayout() {
      return packClientMetricBentoLayout({
        rows: getEffectiveHoverMetricRows(),
        metrics: getEffectiveHoverMetrics(),
        sizes: getEffectiveHoverMetricSizes(),
      });
    }

    function getEffectiveOverviewLayout() {
      return packClientMetricBentoLayout({
        rows: draftOverviewMetricRows,
        metrics: draftOverviewMetrics,
        sizes: draftOverviewMetricSizes,
      });
    }

    const commitHoverMetricSizes = (nextSizes) => {
      const normalized = normalizeClientHoverMetricSizes(nextSizes);
      if (draftHoverSyncOverview) {
        draftOverviewMetricSizes = normalized;
        syncOverviewSectionMeta();
        syncHoverSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(hoverSection, {
          overviewMetricRows: draftOverviewMetricRows,
          overviewMetricSizes: { ...draftOverviewMetricSizes },
          overviewMetricStyle: deriveClientMetricCardStyle(
            draftOverviewMetricRows,
            draftOverviewMetrics,
            draftOverviewMetricSizes
          ),
        });
      } else {
        draftHoverMetricSizes = normalized;
        syncHoverSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(hoverSection, {
          hoverMetricRows: draftHoverMetricRows,
          hoverMetricSizes: { ...draftHoverMetricSizes },
          hoverMetricStyle: deriveClientMetricCardStyle(
            draftHoverMetricRows,
            draftHoverMetrics,
            draftHoverMetricSizes
          ),
        });
      }
    };

    const commitOverviewMetricSizes = (nextSizes) => {
      draftOverviewMetricSizes = normalizeClientOverviewMetricSizes(nextSizes);
      syncOverviewSectionMeta();
      if (draftHoverSyncOverview) syncHoverSectionMeta();
      props.onLayoutChange?.();
      void persistStructurePatch(overviewSection, {
        overviewMetricRows: draftOverviewMetricRows,
        overviewMetricSizes: { ...draftOverviewMetricSizes },
        overviewMetricStyle: deriveClientMetricCardStyle(
          draftOverviewMetricRows,
          draftOverviewMetrics,
          draftOverviewMetricSizes
        ),
      });
    };

    const commitHoverMetricsOrder = (nextMetrics) => {
      const normalized = normalizeClientHoverMetrics(nextMetrics);
      if (draftHoverSyncOverview) {
        draftOverviewMetrics = normalized;
        syncOverviewSectionMeta();
        syncHoverSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(hoverSection, {
          overviewMetrics: draftOverviewMetrics,
          overviewMetricRows: draftOverviewMetricRows,
          overviewMetricSizes: { ...draftOverviewMetricSizes },
          overviewMetricStyle: deriveClientMetricCardStyle(
            draftOverviewMetricRows,
            draftOverviewMetrics,
            draftOverviewMetricSizes
          ),
        });
      } else {
        draftHoverMetrics = normalized;
        syncHoverSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(hoverSection, {
          hoverMetrics: draftHoverMetrics,
          hoverMetricRows: draftHoverMetricRows,
          hoverMetricSizes: { ...draftHoverMetricSizes },
          hoverMetricStyle: deriveClientMetricCardStyle(
            draftHoverMetricRows,
            draftHoverMetrics,
            draftHoverMetricSizes
          ),
        });
      }
    };

    const commitOverviewMetricsOrder = (nextMetrics) => {
      draftOverviewMetrics = normalizeClientOverviewMetrics(nextMetrics);
      syncOverviewSectionMeta();
      if (draftHoverSyncOverview) syncHoverSectionMeta();
      props.onLayoutChange?.();
      void persistStructurePatch(overviewSection, {
        overviewMetrics: draftOverviewMetrics,
        overviewMetricRows: draftOverviewMetricRows,
        overviewMetricSizes: { ...draftOverviewMetricSizes },
        overviewMetricStyle: deriveClientMetricCardStyle(
          draftOverviewMetricRows,
          draftOverviewMetrics,
          draftOverviewMetricSizes
        ),
      });
    };

    function commitHoverModules(nextModules) {
      draftHoverModules = normalizeClientHoverModules(nextModules);
      syncHoverSectionMeta();
      props.onLayoutChange?.();
      void persistStructurePatch(hoverSection, { hoverModules: draftHoverModules });
    }

    function openHoverMetricMenu(metricKey, anchorEl) {
      const metrics = getEffectiveHoverMetrics();
      const fullIdx = metrics.indexOf(metricKey);
      if (fullIdx < 0) return;
      canvasMenu.open({
        anchorEl,
        mode: 'replace',
        title: t('settings.str.canvasSwitchMetricTitle'),
        currentValue: metricKey,
        items: metrics,
        options: getOverviewMetricOptions(),
        canRemove: metrics.length > 1,
        minRemoveHint: t('settings.slot.minReached', { min: 1 }),
        onSelect: (nextVal) => {
          const next = applyCanvasSlotSelection(metrics, fullIdx, nextVal);
          if (next) commitHoverMetricsOrder(next);
        },
        onRemove: () => {
          if (metrics.length <= 1) return;
          commitHoverMetricsOrder(metrics.filter((_, idx) => idx !== fullIdx));
        },
      });
    }

    function openHoverAddMetricMenu(anchorEl) {
      const metrics = getEffectiveHoverMetrics();
      if (metrics.length >= MAX_CLIENT_OVERVIEW_METRICS) return;
      canvasMenu.open({
        anchorEl,
        mode: 'add',
        align: 'center',
        title: t('settings.str.canvasAddMetricTitle'),
        items: metrics,
        options: getOverviewMetricOptions(),
        onSelect: (nextVal) => {
          if (metrics.length >= MAX_CLIENT_OVERVIEW_METRICS || metrics.includes(nextVal)) return;
          commitHoverMetricsOrder([...metrics, nextVal]);
        },
      });
    }

    function openHoverModuleMenu(moduleIdx, moduleKey, anchorEl) {
      canvasMenu.open({
        anchorEl,
        mode: 'replace',
        align: 'right',
        title: t('settings.str.canvasSwitchModuleTitle'),
        currentValue: moduleKey,
        items: draftHoverModules,
        options: getOverviewModuleOptions(),
        canRemove: true,
        onSelect: (nextVal) => {
          const next = applyCanvasSlotSelection(draftHoverModules, moduleIdx, nextVal);
          if (next) commitHoverModules(next);
        },
        onRemove: () => {
          commitHoverModules(draftHoverModules.filter((_, idx) => idx !== moduleIdx));
        },
      });
    }

    const hoverPreviewHost = createDynamicWidgetHost({
      containerEl: hoverWidgetsContainerEl,
      mode: 'hover',
      preview: true,
      isVisibleFn: () => isStructureVisible() && activeThirdTab === 'hover',
      initialModuleKeys: [],
      getCtxAgentId: () =>
        resolveOverlayCtxInspectorAgentId(
          { settings: { contextAgentMode: draftContextAgentMode } },
          'auto'
        ),
      onDragStart: closeCanvasMenu,
      onClickModule: openHoverModuleMenu,
      onClickMetric: (_, metricKey, cellEl) => openHoverMetricMenu(metricKey, cellEl),
      onClickAddMetric: openHoverAddMetricMenu,
      onPreviewModules: (previewModules) => {
        draftHoverModules = normalizeClientHoverModules(previewModules);
        patchAttr(hoverMetricsInactiveHintEl, 'hidden', draftHoverModules.includes('metrics'));
      },
      onReorderModules: commitHoverModules,
      onPreviewMetrics: (previewMetrics) => {
        const normalized = normalizeClientHoverMetrics(previewMetrics);
        if (draftHoverSyncOverview) {
          draftOverviewMetrics = normalized;
          refreshOverviewPreview();
        } else {
          draftHoverMetrics = normalized;
        }
        syncHoverOverflowStrip();
      },
      onReorderMetrics: commitHoverMetricsOrder,
      onPreviewMetricSizes: (previewSizes) => {
        const normalized = normalizeClientHoverMetricSizes(previewSizes);
        if (draftHoverSyncOverview) {
          draftOverviewMetricSizes = normalized;
          refreshOverviewPreview();
        } else {
          draftHoverMetricSizes = normalized;
        }
        syncHoverOverflowStrip();
      },
      onResizeMetricSizes: commitHoverMetricSizes,
    });

    const hoverMetricOverflowStrip = createMetricOverflowStrip({
      dataTarget: 'hover',
      onClickChip: (metricKey, chipEl) => openHoverMetricMenu(metricKey, chipEl),
    });

    const hoverModuleAddSlot = createCanvasAddSlot({
      dataTarget: 'hover-module',
      onClick: (btnEl) => {
        if (draftHoverModules.length >= OVERVIEW_WIDGET_KEYS.length) return;
        canvasMenu.open({
          anchorEl: btnEl,
          mode: 'add',
          align: 'center',
          title: t('settings.str.canvasAddModuleTitle'),
          items: draftHoverModules,
          options: getOverviewModuleOptions(),
          onSelect: (nextVal) => {
            if (
              draftHoverModules.length >= OVERVIEW_WIDGET_KEYS.length ||
              draftHoverModules.includes(nextVal)
            ) {
              return;
            }
            commitHoverModules([...draftHoverModules, nextVal]);
          },
        });
      },
    });

    const hoverPreviewCanvas = h('div', { className: 'structure-preview-canvas' }, [
      hoverPreviewTipEl,
      hoverMetricOverflowStrip.el,
      hoverModuleAddSlot.el,
    ]);

    const hoverMetricRowsLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.metricHeightLabel'),
    });
    const hoverMetricTextModeLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.metricTextModeLabel'),
    });
    const hoverSyncOverviewLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.hoverSyncOverviewLabel'),
    });
    const hoverMetricsInactiveHintEl = h('span', {
      className: 'settings-hint-text',
      hidden: true,
      text: t('settings.str.hoverMetricsInactiveHint'),
    });

    const hoverMetricRowsSwitch = SegmentedControl({
      ariaLabel: t('settings.str.metricHeightLabel'),
      modelValue: String(getEffectiveHoverMetricRows()),
      options: getMetricRowsOptions(),
      onUpdateModelValue: (val) => {
        closeCanvasMenu();
        const nextRows = normalizeClientHoverMetricRows(val);
        if (nextRows === getEffectiveHoverMetricRows()) return;
        if (draftHoverSyncOverview) {
          draftOverviewMetricRows = nextRows;
          syncOverviewSectionMeta();
          syncHoverSectionMeta();
          props.onLayoutChange?.();
          void persistStructurePatch(hoverSection, {
            overviewMetricRows: draftOverviewMetricRows,
            overviewMetricSizes: { ...draftOverviewMetricSizes },
            overviewMetricStyle: deriveClientMetricCardStyle(
              draftOverviewMetricRows,
              draftOverviewMetrics,
              draftOverviewMetricSizes
            ),
          });
        } else {
          draftHoverMetricRows = nextRows;
          syncHoverSectionMeta();
          props.onLayoutChange?.();
          void persistStructurePatch(hoverSection, {
            hoverMetricRows: draftHoverMetricRows,
            hoverMetricSizes: { ...draftHoverMetricSizes },
            hoverMetricStyle: deriveClientMetricCardStyle(
              draftHoverMetricRows,
              draftHoverMetrics,
              draftHoverMetricSizes
            ),
          });
        }
      },
    });

    const hoverMetricTextModeSwitch = SegmentedControl({
      ariaLabel: t('settings.str.metricTextModeLabel'),
      modelValue: getEffectiveHoverMetricTextMode(),
      options: getMetricTextModeOptions(),
      onUpdateModelValue: (val) => {
        closeCanvasMenu();
        const nextMode = normalizeClientHoverMetricTextMode(val);
        if (nextMode === getEffectiveHoverMetricTextMode()) return;
        if (draftHoverSyncOverview) {
          draftOverviewMetricTextMode = nextMode;
          syncOverviewSectionMeta();
          syncHoverSectionMeta();
          props.onLayoutChange?.();
          void persistStructurePatch(hoverSection, {
            overviewMetricTextMode: draftOverviewMetricTextMode,
          });
        } else {
          draftHoverMetricTextMode = nextMode;
          syncHoverSectionMeta();
          props.onLayoutChange?.();
          void persistStructurePatch(hoverSection, {
            hoverMetricTextMode: draftHoverMetricTextMode,
          });
        }
      },
    });

    const hoverSyncOverviewToggle = ToggleSwitch({
      ariaLabelKey: 'settings.str.hoverSyncOverviewLabel',
      preset: 'enable',
      modelValue: draftHoverSyncOverview ? 'on' : 'off',
      onUpdateModelValue: (val) => {
        closeCanvasMenu();
        const nextSync = val !== 'off';
        if (nextSync === draftHoverSyncOverview) return;
        if (!nextSync) {
          draftHoverMetricRows = draftOverviewMetricRows;
          draftHoverMetricSizes = { ...draftOverviewMetricSizes };
          draftHoverMetricTextMode = draftOverviewMetricTextMode;
          draftHoverMetrics = [...draftOverviewMetrics];
          draftHoverSyncOverview = false;
          syncHoverSectionMeta();
          props.onLayoutChange?.();
          void persistStructurePatch(hoverSection, {
            hoverSyncOverviewMetrics: false,
            hoverMetricRows: draftHoverMetricRows,
            hoverMetricSizes: { ...draftHoverMetricSizes },
            hoverMetricTextMode: draftHoverMetricTextMode,
            hoverMetricStyle: deriveClientMetricCardStyle(
              draftHoverMetricRows,
              draftHoverMetrics,
              draftHoverMetricSizes
            ),
            hoverMetrics: draftHoverMetrics,
          });
        } else {
          draftHoverSyncOverview = true;
          syncHoverSectionMeta();
          props.onLayoutChange?.();
          void persistStructurePatch(hoverSection, {
            hoverSyncOverviewMetrics: true,
          });
        }
      },
    });

    const hoverSection = CollapsibleSection({
      collapsible: false,
      icon: 'layers',
      title: t('settings.str.hoverSection'),
      badgeText: t('settings.str.hoverBadgeCount', { count: draftHoverModules.length }),
      onReset: () => {
        closeCanvasMenu();
        draftHoverModules = [...DEFAULT_CLIENT_HOVER_MODULES];
        draftHoverSyncOverview = DEFAULT_CLIENT_HOVER_SYNC_OVERVIEW_METRICS;
        draftHoverMetricRows = DEFAULT_CLIENT_HOVER_METRIC_ROWS;
        draftHoverMetricSizes = { ...DEFAULT_CLIENT_HOVER_METRIC_SIZES };
        draftHoverMetricTextMode = DEFAULT_CLIENT_HOVER_METRIC_TEXT_MODE;
        draftHoverMetrics = [...DEFAULT_CLIENT_HOVER_METRICS];
        syncHoverSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(
          hoverSection,
          {
            hoverModules: [...DEFAULT_CLIENT_HOVER_MODULES],
            hoverSyncOverviewMetrics: DEFAULT_CLIENT_HOVER_SYNC_OVERVIEW_METRICS,
            hoverMetricRows: DEFAULT_CLIENT_HOVER_METRIC_ROWS,
            hoverMetricSizes: { ...DEFAULT_CLIENT_HOVER_METRIC_SIZES },
            hoverMetricTextMode: DEFAULT_CLIENT_HOVER_METRIC_TEXT_MODE,
            hoverMetricStyle: deriveClientMetricCardStyle(
              DEFAULT_CLIENT_HOVER_METRIC_ROWS,
              DEFAULT_CLIENT_HOVER_METRICS,
              DEFAULT_CLIENT_HOVER_METRIC_SIZES
            ),
            hoverMetrics: [...DEFAULT_CLIENT_HOVER_METRICS],
          },
          'settings.resetDone'
        );
      },
      children: [
        hoverPreviewCanvas,
        h('div', { className: 'settings-divider' }),
        h('div', { className: 'form-row' }, [
          h('div', { className: 'settings-inline-row is-wrap-narrow' }, [
            hoverMetricRowsLabelEl,
            hoverMetricRowsSwitch.el,
          ]),
          h('div', { className: 'settings-inline-row is-wrap-narrow' }, [
            hoverMetricTextModeLabelEl,
            hoverMetricTextModeSwitch.el,
          ]),
          h('div', { className: 'settings-inline-row' }, [
            hoverSyncOverviewLabelEl,
            hoverSyncOverviewToggle.el,
          ]),
          hoverMetricsInactiveHintEl,
        ]),
      ],
    });

    function syncHoverOverflowStrip() {
      const metricsEnabled = draftHoverModules.includes('metrics');
      const layout = getEffectiveHoverLayout();
      hoverMetricOverflowStrip.update({
        visible: metricsEnabled,
        overflowKeys: layout.overflowKeys,
        options: getOverviewMetricOptions(),
      });
    }

    function refreshHoverPreview() {
      if (!isStructureVisible() || activeThirdTab !== 'hover') return;
      const hasModules = draftHoverModules.length > 0;
      patchAttr(hoverPreviewTipEl, 'hidden', !hasModules);
      hoverPreviewHost.update({
        moduleKeys: draftHoverModules,
        data: buildDraftTelemetry(),
      });
    }

    function syncHoverSectionMeta() {
      const effectiveRows = getEffectiveHoverMetricRows();
      const effectiveTextMode = getEffectiveHoverMetricTextMode();
      const metricsEnabled = draftHoverModules.includes('metrics');
      const moduleOpts = getOverviewModuleOptions();
      const isEmptyHover = draftHoverModules.length === 0;

      hoverMetricRowsSwitch.setProps({
        modelValue: String(effectiveRows),
        options: getMetricRowsOptions(),
        ariaLabel: t('settings.str.metricHeightLabel'),
      });
      hoverMetricTextModeSwitch.setProps({
        modelValue: effectiveTextMode,
        options: getMetricTextModeOptions(),
        ariaLabel: t('settings.str.metricTextModeLabel'),
      });
      hoverSyncOverviewToggle.setProps({
        modelValue: draftHoverSyncOverview ? 'on' : 'off',
      });
      patchAttr(hoverMetricsInactiveHintEl, 'hidden', metricsEnabled);
      patchText(hoverMetricsInactiveHintEl, t('settings.str.hoverMetricsInactiveHint'));
      syncHoverOverflowStrip();
      hoverModuleAddSlot.setState({
        visible:
          draftHoverModules.length < OVERVIEW_WIDGET_KEYS.length &&
          hasUnusedOption(draftHoverModules, moduleOpts),
        ariaLabel: t('settings.str.addHoverModule', {
          count: draftHoverModules.length,
          max: OVERVIEW_WIDGET_KEYS.length,
        }),
        label: isEmptyHover ? t('settings.str.hoverEmptyHint') : '',
        emptyState: isEmptyHover,
      });
      hoverSection.refs.setBadge(
        isEmptyHover
          ? t('settings.str.hoverBadgeOff')
          : t('settings.str.hoverBadgeCount', { count: draftHoverModules.length })
      );
      const isDefault =
        isSameList(draftHoverModules, DEFAULT_CLIENT_HOVER_MODULES) &&
        draftHoverSyncOverview === DEFAULT_CLIENT_HOVER_SYNC_OVERVIEW_METRICS &&
        draftHoverMetricRows === DEFAULT_CLIENT_HOVER_METRIC_ROWS &&
        isSameSizeMap(draftHoverMetricSizes, DEFAULT_CLIENT_HOVER_METRIC_SIZES) &&
        draftHoverMetricTextMode === DEFAULT_CLIENT_HOVER_METRIC_TEXT_MODE &&
        isSameList(draftHoverMetrics, DEFAULT_CLIENT_HOVER_METRICS);
      hoverSection.refs.setResetDisabled(isDefault);
      refreshHoverPreview();
    }

    // --- Pane 3: 实时监控布局 (`overview`) ---
    const overviewPreviewContainerEl = h('div', { className: 'overview-modules-host is-preview' });

    function commitOverviewModules(nextModules) {
      draftOverviewModules = normalizeClientOverviewModules(nextModules);
      syncOverviewSectionMeta();
      props.onLayoutChange?.();
      void persistStructurePatch(overviewSection, { overviewModules: draftOverviewModules });
    }

    function openOverviewMetricMenu(metricKey, anchorEl) {
      const fullIdx = draftOverviewMetrics.indexOf(metricKey);
      if (fullIdx < 0) return;
      canvasMenu.open({
        anchorEl,
        mode: 'replace',
        title: t('settings.str.canvasSwitchMetricTitle'),
        currentValue: metricKey,
        items: draftOverviewMetrics,
        options: getOverviewMetricOptions(),
        canRemove: draftOverviewMetrics.length > 1,
        minRemoveHint: t('settings.slot.minReached', { min: 1 }),
        onSelect: (nextVal) => {
          const next = applyCanvasSlotSelection(draftOverviewMetrics, fullIdx, nextVal);
          if (next) commitOverviewMetricsOrder(next);
        },
        onRemove: () => {
          if (draftOverviewMetrics.length <= 1) return;
          commitOverviewMetricsOrder(draftOverviewMetrics.filter((_, idx) => idx !== fullIdx));
        },
      });
    }

    function openOverviewAddMetricMenu(anchorEl) {
      if (draftOverviewMetrics.length >= MAX_CLIENT_OVERVIEW_METRICS) return;
      canvasMenu.open({
        anchorEl,
        mode: 'add',
        align: 'center',
        title: t('settings.str.canvasAddMetricTitle'),
        items: draftOverviewMetrics,
        options: getOverviewMetricOptions(),
        onSelect: (nextVal) => {
          if (
            draftOverviewMetrics.length >= MAX_CLIENT_OVERVIEW_METRICS ||
            draftOverviewMetrics.includes(nextVal)
          ) {
            return;
          }
          commitOverviewMetricsOrder([...draftOverviewMetrics, nextVal]);
        },
      });
    }

    function openOverviewModuleMenu(moduleIdx, moduleKey, anchorEl) {
      canvasMenu.open({
        anchorEl,
        mode: 'replace',
        align: 'right',
        title: t('settings.str.canvasSwitchModuleTitle'),
        currentValue: moduleKey,
        items: draftOverviewModules,
        options: getOverviewModuleOptions(),
        canRemove: draftOverviewModules.length > 1,
        minRemoveHint: t('settings.slot.minReached', { min: 1 }),
        onSelect: (nextVal) => {
          const next = applyCanvasSlotSelection(draftOverviewModules, moduleIdx, nextVal);
          if (next) commitOverviewModules(next);
        },
        onRemove: () => {
          if (draftOverviewModules.length <= 1) return;
          commitOverviewModules(draftOverviewModules.filter((_, idx) => idx !== moduleIdx));
        },
      });
    }

    const overviewPreviewHost = createDynamicWidgetHost({
      containerEl: overviewPreviewContainerEl,
      mode: 'overview',
      preview: true,
      isVisibleFn: () => isStructureVisible() && activeThirdTab === 'overview',
      initialModuleKeys: [],
      onDragStart: closeCanvasMenu,
      onClickModule: openOverviewModuleMenu,
      onClickMetric: (_, metricKey, cellEl) => openOverviewMetricMenu(metricKey, cellEl),
      onClickAddMetric: openOverviewAddMetricMenu,
      onPreviewModules: (previewModules) => {
        draftOverviewModules = normalizeClientOverviewModules(previewModules);
        patchAttr(overviewMetricsHintEl, 'hidden', draftOverviewModules.includes('metrics'));
      },
      onReorderModules: commitOverviewModules,
      onPreviewMetrics: (previewMetrics) => {
        draftOverviewMetrics = normalizeClientOverviewMetrics(previewMetrics);
        syncOverviewOverflowStrip();
        if (draftHoverSyncOverview) {
          syncHoverOverflowStrip();
          refreshHoverPreview();
        }
      },
      onReorderMetrics: commitOverviewMetricsOrder,
      onPreviewMetricSizes: (previewSizes) => {
        draftOverviewMetricSizes = normalizeClientOverviewMetricSizes(previewSizes);
        syncOverviewOverflowStrip();
        if (draftHoverSyncOverview) {
          syncHoverOverflowStrip();
          refreshHoverPreview();
        }
      },
      onResizeMetricSizes: commitOverviewMetricSizes,
    });

    const overviewMetricOverflowStrip = createMetricOverflowStrip({
      dataTarget: 'overview',
      onClickChip: (metricKey, chipEl) => openOverviewMetricMenu(metricKey, chipEl),
    });

    const overviewModuleAddSlot = createCanvasAddSlot({
      dataTarget: 'overview-module',
      onClick: (btnEl) => {
        if (draftOverviewModules.length >= OVERVIEW_WIDGET_KEYS.length) return;
        canvasMenu.open({
          anchorEl: btnEl,
          mode: 'add',
          align: 'center',
          title: t('settings.str.canvasAddModuleTitle'),
          items: draftOverviewModules,
          options: getOverviewModuleOptions(),
          onSelect: (nextVal) => {
            if (
              draftOverviewModules.length >= OVERVIEW_WIDGET_KEYS.length ||
              draftOverviewModules.includes(nextVal)
            ) {
              return;
            }
            commitOverviewModules([...draftOverviewModules, nextVal]);
          },
        });
      },
    });

    const overviewPreviewCanvas = h('div', { className: 'structure-preview-canvas' }, [
      overviewPreviewContainerEl,
      overviewMetricOverflowStrip.el,
      overviewModuleAddSlot.el,
    ]);

    const overviewMetricRowsLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.metricHeightLabel'),
    });
    const overviewMetricTextModeLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.metricTextModeLabel'),
    });
    const overviewMetricsHintEl = h('span', {
      className: 'settings-hint-text',
      hidden: true,
      text: t('settings.str.overviewMetricsInactiveHint'),
    });
    const quotaDisplayModeLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.quotaDisplayModeLabel'),
    });

    const overviewMetricRowsSwitch = SegmentedControl({
      ariaLabel: t('settings.str.metricHeightLabel'),
      modelValue: String(draftOverviewMetricRows),
      options: getMetricRowsOptions(),
      onUpdateModelValue: (val) => {
        closeCanvasMenu();
        const nextRows = normalizeClientOverviewMetricRows(val);
        if (nextRows === draftOverviewMetricRows) return;
        draftOverviewMetricRows = nextRows;
        syncOverviewSectionMeta();
        if (draftHoverSyncOverview) {
          syncHoverSectionMeta();
        }
        props.onLayoutChange?.();
        void persistStructurePatch(overviewSection, {
          overviewMetricRows: draftOverviewMetricRows,
          overviewMetricSizes: { ...draftOverviewMetricSizes },
          overviewMetricStyle: deriveClientMetricCardStyle(
            draftOverviewMetricRows,
            draftOverviewMetrics,
            draftOverviewMetricSizes
          ),
        });
      },
    });

    const overviewMetricTextModeSwitch = SegmentedControl({
      ariaLabel: t('settings.str.metricTextModeLabel'),
      modelValue: draftOverviewMetricTextMode,
      options: getMetricTextModeOptions(),
      onUpdateModelValue: (val) => {
        closeCanvasMenu();
        const nextMode = normalizeClientOverviewMetricTextMode(val);
        if (nextMode === draftOverviewMetricTextMode) return;
        draftOverviewMetricTextMode = nextMode;
        syncOverviewSectionMeta();
        if (draftHoverSyncOverview) {
          syncHoverSectionMeta();
        }
        props.onLayoutChange?.();
        void persistStructurePatch(overviewSection, {
          overviewMetricTextMode: draftOverviewMetricTextMode,
        });
      },
    });

    const quotaDisplayModeToggle = SegmentedControl({
      ariaLabel: t('settings.str.quotaDisplayModeLabel'),
      modelValue: draftQuotaDisplayMode,
      options: getQuotaDisplayModeOptions(),
      onUpdateModelValue: (val) => {
        closeCanvasMenu();
        const nextMode = normalizeClientQuotaDisplayMode(val);
        if (nextMode === draftQuotaDisplayMode) return;
        draftQuotaDisplayMode = nextMode;
        syncOverviewSectionMeta();
        refreshHoverPreview();
        props.onLayoutChange?.();
        void persistStructurePatch(overviewSection, {
          quotaDisplayMode: draftQuotaDisplayMode,
        });
      },
    });

    const overviewSection = CollapsibleSection({
      collapsible: false,
      icon: 'pulse',
      title: t('settings.str.overviewSection'),
      badgeText: t('settings.str.overviewBadge', {
        modCount: draftOverviewModules.length,
        metCount: draftOverviewMetrics.length,
      }),
      onReset: () => {
        closeCanvasMenu();
        draftOverviewModules = [...DEFAULT_CLIENT_OVERVIEW_MODULES];
        draftOverviewMetricRows = DEFAULT_CLIENT_OVERVIEW_METRIC_ROWS;
        draftOverviewMetricSizes = { ...DEFAULT_CLIENT_OVERVIEW_METRIC_SIZES };
        draftOverviewMetricTextMode = DEFAULT_CLIENT_OVERVIEW_METRIC_TEXT_MODE;
        draftOverviewMetrics = [...DEFAULT_CLIENT_OVERVIEW_METRICS];
        draftQuotaDisplayMode = DEFAULT_CLIENT_QUOTA_DISPLAY_MODE;
        syncOverviewSectionMeta();
        if (draftHoverSyncOverview) {
          syncHoverSectionMeta();
        } else {
          refreshHoverPreview();
        }
        props.onLayoutChange?.();
        void persistStructurePatch(
          overviewSection,
          {
            overviewModules: [...DEFAULT_CLIENT_OVERVIEW_MODULES],
            overviewMetricRows: DEFAULT_CLIENT_OVERVIEW_METRIC_ROWS,
            overviewMetricSizes: { ...DEFAULT_CLIENT_OVERVIEW_METRIC_SIZES },
            overviewMetricTextMode: DEFAULT_CLIENT_OVERVIEW_METRIC_TEXT_MODE,
            overviewMetricStyle: deriveClientMetricCardStyle(
              DEFAULT_CLIENT_OVERVIEW_METRIC_ROWS,
              DEFAULT_CLIENT_OVERVIEW_METRICS,
              DEFAULT_CLIENT_OVERVIEW_METRIC_SIZES
            ),
            overviewMetrics: [...DEFAULT_CLIENT_OVERVIEW_METRICS],
            quotaDisplayMode: DEFAULT_CLIENT_QUOTA_DISPLAY_MODE,
          },
          'settings.resetDone'
        );
      },
      children: [
        overviewPreviewCanvas,
        h('div', { className: 'settings-divider' }),
        h('div', { className: 'form-row' }, [
          h('div', { className: 'settings-inline-row is-wrap-narrow' }, [
            overviewMetricRowsLabelEl,
            overviewMetricRowsSwitch.el,
          ]),
          h('div', { className: 'settings-inline-row is-wrap-narrow' }, [
            overviewMetricTextModeLabelEl,
            overviewMetricTextModeSwitch.el,
          ]),
          h('div', { className: 'settings-inline-row' }, [
            quotaDisplayModeLabelEl,
            quotaDisplayModeToggle.el,
          ]),
          overviewMetricsHintEl,
        ]),
      ],
    });

    function syncOverviewOverflowStrip() {
      const metricsModuleActive = draftOverviewModules.includes('metrics');
      const layout = getEffectiveOverviewLayout();
      overviewMetricOverflowStrip.update({
        visible: metricsModuleActive,
        overflowKeys: layout.overflowKeys,
        options: getOverviewMetricOptions(),
      });
    }

    function refreshOverviewPreview() {
      if (!isStructureVisible() || activeThirdTab !== 'overview') return;
      overviewPreviewHost.update({
        moduleKeys: draftOverviewModules,
        data: buildDraftTelemetry(),
      });
    }

    function syncOverviewSectionMeta() {
      const layout = getEffectiveOverviewLayout();
      const moduleOpts = getOverviewModuleOptions();
      overviewMetricRowsSwitch.setProps({
        modelValue: String(draftOverviewMetricRows),
        options: getMetricRowsOptions(),
        ariaLabel: t('settings.str.metricHeightLabel'),
      });
      overviewMetricTextModeSwitch.setProps({
        modelValue: draftOverviewMetricTextMode,
        options: getMetricTextModeOptions(),
        ariaLabel: t('settings.str.metricTextModeLabel'),
      });
      quotaDisplayModeToggle.setProps({
        modelValue: draftQuotaDisplayMode,
        options: getQuotaDisplayModeOptions(),
        ariaLabel: t('settings.str.quotaDisplayModeLabel'),
      });
      const metricsModuleActive = draftOverviewModules.includes('metrics');
      patchAttr(overviewMetricsHintEl, 'hidden', metricsModuleActive);
      syncOverviewOverflowStrip();
      overviewModuleAddSlot.setState({
        visible:
          draftOverviewModules.length < OVERVIEW_WIDGET_KEYS.length &&
          hasUnusedOption(draftOverviewModules, moduleOpts),
        ariaLabel: t('settings.str.addOverviewModule', {
          count: draftOverviewModules.length,
          max: OVERVIEW_WIDGET_KEYS.length,
        }),
      });
      overviewSection.refs.setBadge(
        t('settings.str.overviewBadge', {
          modCount: draftOverviewModules.length,
          metCount: layout.placements.length,
        })
      );
      const isDefault =
        isSameList(draftOverviewModules, DEFAULT_CLIENT_OVERVIEW_MODULES) &&
        draftOverviewMetricRows === DEFAULT_CLIENT_OVERVIEW_METRIC_ROWS &&
        isSameSizeMap(draftOverviewMetricSizes, DEFAULT_CLIENT_OVERVIEW_METRIC_SIZES) &&
        draftOverviewMetricTextMode === DEFAULT_CLIENT_OVERVIEW_METRIC_TEXT_MODE &&
        isSameList(draftOverviewMetrics, DEFAULT_CLIENT_OVERVIEW_METRICS) &&
        draftQuotaDisplayMode === DEFAULT_CLIENT_QUOTA_DISPLAY_MODE;
      overviewSection.refs.setResetDisabled(isDefault);
      refreshOverviewPreview();
    }

    // --- Pane 4: 调用明细字段 (`steps`) ---
    function commitStepColumns(nextCols) {
      draftStepColumns = normalizeClientStepColumns(nextCols);
      syncStepsSectionMeta();
      props.onLayoutChange?.();
      void persistStructurePatch(stepsSection, { stepTableColumns: draftStepColumns });
    }

    function openStepColumnMenu(colIdx, colKey, thEl) {
      const options = getStepColumnOptions(draftStepTokenComboFormat);
      canvasMenu.open({
        anchorEl: thEl,
        mode: 'replace',
        title: t('settings.str.canvasSwitchColTitle'),
        currentValue: colKey,
        items: draftStepColumns,
        options,
        canRemove: draftStepColumns.length > 2,
        minRemoveHint: t('settings.slot.minReached', { min: 2 }),
        onSelect: (nextVal) => {
          const next = applyCanvasSlotSelection(draftStepColumns, colIdx, nextVal);
          if (next) commitStepColumns(next);
        },
        onRemove: () => {
          if (draftStepColumns.length <= 2) return;
          commitStepColumns(draftStepColumns.filter((_, idx) => idx !== colIdx));
        },
      });
    }

    const stepTablePreview = StepTableWidget({
      standalone: true,
      interactiveBadges: false,
      onDragStart: closeCanvasMenu,
      onClickColumn: openStepColumnMenu,
      onPreviewColumns: (previewCols) => {
        draftStepColumns = normalizeClientStepColumns(previewCols);
      },
      onReorderColumns: commitStepColumns,
    });

    const stepColAddSlot = createCanvasAddSlot({
      dataTarget: 'step-column',
      onClick: (btnEl) => {
        if (draftStepColumns.length >= 14) return;
        const options = getStepColumnOptions(draftStepTokenComboFormat);
        canvasMenu.open({
          anchorEl: btnEl,
          mode: 'add',
          align: 'center',
          title: t('settings.str.canvasAddColTitle'),
          items: draftStepColumns,
          options,
          onSelect: (nextVal) => {
            if (draftStepColumns.length >= 14 || draftStepColumns.includes(nextVal)) return;
            commitStepColumns([...draftStepColumns, nextVal]);
          },
        });
      },
    });

    const stepsPreviewCanvas = h('div', { className: 'structure-preview-canvas' }, [
      stepTablePreview.el,
      stepColAddSlot.el,
    ]);

    const stepTurnRailLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.stepTurnRailToggle'),
    });
    const stepAgentBadgeLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.stepAgentBadgeToggle'),
    });
    const stepSpeedColorLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.stepSpeedColorToggle'),
    });
    const stepFilterToolbarLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.stepFilterToolbarToggle'),
    });
    const stepSafetyReviewLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.stepSafetyReviewToggle'),
    });
    const stepSafetyReviewHintEl = h('span', {
      className: 'settings-hint-text',
      text: t('settings.str.stepSafetyReviewHint'),
    });
    const stepTokenComboLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.stepTokenComboLabel'),
    });
    const stepTokenComboHintEl = h('span', {
      className: 'settings-hint-text',
      text: t('settings.str.stepTokenComboHint'),
    });

    const stepTurnRailToggle = ToggleSwitch({
      ariaLabelKey: 'settings.str.stepTurnRailToggle',
      preset: 'visibility',
      modelValue: 'hide',
      onUpdateModelValue: (val) => {
        draftShowStepTurnRail = val !== 'hide';
        syncStepsSectionMeta();
        void persistStructurePatch(stepsSection, {
          showStepTurnRail: draftShowStepTurnRail,
        });
      },
    });

    const stepAgentBadgeToggle = ToggleSwitch({
      ariaLabelKey: 'settings.str.stepAgentBadgeToggle',
      preset: 'visibility',
      modelValue: 'show',
      onUpdateModelValue: (val) => {
        draftShowStepAgentBadge = val !== 'hide';
        syncStepsSectionMeta();
        void persistStructurePatch(stepsSection, {
          showStepAgentBadge: draftShowStepAgentBadge,
        });
      },
    });

    const stepSpeedColorToggle = ToggleSwitch({
      ariaLabelKey: 'settings.str.stepSpeedColorToggle',
      preset: 'enable',
      modelValue: 'off',
      onUpdateModelValue: (val) => {
        draftShowStepSpeedColor = val !== 'off';
        syncStepsSectionMeta();
        void persistStructurePatch(stepsSection, {
          showStepSpeedColor: draftShowStepSpeedColor,
        });
      },
    });

    const stepFilterToolbarToggle = ToggleSwitch({
      ariaLabelKey: 'settings.str.stepFilterToolbarToggle',
      preset: 'enable',
      modelValue: 'off',
      onUpdateModelValue: (val) => {
        draftShowStepFilterToolbar = val !== 'off';
        syncStepsSectionMeta();
        void persistStructurePatch(stepsSection, {
          showStepFilterToolbar: draftShowStepFilterToolbar,
        });
      },
    });

    const stepSafetyReviewToggle = ToggleSwitch({
      ariaLabelKey: 'settings.str.stepSafetyReviewToggle',
      preset: 'enable',
      modelValue: 'off',
      onUpdateModelValue: (val) => {
        draftShowStepSafetyReview = val !== 'off';
        syncStepsSectionMeta();
        void persistStructurePatch(stepsSection, {
          showStepSafetyReview: draftShowStepSafetyReview,
        });
      },
    });

    function commitStepTokenComboInput() {
      const rawTrimmed = String(stepTokenComboInput.value || '').trim();
      const normFmt = normalizeClientStepTokenComboFormat(rawTrimmed);
      rawStepTokenComboText = normFmt;
      draftStepTokenComboFormat = normFmt;
      stepTokenComboInput.value = normFmt;
      if (rawTrimmed && !draftStepColumns.includes('tokens_custom')) {
        const comboIdx = draftStepColumns.findIndex(
          (k) => k === 'tokens_combo' || k === 'tokens_io_cache'
        );
        if (comboIdx >= 0) {
          const nextCols = [...draftStepColumns];
          nextCols[comboIdx] = 'tokens_custom';
          draftStepColumns = normalizeClientStepColumns(nextCols);
        } else {
          draftStepColumns = normalizeClientStepColumns([...draftStepColumns, 'tokens_custom']);
        }
      }
      syncStepsSectionMeta();
      props.onLayoutChange?.();
      void persistStructurePatch(stepsSection, {
        stepTokenComboFormat: draftStepTokenComboFormat,
        stepTableColumns: draftStepColumns,
      });
    }

    const stepTokenComboInput = h('input', {
      type: 'text',
      className: 'settings-text-input',
      spellcheck: 'false',
      value: rawStepTokenComboText,
      placeholder: t('settings.str.stepTokenComboPlaceholder'),
      'aria-label': t('settings.str.stepTokenComboLabel'),
      onInput: () => {
        rawStepTokenComboText = stepTokenComboInput.value;
        draftStepTokenComboFormat = normalizeClientStepTokenComboFormat(rawStepTokenComboText);
        refreshStepsPreview();
      },
      onChange: () => {
        commitStepTokenComboInput();
      },
      onKeydown: (e) => {
        if (e?.key === 'Enter') {
          e.preventDefault();
          stepTokenComboInput.blur();
        }
      },
    });

    const stepsSection = CollapsibleSection({
      collapsible: false,
      icon: 'table',
      title: t('settings.str.stepsSection'),
      badgeText: t('settings.str.stepsBadge', { count: draftStepColumns.length }),
      onReset: () => {
        closeCanvasMenu();
        draftShowStepTurnRail = false;
        draftShowStepAgentBadge = true;
        draftShowStepSpeedColor = false;
        draftShowStepFilterToolbar = false;
        draftShowStepSafetyReview = false;
        draftStepTokenComboFormat = DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT;
        rawStepTokenComboText = DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT;
        stepTokenComboInput.value = DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT;
        draftStepColumns = [...DEFAULT_CLIENT_STEP_COLUMNS];
        syncStepsSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(
          stepsSection,
          {
            showStepTurnRail: false,
            showStepAgentBadge: true,
            showStepSpeedColor: false,
            showStepFilterToolbar: false,
            showStepSafetyReview: false,
            stepTokenComboFormat: DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT,
            stepTableColumns: [...DEFAULT_CLIENT_STEP_COLUMNS],
          },
          'settings.resetDone'
        );
      },
      children: [
        stepsPreviewCanvas,
        h('div', { className: 'settings-divider' }),
        h('div', { className: 'settings-inline-row' }, [
          stepTurnRailLabelEl,
          stepTurnRailToggle.el,
        ]),
        h('div', { className: 'settings-inline-row' }, [
          stepAgentBadgeLabelEl,
          stepAgentBadgeToggle.el,
        ]),
        h('div', { className: 'settings-inline-row' }, [
          stepSpeedColorLabelEl,
          stepSpeedColorToggle.el,
        ]),
        h('div', { className: 'settings-inline-row' }, [
          stepFilterToolbarLabelEl,
          stepFilterToolbarToggle.el,
        ]),
        h('div', { className: 'settings-inline-row' }, [
          stepSafetyReviewLabelEl,
          stepSafetyReviewToggle.el,
        ]),
        stepSafetyReviewHintEl,
        h('div', { className: 'settings-divider' }),
        h('div', { className: 'form-row' }, [
          stepTokenComboLabelEl,
          stepTokenComboInput,
          stepTokenComboHintEl,
        ]),
      ],
    });

    function refreshStepsPreview() {
      if (!isStructureVisible() || activeThirdTab !== 'steps') return;
      const mockData = buildDraftTelemetry();
      const mockSteps = mockData.activeConversation?.recentSteps || [];
      const previewCols =
        document?.activeElement === stepTokenComboInput &&
        String(rawStepTokenComboText || '').trim() &&
        !draftStepColumns.includes('tokens_custom')
          ? normalizeClientStepColumns(
              draftStepColumns.some((k) => k === 'tokens_combo' || k === 'tokens_io_cache')
                ? draftStepColumns.map((k) =>
                    k === 'tokens_combo' || k === 'tokens_io_cache' ? 'tokens_custom' : k
                  )
                : [...draftStepColumns, 'tokens_custom']
            )
          : draftStepColumns;
      stepTablePreview.refs.renderStepTable(
        mockSteps,
        'mock-preview-conv',
        previewCols,
        getEffectiveLocale(),
        {
          effectiveScopes: ['all'],
          hasSubagents: true,
          isMergedMultiAgents: true,
          showStepTurnRail: draftShowStepTurnRail,
          showStepAgentBadge: draftShowStepAgentBadge,
          showStepSpeedColor: draftShowStepSpeedColor,
          showStepSafetyReview: draftShowStepSafetyReview,
          stepTokenComboFormat: draftStepTokenComboFormat,
          displaySettings: mockData.settings,
        }
      );
    }

    function syncStepsSectionMeta() {
      stepTurnRailToggle.setProps({
        modelValue: draftShowStepTurnRail ? 'show' : 'hide',
      });
      stepAgentBadgeToggle.setProps({
        modelValue: draftShowStepAgentBadge ? 'show' : 'hide',
      });
      stepSpeedColorToggle.setProps({
        modelValue: draftShowStepSpeedColor ? 'on' : 'off',
      });
      stepFilterToolbarToggle.setProps({
        modelValue: draftShowStepFilterToolbar ? 'on' : 'off',
      });
      stepSafetyReviewToggle.setProps({
        modelValue: draftShowStepSafetyReview ? 'on' : 'off',
      });
      if (document?.activeElement !== stepTokenComboInput) {
        stepTokenComboInput.value = rawStepTokenComboText;
      }
      const stepOptions = getStepColumnOptions(draftStepTokenComboFormat);
      stepColAddSlot.setState({
        visible:
          draftStepColumns.length < 14 && hasUnusedOption(draftStepColumns, stepOptions),
        ariaLabel: t('settings.str.addStepCol', { count: draftStepColumns.length, max: 14 }),
      });
      stepsSection.refs.setBadge(t('settings.str.stepsBadge', { count: draftStepColumns.length }));
      const isDefault =
        draftShowStepTurnRail === false &&
        draftShowStepAgentBadge === true &&
        draftShowStepSpeedColor === false &&
        draftShowStepFilterToolbar === false &&
        draftShowStepSafetyReview === false &&
        draftStepTokenComboFormat === DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT &&
        isSameList(draftStepColumns, DEFAULT_CLIENT_STEP_COLUMNS);
      stepsSection.refs.setResetDisabled(isDefault);
      refreshStepsPreview();
    }

    function syncPreviewTickers() {
      const visible = isStructureVisible();
      if (visible && activeThirdTab === 'hover') {
        hoverPreviewHost.resumeTickers();
      } else {
        hoverPreviewHost.pauseTickers();
      }
      if (visible && activeThirdTab === 'overview') {
        overviewPreviewHost.resumeTickers();
      } else {
        overviewPreviewHost.pauseTickers();
      }
      if (!visible || activeThirdTab !== 'steps') {
        stepTablePreview.refs.hideTurnTip();
      }
    }

    function refreshActivePreview() {
      if (!isStructureVisible()) return;
      if (activeThirdTab === 'mount') refreshMountPreview();
      else if (activeThirdTab === 'hover') refreshHoverPreview();
      else if (activeThirdTab === 'overview') refreshOverviewPreview();
      else if (activeThirdTab === 'steps') refreshStepsPreview();
    }

    function applyActiveThirdTab(nextRawTab) {
      closeCanvasMenu();
      const nextTab = normalizeStructureTabKey(nextRawTab);
      activeThirdTab = nextTab;
      const activeIdx = Math.max(
        0,
        STRUCTURE_THIRD_TABS.findIndex((it) => it.key === nextTab)
      );
      patchStyleVar(thirdNavBar, '--active-third-index', activeIdx);
      for (const [key, entry] of thirdNavBtnMap.entries()) {
        const isActive = key === nextTab;
        patchClasses(entry.btn, { 'is-active': isActive });
        patchAttr(entry.btn, 'aria-selected', isActive ? 'true' : 'false');
      }
      patchAttr(mountSection.el, 'hidden', nextTab !== 'mount');
      syncCliSectionVisibility();
      patchAttr(hoverSection.el, 'hidden', nextTab !== 'hover');
      patchAttr(overviewSection.el, 'hidden', nextTab !== 'overview');
      patchAttr(stepsSection.el, 'hidden', nextTab !== 'steps');
      refreshActivePreview();
      syncPreviewTickers();
      props.onLayoutChange?.();
    }

    rootEl = h('div', { className: 'settings-tab-stack settings-structure-stack' }, [
      mountSection.el,
      cliSection.el,
      hoverSection.el,
      overviewSection.el,
      stepsSection.el,
      canvasMenu.el,
    ]);

    function renderSettings(
      settings,
      windowBridge = latestWindowBridge,
      hostPlatform = latestHostPlatform,
      cliStatusLine = latestCliStatusLine,
      quotas = latestQuotas
    ) {
      if (!settings) return;
      latestSettings = settings;
      if (windowBridge !== undefined) latestWindowBridge = windowBridge;
      if (hostPlatform) latestHostPlatform = hostPlatform;
      if (cliStatusLine !== undefined) latestCliStatusLine = cliStatusLine;
      if (quotas !== undefined) latestQuotas = quotas;
      draftWindowMountMode = isVsCodeExtensionHost()
        ? isForceTopbarOverlay()
          ? 'dual'
          : normalizeClientVsCodeMountMode(settings.vsCodeMountMode)
        : normalizeClientWindowMountMode(
            settings.windowMountMode,
            settings.enableWindowOverlay
          );
      draftPopoverWidthMode = normalizeClientPopoverWidthMode(settings.popoverWidthMode);
      draftPopoverWidth = normalizeClientPopoverWidth(settings.popoverWidth);
      draftEnableCliStatusLine = settings.enableCliStatusLine !== false;
      draftCliStatusLineSlots = normalizeClientCliStatusLineSlots(settings.cliStatusLineSlots);
      draftTopbarMultiSessionMode = normalizeClientTopbarMultiSessionMode(
        settings.topbarMultiSessionMode,
        settings.showTopbarMultiSession
      );
      draftContextAgentMode = normalizeClientContextAgentMode(settings.contextAgentMode);
      draftTopbarSlots = normalizeClientTopbarSlots(settings.topbarCapsuleSlots);
      draftHoverModules = normalizeClientHoverModules(settings.hoverModules);
      draftHoverSyncOverview = normalizeClientHoverSyncOverviewMetrics(
        settings.hoverSyncOverviewMetrics
      );
      const hasHoverBento =
        settings.hoverMetricRows !== undefined || settings.hoverMetricSizes !== undefined;
      draftHoverMetrics = normalizeClientHoverMetrics(settings.hoverMetrics);
      draftHoverMetricRows = normalizeClientHoverMetricRows(
        settings.hoverMetricRows,
        hasHoverBento ? undefined : settings.hoverMetricStyle
      );
      draftHoverMetricSizes = normalizeClientHoverMetricSizes(
        settings.hoverMetricSizes,
        draftHoverMetrics,
        hasHoverBento ? undefined : settings.hoverMetricStyle
      );
      draftHoverMetricTextMode = normalizeClientHoverMetricTextMode(settings.hoverMetricTextMode);
      draftOverviewModules = normalizeClientOverviewModules(settings.overviewModules);
      const hasOverviewBento =
        settings.overviewMetricRows !== undefined || settings.overviewMetricSizes !== undefined;
      draftOverviewMetrics = normalizeClientOverviewMetrics(settings.overviewMetrics);
      draftOverviewMetricRows = normalizeClientOverviewMetricRows(
        settings.overviewMetricRows,
        hasOverviewBento ? undefined : settings.overviewMetricStyle
      );
      draftOverviewMetricSizes = normalizeClientOverviewMetricSizes(
        settings.overviewMetricSizes,
        draftOverviewMetrics,
        hasOverviewBento ? undefined : settings.overviewMetricStyle
      );
      draftOverviewMetricTextMode = normalizeClientOverviewMetricTextMode(
        settings.overviewMetricTextMode
      );
      draftQuotaDisplayMode = normalizeClientQuotaDisplayMode(settings.quotaDisplayMode);
      draftShowStepTurnRail = settings.showStepTurnRail === true;
      draftShowStepAgentBadge = settings.showStepAgentBadge !== false;
      draftShowStepSpeedColor = settings.showStepSpeedColor === true;
      draftShowStepFilterToolbar = settings.showStepFilterToolbar === true;
      draftShowStepSafetyReview = settings.showStepSafetyReview === true;
      draftStepTokenComboFormat = normalizeClientStepTokenComboFormat(
        settings.stepTokenComboFormat
      );
      rawStepTokenComboText = draftStepTokenComboFormat;
      draftStepColumns = normalizeClientStepColumns(settings.stepTableColumns);

      syncMountSectionMeta();
      syncCliSectionMeta();
      syncHoverSectionMeta();
      syncOverviewSectionMeta();
      syncStepsSectionMeta();
    }

    function refreshLabels() {
      closeCanvasMenu();
      patchAttr(thirdNavBar, 'aria-label', t('settings.str.thirdTabAria'));
      for (const entry of thirdNavBtnMap.values()) {
        patchText(entry.labelEl, t(entry.labelKey));
      }

      mountSection.refs.setTitle(t('settings.str.mountSection'));
      mountSection.refs.setResetLabel(t('settings.resetBtn'));
      cliSection.refs.setTitle(t('settings.str.cliSection'));
      cliSection.refs.setResetLabel(t('settings.resetBtn'));
      patchText(mountModeLabelEl, t('settings.str.mountMode'));
      patchText(popoverWidthLabelEl, t('settings.str.popoverWidthLabel'));
      popoverWidthStepper.setProps({ ariaLabel: t('settings.str.popoverWidthLabel') });
      patchText(multiToggleLabelEl, t('settings.str.multiToggle'));
      patchText(contextAgentModeLabelEl, t('settings.str.contextAgentModeLabel'));
      patchText(cliCapsuleLabelEl, t('settings.str.cliCapsuleToggle'));

      hoverSection.refs.setTitle(t('settings.str.hoverSection'));
      hoverSection.refs.setResetLabel(t('settings.resetBtn'));
      patchText(hoverMetricRowsLabelEl, t('settings.str.metricHeightLabel'));
      patchText(hoverMetricTextModeLabelEl, t('settings.str.metricTextModeLabel'));
      patchText(hoverSyncOverviewLabelEl, t('settings.str.hoverSyncOverviewLabel'));

      overviewSection.refs.setTitle(t('settings.str.overviewSection'));
      overviewSection.refs.setResetLabel(t('settings.resetBtn'));
      patchText(overviewMetricRowsLabelEl, t('settings.str.metricHeightLabel'));
      patchText(overviewMetricTextModeLabelEl, t('settings.str.metricTextModeLabel'));
      patchText(overviewMetricsHintEl, t('settings.str.overviewMetricsInactiveHint'));
      patchText(quotaDisplayModeLabelEl, t('settings.str.quotaDisplayModeLabel'));

      stepsSection.refs.setTitle(t('settings.str.stepsSection'));
      stepsSection.refs.setResetLabel(t('settings.resetBtn'));
      patchText(stepTurnRailLabelEl, t('settings.str.stepTurnRailToggle'));
      patchText(stepAgentBadgeLabelEl, t('settings.str.stepAgentBadgeToggle'));
      patchText(stepSpeedColorLabelEl, t('settings.str.stepSpeedColorToggle'));
      patchText(stepFilterToolbarLabelEl, t('settings.str.stepFilterToolbarToggle'));
      stepFilterToolbarToggle.setProps({ ariaLabel: t('settings.str.stepFilterToolbarToggle') });
      patchText(stepSafetyReviewLabelEl, t('settings.str.stepSafetyReviewToggle'));
      patchText(stepSafetyReviewHintEl, t('settings.str.stepSafetyReviewHint'));
      stepSafetyReviewToggle.setProps({ ariaLabel: t('settings.str.stepSafetyReviewToggle') });
      patchText(stepTokenComboLabelEl, t('settings.str.stepTokenComboLabel'));
      patchText(stepTokenComboHintEl, t('settings.str.stepTokenComboHint'));
      patchAttr(stepTokenComboInput, 'placeholder', t('settings.str.stepTokenComboPlaceholder'));
      patchAttr(stepTokenComboInput, 'aria-label', t('settings.str.stepTokenComboLabel'));

      syncMountSectionMeta();
      syncCliSectionMeta();
      syncHoverSectionMeta();
      syncOverviewSectionMeta();
      syncStepsSectionMeta();
    }

    let wasStructureVisible = isStructureVisible();
    const unsubUi = uiStore.subscribe(
      (st) => ({
        activeView: getVisibleMonitorView(st),
        settingsSubTab: st.settingsSubTab,
        settingsStructureTab: st.settingsStructureTab,
      }),
      (slice) => {
        const nowVisible =
          slice.activeView === 'settings' && slice.settingsSubTab === 'structure';
        const enteredStructure = nowVisible && !wasStructureVisible;
        if (!nowVisible) {
          closeCanvasMenu();
        }
        wasStructureVisible = nowVisible;
        if (normalizeStructureTabKey(slice.settingsStructureTab) !== activeThirdTab) {
          applyActiveThirdTab(slice.settingsStructureTab);
        } else {
          if (enteredStructure) {
            refreshActivePreview();
          }
          syncPreviewTickers();
        }
      }
    );

    syncMountSectionMeta();
    syncCliSectionMeta();
    syncHoverSectionMeta();
    syncOverviewSectionMeta();
    syncStepsSectionMeta();
    applyActiveThirdTab(activeThirdTab);

    onCleanup(() => {
      unsubUi();
      teardownActiveCliDrag({ revert: false });
      cliSettleAnimator.clear();
      cliClickSuppressor.clear();
      canvasMenu.destroy();
      mountBridgeNotice.destroy();
      capsulePreviewWidget.destroy();
      hoverPreviewHost.destroy();
      overviewPreviewHost.destroy();
      stepTablePreview.destroy();
      windowMountSelect.destroy();
      popoverWidthStepper.destroy();
      popoverWidthModeToggle.destroy();
      multiSessionToggle.destroy();
      contextAgentModeToggle.destroy();
      cliCapsuleToggle.destroy();
      hoverMetricRowsSwitch.destroy();
      hoverMetricTextModeSwitch.destroy();
      hoverSyncOverviewToggle.destroy();
      overviewMetricRowsSwitch.destroy();
      overviewMetricTextModeSwitch.destroy();
      quotaDisplayModeToggle.destroy();
      stepTurnRailToggle.destroy();
      stepAgentBadgeToggle.destroy();
      stepSpeedColorToggle.destroy();
      stepFilterToolbarToggle.destroy();
      stepSafetyReviewToggle.destroy();
      mountSection.destroy();
      cliSection.destroy();
      hoverSection.destroy();
      overviewSection.destroy();
      stepsSection.destroy();
    });

    return {
      el: rootEl,
      refs: {
        thirdNavBar,
        canvasMenu,
        capsulePreviewWidget,
        mountAddSlot,
        mountBridgeNotice,
        hoverPreviewHost,
        hoverModuleAddSlot,
        hoverMetricOverflowStrip,
        overviewPreviewHost,
        overviewModuleAddSlot,
        overviewMetricOverflowStrip,
        stepTablePreview,
        stepColAddSlot,
        windowMountSelect,
        multiSessionToggle,
        contextAgentModeToggle,
        cliCapsuleToggle,
        cliSection,
        cliStatusGroupEl,
        cliStatusDetailEl,
        cliPreviewEl,
        cliAddSlot,
        cliStatusFooterEl,
        cliStatusHintEl,
        cliStatusActionBtn,
        hoverMetricRowsSwitch,
        hoverMetricTextModeSwitch,
        hoverSyncOverviewToggle,
        overviewMetricRowsSwitch,
        overviewMetricTextModeSwitch,
        quotaDisplayModeToggle,
        stepTurnRailToggle,
        stepAgentBadgeToggle,
        stepSpeedColorToggle,
        stepFilterToolbarToggle,
        stepSafetyReviewToggle,
        mountSection,
        hoverSection,
        overviewSection,
        stepsSection,
        renderSettings,
        refreshLabels,
      },
    };
  },
});
