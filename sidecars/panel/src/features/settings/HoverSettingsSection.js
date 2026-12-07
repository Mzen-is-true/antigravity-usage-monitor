/**
 * @fileoverview Hover module and metric editing, overview-following and live preview.
 */
import {
  getMetricRowsOptions,
  getMetricTextModeOptions,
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
  DEFAULT_HOVER_METRICS as DEFAULT_CLIENT_HOVER_METRICS,
  DEFAULT_HOVER_METRIC_ROWS as DEFAULT_CLIENT_HOVER_METRIC_ROWS,
  DEFAULT_HOVER_METRIC_SIZES as DEFAULT_CLIENT_HOVER_METRIC_SIZES,
  DEFAULT_HOVER_METRIC_TEXT_MODE as DEFAULT_CLIENT_HOVER_METRIC_TEXT_MODE,
  DEFAULT_HOVER_MODULES as DEFAULT_CLIENT_HOVER_MODULES,
  DEFAULT_HOVER_MODULE_CONFIGS as DEFAULT_CLIENT_HOVER_MODULE_CONFIGS,
  DEFAULT_HOVER_SYNC_OVERVIEW_METRICS as DEFAULT_CLIENT_HOVER_SYNC_OVERVIEW_METRICS,
  MAX_OVERVIEW_METRICS as MAX_CLIENT_OVERVIEW_METRICS,
  cloneDefaultHoverModuleConfigs,
  deriveMetricCardStyleFromLayout as deriveClientMetricCardStyle,
  normalizeHoverMetricRows as normalizeClientHoverMetricRows,
  normalizeHoverMetricSizes as normalizeClientHoverMetricSizes,
  normalizeHoverMetricTextMode as normalizeClientHoverMetricTextMode,
  normalizeHoverMetrics as normalizeClientHoverMetrics,
  normalizeHoverModules as normalizeClientHoverModules,
  normalizeHoverModuleConfigs,
  normalizeHoverSyncOverviewMetrics as normalizeClientHoverSyncOverviewMetrics,
  normalizeModuleConfigs,
  packMetricBentoLayout as packClientMetricBentoLayout,
  resolveEffectiveModuleConfigs,
  resolveMetricStageFamilyForKey,
} from '../../../shared/settings-normalization.mjs';
import { resolveOverlayCtxInspectorAgentId } from '../../domain/telemetrySelectors.js';
import { applyCanvasSlotSelection } from '../../components/settings/CanvasSlotMenu.js';
import { CollapsibleSection } from '../../components/settings/CollapsibleSection.js';
import { StageRuleEditor } from '../../components/settings/StageRuleEditor.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch.js';
import { createModuleSubEditor } from './moduleSubEditor.js';

export function HoverSettingsSection({
  canvasMenu,
  closeCanvasMenu,
  buildDraftTelemetry,
  isStructureVisible,
  persistStructurePatch,
  onLayoutChange,
  overviewSettings,
  getContextAgentMode,
  sharedStyleBus = null,
}) {
  let visible = false;
  let draftHoverModules = [...DEFAULT_CLIENT_HOVER_MODULES];
  let draftHoverSyncOverview = DEFAULT_CLIENT_HOVER_SYNC_OVERVIEW_METRICS;
  let draftHoverMetricRows = DEFAULT_CLIENT_HOVER_METRIC_ROWS;
  let draftHoverMetricSizes = { ...DEFAULT_CLIENT_HOVER_METRIC_SIZES };
  let draftHoverMetricTextMode = DEFAULT_CLIENT_HOVER_METRIC_TEXT_MODE;
  let draftHoverMetrics = [...DEFAULT_CLIENT_HOVER_METRICS];
  let draftHoverModuleConfigs = cloneDefaultHoverModuleConfigs();
  // --- Pane 2: 鼠标悬浮窗 (`hover`) ---
  const hoverWidgetsContainerEl = h('div', { className: 'wm-hover-widgets' });
  const hoverPreviewTipEl = h('div', { className: 'wm-hover-tip is-preview' }, [
    hoverWidgetsContainerEl,
  ]);

  function getEffectiveHoverMetricRows() {
    return draftHoverSyncOverview ? overviewSettings.getMetricDraft().overviewMetricRows : draftHoverMetricRows;
  }

  function getEffectiveHoverMetricSizes() {
    return draftHoverSyncOverview ? overviewSettings.getMetricDraft().overviewMetricSizes : draftHoverMetricSizes;
  }

  function getEffectiveHoverMetricTextMode() {
    return draftHoverSyncOverview ? overviewSettings.getMetricDraft().overviewMetricTextMode : draftHoverMetricTextMode;
  }

  function getEffectiveHoverMetrics() {
    return draftHoverSyncOverview ? overviewSettings.getMetricDraft().overviewMetrics : draftHoverMetrics;
  }

  function getEffectiveHoverLayout() {
    return packClientMetricBentoLayout({
      rows: getEffectiveHoverMetricRows(),
      metrics: getEffectiveHoverMetrics(),
      sizes: getEffectiveHoverMetricSizes(),
    });
  }

  const commitHoverMetricSizes = (nextSizes) => {
    const normalized = normalizeClientHoverMetricSizes(nextSizes);
    if (draftHoverSyncOverview) {
      overviewSettings.applyMetricDraftPatch({ sizes: normalized });
      syncHoverSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(hoverSection, {
        overviewMetricRows: overviewSettings.getMetricDraft().overviewMetricRows,
        overviewMetricSizes: { ...overviewSettings.getMetricDraft().overviewMetricSizes },
        overviewMetricStyle: deriveClientMetricCardStyle(
          overviewSettings.getMetricDraft().overviewMetricRows,
          overviewSettings.getMetricDraft().overviewMetrics,
          overviewSettings.getMetricDraft().overviewMetricSizes
        ),
      });
    } else {
      draftHoverMetricSizes = normalized;
      syncHoverSectionMeta();
      onLayoutChange?.();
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

  const commitHoverMetricsOrder = (nextMetrics) => {
    const normalized = normalizeClientHoverMetrics(nextMetrics);
    if (draftHoverSyncOverview) {
      overviewSettings.applyMetricDraftPatch({ metrics: normalized });
      syncHoverSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(hoverSection, {
        overviewMetrics: overviewSettings.getMetricDraft().overviewMetrics,
        overviewMetricRows: overviewSettings.getMetricDraft().overviewMetricRows,
        overviewMetricSizes: { ...overviewSettings.getMetricDraft().overviewMetricSizes },
        overviewMetricStyle: deriveClientMetricCardStyle(
          overviewSettings.getMetricDraft().overviewMetricRows,
          overviewSettings.getMetricDraft().overviewMetrics,
          overviewSettings.getMetricDraft().overviewMetricSizes
        ),
      });
    } else {
      draftHoverMetrics = normalized;
      syncHoverSectionMeta();
      onLayoutChange?.();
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

  function commitHoverModules(nextModules) {
    draftHoverModules = normalizeClientHoverModules(nextModules);
    sharedStyleBus?.markCustomMutated?.();
    syncHoverSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(hoverSection, { hoverModules: draftHoverModules });
  }

  function commitHoverModuleConfigs(nextConfigs) {
    const normalized = normalizeModuleConfigs(nextConfigs);
    sharedStyleBus?.markCustomMutated?.();
    if (draftHoverSyncOverview) {
      overviewSettings.applyModuleConfigsDraft(normalized);
      syncHoverSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(hoverSection, { overviewModuleConfigs: normalized });
    } else {
      draftHoverModuleConfigs = normalized;
      syncHoverSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(hoverSection, { hoverModuleConfigs: draftHoverModuleConfigs });
    }
  }

  function commitHoverMetricCardOverride(metricKey, partial) {
    const eff = resolveEffectiveModuleConfigs('hover', {
      hoverSyncOverviewMetrics: draftHoverSyncOverview,
      overviewModuleConfigs: overviewSettings.getModuleConfigsDraft(),
      hoverModuleConfigs: draftHoverModuleConfigs,
    });
    const prevCard = eff.metrics?.cardOverrides?.[metricKey] || {};
    const nextCard = { ...prevCard, ...partial };
    if (!nextCard.textMode || nextCard.textMode === 'default') delete nextCard.textMode;
    if (nextCard.unitMode !== 'compact') delete nextCard.unitMode;
    const nextOverrides = { ...(eff.metrics?.cardOverrides || {}) };
    if (Object.keys(nextCard).length === 0) delete nextOverrides[metricKey];
    else nextOverrides[metricKey] = nextCard;
    commitHoverModuleConfigs({
      ...eff,
      metrics: { cardOverrides: nextOverrides },
    });
  }

  const subEditor = createModuleSubEditor({
    mode: 'hover',
    getDraft: () => ({
      hoverSyncOverviewMetrics: draftHoverSyncOverview,
      overviewModuleConfigs: overviewSettings.getModuleConfigsDraft(),
      hoverModuleConfigs: draftHoverModuleConfigs,
      metricStageRules: sharedStyleBus?.getMetricStageRules?.() || {},
      contextChannelColors: sharedStyleBus?.getContextChannelColors?.() || {},
    }),
    commitModuleConfigs: commitHoverModuleConfigs,
    previewStageRule: (rules) => sharedStyleBus?.previewMetricStageRules?.(rules),
    commitStageRule: (rules) => sharedStyleBus?.commitMetricStageRules?.(hoverSection, rules),
    previewChannelColor: (colors) => sharedStyleBus?.previewContextChannelColors?.(colors),
    commitChannelColor: (colors) =>
      sharedStyleBus?.commitContextChannelColors?.(hoverSection, colors),
    slotMenu: canvasMenu,
  });

  function openHoverMetricMenu(metricKey, anchorEl) {
    const metrics = getEffectiveHoverMetrics();
    const fullIdx = metrics.indexOf(metricKey);
    if (fullIdx < 0) return;
    const disposers = [];
    const afterContent = [];
    const eff = resolveEffectiveModuleConfigs('hover', {
      hoverSyncOverviewMetrics: draftHoverSyncOverview,
      overviewModuleConfigs: overviewSettings.getModuleConfigsDraft(),
      hoverModuleConfigs: draftHoverModuleConfigs,
    });
    const cardCfg = eff.metrics?.cardOverrides?.[metricKey] || {};

    const cardTextSeg = SegmentedControl({
      ariaLabel: t('settings.str.metricTextModeLabel'),
      modelValue: cardCfg.textMode || 'default',
      options: [
        { value: 'default', label: t('settings.str.cardTextFollow') },
        ...getMetricTextModeOptions(),
      ],
      onUpdateModelValue: (val) => commitHoverMetricCardOverride(metricKey, { textMode: val }),
    });
    const cardUnitSeg = SegmentedControl({
      ariaLabel: t('settings.str.cardUnitModeLabel'),
      modelValue: cardCfg.unitMode === 'compact' ? 'compact' : 'full',
      options: [
        { value: 'full', label: t('settings.str.densityFull') },
        { value: 'compact', label: t('settings.str.densityCompact') },
      ],
      onUpdateModelValue: (val) => commitHoverMetricCardOverride(metricKey, { unitMode: val }),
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
          sharedStyleBus.commitMetricStageRules(hoverSection, nextMap);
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
      items: metrics,
      options: getOverviewMetricOptions(),
      afterContent,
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
      onCloseCleanup: () => {
        for (const fn of disposers) fn();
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
    subEditor.openModuleMenu({
      moduleKey,
      anchorEl,
      modules: draftHoverModules,
      minModules: 0,
      allModuleOptions: getOverviewModuleOptions(),
      onSelectModule: (nextVal) => {
        const next = applyCanvasSlotSelection(draftHoverModules, moduleIdx, nextVal);
        if (next) commitHoverModules(next);
      },
      onRemoveModule: () => {
        commitHoverModules(draftHoverModules.filter((_, idx) => idx !== moduleIdx));
      },
    });
  }

  const hoverPreviewHost = createDynamicWidgetHost({
    containerEl: hoverWidgetsContainerEl,
    mode: 'hover',
    preview: true,
    previewEditable: true,
    hoverInteractive: true,
    isVisibleFn: () => isStructureVisible() && visible,
    initialModuleKeys: [],
    getCtxAgentId: () =>
      resolveOverlayCtxInspectorAgentId(
        { settings: { contextAgentMode: getContextAgentMode() } },
        'auto'
      ),
    onDragStart: closeCanvasMenu,
    onClickModule: openHoverModuleMenu,
    onClickSubElement: (modKey, partKey, el, extra) =>
      subEditor.openSubElementMenu(modKey, partKey, el, extra),
    onRestoreSubElement: (modKey, restoreKey, extra) =>
      subEditor.restoreSubElement(modKey, restoreKey, extra),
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
        overviewSettings.applyMetricDraftPatch({ metrics: normalized }, { previewOnly: true });
      } else {
        draftHoverMetrics = normalized;
      }
      syncHoverOverflowStrip();
    },
    onReorderMetrics: commitHoverMetricsOrder,
    onPreviewMetricSizes: (previewSizes) => {
      const normalized = normalizeClientHoverMetricSizes(previewSizes);
      if (draftHoverSyncOverview) {
        overviewSettings.applyMetricDraftPatch({ sizes: normalized }, { previewOnly: true });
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
          if (draftHoverModules.length >= OVERVIEW_WIDGET_KEYS.length || draftHoverModules.includes(nextVal)) return;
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
        overviewSettings.applyMetricDraftPatch({ rows: nextRows });
        syncHoverSectionMeta();
        onLayoutChange?.();
        void persistStructurePatch(hoverSection, {
          overviewMetricRows: overviewSettings.getMetricDraft().overviewMetricRows,
          overviewMetricSizes: { ...overviewSettings.getMetricDraft().overviewMetricSizes },
          overviewMetricStyle: deriveClientMetricCardStyle(
            overviewSettings.getMetricDraft().overviewMetricRows,
            overviewSettings.getMetricDraft().overviewMetrics,
            overviewSettings.getMetricDraft().overviewMetricSizes
          ),
        });
      } else {
        draftHoverMetricRows = nextRows;
        syncHoverSectionMeta();
        onLayoutChange?.();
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
        overviewSettings.applyMetricDraftPatch({ textMode: nextMode });
        syncHoverSectionMeta();
        onLayoutChange?.();
        void persistStructurePatch(hoverSection, {
          overviewMetricTextMode: overviewSettings.getMetricDraft().overviewMetricTextMode,
        });
      } else {
        draftHoverMetricTextMode = nextMode;
        syncHoverSectionMeta();
        onLayoutChange?.();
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
        draftHoverMetricRows = overviewSettings.getMetricDraft().overviewMetricRows;
        draftHoverMetricSizes = { ...overviewSettings.getMetricDraft().overviewMetricSizes };
        draftHoverMetricTextMode = overviewSettings.getMetricDraft().overviewMetricTextMode;
        draftHoverMetrics = [...overviewSettings.getMetricDraft().overviewMetrics];
        draftHoverModuleConfigs = normalizeModuleConfigs(overviewSettings.getModuleConfigsDraft());
        draftHoverSyncOverview = false;
        syncHoverSectionMeta();
        onLayoutChange?.();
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
          hoverModuleConfigs: draftHoverModuleConfigs,
        });
      } else {
        draftHoverSyncOverview = true;
        syncHoverSectionMeta();
        onLayoutChange?.();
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
      draftHoverModuleConfigs = cloneDefaultHoverModuleConfigs();
      syncHoverSectionMeta();
      onLayoutChange?.();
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
          hoverModuleConfigs: cloneDefaultHoverModuleConfigs(),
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
    if (!isStructureVisible() || !visible) return;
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
      isSameList(draftHoverMetrics, DEFAULT_CLIENT_HOVER_METRICS) &&
      JSON.stringify(draftHoverModuleConfigs) === JSON.stringify(DEFAULT_CLIENT_HOVER_MODULE_CONFIGS);
    hoverSection.refs.setResetDisabled(isDefault);
    refreshHoverPreview();
  }

  function getDraftSettings() {
    return { hoverModules: draftHoverModules, hoverSyncOverviewMetrics: draftHoverSyncOverview,
      hoverMetricRows: draftHoverMetricRows, hoverMetricSizes: { ...draftHoverMetricSizes },
      hoverMetricTextMode: draftHoverMetricTextMode, hoverMetrics: draftHoverMetrics,
      hoverModuleConfigs: draftHoverModuleConfigs,
      hoverMetricStyle: deriveClientMetricCardStyle(draftHoverMetricRows, draftHoverMetrics, draftHoverMetricSizes) };
  }

  function renderSettings(settings) {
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
    draftHoverModuleConfigs = normalizeHoverModuleConfigs(settings.hoverModuleConfigs);
  }

  function refreshLabels() {
    hoverSection.refs.setTitle(t('settings.str.hoverSection'));
    hoverSection.refs.setResetLabel(t('settings.resetBtn'));
    patchText(hoverMetricRowsLabelEl, t('settings.str.metricHeightLabel'));
    patchText(hoverMetricTextModeLabelEl, t('settings.str.metricTextModeLabel'));
    patchText(hoverSyncOverviewLabelEl, t('settings.str.hoverSyncOverviewLabel'));
  }

  function setVisible(next) {
    visible = next;
    patchAttr(hoverSection.el, 'hidden', !next);
  }

  function syncTickers(active) {
    if (active) hoverPreviewHost.resumeTickers();
    else hoverPreviewHost.pauseTickers();
  }

  function destroy() {
    hoverPreviewHost.destroy();
    hoverMetricRowsSwitch.destroy();
    hoverMetricTextModeSwitch.destroy();
    hoverSyncOverviewToggle.destroy();
    hoverSection.destroy();
  }

  return { el: hoverSection.el, section: hoverSection, renderSettings, refreshLabels, getDraftSettings, setVisible, syncTickers, destroy,
    isFollowing: () => draftHoverSyncOverview,
    sync: syncHoverSectionMeta, syncOverflow: syncHoverOverflowStrip, refreshPreview: refreshHoverPreview,
    refs: { hoverPreviewHost, hoverMetricOverflowStrip, hoverModuleAddSlot, hoverMetricRowsSwitch, hoverMetricTextModeSwitch, hoverSyncOverviewToggle } };
}
