/**
 * @fileoverview 主窗口双栖挂载外壳 (WindowOverlayShell.js).
 *
 * 采用「分离式双 Shadow Host」架构，彻底规避宿主顶栏层叠上下文 (`z-0` / `overflow: hidden`) 裁切与路由重绘卸载问题：
 * 1. `#ag-usage-monitor-capsule`：轻量顶栏胶囊，优先内嵌停靠至 `[class*="@container/titlebar"]` 右侧按钮组，
 *    支持四级迟滞宽度自适应折叠（`wide` -> `compact` -> `minimal` -> `ring-only`），找不到顶栏时自动回退至右上角固定定位；
 * 2. `#ag-usage-monitor-portal`：常驻 `document.body` 顶层的无遮挡浮层宿主，承载悬停速览卡与完整四标签 `App()` 监控面板，
 *    在宿主切换会话重建顶栏 DOM 时始终保持组件实例、滚动位置与动画状态不丢失。
 */

import { LOCAL_ENDPOINT_ID, WINDOW_BRIDGE_ENDPOINT_KEY, WINDOW_OVERLAY_KEY, WINDOW_OVERLAY_METHODS, isForceTopbarOverlay, isVsCodeExtensionHost, resolveClientEffectiveOverlayMountMode } from '../../../shared/window-bridge-protocol.mjs';
import { createOverlayPlacement } from './overlay/overlayPlacement.js';
import { createOverlayPanels } from './overlay/overlayPanels.js';
import { createOverlayTheme } from './overlay/overlayTheme.js';
import { createOverlaySessionSync } from './overlay/overlaySessionSync.js';
import { createDisposableScope } from '../../core/disposableScope.js';

import { h, isEventInside, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { deliverCdpBridgeResponses, getWindowBridgeConfig } from '../../core/httpClient.js';
import { i18nStore, setI18nLanguage, t } from '../../i18n/index.js';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';
import {
  buildCapsuleSlotContext,
  createCapsuleSlotNode,
  patchCapsuleOdometerText,
  resolveMultiSessionCapsuleState,
  syncCapsuleSlotNodes,
} from '../widgets/CapsuleBarWidget.js';

import {
  isTopbarMultiSessionVisible as isClientTopbarMultiSessionVisible,
  normalizeCapsuleClickAction,
  normalizeCapsuleHoverMode,
  normalizeHoverModules as normalizeClientHoverModules,
  normalizeMultiSessionCapsuleStyle,
  normalizeTopbarMultiSessionMode as normalizeClientTopbarMultiSessionMode,
  normalizeTopbarCapsuleSlots as normalizeClientTopbarSlots,
  normalizePluginUpdateMode as normalizeClientUpdateMode,
} from '../../../shared/settings-normalization.mjs';

import { fetchTelemetry, selectConversation, setOverlayStepsDemand, startAsyncTelemetryLoop } from '../../store/telemetryActions.js';
import { getDefaultCtxInspectorAgentId, resolveOverlayCtxInspectorAgentId, resolveScopedConversation } from '../../domain/telemetrySelectors.js';
import { telemetryStore } from '../../store/telemetryState.js';
import { triggerPluginUpdate } from '../../store/maintenanceActions.js';
import { uiStore } from '../../store/uiStore.js';

import { CAPSULE_HOST_ID, PORTAL_HOST_ID, attachShadowStyles, computeCapsuleLayoutMode } from './overlayHostAnchors.js';

export { computeCapsuleLayoutMode };

export function mountWindowOverlay() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;

  // 先读取旧实例缓存的遥测快照与展开态（热升级时无缝承接数据与悬停状态，杜绝闪烁或关开），再安全卸载旧实例
  let carryOverTelemetry = null;
  let carryOverTooltipOpen = false;
  let carryOverPopoverOpen = false;
  let carryOverMultiHoverOpen = false;
  let carryOverMultiPinnedOpen = false;
  let carryOverPointer = null;
  const prevOv = window[WINDOW_OVERLAY_KEY];
  if (prevOv) {
    try {
      carryOverTelemetry = prevOv.getTelemetrySnapshot?.() || null;
      carryOverTooltipOpen = Boolean(prevOv.isHoverOpen?.());
      carryOverPopoverOpen = Boolean(prevOv.isOpen?.());
      carryOverMultiHoverOpen = Boolean(prevOv.isMultiHoverOpen?.());
      carryOverMultiPinnedOpen = Boolean(prevOv.isMultiPinnedOpen?.());
      carryOverPointer = prevOv.getLastPointer?.() || null;
      prevOv[WINDOW_OVERLAY_METHODS.dispose]?.();
    } catch (error) {
      console.error('Previous window overlay disposal failed', error);
    }
  }
  document.getElementById(CAPSULE_HOST_ID)?.remove?.();
  document.getElementById(PORTAL_HOST_ID)?.remove?.();

  const bridgeConfig = getWindowBridgeConfig();
  const bundleVersion = String(bridgeConfig?.bundleVersion || '');
  const stylesCss = String(bridgeConfig?.stylesCss || '');
  const activeBridgeEndpointId = String(
    bridgeConfig?.[WINDOW_BRIDGE_ENDPOINT_KEY] || LOCAL_ENDPOINT_ID
  );
  const reusableCarryOver =
    carryOverTelemetry &&
    String(carryOverTelemetry?.endpoint?.id || LOCAL_ENDPOINT_ID) === activeBridgeEndpointId
      ? carryOverTelemetry
      : null;
  const seedTelemetry =
    (bridgeConfig?.initialTelemetry && typeof bridgeConfig.initialTelemetry === 'object'
      ? bridgeConfig.initialTelemetry
      : null) || reusableCarryOver;
  if (bridgeConfig?.initialTelemetry) {
    delete bridgeConfig.initialTelemetry;
  }
  if (seedTelemetry) {
    setI18nLanguage(seedTelemetry?.settings?.language);
    telemetryStore.setState({
      telemetry: seedTelemetry,
      minuteTick: Math.floor(Date.now() / 30000),
      syncState: 'idle',
    });
  } else {
    setI18nLanguage(telemetryStore.getState().telemetry?.settings?.language);
  }

  let disposed = false;
  setOverlayStepsDemand(carryOverPopoverOpen);
  const scope = createDisposableScope('WindowOverlay');
  scope.add(() => setOverlayStepsDemand(false));
  try {
    function inspectSessionInMonitor(cascadeId) {
      if (!cascadeId || cascadeId === 'current') return;
      uiStore.setState({
        activeView: 'overview',
        selectedAgentScope: 'all',
        ctxInspectorAgentId: getDefaultCtxInspectorAgentId(
          telemetryStore.getState().telemetry?.settings
        ),
      });
      void selectConversation(cascadeId);
      setMultiOpen(false);
      setPopoverOpen(true);
    }

    // --- 1. 创建顶栏/输入框双胶囊 Shadow Host（左：多会话实时信息；右：单会话指标胶囊） ---
    const capsuleHost = document.createElement('div');
    capsuleHost.id = CAPSULE_HOST_ID;
    scope.add(() => capsuleHost.remove());
    capsuleHost.className = 'wm-capsule-host';
    capsuleHost.setAttribute('data-dock', 'fixed');
    capsuleHost.setAttribute('data-layout', 'wide');
    // 隔离冒泡事件，防止嵌入输入框工具栏时点击或回车误触外层编辑框聚焦或表单提交
    capsuleHost.addEventListener?.('mousedown', (e) => e.stopPropagation?.());
    capsuleHost.addEventListener?.('click', (e) => e.stopPropagation?.());
    capsuleHost.addEventListener?.('keydown', (e) => {
      if (e?.key !== 'Escape') {
        e.stopPropagation?.();
      }
    });
    const capsuleShadow = capsuleHost.attachShadow({ mode: 'open' });
    attachShadowStyles(capsuleShadow, stylesCss, { slimCapsule: true });

    // 左侧无边框多会话实时触发按钮（固定预占宽度，不随运行数跳动）
    const multiDot = h('span', { className: 'wm-multi-dot' });
    const multiLabel = h('span', { className: 'wm-multi-label', text: t('capsule.multiZero') });
    const multiBtn = h(
      'button',
      {
        type: 'button',
        className: 'wm-multi-btn',
        'aria-label': t('capsule.ariaMulti'),
        'aria-expanded': 'false',
        onClick: (e) => {
          e.stopPropagation();
          if (panels.multiOpen && panels.multiPinned) {
            setMultiOpen(false);
          } else {
            setMultiOpen(true, { pinned: true });
          }
        },
        onContextmenu: (e) => {
          e.preventDefault();
          e.stopPropagation();
          void fetchTelemetry({ force: true });
        },
        onMouseenter: (e) => {
          recordPointerCoords(e);
          panels.cancelMultiClose();
          if (!panels.popoverOpen && !panels.multiPinned) {
            setMultiOpen(true, { pinned: false });
          }
        },
        onMouseleave: (e) => {
          recordPointerCoords(e);
          if (!panels.multiPinned) {
            scheduleMultiHoverClose();
          }
        },
      },
      [multiDot, multiLabel]
    );

    // 构建可复用的预占胶囊槽位节点（由 CapsuleBarWidget 共享创建，支持 1..5 项动态槽位）
    const capsuleSlots = [
      createCapsuleSlotNode(0, 'tps'),
      createCapsuleSlotNode(1, 'ttft'),
      createCapsuleSlotNode(2, 'context'),
      createCapsuleSlotNode(3, 'none'),
      createCapsuleSlotNode(4, 'none'),
    ];
    const capsuleSeps = [
      h('span', { className: 'wm-sep wm-sep-speed', 'data-sep-for-rank': '2' }),
      h('span', { className: 'wm-sep wm-sep-quota', 'data-sep-for-rank': '3' }),
      h('span', { className: 'wm-sep', 'data-sep-for-rank': '', hidden: true }),
      h('span', { className: 'wm-sep', 'data-sep-for-rank': '', hidden: true }),
    ];
    let lastSlotCount = 3;
    let lastShowMulti = true;
    let lastCapsuleLayoutSig = '';
    let lastRunningCount = 0;
    let lastShowUpdate = false;
    let isTopbarUpdating = false;

    function resolveEffectiveShowMulti(telemetry, runningCountOverride = null) {
      const mode = normalizeClientTopbarMultiSessionMode(
        telemetry?.settings?.topbarMultiSessionMode,
        telemetry?.settings?.showTopbarMultiSession
      );
      const count = runningCountOverride !== null ? runningCountOverride : lastRunningCount;
      return isClientTopbarMultiSessionVisible(mode, count);
    }

    const updateDot = h('span', { className: 'wm-update-dot', hidden: true });
    const topbarUpdateIcon = createSvgIcon('arrow-down', { size: 10 });
    const topbarUpdateLabel = h('span', {
      className: 'wm-update-label',
      text: t('capsule.newVersion'),
    });
    const topbarUpdateBtn = h(
      'button',
      {
        type: 'button',
        className: 'wm-update-btn',
        hidden: true,
        'aria-label': t('capsule.ariaUpdateTitle'),
        title: t('capsule.ariaUpdateTitle'),
        onClick: async (e) => {
          e.stopPropagation();
          if (isTopbarUpdating) return;
          isTopbarUpdating = true;
          patchClasses(topbarUpdateBtn, { 'is-updating': true });
          patchSvgIcon(topbarUpdateIcon, 'refresh');
          patchText(topbarUpdateLabel, t('capsule.updating'));
          patchAttr(topbarUpdateBtn, 'disabled', true);
          try {
            const res = await triggerPluginUpdate();
            if (disposed) return;
            if (!res?.ok) {
              uiStore.setState({ activeView: 'settings' });
              setPopoverOpen(true);
            }
          } catch (error) {
            console.error('Overlay plugin update failed', error);
            if (!disposed) {
              uiStore.setState({ activeView: 'settings' });
              setPopoverOpen(true);
            }
          } finally {
            isTopbarUpdating = false;
            if (!disposed) {
              patchClasses(topbarUpdateBtn, { 'is-updating': false });
              patchSvgIcon(topbarUpdateIcon, 'arrow-down');
              patchAttr(topbarUpdateBtn, 'disabled', false);
              const cs = telemetryStore.getState().telemetry?.cloudStatus;
              patchText(
                topbarUpdateLabel,
                cs?.latestPluginVersion ? `v${cs.latestPluginVersion}` : t('capsule.newVersion')
              );
            }
          }
        },
        onMouseenter: (e) => {
          recordPointerCoords(e);
          panels.cancelHoverClose();
          if (!panels.popoverOpen && !panels.multiPinned) {
            if (panels.multiOpen) {
              setMultiOpen(false);
            }
            setTooltipOpen(true);
          }
        },
        onMouseleave: (e) => {
          recordPointerCoords(e);
          panels.scheduleHoverClose();
        },
      },
      [topbarUpdateIcon, topbarUpdateLabel]
    );

    function findClickedCapsuleSlotKey(e) {
      const path = typeof e?.composedPath === 'function' ? e.composedPath() : [];
      for (const node of path) {
        if (node?.classList?.contains?.('wm-cap-slot')) {
          const metric = node.getAttribute?.('data-metric');
          if (metric && metric !== 'none') return metric;
        }
      }
      const closest = e?.target?.closest?.('.wm-cap-slot[data-metric]');
      const fallback = closest?.getAttribute?.('data-metric') || '';
      return fallback && fallback !== 'none' ? fallback : '';
    }

    function resolveTargetViewForCapsuleSlot(slotKey) {
      if (!slotKey) return '';
      if (slotKey === 'cost' || slotKey === 'session_cost') return 'consumption';
      if (
        slotKey === 'tps' ||
        slotKey === 'stream_tps' ||
        slotKey === 'avg_tps' ||
        slotKey === 'ttft' ||
        slotKey === 'cache_hit' ||
        slotKey === 'session_tokens'
      ) {
        return 'steps';
      }
      return 'overview';
    }

    const capsuleBtn = h(
      'button',
      {
        type: 'button',
        className: 'wm-capsule-btn',
        'aria-label': t('capsule.ariaMonitor'),
        'aria-expanded': 'false',
        onClick: (e) => {
          e.stopPropagation();
          const clickAction = normalizeCapsuleClickAction(
            telemetryStore.getState().telemetry?.settings?.capsuleClickAction
          );
          if (clickAction === 'none') return;
          if (clickAction === 'slot_target') {
            const slotKey = findClickedCapsuleSlotKey(e);
            const targetView = resolveTargetViewForCapsuleSlot(slotKey);
            if (targetView) {
              if (panels.popoverOpen && uiStore.getState().activeView === targetView) {
                setPopoverOpen(false);
              } else {
                uiStore.setState({ activeView: targetView });
                setPopoverOpen(true);
              }
              return;
            }
          }
          setPopoverOpen(!panels.popoverOpen);
        },
        onContextmenu: (e) => {
          e.preventDefault();
          e.stopPropagation();
          void fetchTelemetry({ force: true });
        },
        onMouseenter: (e) => {
          recordPointerCoords(e);
          const hoverMode = normalizeCapsuleHoverMode(
            telemetryStore.getState().telemetry?.settings?.capsuleHoverMode
          );
          const hoveredSlotEl = e?.target?.closest?.('.wm-cap-slot[data-metric]') || null;
          const hoveredKey = hoveredSlotEl?.getAttribute?.('data-metric') || '';
          if (hoveredKey && hoveredKey !== 'none') {
            panels.setHoveredSlot(hoveredKey, hoveredSlotEl);
          } else if (hoverMode === 'slot') {
            panels.cancelHoverClose();
            return;
          } else {
            const firstVisibleSlot = capsuleSlots.find(
              (s) => !s.el.hasAttribute('hidden') && s.el.getAttribute('data-metric') && s.el.getAttribute('data-metric') !== 'none'
            );
            if (firstVisibleSlot) {
              panels.setHoveredSlot(firstVisibleSlot.el.getAttribute('data-metric'), firstVisibleSlot.el);
            }
          }
          panels.cancelHoverClose();
          if (!panels.popoverOpen && !panels.multiPinned) {
            if (panels.multiOpen) {
              setMultiOpen(false);
            }
            setTooltipOpen(true);
          }
        },
        onMouseleave: (e) => {
          recordPointerCoords(e);
          panels.scheduleHoverClose();
        },
      },
      [
        capsuleSlots[0].el,
        capsuleSeps[0],
        capsuleSlots[1].el,
        capsuleSeps[1],
        capsuleSlots[2].el,
        capsuleSeps[2],
        capsuleSlots[3].el,
        capsuleSeps[3],
        capsuleSlots[4].el,
        updateDot,
      ]
    );
    for (let i = 0; i < capsuleSlots.length; i += 1) {
      const slotNode = capsuleSlots[i];
      const onSlotEnter = (e) => {
        recordPointerCoords(e);
        const metricKey = slotNode.el.getAttribute('data-metric') || '';
        if (metricKey && metricKey !== 'none') {
          panels.setHoveredSlot(metricKey, slotNode.el);
        }
        panels.cancelHoverClose();
        if (!panels.popoverOpen && !panels.multiPinned) {
          if (panels.multiOpen) {
            setMultiOpen(false);
          }
          setTooltipOpen(true);
        }
      };
      slotNode.el.addEventListener?.('mouseenter', onSlotEnter);
      scope.add(() => slotNode.el.removeEventListener?.('mouseenter', onSlotEnter));
    }
    capsuleShadow.appendChild(multiBtn);
    capsuleShadow.appendChild(capsuleBtn);
    capsuleShadow.appendChild(topbarUpdateBtn);

    // --- 2. 创建 Body 顶层浮层 Portal Shadow Host ---
    const portalHost = document.createElement('div');
    portalHost.id = PORTAL_HOST_ID;
    scope.add(() => portalHost.remove());
    portalHost.className = 'wm-portal-host';
    const portalShadow = portalHost.attachShadow({ mode: 'open' });
    attachShadowStyles(portalShadow, stylesCss, { slimCapsule: false });

    const initialSettings = telemetryStore.getState().telemetry?.settings;

    const panels = createOverlayPanels({
      capsuleBtn, multiBtn, topbarUpdateBtn, carryOverPointer,
      isDisposed: () => disposed, positionFloatingElements: () => positionFloatingElements(),
      renderCapsuleTelemetry, inspectSessionInMonitor,
    });
    scope.add(panels.destroy);
    const { popoverEl, hoverTipEl, multiPanelEl } = panels.elements;
    const { setPopoverOpen, setTooltipOpen, setMultiOpen, recordPointerCoords, scheduleMultiHoverClose, isPointerInMultiZone, isPointerStillInCapsule, refreshActiveViewScrollbars, schedulePopoverLayoutSync, renderMultiRunningPanel, renderHoverWidgets } = panels;

    const theme = createOverlayTheme({ capsuleHost, portalHost, panelElements: [popoverEl, hoverTipEl, multiPanelEl], isDisposed: () => disposed, getSettings: () => telemetryStore.getState().telemetry?.settings });
    scope.add(theme.dispose);
    const { syncPortalAppearance, ensureWorkbenchThemeObserved } = theme;

    portalShadow.appendChild(multiPanelEl);
    portalShadow.appendChild(hoverTipEl);
    portalShadow.appendChild(popoverEl);
    syncPortalAppearance(initialSettings);
    (document.body || document.documentElement).appendChild(portalHost);

    // --- 3. 几何测量、IDE 主题桥接、顶栏停靠与防溢出定位 ---
    const placement = createOverlayPlacement({ capsuleHost, portalHost, capsuleBtn, multiBtn, topbarUpdateBtn, panels, theme, isDisposed: () => disposed, getTelemetry: () => telemetryStore.getState().telemetry, resolveEffectiveShowMulti });
    scope.add(placement.dispose);
    const { positionFloatingElements, updateResponsiveLayout, ensureCapsuleDocked, scheduleDockSync, resolveRuntimeDockTarget, isDockPlacementSynced, syncCapsuleOsAttr } = placement;

    function applyCapsuleSlots(slotKeys, slotCtx) {
      syncCapsuleSlotNodes(capsuleSlots, capsuleSeps, slotKeys, slotCtx);
    }

    // --- 4. 实时遥测状态绑定（双胶囊与多会话/动态组件浮层就地更新，零硬编码、零布局跳动） ---
    function renderCapsuleTelemetry() {
      if (disposed) return;
      const telSt = telemetryStore.getState();
      const uiSt = uiStore.getState();
      const telemetry = telSt.telemetry;

      setI18nLanguage(telemetry?.settings?.language);
      syncPortalAppearance(telemetry?.settings);
      syncCapsuleOsAttr();

      const slotKeys = normalizeClientTopbarSlots(telemetry?.settings?.topbarCapsuleSlots);

      if (!telemetry) {
        lastRunningCount = 0;
        const showMulti = resolveEffectiveShowMulti(null, 0);
        patchAttr(multiBtn, 'hidden', !showMulti);
        patchAttr(capsuleHost, 'data-multi', showMulti ? 'on' : 'off');
        if (!showMulti && panels.multiOpen) {
          setMultiOpen(false);
        }
        if (showMulti !== lastShowMulti || slotKeys.length !== lastSlotCount) {
          lastShowMulti = showMulti;
          lastSlotCount = slotKeys.length;
          updateResponsiveLayout();
        }
        patchClasses(multiBtn, { 'is-running': false, 'is-waiting': false });
        patchCapsuleOdometerText(multiLabel, t('capsule.multiZero'), { resetKey: 'multi' });
        panels.renderLoadingMulti();

        applyCapsuleSlots(slotKeys, { hasTelemetry: false });
        return;
      }

      const overlayCtxAgentId = resolveOverlayCtxInspectorAgentId(
        telemetry,
        uiSt.ctxInspectorAgentId
      );
      const { agents, scopedConv: overviewScopedConv, ctxAgent, aggregated } =
        resolveScopedConversation(telemetry, 'all', overlayCtxAgentId);
      const { scopedConv: capsuleScopedConv } = resolveScopedConversation(
        telemetry,
        uiSt.selectedAgentScope,
        overlayCtxAgentId
      );
      const overviewActive = overviewScopedConv || telemetry.activeConversation || {};
      const slotCtx = buildCapsuleSlotContext(telemetry, {
        scopedConv: capsuleScopedConv,
        overviewConv: overviewActive,
        ctxAgent,
        aggregated,
      });
      const {
        rawRunningList,
        runningCount,
        runningSubCount,
        runningSwarmCount,
        hasWaiting,
        multiBtnText,
      } = resolveMultiSessionCapsuleState(telemetry, {
        agents,
        aggregated,
        latestTokPerSec: overviewActive.latestTokPerSec ?? null,
        contextUsedPct: slotCtx.usedPct,
      });

      lastRunningCount = runningCount;
      const showMulti = resolveEffectiveShowMulti(telemetry, runningCount);
      patchAttr(multiBtn, 'hidden', !showMulti);
      patchAttr(capsuleHost, 'data-multi', showMulti ? 'on' : 'off');
      if (!showMulti && panels.multiOpen) {
        setMultiOpen(false, { immediate: true, skipRecordClosed: true });
      }

      const multiStyle = normalizeMultiSessionCapsuleStyle(
        telemetry.settings?.multiSessionCapsuleStyle
      );
      const slotCfgRaw = telemetry.settings?.capsuleSlotConfigs;
      const capsuleLayoutSig = `${showMulti ? 1 : 0}|${slotKeys.join(',')}|${multiStyle}|${String(telemetry.settings?.fontScale || '')}|${slotCfgRaw ? JSON.stringify(slotCfgRaw) : ''}`;
      const layoutInputsChanged =
        showMulti !== lastShowMulti ||
        slotKeys.length !== lastSlotCount ||
        capsuleLayoutSig !== lastCapsuleLayoutSig;
      if (layoutInputsChanged) {
        lastShowMulti = showMulti;
        lastSlotCount = slotKeys.length;
        lastCapsuleLayoutSig = capsuleLayoutSig;
        updateResponsiveLayout();
      }

      patchClasses(multiBtn, {
        'is-running': runningCount > 0 && !hasWaiting,
        'is-waiting': runningCount > 0 && hasWaiting,
        'is-compact-count': multiStyle === 'compact_count',
        'is-dot-only': multiStyle === 'dot_only',
      });
      if (multiStyle !== 'dot_only') {
        patchCapsuleOdometerText(
          multiLabel,
          multiStyle === 'compact_count' ? String(runningCount) : multiBtnText,
          { resetKey: `multi:${multiStyle}` }
        );
      }

      renderMultiRunningPanel(
        rawRunningList,
        runningCount,
        runningSubCount,
        telSt.hostRouteConversationId,
        runningSwarmCount
      );

      const isSlotHoverMode =
        normalizeCapsuleHoverMode(telemetry.settings?.capsuleHoverMode) === 'slot';
      patchClasses(capsuleBtn, {
        'is-running': slotCtx.isRunning,
        'is-slot-hover-mode': isSlotHoverMode,
      });
      applyCapsuleSlots(slotKeys, slotCtx);

      const updateMode = normalizeClientUpdateMode(
        telemetry.settings?.pluginUpdateMode,
        telemetry.settings?.autoUpdatePlugin
      );
      const showUpdatePrompt =
        Boolean(telemetry.cloudStatus?.updateAvailable) && updateMode !== 'off';
      const latestVer = telemetry.cloudStatus?.latestPluginVersion || '';
      patchAttr(updateDot, 'hidden', !showUpdatePrompt);
      patchAttr(topbarUpdateBtn, 'hidden', !showUpdatePrompt);
      panels.updateNotice(showUpdatePrompt, latestVer, capsuleHost.getAttribute('data-dock') === 'composer');
      if (showUpdatePrompt) {
        if (!isTopbarUpdating) {
          patchText(topbarUpdateLabel, latestVer ? `v${latestVer}` : t('capsule.newVersion'));
        }
        patchAttr(topbarUpdateBtn, 'title', t('capsule.ariaUpdateTitle'));
      }
      if (showUpdatePrompt !== lastShowUpdate) {
        lastShowUpdate = showUpdatePrompt;
        updateResponsiveLayout();
      }

      // --- 同步动态悬停组件宿主（0 项且无更新提示时自动关闭悬停窗，点击完整浮窗不受影响） ---
      const hoverModuleKeys = normalizeClientHoverModules(telemetry.settings?.hoverModules);
      panels.syncHoverAvailability(hoverModuleKeys, showUpdatePrompt);
      if (panels.tooltipOpen) {
        renderHoverWidgets();
        positionFloatingElements();
      }
    }

    const sessionSync = createOverlaySessionSync({ isDisposed: () => disposed, ensureCapsuleDocked });
    const { syncHostRouteIfChanged } = sessionSync;

    const unsubStore = telemetryStore.subscribe(
      (st) => ({
        syncState: st.syncState,
        telemetry: st.telemetry,
        minuteTick: st.minuteTick,
        selectedConversationId: st.selectedConversationId,
      }),
      (slice) => {
        const nextMountMode = resolveClientEffectiveOverlayMountMode(slice.telemetry?.settings);
        if (
          !isVsCodeExtensionHost() &&
          !isForceTopbarOverlay() &&
          (slice.telemetry?.settings?.enableWindowOverlay === false || nextMountMode === 'sidebar')
        ) {
          if (panels.popoverOpen) setPopoverOpen(false);
          if (panels.multiOpen) setMultiOpen(false, { immediate: true, skipRecordClosed: true });
          if (panels.tooltipOpen) setTooltipOpen(false, { immediate: true, skipRecordClosed: true });
        } else if (nextMountMode !== sessionSync.getMountMode()) {
          sessionSync.setMountMode(nextMountMode);
          ensureCapsuleDocked();
        }
        sessionSync.setMountMode(nextMountMode);
        renderCapsuleTelemetry();
        if (panels.popoverOpen) {
          positionFloatingElements();
          schedulePopoverLayoutSync();
        }
      }
    );
    scope.add(unsubStore);

    const unsubUiScope = uiStore.subscribe(
      (st) => ({
        selectedAgentScope: st.selectedAgentScope,
        ctxInspectorAgentId: st.ctxInspectorAgentId,
        activeView: st.activeView,
        stepsSubTab: st.stepsSubTab,
        settingsSubTab: st.settingsSubTab,
        settingsStructureTab: st.settingsStructureTab,
      }),
      () => {
        renderCapsuleTelemetry();
        if (panels.popoverOpen) {
          positionFloatingElements();
          schedulePopoverLayoutSync();
          if (typeof requestAnimationFrame === 'function') {
            panels.queueLayoutSync(true);
          }
        }
      }
    );
    scope.add(unsubUiScope);

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => {
        patchAttr(multiBtn, 'aria-label', t('capsule.ariaMulti'));
        patchAttr(capsuleBtn, 'aria-label', t('capsule.ariaMonitor'));
        patchAttr(topbarUpdateBtn, 'aria-label', t('capsule.ariaUpdateTitle'));
        patchAttr(topbarUpdateBtn, 'title', t('capsule.ariaUpdateTitle'));
        panels.refreshLocale();
        renderCapsuleTelemetry();
      }
    );
    scope.add(unsubI18n);

    // --- 5. 宿主会话路由跟随与全局交互监听 ---
    const onDocMouseDown = (e) => {
      if (panels.popoverOpen && !isEventInside(e, popoverEl) && !isEventInside(e, capsuleHost)) {
        setPopoverOpen(false);
      }
      if (panels.multiOpen && !isEventInside(e, multiPanelEl) && !isEventInside(e, capsuleHost)) {
        setMultiOpen(false);
      }
      if (
        panels.tooltipOpen &&
        !isEventInside(e, capsuleHost) &&
        !(panels.isHoverInteractive() && isEventInside(e, hoverTipEl))
      ) {
        setTooltipOpen(false);
      }
    };

    const onDocKeyDown = (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        if (panels.popoverOpen) {
          setPopoverOpen(false);
        }
        if (panels.multiOpen) {
          setMultiOpen(false);
        }
        if (panels.tooltipOpen) {
          setTooltipOpen(false);
        }
      }
    };

    const onWindowPointerMove = (e) => {
      recordPointerCoords(e);
      // 悬停态自愈：未收到胶囊 mouseleave（如指针掠入系统菜单栏后返回）时，按实时坐标兜底关闭
      if (panels.tooltipOpen && !panels.isPointerInHoverZone()) {
        setTooltipOpen(false);
      }
      if (panels.multiOpen && !panels.multiPinned && !panels.hasPendingMultiClose() && !isPointerInMultiZone()) {
        scheduleMultiHoverClose();
      }
    };
    const onDocMouseLeave = (e) => {
      if (e?.relatedTarget) return;
      panels.clearPointer();
      if (panels.tooltipOpen) {
        setTooltipOpen(false);
      }
      if (panels.multiOpen && !panels.multiPinned) {
        setMultiOpen(false);
      }
    };
    const onWindowBlur = () => {
      panels.clearPointer();
      if (panels.tooltipOpen) {
        setTooltipOpen(false);
      }
      if (panels.multiOpen && !panels.multiPinned) {
        setMultiOpen(false);
      }
    };
    const onWindowResize = () => updateResponsiveLayout();
    const onPopState = () => syncHostRouteIfChanged();
    const onDocFocusIn = () => syncHostRouteIfChanged();
    const onVisibilityChange = () => {
      if (document.hidden) {
        uiStore.setState({ monitorVisible: false });
        panels.pauseMultiTicker();
        panels.clearPointer();
        if (panels.tooltipOpen) {
          setTooltipOpen(false);
        }
        if (panels.multiOpen && !panels.multiPinned) {
          setMultiOpen(false);
        }
        return;
      }
      if (!document.hidden && !disposed) {
        uiStore.setState({ monitorVisible: panels.popoverOpen });
        if (panels.multiOpen) renderCapsuleTelemetry();
        syncHostRouteIfChanged();
      }
    };

    let hostDomObserver = null;
    let hostDomRafId = 0;
    scope.add(() => {
      if (!hostDomRafId) return;
      const cancelRaf =
        typeof window.cancelAnimationFrame === 'function'
          ? window.cancelAnimationFrame.bind(window)
          : typeof cancelAnimationFrame === 'function'
            ? cancelAnimationFrame
            : null;
      if (cancelRaf) cancelRaf(hostDomRafId);
      hostDomRafId = 0;
    });
    let hostDomMicrotaskPending = false;
    function flushHostDomMutationCheck() {
      if (disposed) return;
      syncHostRouteIfChanged();
      if (!theme.hasObservedWorkbench()) {
        ensureWorkbenchThemeObserved();
      }
      const dock = resolveRuntimeDockTarget();
      if (!isDockPlacementSynced(dock)) {
        scheduleDockSync();
      } else {
        placement.syncHostLayout();
      }
    }
    function scheduleHostDomMutationCheck() {
      if (disposed) return;
      const rafFn =
        (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
          ? window.requestAnimationFrame.bind(window)
          : null) || (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null);
      if (rafFn) {
        if (hostDomRafId) return;
        hostDomRafId = rafFn(() => {
          hostDomRafId = 0;
          flushHostDomMutationCheck();
        });
        return;
      }
      if (hostDomMicrotaskPending) return;
      hostDomMicrotaskPending = true;
      queueMicrotask(() => {
        hostDomMicrotaskPending = false;
        flushHostDomMutationCheck();
      });
    }
    placement.start();
    if (typeof MutationObserver !== 'undefined') {
      theme.start();
      if (document.body) {
        hostDomObserver = new MutationObserver((records) => {
          if (
            Array.isArray(records) &&
            records.length > 0 &&
            records.every((r) => r?.target === capsuleHost || r?.target === portalHost)
          ) {
            return;
          }
          scheduleHostDomMutationCheck();
        });
        scope.add(() => hostDomObserver.disconnect());
        hostDomObserver.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-cascade-id', 'data-selected'],
        });
      }
    }

    for (const [target, event, listener, options] of [
      [document, 'mousedown', onDocMouseDown, true],
      [document, 'keydown', onDocKeyDown],
      [document, 'focusin', onDocFocusIn],
      [document, 'visibilitychange', onVisibilityChange],
      [document, 'mouseleave', onDocMouseLeave],
      [window, 'pointermove', onWindowPointerMove, { passive: true }],
      [window, 'blur', onWindowBlur],
      [window, 'resize', onWindowResize],
      [window, 'popstate', onPopState],
    ]) {
      target.addEventListener?.(event, listener, options);
      scope.add(() => target.removeEventListener?.(event, listener, options));
    }
    navigator?.windowControlsOverlay?.addEventListener?.('geometrychange', onWindowResize);
    scope.add(() => navigator?.windowControlsOverlay?.removeEventListener?.('geometrychange', onWindowResize));

    const watchdogTimer = setInterval(() => {
      if (disposed) return;
      syncHostRouteIfChanged();
      ensureWorkbenchThemeObserved();
      const dock = resolveRuntimeDockTarget();
      if (!isDockPlacementSynced(dock)) {
        ensureCapsuleDocked();
      }
    }, 1200);
    scope.add(() => clearInterval(watchdogTimer));

    ensureCapsuleDocked();
    renderCapsuleTelemetry();
    const allowMultiCarryOver = !multiBtn.hasAttribute('hidden');
    if (carryOverPopoverOpen) {
      setPopoverOpen(true, { instant: true });
    } else if (carryOverMultiPinnedOpen && allowMultiCarryOver) {
      setMultiOpen(true, { pinned: true, instant: true });
    } else if (carryOverMultiHoverOpen && allowMultiCarryOver) {
      setMultiOpen(true, { pinned: false, instant: true });
    } else if (carryOverTooltipOpen) {
      setTooltipOpen(true, { instant: true });
    }
    const stopPolling = startAsyncTelemetryLoop(2000);
    scope.add(stopPolling);

    const handle = {
      bundleVersion,
      [WINDOW_OVERLAY_METHODS.ensureAlive]() {
        if (disposed) return false;
        const dock = resolveRuntimeDockTarget();
        if (isDockPlacementSynced(dock)) {
          return true;
        }
        return ensureCapsuleDocked();
      },
      [WINDOW_OVERLAY_METHODS.syncHostRoute]() {
        if (disposed) return false;
        syncHostRouteIfChanged();
        return true;
      },
      [WINDOW_OVERLAY_METHODS.updateBridge]: sessionSync.updateBridge,
      getTelemetrySnapshot() {
        return telemetryStore.getState().telemetry;
      },
      getLastPointer() {
        return panels.getLastPointer();
      },
      [WINDOW_OVERLAY_METHODS.deliverRpc](responses) {
        if (disposed) return 0;
        return deliverCdpBridgeResponses(responses);
      },
      open() {
        setPopoverOpen(true);
      },
      close() {
        setPopoverOpen(false);
      },
      toggle() {
        setPopoverOpen(!panels.popoverOpen);
      },
      openMulti(pinned = true) {
        setMultiOpen(true, { pinned: Boolean(pinned) });
      },
      closeMulti() {
        setMultiOpen(false);
      },
      isOpen: () => panels.popoverOpen,
      isHoverOpen: () => panels.tooltipOpen,
      isMultiOpen: () => panels.multiOpen,
      isMultiHoverOpen: () => Boolean(panels.multiOpen && !panels.multiPinned),
      isMultiPinnedOpen: () => Boolean(panels.multiOpen && panels.multiPinned),
      getLayoutMode: placement.getLayoutMode,
      [WINDOW_OVERLAY_METHODS.getDockKind]: () => String(capsuleHost.getAttribute('data-dock') || ''),
      [WINDOW_OVERLAY_METHODS.getMountMode]: () => sessionSync.getMountMode(),
      [WINDOW_OVERLAY_METHODS.applyMountMode]: sessionSync.applyMountMode,
      [WINDOW_OVERLAY_METHODS.applySettings]: sessionSync.applySettings,
      [WINDOW_OVERLAY_METHODS.dispose]() {
        if (disposed) return;
        disposed = true;
        scope.dispose();
      },
    };

    scope.add(() => { if (window[WINDOW_OVERLAY_KEY] === handle) delete window[WINDOW_OVERLAY_KEY]; });
    window[WINDOW_OVERLAY_KEY] = handle;
    return handle;
  } catch (error) {
    disposed = true;
    scope.dispose();
    throw error;
  }
}
