/**
 * @fileoverview Comprehensive verification suite for Full Control Center Structure
 * Customization:
 * 1. Global 3-4 stage color rules, custom hex, CLI TrueColor SGR, and backup round-trip;
 * 2. Complete preview mock (5-category context injection, quota rateEstimate, live taskSteps);
 * 3. Direct sub-element hide/restore across Context, Quotas (including ring style), & Live Tasks;
 * 4. Capsule per-slot compact/full (简/繁), ring/bar/text, multi-session badge styles,
 *    per-slot focused hover popup, interactive hover bridge, and slot-target click routing;
 * 5. SettingsStructureTab preset bar (default_full / compact_focus / save / delete),
 *    Hover vs Overview sync isolation, and Step Table per-column color/compact density.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createMockDom } from './mock-dom.mjs';
import {
  BUILT_IN_STRUCTURE_PRESETS,
  normalizeCapsuleClickAction,
  normalizeCapsuleHoverMode,
  normalizeCapsuleSlotConfigs,
  normalizeCliSlotConfigs,
  normalizeContextChannelColors,
  normalizeMetricStageRules,
  normalizeModuleConfigs,
  normalizeMultiSessionCapsuleStyle,
  normalizeStepColumnConfigs,
  normalizeStructurePresets,
  resolveEffectiveModuleConfigs,
} from '../shared/settings-normalization.mjs';
import {
  evaluateMetricStage,
  stripMetricUnitText,
} from '../shared/telemetry-display-rules.mjs';
import { formatCliStatusLineCapsule } from '../backend/cli/render.mjs';
import {
  buildExportableSettingsJson,
  parseImportedSettingsJson,
} from '../src/core/settingsBackup.js';
import { setI18nLanguage } from '../src/i18n/index.js';
import { buildStructurePreviewTelemetry } from '../src/components/settings/structurePreviewMock.js';
import { resolveCapsuleMetricPresentation } from '../src/registries/metricRegistry.js';
import { STEP_COLUMN_REGISTRY } from '../src/registries/stepColumnRegistry.js';
import { ContextWindowWidget } from '../src/components/widgets/ContextWindowWidget.js';
import { MetricMatrixWidget } from '../src/components/widgets/MetricMatrixWidget.js';
import { QuotaPoolsWidget } from '../src/components/widgets/QuotaPoolsWidget.js';
import { LiveActivityWidget } from '../src/components/widgets/LiveActivityWidget.js';
import { CapsuleBarWidget } from '../src/components/widgets/CapsuleBarWidget.js';
import { SettingsGeneralTab } from '../src/views/settings/SettingsGeneralTab.js';
import { SettingsStructureTab } from '../src/views/settings/SettingsStructureTab.js';
import { StageRuleEditor } from '../src/components/settings/StageRuleEditor.js';
import { hexToHsv, hsvToHex } from '../src/components/ui/CustomColorPicker.js';
import { mountWindowOverlay } from '../src/components/layout/WindowOverlayShell.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { stopAsyncTelemetryLoop } from '../src/store/telemetryActions.js';
import { uiStore } from '../src/store/uiStore.js';
import { WINDOW_OVERLAY_KEY, WINDOW_OVERLAY_METHODS } from '../shared/window-bridge-protocol.mjs';

function setupDomEnv(t) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const { document, docListeners } = createMockDom();
  const winListeners = new Map();
  const win = {
    document,
    innerWidth: 1280,
    innerHeight: 800,
    location: { href: 'http://localhost:3999/', pathname: '/c/mock-cid' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of winListeners.get(ev.type) || []) fn(ev);
    },
    getComputedStyle() {
      return {
        getPropertyValue: () => '',
        paddingLeft: '0px',
        paddingRight: '0px',
      };
    },
  };
  globalThis.document = document;
  globalThis.window = win;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, settings: {} }),
  });
  return {
    document,
    window: win,
    docListeners,
    winListeners,
    cleanup() {
      stopAsyncTelemetryLoop();
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
      globalThis.fetch = prevFetch;
    },
  };
}

test('1. Global 3-4 stage rules, custom hex, CLI TrueColor SGR, and portable backup round-trip', () => {
  // 3-stage descending TTFT rule with custom hex
  const rules = normalizeMetricStageRules({
    speed: { stagesCount: 3, thresholds: [40, 80], colors: ['#22c55e', 'warn', 'rose'] },
    ttft: { stagesCount: 4, thresholds: [12, 1.5, 5], colors: ['ok', 'info', 'warn', '#ff5500'] },
    quota: { stagesCount: 3, thresholds: [60, 85], colors: ['accent', 'violet', 'danger'] },
  });
  // Asc family sorts descending; desc family sorts ascending
  assert.deepEqual(rules.speed.thresholds, [80, 40]);
  assert.deepEqual(rules.ttft.thresholds, [1.5, 5, 12]);

  const fastSpeed = evaluateMetricStage('speed', 95, { metricStageRules: rules });
  assert.equal(fastSpeed.stageIndex, 0);
  assert.equal(fastSpeed.customHex, '#22c55e');
  assert.equal(fastSpeed.toneClass, 'tone-custom');

  const slowSpeed = evaluateMetricStage('speed', 18, { metricStageRules: rules });
  assert.equal(slowSpeed.stageIndex, 2);
  assert.equal(slowSpeed.toneClass, 'tone-rose');

  const slowTtft = evaluateMetricStage('ttft', 15, { metricStageRules: rules });
  assert.equal(slowTtft.stageIndex, 3);
  assert.equal(slowTtft.customHex, '#ff5500');

  // Default healthy quota (< 70% used) stays neutral ('none') so bar follows theme accent matching legend/reserved
  const defaultHealthyQuota = evaluateMetricStage('quota', 25, {});
  assert.equal(defaultHealthyQuota.stageIndex, 0);
  assert.equal(defaultHealthyQuota.colorToken, 'none');
  assert.equal(defaultHealthyQuota.toneClass, '');

  // Quota with isRemainingPct converts remaining 10% -> used 90% -> stage 2 (danger)
  const lowQuota = evaluateMetricStage('quota', 10, { metricStageRules: rules }, { isRemainingPct: true });
  assert.equal(lowQuota.stageIndex, 2);
  assert.equal(lowQuota.toneClass, 'tone-danger');

  assert.equal(stripMetricUnitText('68.4 tok/s'), '68.4');
  assert.equal(stripMetricUnitText('$0.042'), '0.042');
  assert.equal(stripMetricUnitText('<$0.001'), '<0.001');
  assert.equal(stripMetricUnitText('1.8M tok'), '1.8M');

  // CLI statusline honors custom hex (TrueColor SGR 38;2;34;197;94), compact density, & dot_only multi style
  const mockTel = buildStructurePreviewTelemetry(null, {
    metricStageRules: rules,
    multiSessionCapsuleStyle: 'dot_only',
    cliSlotConfigs: {
      tps: { density: 'compact', graphic: 'text' },
      context: { density: 'compact', graphic: 'text' },
    },
  });
  mockTel.activeConversation.latestTokPerSec = 95;
  const cliLine = formatCliStatusLineCapsule(
    {
      hasTelemetry: true,
      tps: 95,
      usedPct: 55.8,
      runningCount: 1,
      settings: mockTel.settings,
      quotas: mockTel.quotas,
    },
    {
      slots: ['tps', 'context'],
      color: true,
      locale: 'zh-CN',
      settings: mockTel.settings,
    }
  );
  assert.match(cliLine, /\x1b\[38;2;34;197;94m/, 'CLI uses 24-bit TrueColor ANSI for custom stage hex');
  assert.ok(!cliLine.includes('tok/s'), 'CLI compact tps strips unit');
  assert.ok(!cliLine.includes('运行中'), 'CLI dot_only omits running text');

  // Full settingsBackup round-trip for all 12 new fields
  const rawSettings = {
    capsuleHoverMode: 'slot',
    hoverInteractive: false,
    capsuleClickAction: 'slot_target',
    multiSessionCapsuleStyle: 'compact_count',
    metricStageRules: rules,
    contextChannelColors: { toolResults: '#ff8800', free: '#64748b' },
    capsuleSlotConfigs: {
      tps: { density: 'compact', graphic: 'text' },
      context: { density: 'compact', graphic: 'bar' },
    },
    cliSlotConfigs: {
      quota_auto: { density: 'compact', graphic: 'bar' },
    },
    overviewModuleConfigs: {
      quotas: { showTierBadge: false, rowStyle: 'ring', hiddenWindows: ['Gemini:5h'] },
    },
    hoverModuleConfigs: {
      context: { showHeader: false, headerStyle: 'split', legendMode: 'grouped', showFreeChannel: true },
    },
    stepColumnConfigs: {
      tps: { color: true, density: 'compact' },
      cost: { color: false, density: 'compact' },
    },
    structurePresets: [
      { id: 'custom_mine', name: '我的极简', snapshot: BUILT_IN_STRUCTURE_PRESETS.compact_focus },
    ],
  };
  const exported = buildExportableSettingsJson(rawSettings);
  const parsed = parseImportedSettingsJson(exported);
  assert.equal(parsed.ok, true);
  const imported = parsed.patch;
  assert.equal(imported.capsuleHoverMode, 'slot');
  assert.equal(imported.hoverInteractive, false);
  assert.equal(imported.capsuleClickAction, 'slot_target');
  assert.equal(imported.multiSessionCapsuleStyle, 'compact_count');
  assert.deepEqual(imported.metricStageRules, rules);
  assert.deepEqual(imported.contextChannelColors, { toolResults: '#ff8800', free: '#64748b' });
  assert.deepEqual(imported.capsuleSlotConfigs, rawSettings.capsuleSlotConfigs);
  assert.deepEqual(imported.cliSlotConfigs, rawSettings.cliSlotConfigs);
  assert.deepEqual(imported.overviewModuleConfigs.quotas.showTierBadge, false);
  assert.deepEqual(imported.hoverModuleConfigs.context.legendMode, 'detailed_list');
  assert.deepEqual(imported.stepColumnConfigs, rawSettings.stepColumnConfigs);
  assert.equal(imported.structurePresets.length, 1);
  assert.equal(imported.structurePresets[0].name, '我的极简');
});

test('2. Complete preview mock + ContextWindowWidget 5-category injection, 3-group mode, split header, and sub-element hide/restore', (t) => {
  const dom = setupDomEnv(t);
  t.after(() => dom.cleanup());
  setI18nLanguage('zh-CN');

  const mockData = buildStructurePreviewTelemetry(null, {
    contextChannelColors: { toolResults: '#22d3ee' },
  });
  const ctxDetails = mockData.activeConversation.context.channelDetails;
  for (const cat of ['skills', 'userRules', 'mcpTools', 'systemTools', 'systemPrompt']) {
    assert.ok(Array.isArray(ctxDetails[cat]) && ctxDetails[cat].length > 0, `Mock includes ${cat} details`);
  }
  assert.ok(mockData.quotas.pools[0].rateEstimate, 'Mock quota includes rateEstimate for ? rate popover');
  assert.ok(
    mockData.runningConversations[0].mainActivity.taskSteps.items.length >= 4,
    'Mock live task includes 4 taskSteps items'
  );

  const clickedSub = [];
  const restoredSub = [];
  const widget = ContextWindowWidget({
    mode: 'overview',
    preview: true,
    previewEditable: true,
    onClickSubElement: (partKey, _el, extra) => clickedSub.push({ partKey, extra }),
    onRestoreSubElement: (key, extra) => restoredSub.push({ key, extra }),
  });

  // Default detailed mode: 10 channels pre-reserved, 5 categories marked .has-detail
  widget.refs.update({ data: mockData });
  const detailLabels = widget.el.querySelectorAll('.legend-label.has-detail');
  assert.equal(detailLabels.length, 5, 'All 5 injected categories get dotted .has-detail hover affordance');
  const toolSwatch = widget.el.querySelector('[data-ch-key="toolResults"] .swatch');
  assert.equal(toolSwatch.getAttribute('data-ctx-custom'), '1');
  assert.equal(toolSwatch.style.getPropertyValue('--ctx-custom-color'), '#22d3ee');

  // Click capacity sub-element directly
  const capEl = widget.el.querySelector('[data-sub-part="capacity"]');
  assert.ok(capEl, 'Capacity sub-element is directly clickable in previewEditable mode');
  capEl.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(clickedSub[0].partKey, 'capacity');

  // Switch to single-column vertical list for full channels (detailed_list) + free row + hidden agentBadge
  const listData = buildStructurePreviewTelemetry(null, {
    overviewModuleConfigs: {
      context: {
        showAgentBadge: false,
        legendMode: 'detailed_list',
        showFreeChannel: true,
      },
    },
  });
  widget.refs.update({ data: listData });
  assert.equal(widget.el.querySelector('.ctx-split-head'), null, 'Removed split header element is not mounted');
  const legendGrid = widget.el.querySelector('.ctx-legend-grid');
  assert.equal(legendGrid.classList.contains('is-vertical-list'), true, 'detailed_list toggles single-column vertical class');
  assert.equal(widget.el.querySelectorAll('.legend-label.has-detail').length, 5, 'detailed_list preserves all 5 hover detail channels');
  assert.equal(widget.el.querySelector('[data-ch-key="free"]').hasAttribute('hidden'), false, 'Free channel row shown');
  const restoreChips = widget.el.querySelectorAll('.canvas-sub-restore-chip');
  assert.ok(restoreChips.length >= 1, 'Hidden agentBadge appears as inline + restore chip');
  restoreChips[0].dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(restoredSub[0].key, 'showAgentBadge');

  widget.destroy();
});

test('3. QuotaPoolsWidget & LiveActivityWidget sub-element hiding, inline restore, and Image-2 ring style', (t) => {
  const dom = setupDomEnv(t);
  t.after(() => dom.cleanup());
  setI18nLanguage('zh-CN');

  const restoredQuota = [];
  const quotaWidget = QuotaPoolsWidget({
    mode: 'overview',
    preview: true,
    previewEditable: true,
    onClickSubElement: () => {},
    onRestoreSubElement: (key, extra) => restoredQuota.push({ key, extra }),
  });

  // Hide Google AI Ultra tierBadge, cycle usage, resetTime, reserved legend, and Claude pool
  const customQuotaData = buildStructurePreviewTelemetry(null, {
    quotaDisplayMode: 'remaining',
    overviewModuleConfigs: {
      quotas: {
        showTierBadge: false,
        showUsage: false,
        showResetTime: false,
        showReservedBar: false,
        hiddenLegendItems: ['reserved'],
        hiddenWindows: ['Claude & GPT'],
      },
    },
  });
  quotaWidget.refs.update({ data: customQuotaData });

  assert.equal(quotaWidget.el.querySelector('[data-sub-part="tierBadge"]').hasAttribute('hidden'), true);
  const restoreChips = quotaWidget.el.querySelectorAll('.canvas-sub-restore-chip');
  const restoreLabels = restoreChips.map((el) => el.textContent);
  assert.ok(restoreLabels.some((s) => s.includes('套餐档位徽标')), 'Tier badge restore chip rendered');
  assert.ok(restoreLabels.some((s) => s.includes('重置时间')), 'Reset time restore chip rendered');
  assert.ok(restoreLabels.some((s) => s.includes('预占')), 'Reserved restore chip rendered');
  assert.ok(restoreLabels.some((s) => s.includes('Claude & GPT')), 'Hidden pool restore chip rendered');

  // Switch to Image-2 compact ring list + filterPoolFamily = 'gemini'
  const ringData = buildStructurePreviewTelemetry(null, {
    quotaDisplayMode: 'remaining',
    overviewModuleConfigs: {
      quotas: {
        rowStyle: 'ring',
        showLegend: false,
      },
    },
  });
  quotaWidget.refs.setFilterPoolFamily('gemini');
  quotaWidget.refs.update({ data: ringData });
  const ringRows = quotaWidget.el.querySelectorAll('.quota-pool-row.is-ring-style');
  assert.equal(ringRows.length, 1, 'Filtering by gemini shows only Gemini pool in ring style');
  assert.ok(ringRows[0].querySelector('.quota-ring-svg'), 'Ring row renders compact SVG ring');
  quotaWidget.destroy();

  // LiveActivityWidget sub-element visibility + restore chips
  const liveRestored = [];
  const liveWidget = LiveActivityWidget({
    mode: 'overview',
    preview: true,
    previewEditable: true,
    onClickSubElement: () => {},
    onRestoreSubElement: (key) => liveRestored.push(key),
  });
  const liveData = buildStructurePreviewTelemetry(null, {
    overviewModuleConfigs: {
      live_tasks: {
        showTimer: false,
        showTaskSteps: false,
      },
    },
  });
  liveWidget.refs.update({ data: liveData });
  const liveChips = liveWidget.el.querySelectorAll('.canvas-sub-restore-chip');
  assert.equal(liveChips.length, 2, 'Two restore chips for hidden timer & taskSteps');
  liveChips[0].dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(liveRestored[0], 'showTimer');
  liveWidget.destroy();
});

test('4. Capsule compact/full (简/繁), mini bar, multi-session style, single-slot hover popup, interactive bridge, and slot-target click', async (t) => {
  const dom = setupDomEnv(t);
  const { document } = dom;
  setI18nLanguage('zh-CN');

  // 4A. Unit check: resolveCapsuleMetricPresentation compact vs full + graphic modes
  const baseTel = buildStructurePreviewTelemetry(null, {
    capsuleSlotConfigs: {
      tps: { density: 'compact', graphic: 'text' },
      context: { density: 'compact', graphic: 'ring' },
      quota_auto: { density: 'full', graphic: 'bar' },
      cost: { density: 'compact', graphic: 'text' },
    },
  });
  const slotCtx = {
    hasTelemetry: true,
    settings: baseTel.settings,
    quotas: baseTel.quotas,
    tps: 68.4,
    stepCost: 0.042,
    usedPct: 55.8,
  };
  const tpsCompact = resolveCapsuleMetricPresentation('tps', slotCtx);
  assert.equal(tpsCompact.text, '68.4', 'Compact text slot strips tok/s unit');
  assert.equal(tpsCompact.isCompact, true);

  const costCompact = resolveCapsuleMetricPresentation('cost', slotCtx);
  assert.equal(costCompact.text, '0.042', 'Compact cost strips $ prefix');

  const ctxRingOnly = resolveCapsuleMetricPresentation('context', slotCtx);
  assert.equal(ctxRingOnly.graphic, 'ring');
  assert.equal(ctxRingOnly.showRing, true);
  assert.equal(ctxRingOnly.hideText, true, 'Compact ring slot displays ONLY ring (no text)');

  const quotaBar = resolveCapsuleMetricPresentation('quota_auto', slotCtx);
  assert.equal(quotaBar.graphic, 'bar');
  assert.equal(quotaBar.showBar, true);
  assert.equal(quotaBar.hideText, false);

  // 4B. CapsuleBarWidget multi-session style + restore chip + preview width mode
  let restoredMulti = false;
  const capWidget = CapsuleBarWidget({
    previewLayoutMode: 'compact',
    onClickMulti: () => {},
    onRestoreMulti: () => {
      restoredMulti = true;
    },
  });
  const hiddenMultiTel = buildStructurePreviewTelemetry(null, {
    topbarMultiSessionMode: 'hide',
    multiSessionCapsuleStyle: 'dot_only',
  });
  capWidget.refs.update({ data: hiddenMultiTel });
  assert.equal(capWidget.refs.hostBarEl.getAttribute('data-preview-layout'), 'compact');
  const restoreMultiBtn = capWidget.el.querySelector('.preview-multi-restore-chip');
  assert.equal(restoreMultiBtn.hasAttribute('hidden'), false, 'Hidden multi badge offers + restore chip');
  restoreMultiBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(restoredMulti, true);
  capWidget.destroy();

  // 4C. Live WindowOverlayShell: single-slot hover, interactive bridge, & slot-target click
  const prevTelState = telemetryStore.getState();
  const prevUiState = uiStore.getState();
  const liveTel = buildStructurePreviewTelemetry(null, {
    topbarCapsuleSlots: ['tps', 'gemini_5h', 'context', 'cost'],
    capsuleHoverMode: 'slot',
    hoverInteractive: true,
    capsuleClickAction: 'slot_target',
    multiSessionCapsuleStyle: 'compact_count',
    hoverSyncOverviewMetrics: false,
    contextAgentMode: 'main',
    hoverModuleConfigs: {
      context: { legendMode: 'detailed_list', showFreeChannel: true },
      quotas: { rowStyle: 'ring' },
    },
  });
  telemetryStore.setState({ telemetry: liveTel, syncState: 'idle' }, { sync: true });
  uiStore.setState({ activeView: 'overview' }, { sync: true });

  const ov = mountWindowOverlay();
  try {
    const capsuleHost = document.getElementById('ag-usage-monitor-capsule');
    const portalHost = document.getElementById('ag-usage-monitor-portal');
    const multiBtn = capsuleHost.shadowRoot.querySelector('.wm-multi-btn');
    const capsuleBtn = capsuleHost.shadowRoot.querySelector('.wm-capsule-btn');
    const hoverTipEl = portalHost.shadowRoot.querySelector('.wm-hover-tip');

    assert.equal(multiBtn.classList.contains('is-compact-count'), true, 'Compact count class applied');
    assert.equal(capsuleBtn.classList.contains('is-slot-hover-mode'), true, 'Slot hover mode disables whole-capsule hover highlight');

    // Hovering context slot opens ONLY customized Context card (split + single-column vertical list)
    const ctxSlot = capsuleBtn.querySelector('.wm-cap-slot[data-metric="context"]');
    ctxSlot.dispatchEvent({ type: 'mouseenter', clientX: 980, clientY: 18 });
    assert.equal(ov.isHoverOpen(), true);
    assert.equal(ctxSlot.getAttribute('data-slot-active'), '1', 'Hovered single slot carries active highlight');
    assert.equal(hoverTipEl.classList.contains('is-interactive'), true, 'Interactive hover class enabled');
    assert.equal(hoverTipEl.classList.contains('is-single-slot'), true, 'Single-slot hover class enabled');
    const singleHost = hoverTipEl.querySelector('.wm-hover-single-slot');
    assert.equal(singleHost?.querySelector('.ctx-split-head'), null, 'Split header removed from context hover card');
    assert.equal(singleHost.querySelector('.ctx-legend-grid').classList.contains('is-vertical-list'), true);
    assert.equal(singleHost.querySelector('[data-ch-key="free"]')?.hasAttribute('hidden'), false);

    // Clicking subagent pill inside interactive hover popup switches inspected agent even when contextAgentMode is 'main'
    const subPill = singleHost.querySelectorAll('.ctx-agent-pill').find(
      (btn) => btn.getAttribute('data-pill-key') && btn.getAttribute('data-pill-key') !== 'auto' && btn.getAttribute('data-pill-key') !== 'main' && btn.getAttribute('data-pill-key') !== '__toggle_more__'
    );
    assert.ok(subPill, 'Subagent pill rendered inside interactive hover context card');
    const subKey = subPill.getAttribute('data-pill-key');
    subPill.onclick();
    const activePillAfter = singleHost.querySelector('.ctx-agent-pill.is-active');
    assert.equal(activePillAfter?.getAttribute('data-pill-key'), subKey, 'Clicking subagent pill switches hover context inspector to that subagent');

    // Hovering gemini_5h slot switches active slot highlight & Gemini-only ring Quota card
    const gemSlot = capsuleBtn.querySelector('.wm-cap-slot[data-metric="gemini_5h"]');
    gemSlot.dispatchEvent({ type: 'mouseenter', clientX: 950, clientY: 18 });
    assert.equal(ctxSlot.getAttribute('data-slot-active'), null, 'Previous slot clears active highlight');
    assert.equal(gemSlot.getAttribute('data-slot-active'), '1', 'Newly hovered slot gains active highlight');
    assert.equal(singleHost.querySelectorAll('.quota-pool-row.is-ring-style').length, 1);

    // Hovering tps slot switches to single-metric hero trend card
    const tpsSlot = capsuleBtn.querySelector('.wm-cap-slot[data-metric="tps"]');
    tpsSlot.dispatchEvent({ type: 'mouseenter', clientX: 910, clientY: 18 });
    assert.equal(hoverTipEl.classList.contains('is-single-metric'), true);
    assert.ok(hoverTipEl.querySelector('.telemetry-matrix.is-single-focus'));

    // Clicking cost slot with capsuleClickAction = 'slot_target' jumps directly to consumption view
    const costSlot = capsuleBtn.querySelector('.wm-cap-slot[data-metric="cost"]');
    capsuleBtn.dispatchEvent({
      type: 'click',
      target: costSlot,
      composedPath: () => [costSlot, capsuleBtn, capsuleHost],
      stopPropagation() {},
    });
    assert.equal(ov.isOpen(), true);
    assert.equal(uiStore.getState().activeView, 'consumption', 'Clicking cost routes straight to consumption');

    // Clicking tps slot switches straight to steps view
    capsuleBtn.dispatchEvent({
      type: 'click',
      target: tpsSlot,
      composedPath: () => [tpsSlot, capsuleBtn, capsuleHost],
      stopPropagation() {},
    });
    assert.equal(uiStore.getState().activeView, 'steps', 'Clicking tps routes straight to steps');
  } finally {
    ov?.[WINDOW_OVERLAY_METHODS.dispose]?.();
    if (globalThis.window) delete globalThis.window[WINDOW_OVERLAY_KEY];
    telemetryStore.setState(prevTelState, { sync: true });
    uiStore.setState(prevUiState, { sync: true });
    dom.cleanup();
  }
});

test('5. SettingsGeneralTab layout preset dropdown (apply/save/delete), Structure tab zero top preset chrome, and Step column customization', (t) => {
  const dom = setupDomEnv(t);
  setI18nLanguage('zh-CN');

  const prevUi = uiStore.getState();
  uiStore.setState(
    { activeView: 'settings', settingsSubTab: 'structure', settingsStructureTab: 'hover', monitorVisible: true },
    { sync: true }
  );

  const genTab = SettingsGeneralTab({ onLayoutChange() {} });
  const tab = SettingsStructureTab({ onLayoutChange() {} });
  try {
    const initialSettings = {
      language: 'zh-CN',
      hoverSyncOverviewMetrics: true,
      overviewModuleConfigs: { quotas: { showTierBadge: false } },
      hoverModuleConfigs: {},
      structurePresets: [],
    };
    genTab.refs.renderSettings(initialSettings);
    tab.refs.renderSettings(initialSettings);

    // Structure tab keeps top space 100% free of preset bar
    assert.equal(tab.el.querySelector('.structure-preset-select'), null);
    assert.equal(tab.el.querySelector('.structure-preset-bar'), null);

    // Layout preset dropdown lives inside General -> Appearance card
    const presetTrigger = genTab.refs.presetBar.refs.triggerBtn;
    assert.equal(presetTrigger.querySelector('.select-label')?.textContent, '自定义');
    presetTrigger.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(genTab.refs.presetBar.refs.menuEl.hasAttribute('hidden'), false);

    // Built-in default preset ('默认') matches updated factory defaults
    const defaultChip = genTab.el.querySelector('[data-preset-id="default_full"]');
    assert.equal(defaultChip?.querySelector('.structure-preset-chip-text')?.textContent, '默认');
    assert.equal(BUILT_IN_STRUCTURE_PRESETS.default_full.capsuleHoverMode, 'slot');
    assert.equal(BUILT_IN_STRUCTURE_PRESETS.default_full.hoverSyncOverviewMetrics, false);
    assert.deepEqual(BUILT_IN_STRUCTURE_PRESETS.default_full.hoverModuleConfigs, {
      context: { legendMode: 'detailed_list', showFreeChannel: true },
    });
    assert.deepEqual(BUILT_IN_STRUCTURE_PRESETS.default_full.stepTableColumns, [
      'step',
      'model',
      'tps',
      'ttft',
      'tokens_combo',
      'cache',
      'cost',
      'time',
    ]);

    // Apply built-in 'compact_focus' preset via StructurePresetBar dropdown
    const compactChip = genTab.el.querySelector('[data-preset-id="compact_focus"]');
    assert.ok(compactChip, 'Built-in compact_focus preset option rendered');
    compactChip.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(presetTrigger.querySelector('.select-label')?.textContent, '极简聚焦');
    assert.equal(genTab.refs.presetBar.refs.menuEl.hasAttribute('hidden'), true);
    tab.refs.renderSettings({ ...initialSettings, ...BUILT_IN_STRUCTURE_PRESETS.compact_focus });
    assert.equal(
      tab.refs.hoverSyncOverviewToggle.el.querySelector('.seg-btn.is-active')?.getAttribute('data-seg-value'),
      'off',
      'compact_focus decouples hover from overview'
    );

    // Re-open dropdown, save a custom preset and delete it
    presetTrigger.dispatchEvent({ type: 'click', stopPropagation() {} });
    const saveBtn = genTab.refs.presetBar.refs.saveBtn;
    saveBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    const nameInput = genTab.refs.presetBar.refs.nameInput;
    nameInput.value = '夜班极简';
    nameInput.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {} });
    const customChips = genTab.el
      .querySelectorAll('.structure-preset-chip')
      .filter((el) => el.getAttribute('data-preset-id')?.startsWith('custom_'));
    assert.equal(customChips.length, 1, 'Custom preset saved and displayed');
    assert.equal(presetTrigger.querySelector('.select-label')?.textContent, '夜班极简');

    const delBtn = customChips[0].querySelector('.structure-preset-del');
    delBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    const afterDelChips = genTab.el
      .querySelectorAll('.structure-preset-chip')
      .filter((el) => el.getAttribute('data-preset-id')?.startsWith('custom_'));
    assert.equal(afterDelChips.length, 0, 'Custom preset deleted cleanly');

    // Step column registry per-column compact density & custom stage hex
    const tpsCell = STEP_COLUMN_REGISTRY.tps.createCell();
    STEP_COLUMN_REGISTRY.tps.updateCell(
      tpsCell.refs,
      { tokPerSec: 92 },
      {
        showStepSpeedColor: false,
        displaySettings: {
          metricStageRules: {
            speed: { stagesCount: 3, thresholds: [80, 40], colors: ['#10b981', 'warn', 'danger'] },
          },
          stepColumnConfigs: {
            tps: { color: true, density: 'compact' },
          },
        },
      }
    );
    assert.equal(tpsCell.refs.speedMain.textContent, '92.0', 'Compact step tps strips tok/s');
    assert.equal(tpsCell.refs.speedMain.getAttribute('data-stage-custom'), '1');
    assert.equal(tpsCell.refs.speedMain.style.getPropertyValue('--stage-color'), '#10b981');

    // Turning off color for cost suppresses tone class even on expensive step
    const costCell = STEP_COLUMN_REGISTRY.cost.createCell();
    STEP_COLUMN_REGISTRY.cost.updateCell(
      costCell.refs,
      { costUsd: 0.85 },
      {
        displaySettings: {
          stepColumnConfigs: {
            cost: { color: false, density: 'compact' },
          },
        },
      }
    );
    assert.equal(costCell.refs.valEl.textContent, '0.850', 'Compact cost strips $');
    assert.equal(costCell.refs.valEl.getAttribute('class'), 'step-cost-value', 'Per-column color=false removes tone class');
  } finally {
    genTab.destroy();
    tab.destroy();
    uiStore.setState(prevUi, { sync: true });
    dom.cleanup();
  }
});

test('6. Per-card metric textMode overrides do not collide with global textMode, and mount slot menu keeps live preview visible', (t) => {
  const dom = setupDomEnv(t);
  setI18nLanguage('zh-CN');

  // 6A. Global textMode='none' + individual card overrides ('both', 'title') write independent data-metric-text per cell
  const matrix = MetricMatrixWidget({ mode: 'overview', preview: true });
  const tel = buildStructurePreviewTelemetry(null, {
    overviewMetricRows: 1,
    overviewMetricTextMode: 'none',
    overviewMetrics: ['tps', 'ttft', 'avg_tps'],
    overviewMetricSizes: { tps: 'wide' },
    overviewModuleConfigs: {
      metrics: {
        cardOverrides: {
          tps: { textMode: 'both' },
          ttft: { textMode: 'title' },
        },
      },
    },
  });
  matrix.refs.update({ data: tel });
  assert.equal(matrix.el.getAttribute('data-metric-text'), 'none');
  const tpsCell = matrix.el.querySelector('[data-metric-key="tps"]');
  const ttftCell = matrix.el.querySelector('[data-metric-key="ttft"]');
  const avgCell = matrix.el.querySelector('[data-metric-key="avg_tps"]');
  assert.equal(tpsCell.getAttribute('data-metric-text'), 'both', 'Overridden wide card carries its own data-metric-text="both"');
  assert.equal(tpsCell.querySelector('.cell-label').hasAttribute('hidden'), false);
  assert.equal(tpsCell.querySelector('.cell-trend-sub').hasAttribute('hidden'), false);
  assert.equal(ttftCell.getAttribute('data-metric-text'), 'title', 'Overridden compact card carries its own data-metric-text="title"');
  assert.equal(ttftCell.querySelector('.cell-label').hasAttribute('hidden'), false);
  assert.equal(ttftCell.querySelector('.cell-sub').hasAttribute('hidden'), true);
  assert.equal(avgCell.getAttribute('data-metric-text'), 'none', 'Untouched card still inherits global data-metric-text="none"');
  assert.equal(avgCell.querySelector('.cell-label').hasAttribute('hidden'), true);
  assert.equal(avgCell.querySelector('.cell-sub').hasAttribute('hidden'), true);
  matrix.destroy();

  // 6B. Mount settings removes preview-width toolbar and keeps live hover preview open & responsive while editing a slot
  const prevUi = uiStore.getState();
  uiStore.setState(
    { activeView: 'settings', settingsSubTab: 'structure', settingsStructureTab: 'mount', monitorVisible: true },
    { sync: true }
  );
  const tab = SettingsStructureTab({ onLayoutChange() {} });
  try {
    tab.refs.renderSettings({
      topbarCapsuleSlots: ['tps', 'context', 'gemini_5h'],
      capsuleHoverMode: 'slot',
      capsuleSlotConfigs: {},
    });
    assert.equal(
      tab.el.querySelector('.mount-preview-toolbar'),
      null,
      'Unnecessary preview-width toolbar is removed from Mount preview'
    );

    const ctxSlot = tab.el.querySelector('.preview-capsule-bar .wm-cap-slot[data-slot-idx="1"]');
    assert.ok(ctxSlot, 'Context preview slot rendered');
    ctxSlot.dispatchEvent({ type: 'click', stopPropagation() {} });

    const menuEl = tab.el.querySelector('.canvas-slot-menu');
    const liveHoverHost = tab.el.querySelector('.mount-live-hover-host');
    assert.equal(menuEl.hasAttribute('hidden'), false, 'Clicking slot opens CanvasSlotMenu');
    assert.equal(
      liveHoverHost.hasAttribute('hidden'),
      false,
      'Live hover preview stays visible alongside open slot editor menu'
    );
    assert.ok(
      liveHoverHost.querySelector('.ctx-legend-grid'),
      'Context live hover preview is rendered right away for the edited context slot'
    );

    // Hovering 'bar' graphic option live-previews progress bar on the capsule slot without persisting
    const barSegBtn = menuEl.querySelector('.seg-btn[data-seg-value="bar"]');
    assert.ok(barSegBtn, 'Graphic bar segment button present in menu');
    barSegBtn.parentNode.dispatchEvent({ type: 'mouseover', target: barSegBtn });
    const ctxSlotDuringHover = tab.el.querySelector('.preview-capsule-bar .wm-cap-slot[data-slot-idx="1"]');
    assert.equal(
      ctxSlotDuringHover.querySelector('.wm-mini-bar')?.hasAttribute('hidden'),
      false,
      'Hovering graphic=bar live-previews mini bar in capsule preview'
    );
    barSegBtn.parentNode.dispatchEvent({ type: 'mouseleave' });
    const ctxSlotAfterLeave = tab.el.querySelector('.preview-capsule-bar .wm-cap-slot[data-slot-idx="1"]');
    assert.equal(
      ctxSlotAfterLeave.querySelector('.wm-mini-bar'),
      null,
      'Leaving graphic segment removes temporary mini bar and restores saved ring style'
    );

    // Hovering another metric option in the list switches live hover preview to that metric
    const tpsMenuOpt = menuEl.querySelector('.select-option[data-value="tps"]');
    assert.ok(tpsMenuOpt, 'TPS option present in switcher list');
    tpsMenuOpt.dispatchEvent({ type: 'mouseenter' });
    assert.ok(
      liveHoverHost.querySelector('.telemetry-matrix'),
      'Hovering metric option updates side-by-side live hover preview to that metric'
    );

    // Clicking the same slot again closes menu and hides live hover preview cleanly
    ctxSlot.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(menuEl.hasAttribute('hidden'), true, 'Second click toggles slot menu closed');
    assert.equal(liveHoverHost.hasAttribute('hidden'), true, 'Closing slot menu dismisses docked live hover preview');

    // Redundant bottom '实时运行会话' row is removed (controlled via preview multi badge menu)
    assert.equal(tab.refs.multiSessionToggle, undefined, 'Redundant bottom multiSessionToggle row removed');
  } finally {
    tab.destroy();
    uiStore.setState(prevUi, { sync: true });
    dom.cleanup();
  }
});

test('7. Free channel stays hidden in 2-column context legend, and metric cards support 4-edge border dragging', (t) => {
  const dom = setupDomEnv(t);
  t.after(() => dom.cleanup());
  setI18nLanguage('zh-CN');

  // 7A. ContextWindowWidget hides '剩余可用' in 2-column ('detailed') mode even if showFreeChannel=true, and shows it in single-column ('detailed_list')
  const ctxWidget = ContextWindowWidget({ mode: 'overview', preview: true });
  ctxWidget.refs.update({
    data: buildStructurePreviewTelemetry(null, {
      overviewModuleConfigs: {
        context: { legendMode: 'detailed', showFreeChannel: true },
      },
    }),
  });
  assert.equal(
    ctxWidget.el.querySelector('[data-ch-key="free"]'),
    null,
    'Free channel item is not rendered in 2-column legend mode'
  );
  ctxWidget.refs.update({
    data: buildStructurePreviewTelemetry(null, {
      overviewModuleConfigs: {
        context: { legendMode: 'detailed_list', showFreeChannel: true },
      },
    }),
  });
  const freeRow = ctxWidget.el.querySelector('[data-ch-key="free"]');
  assert.ok(freeRow && !freeRow.hasAttribute('hidden'), 'Free channel item displays in single-column detailed_list mode');
  ctxWidget.destroy();

  // 7B. MetricMatrixWidget 4-edge border hover detection + left-edge/bottom-edge resize + border click-to-open-menu
  const committedSizes = [];
  const clickedCards = [];
  const matrix = MetricMatrixWidget({
    mode: 'overview',
    preview: true,
    onPreviewMetricSizes: () => {},
    onResizeMetricSizes: (sizes) => committedSizes.push(sizes),
    onReorderMetrics: () => {},
    onClickMetric: (_idx, key) => clickedCards.push(key),
  });
  matrix.el.getBoundingClientRect = () => ({ left: 0, top: 0, width: 384, height: 124, right: 384, bottom: 124 });
  const twoRowTel = buildStructurePreviewTelemetry(null, {
    overviewMetricRows: 2,
    overviewMetrics: ['tps', 'ttft', 'avg_tps', 'step_cost'],
    overviewMetricSizes: {},
  });
  matrix.refs.update({ data: twoRowTel });

  const ttftCell = matrix.el.querySelector('[data-metric-key="ttft"]');
  ttftCell.getBoundingClientRect = () => ({ left: 96, top: 0, width: 96, height: 62, right: 192, bottom: 62 });

  // Hovering left edge sets data-resize-edge="w"; leaving clears it
  ttftCell.dispatchEvent({ type: 'pointermove', clientX: 98, clientY: 30 });
  assert.equal(ttftCell.getAttribute('data-resize-edge'), 'w', 'Hovering left border marks west resize edge');
  ttftCell.dispatchEvent({ type: 'pointerleave' });
  assert.equal(ttftCell.getAttribute('data-resize-edge'), null, 'Leaving cell clears resize edge attribute');

  // Dragging LEFT border outward (left by 100px) expands card width to 'wide'
  ttftCell.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 98, clientY: 30, preventDefault() {}, stopPropagation() {} });
  document.dispatchEvent({ type: 'pointermove', clientX: -2, clientY: 30 });
  document.dispatchEvent({ type: 'pointerup', clientX: -2, clientY: 30 });
  assert.equal(committedSizes.at(-1)?.ttft, 'wide', 'Dragging left border leftward expands card width to wide');

  // Dragging BOTTOM border downward expands card height from wide (2x1) to tall (2x2)
  ttftCell.getBoundingClientRect = () => ({ left: 96, top: 0, width: 192, height: 62, right: 288, bottom: 62 });
  ttftCell.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 180, clientY: 60, preventDefault() {}, stopPropagation() {} });
  document.dispatchEvent({ type: 'pointermove', clientX: 180, clientY: 118 });
  document.dispatchEvent({ type: 'pointerup', clientX: 180, clientY: 118 });
  assert.equal(committedSizes.at(-1)?.ttft, 'tall', 'Dragging bottom border downward expands wide card to tall');

  // Clicking on a border without dragging opens card editor menu instead of cycling size
  const beforeClickCount = committedSizes.length;
  ttftCell.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 98, clientY: 30, preventDefault() {}, stopPropagation() {} });
  document.dispatchEvent({ type: 'pointerup', clientX: 98, clientY: 30 });
  assert.equal(committedSizes.length, beforeClickCount, 'Clicking border without drag does not mutate card size');
  assert.equal(clickedCards.at(-1), 'ttft', 'Clicking border without drag opens card menu cleanly');
  matrix.destroy();
});

test('8. Channel & stage color editors replace native <input type="color"> with last custom ball + smooth HSV CustomColorPicker', (t) => {
  const dom = setupDomEnv(t);
  t.after(() => dom.cleanup());
  setI18nLanguage('zh-CN');

  // 8A. Color math round-trip
  const hsv = hexToHsv('#38bdf8');
  assert.equal(hsvToHex(hsv.h, hsv.s, hsv.v), '#38bdf8');
  assert.equal(hsvToHex(0, 1, 1), '#ff0000');
  assert.equal(hsvToHex(120, 1, 1), '#00ff00');
  assert.equal(hsvToHex(240, 1, 1), '#0000ff');

  // 8B. Channel color mode: 9 presets + 10th custom ball, ZERO native color inputs
  const chEmitted = [];
  const chEd = StageRuleEditor({
    channelKey: 'toolResults',
    standalone: true,
    currentColor: '',
    onChange: (hex) => chEmitted.push(hex),
  });
  assert.equal(chEd.el.querySelector('input[type="color"]'), null, 'No native <input type="color"> in channel color editor');
  const chDots = chEd.el.querySelectorAll('.stage-swatch-dot');
  assert.equal(chDots.length, 10, 'Channel color bar renders 9 preset dots + 10th custom trigger dot');
  const lastCustomDot = chDots[chDots.length - 1];
  assert.equal(lastCustomDot.classList.contains('is-custom-trigger'), true, 'Last channel ball is custom color trigger');
  const chPickerEl = chEd.el.querySelector('.custom-color-picker');
  assert.equal(chPickerEl.hasAttribute('hidden'), true, 'Custom HSV picker starts collapsed until clicking last ball');

  // Click last ball to open custom HSV picker & drag SV pad
  lastCustomDot.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(chPickerEl.hasAttribute('hidden'), false, 'Clicking last ball opens custom HSV color picker');
  const svPad = chPickerEl.querySelector('.cp-sv-pad');
  const hueTrack = chPickerEl.querySelector('.cp-hue-track');
  svPad.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
  hueTrack.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 12 });
  hueTrack.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 0, clientY: 6, preventDefault() {}, stopPropagation() {} });
  document.dispatchEvent({ type: 'pointerup', clientX: 0, clientY: 6 });
  svPad.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 200, clientY: 0, preventDefault() {}, stopPropagation() {} });
  document.dispatchEvent({ type: 'pointerup', clientX: 200, clientY: 0 });
  assert.equal(chEmitted.at(-1), '#ff0000', 'Dragging custom hue + SV pad emits exact #ff0000 on release');
  assert.equal(lastCustomDot.classList.contains('is-has-custom'), true, 'Custom dot displays active custom hex fill');

  // Typing custom hex updates immediately; clicking a preset collapses custom picker
  const hexInput = chPickerEl.querySelector('.cp-hex-input');
  hexInput.value = '#14b8a6';
  hexInput.dispatchEvent({ type: 'change', target: hexInput, stopPropagation() {} });
  assert.equal(chEmitted.at(-1), '#14b8a6', 'Hex input commits custom color cleanly');
  chDots[0].dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(chEmitted.at(-1), '#34d399', 'Clicking preset selects preset hex');
  assert.equal(chPickerEl.hasAttribute('hidden'), true, 'Picking a preset collapses custom HSV picker');
  chEd.destroy();

  // 8C. Global 3-4 stage color mode: ZERO native color inputs, last swatch ball opens CustomColorPicker
  const stageEmitted = [];
  const stEd = StageRuleEditor({
    family: 'speed',
    metricStageRules: {},
    onChange: (rule) => stageEmitted.push(rule),
  });
  assert.equal(stEd.el.querySelector('input[type="color"]'), null, 'No native <input type="color"> in global stage color editor');
  stEd.el.querySelector('.stage-rule-dot-btn').dispatchEvent({ type: 'click', stopPropagation() {} });
  const stCustomBtn = stEd.el.querySelector('.stage-swatch-dot.is-custom-trigger');
  assert.ok(stCustomBtn, 'Global stage swatch bar has custom trigger ball at the end');
  stCustomBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  const stPicker = stEd.el.querySelector('.custom-color-picker');
  assert.equal(stPicker.hasAttribute('hidden'), false, 'Clicking custom trigger opens HSV picker in stage rule editor');
  const stHex = stPicker.querySelector('.cp-hex-input');
  stHex.value = '#ff7a45';
  stHex.dispatchEvent({ type: 'change', target: stHex, stopPropagation() {} });
  assert.equal(stageEmitted.at(-1)?.colors?.[0], '#ff7a45', 'Stage color rule commits custom hex from CustomColorPicker');
  stEd.destroy();
});
