/**
 * @fileoverview Overview module and metric-layout editing with the real widget preview.
 */
import {
  getMetricRowsOptions,
  getMetricTextModeOptions,
  getQuotaDisplayModeOptions,
  getQuotaPaceMarkerOptions,
  getQuotaResetTimeFormatOptions,
  isSameList,
  isSameSizeMap,
  hasUnusedOption,
  createCanvasAddSlot,
  createMetricOverflowStrip,
} from './structurePreviewControls.js';
import { h, patchAttr, patchText } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { getOverviewMetricOptions } from '../../registries/metricRegistry.js';
import { OVERVIEW_WIDGET_KEYS, createDynamicWidgetHost, getOverviewModuleOptions } from '../../registries/widgetRegistry.js';
import {
  DEFAULT_OVERVIEW_METRICS as DEFAULT_CLIENT_OVERVIEW_METRICS,
  DEFAULT_OVERVIEW_METRIC_ROWS as DEFAULT_CLIENT_OVERVIEW_METRIC_ROWS,
  DEFAULT_OVERVIEW_METRIC_SIZES as DEFAULT_CLIENT_OVERVIEW_METRIC_SIZES,
  DEFAULT_OVERVIEW_METRIC_TEXT_MODE as DEFAULT_CLIENT_OVERVIEW_METRIC_TEXT_MODE,
  DEFAULT_OVERVIEW_MODULES as DEFAULT_CLIENT_OVERVIEW_MODULES,
  DEFAULT_QUOTA_DISPLAY_MODE as DEFAULT_CLIENT_QUOTA_DISPLAY_MODE,
  DEFAULT_QUOTA_PACE_MARKER as DEFAULT_CLIENT_QUOTA_PACE_MARKER,
  DEFAULT_QUOTA_RESET_TIME_FORMAT as DEFAULT_CLIENT_QUOTA_RESET_TIME_FORMAT,
  MAX_OVERVIEW_METRICS as MAX_CLIENT_OVERVIEW_METRICS,
  deriveMetricCardStyleFromLayout as deriveClientMetricCardStyle,
  normalizeModuleConfigs,
  normalizeOverviewMetricRows as normalizeClientOverviewMetricRows,
  normalizeOverviewMetricSizes as normalizeClientOverviewMetricSizes,
  normalizeOverviewMetricTextMode as normalizeClientOverviewMetricTextMode,
  normalizeOverviewMetrics as normalizeClientOverviewMetrics,
  normalizeOverviewModules as normalizeClientOverviewModules,
  normalizeQuotaDisplayMode as normalizeClientQuotaDisplayMode,
  normalizeQuotaPaceMarker as normalizeClientQuotaPaceMarker,
  normalizeQuotaResetTimeFormat as normalizeClientQuotaResetTimeFormat,
  packMetricBentoLayout as packClientMetricBentoLayout,
  resolveEffectiveModuleConfigs,
  resolveMetricStageFamilyForKey,
} from '../../../shared/settings-normalization.mjs';
import { applyCanvasSlotSelection } from '../../components/settings/CanvasSlotMenu.js';
import { CollapsibleSection } from '../../components/settings/CollapsibleSection.js';
import { StageRuleEditor } from '../../components/settings/StageRuleEditor.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { createModuleSubEditor } from './moduleSubEditor.js';

export function OverviewSettingsSection({
  canvasMenu,
  closeCanvasMenu,
  buildDraftTelemetry,
  isStructureVisible,
  persistStructurePatch,
  onLayoutChange,
  isHoverFollowing,
  syncHoverSectionMeta,
  syncHoverOverflowStrip,
  refreshHoverPreview,
  sharedStyleBus = null,
}) {
  let visible = false;
  let draftOverviewModules = [...DEFAULT_CLIENT_OVERVIEW_MODULES];
  let draftOverviewMetricRows = DEFAULT_CLIENT_OVERVIEW_METRIC_ROWS;
  let draftOverviewMetricSizes = { ...DEFAULT_CLIENT_OVERVIEW_METRIC_SIZES };
  let draftOverviewMetricTextMode = DEFAULT_CLIENT_OVERVIEW_METRIC_TEXT_MODE;
  let draftOverviewMetrics = [...DEFAULT_CLIENT_OVERVIEW_METRICS];
  let draftOverviewModuleConfigs = {};
  let draftQuotaDisplayMode = DEFAULT_CLIENT_QUOTA_DISPLAY_MODE;
  let draftQuotaResetTimeFormat = DEFAULT_CLIENT_QUOTA_RESET_TIME_FORMAT;
  let draftQuotaPaceMarker = DEFAULT_CLIENT_QUOTA_PACE_MARKER;
  function getEffectiveOverviewLayout() {
    return packClientMetricBentoLayout({
      rows: draftOverviewMetricRows,
      metrics: draftOverviewMetrics,
      sizes: draftOverviewMetricSizes,
    });
  }

  const commitOverviewMetricSizes = (nextSizes) => {
    draftOverviewMetricSizes = normalizeClientOverviewMetricSizes(nextSizes);
    syncOverviewSectionMeta();
    if (isHoverFollowing()) syncHoverSectionMeta();
    onLayoutChange?.();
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

  const commitOverviewMetricsOrder = (nextMetrics) => {
    draftOverviewMetrics = normalizeClientOverviewMetrics(nextMetrics);
    syncOverviewSectionMeta();
    if (isHoverFollowing()) syncHoverSectionMeta();
    onLayoutChange?.();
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

  // --- Pane 3: 实时监控布局 (`overview`) ---
  const overviewPreviewContainerEl = h('div', { className: 'overview-modules-host is-preview' });

  function commitOverviewModules(nextModules) {
    draftOverviewModules = normalizeClientOverviewModules(nextModules);
    sharedStyleBus?.markCustomMutated?.();
    syncOverviewSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(overviewSection, { overviewModules: draftOverviewModules });
  }

  function commitOverviewModuleConfigs(nextConfigs) {
    draftOverviewModuleConfigs = normalizeModuleConfigs(nextConfigs);
    sharedStyleBus?.markCustomMutated?.();
    syncOverviewSectionMeta();
    if (isHoverFollowing()) syncHoverSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(overviewSection, {
      overviewModuleConfigs: draftOverviewModuleConfigs,
    });
  }

  function commitOverviewMetricCardOverride(metricKey, partial) {
    const eff = resolveEffectiveModuleConfigs('overview', {
      overviewModuleConfigs: draftOverviewModuleConfigs,
    });
    const prevCard = eff.metrics?.cardOverrides?.[metricKey] || {};
    const nextCard = { ...prevCard, ...partial };
    if (!nextCard.textMode || nextCard.textMode === 'default') delete nextCard.textMode;
    if (nextCard.unitMode !== 'compact') delete nextCard.unitMode;
    const nextOverrides = { ...(eff.metrics?.cardOverrides || {}) };
    if (Object.keys(nextCard).length === 0) delete nextOverrides[metricKey];
    else nextOverrides[metricKey] = nextCard;
    commitOverviewModuleConfigs({
      ...eff,
      metrics: { cardOverrides: nextOverrides },
    });
  }

  const subEditor = createModuleSubEditor({
    mode: 'overview',
    getDraft: () => ({
      overviewModuleConfigs: draftOverviewModuleConfigs,
      metricStageRules: sharedStyleBus?.getMetricStageRules?.() || {},
      contextChannelColors: sharedStyleBus?.getContextChannelColors?.() || {},
    }),
    commitModuleConfigs: commitOverviewModuleConfigs,
    previewStageRule: (rules) => sharedStyleBus?.previewMetricStageRules?.(rules),
    commitStageRule: (rules) => sharedStyleBus?.commitMetricStageRules?.(overviewSection, rules),
    previewChannelColor: (colors) => sharedStyleBus?.previewContextChannelColors?.(colors),
    commitChannelColor: (colors) =>
      sharedStyleBus?.commitContextChannelColors?.(overviewSection, colors),
    slotMenu: canvasMenu,
  });

  function openOverviewMetricMenu(metricKey, anchorEl) {
    const fullIdx = draftOverviewMetrics.indexOf(metricKey);
    if (fullIdx < 0) return;
    const disposers = [];
    const afterContent = [];
    const eff = resolveEffectiveModuleConfigs('overview', {
      overviewModuleConfigs: draftOverviewModuleConfigs,
    });
    const cardCfg = eff.metrics?.cardOverrides?.[metricKey] || {};

    const cardTextSeg = SegmentedControl({
      ariaLabel: t('settings.str.metricTextModeLabel'),
      modelValue: cardCfg.textMode || 'default',
      options: [
        { value: 'default', label: t('settings.str.cardTextFollow') },
        ...getMetricTextModeOptions(),
      ],
      onUpdateModelValue: (val) => commitOverviewMetricCardOverride(metricKey, { textMode: val }),
    });
    const cardUnitSeg = SegmentedControl({
      ariaLabel: t('settings.str.cardUnitModeLabel'),
      modelValue: cardCfg.unitMode === 'compact' ? 'compact' : 'full',
      options: [
        { value: 'full', label: t('settings.str.densityFull') },
        { value: 'compact', label: t('settings.str.densityCompact') },
      ],
      onUpdateModelValue: (val) => commitOverviewMetricCardOverride(metricKey, { unitMode: val }),
    });
    disposers.push(() => cardTextSeg.destroy(), () => cardUnitSeg.destroy());

    afterContent.push(
      h('div', { className: 'canvas-menu-section' }, [
        h('div', { className: 'canvas-menu-section-row' }, [
          h('span', {
            className: 'canvas-menu-section-label',
            text: t('settings.str.metricTextModeLabel'),
          }),
          cardTextSeg.el,
        ]),
        h('div', { className: 'canvas-menu-section-row' }, [
          h('span', {
            className: 'canvas-menu-section-label',
            text: t('settings.str.cardUnitModeLabel'),
          }),
          cardUnitSeg.el,
        ]),
      ])
    );

    const stageFamily = resolveMetricStageFamilyForKey(metricKey);
    if (stageFamily && sharedStyleBus) {
      const stageEd = StageRuleEditor({
        family: stageFamily,
        metricStageRules: sharedStyleBus.getMetricStageRules(),
        onPreview: (nextRule) => {
          const nextMap = { ...(sharedStyleBus.getMetricStageRules() || {}) };
          if (!nextRule) delete nextMap[stageFamily];
          else nextMap[stageFamily] = nextRule;
          sharedStyleBus.previewMetricStageRules?.(nextMap);
        },
        onChange: (nextRule) => {
          const nextMap = { ...(sharedStyleBus.getMetricStageRules() || {}) };
          if (!nextRule) delete nextMap[stageFamily];
          else nextMap[stageFamily] = nextRule;
          sharedStyleBus.commitMetricStageRules(overviewSection, nextMap);
        },
        onResize: () => canvasMenu.refreshLayout?.(),
      });
      disposers.push(() => stageEd.destroy());
      afterContent.push(stageEd.el);
    }

    canvasMenu.open({
      anchorEl,
      mode: 'replace',
      wide: true,
      title: t('settings.str.canvasSwitchMetricTitle'),
      currentValue: metricKey,
      items: draftOverviewMetrics,
      options: getOverviewMetricOptions(),
      afterContent,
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
      onCloseCleanup: () => {
        for (const fn of disposers) fn();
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
    subEditor.openModuleMenu({
      moduleKey,
      anchorEl,
      modules: draftOverviewModules,
      minModules: 1,
      allModuleOptions: getOverviewModuleOptions(),
      onSelectModule: (nextVal) => {
        const next = applyCanvasSlotSelection(draftOverviewModules, moduleIdx, nextVal);
        if (next) commitOverviewModules(next);
      },
      onRemoveModule: () => {
        if (draftOverviewModules.length <= 1) return;
        commitOverviewModules(draftOverviewModules.filter((_, idx) => idx !== moduleIdx));
      },
    });
  }

  const overviewPreviewHost = createDynamicWidgetHost({
    containerEl: overviewPreviewContainerEl,
    mode: 'overview',
    preview: true,
    previewEditable: true,
    isVisibleFn: () => isStructureVisible() && visible,
    initialModuleKeys: [],
    onDragStart: closeCanvasMenu,
    onClickModule: openOverviewModuleMenu,
    onClickSubElement: (modKey, partKey, el, extra) =>
      subEditor.openSubElementMenu(modKey, partKey, el, extra),
    onRestoreSubElement: (modKey, restoreKey, extra) =>
      subEditor.restoreSubElement(modKey, restoreKey, extra),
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
      if (isHoverFollowing()) {
        syncHoverOverflowStrip();
        refreshHoverPreview();
      }
    },
    onReorderMetrics: commitOverviewMetricsOrder,
    onPreviewMetricSizes: (previewSizes) => {
      draftOverviewMetricSizes = normalizeClientOverviewMetricSizes(previewSizes);
      syncOverviewOverflowStrip();
      if (isHoverFollowing()) {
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
          if (draftOverviewModules.length >= OVERVIEW_WIDGET_KEYS.length || draftOverviewModules.includes(nextVal)) return;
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
  const quotaResetTimeFormatLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.quotaResetTimeFormatLabel'),
  });
  const quotaPaceMarkerLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.quotaPaceMarkerLabel'),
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
      if (isHoverFollowing()) {
        syncHoverSectionMeta();
      }
      onLayoutChange?.();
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
      if (isHoverFollowing()) {
        syncHoverSectionMeta();
      }
      onLayoutChange?.();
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
      onLayoutChange?.();
      void persistStructurePatch(overviewSection, {
        quotaDisplayMode: draftQuotaDisplayMode,
      });
    },
  });

  const quotaResetTimeFormatToggle = SegmentedControl({
    ariaLabel: t('settings.str.quotaResetTimeFormatLabel'),
    modelValue: draftQuotaResetTimeFormat,
    options: getQuotaResetTimeFormatOptions(),
    onUpdateModelValue: (val) => {
      closeCanvasMenu();
      const nextFormat = normalizeClientQuotaResetTimeFormat(val);
      if (nextFormat === draftQuotaResetTimeFormat) return;
      draftQuotaResetTimeFormat = nextFormat;
      syncOverviewSectionMeta();
      refreshHoverPreview();
      onLayoutChange?.();
      void persistStructurePatch(overviewSection, {
        quotaResetTimeFormat: draftQuotaResetTimeFormat,
      });
    },
  });

  const quotaPaceMarkerToggle = SegmentedControl({
    ariaLabel: t('settings.str.quotaPaceMarkerLabel'),
    modelValue: draftQuotaPaceMarker,
    options: getQuotaPaceMarkerOptions(),
    onUpdateModelValue: (val) => {
      closeCanvasMenu();
      const nextPace = normalizeClientQuotaPaceMarker(val);
      if (nextPace === draftQuotaPaceMarker) return;
      draftQuotaPaceMarker = nextPace;
      syncOverviewSectionMeta();
      refreshHoverPreview();
      onLayoutChange?.();
      void persistStructurePatch(overviewSection, {
        quotaPaceMarker: draftQuotaPaceMarker,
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
      draftOverviewModuleConfigs = {};
      draftQuotaDisplayMode = DEFAULT_CLIENT_QUOTA_DISPLAY_MODE;
      draftQuotaResetTimeFormat = DEFAULT_CLIENT_QUOTA_RESET_TIME_FORMAT;
      draftQuotaPaceMarker = DEFAULT_CLIENT_QUOTA_PACE_MARKER;
      syncOverviewSectionMeta();
      if (isHoverFollowing()) {
        syncHoverSectionMeta();
      } else {
        refreshHoverPreview();
      }
      onLayoutChange?.();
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
          overviewModuleConfigs: {},
          quotaDisplayMode: DEFAULT_CLIENT_QUOTA_DISPLAY_MODE,
          quotaResetTimeFormat: DEFAULT_CLIENT_QUOTA_RESET_TIME_FORMAT,
          quotaPaceMarker: DEFAULT_CLIENT_QUOTA_PACE_MARKER,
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
        h('div', { className: 'settings-inline-row is-wrap-narrow' }, [
          quotaResetTimeFormatLabelEl,
          quotaResetTimeFormatToggle.el,
        ]),
        h('div', { className: 'settings-inline-row is-wrap-narrow' }, [
          quotaPaceMarkerLabelEl,
          quotaPaceMarkerToggle.el,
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
    if (!isStructureVisible() || !visible) return;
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
    quotaResetTimeFormatToggle.setProps({
      modelValue: draftQuotaResetTimeFormat,
      options: getQuotaResetTimeFormatOptions(),
      ariaLabel: t('settings.str.quotaResetTimeFormatLabel'),
    });
    quotaPaceMarkerToggle.setProps({
      modelValue: draftQuotaPaceMarker,
      options: getQuotaPaceMarkerOptions(),
      ariaLabel: t('settings.str.quotaPaceMarkerLabel'),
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
      Object.keys(draftOverviewModuleConfigs).length === 0 &&
      draftQuotaDisplayMode === DEFAULT_CLIENT_QUOTA_DISPLAY_MODE &&
      draftQuotaResetTimeFormat === DEFAULT_CLIENT_QUOTA_RESET_TIME_FORMAT &&
      draftQuotaPaceMarker === DEFAULT_CLIENT_QUOTA_PACE_MARKER;
    overviewSection.refs.setResetDisabled(isDefault);
    refreshOverviewPreview();
  }

  function getMetricDraft() {
    return { overviewMetricRows: draftOverviewMetricRows, overviewMetricSizes: draftOverviewMetricSizes,
      overviewMetricTextMode: draftOverviewMetricTextMode, overviewMetrics: draftOverviewMetrics };
  }

  function getModuleConfigsDraft() {
    return draftOverviewModuleConfigs;
  }

  function applyModuleConfigsDraft(nextConfigs) {
    draftOverviewModuleConfigs = normalizeModuleConfigs(nextConfigs);
    syncOverviewSectionMeta();
  }

  function getDraftSettings() {
    return { overviewModules: draftOverviewModules, overviewMetricRows: draftOverviewMetricRows,
      overviewMetricSizes: { ...draftOverviewMetricSizes }, overviewMetricTextMode: draftOverviewMetricTextMode,
      overviewMetrics: draftOverviewMetrics, overviewModuleConfigs: draftOverviewModuleConfigs,
      quotaDisplayMode: draftQuotaDisplayMode,
      quotaResetTimeFormat: draftQuotaResetTimeFormat,
      quotaPaceMarker: draftQuotaPaceMarker,
      overviewMetricStyle: deriveClientMetricCardStyle(draftOverviewMetricRows, draftOverviewMetrics, draftOverviewMetricSizes) };
  }

  function renderSettings(settings) {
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
    draftOverviewModuleConfigs = normalizeModuleConfigs(settings.overviewModuleConfigs);
    draftQuotaDisplayMode = normalizeClientQuotaDisplayMode(settings.quotaDisplayMode);
    draftQuotaResetTimeFormat = normalizeClientQuotaResetTimeFormat(settings.quotaResetTimeFormat);
    draftQuotaPaceMarker = normalizeClientQuotaPaceMarker(settings.quotaPaceMarker);
  }

  function refreshLabels() {
    overviewSection.refs.setTitle(t('settings.str.overviewSection'));
    overviewSection.refs.setResetLabel(t('settings.resetBtn'));
    patchText(overviewMetricRowsLabelEl, t('settings.str.metricHeightLabel'));
    patchText(overviewMetricTextModeLabelEl, t('settings.str.metricTextModeLabel'));
    patchText(overviewMetricsHintEl, t('settings.str.overviewMetricsInactiveHint'));
    patchText(quotaDisplayModeLabelEl, t('settings.str.quotaDisplayModeLabel'));
    patchText(quotaResetTimeFormatLabelEl, t('settings.str.quotaResetTimeFormatLabel'));
    patchText(quotaPaceMarkerLabelEl, t('settings.str.quotaPaceMarkerLabel'));
  }

  function setVisible(next) {
    visible = next;
    patchAttr(overviewSection.el, 'hidden', !next);
  }

  function syncTickers(active) {
    if (active) overviewPreviewHost.resumeTickers();
    else overviewPreviewHost.pauseTickers();
  }

  function destroy() {
    overviewPreviewHost.destroy();
    overviewMetricRowsSwitch.destroy();
    overviewMetricTextModeSwitch.destroy();
    quotaDisplayModeToggle.destroy();
    quotaResetTimeFormatToggle.destroy();
    quotaPaceMarkerToggle.destroy();
    overviewSection.destroy();
  }

  function applyMetricDraftPatch(patch, { previewOnly = false } = {}) {
    if (!patch || typeof patch !== 'object') return;
    if (Object.prototype.hasOwnProperty.call(patch, 'rows')) draftOverviewMetricRows = patch.rows;
    if (Object.prototype.hasOwnProperty.call(patch, 'metrics')) draftOverviewMetrics = patch.metrics;
    if (Object.prototype.hasOwnProperty.call(patch, 'sizes')) draftOverviewMetricSizes = patch.sizes;
    if (Object.prototype.hasOwnProperty.call(patch, 'textMode')) draftOverviewMetricTextMode = patch.textMode;
    if (previewOnly) refreshOverviewPreview();
    else syncOverviewSectionMeta();
  }

  return {
    el: overviewSection.el,
    section: overviewSection,
    getDraftSettings,
    getMetricDraft,
    getModuleConfigsDraft,
    applyModuleConfigsDraft,
    renderSettings,
    refreshLabels,
    setVisible,
    syncTickers,
    destroy,
    sync: syncOverviewSectionMeta,
    refreshPreview: refreshOverviewPreview,
    applyMetricDraftPatch,
    refs: {
      overviewPreviewHost,
      overviewMetricOverflowStrip,
      overviewModuleAddSlot,
      overviewMetricRowsSwitch,
      overviewMetricTextModeSwitch,
      quotaDisplayModeToggle,
      quotaResetTimeFormatToggle,
      quotaPaceMarkerToggle,
    },
  };
}
