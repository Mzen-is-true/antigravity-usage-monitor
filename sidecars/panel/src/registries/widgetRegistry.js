/**
 * @fileoverview Decoupled Overview & Hover Widget Registry (`widgetRegistry.js`).
 * Maps module keys (`metrics`, `context`, `quotas`, `live_tasks`) to standalone
 * widget components and provides `createDynamicWidgetHost` for zero-hardcode mounting,
 * live reordering, and clean instance disposal.
 */

import { OVERVIEW_MODULE_KEYS } from '../../shared/settings-normalization.mjs';
import {
  areSlotListsEqual,
  createClickSuppressor,
  createDropSettleAnimator,
  isInteractiveDragTarget,
  startLinearDragReorder,
} from '../core/drag.js';
import { h, patchAttr, patchClasses } from '../core/domPatch.js';
import { createSvgIcon } from '../icons/SvgIcon.js';
import { ContextWindowWidget } from '../components/widgets/ContextWindowWidget.js';
import { LiveActivityWidget } from '../components/widgets/LiveActivityWidget.js';
import { MetricMatrixWidget } from '../components/widgets/MetricMatrixWidget.js';
import { QuotaPoolsWidget } from '../components/widgets/QuotaPoolsWidget.js';
import { SessionUsedQuotaWidget } from '../components/widgets/SessionUsedQuotaWidget.js';
import { t } from '../i18n/index.js';
import { uiStore } from '../store/uiStore.js';
import { selectConversation } from '../store/telemetryActions.js';

function isSubEditableTarget(target, boundaryEl) {
  let cur = target;
  while (cur && cur !== boundaryEl) {
    if (
      cur.classList?.contains?.('is-canvas-sub-editable') ||
      cur.classList?.contains?.('canvas-sub-restore-bar') ||
      cur.hasAttribute?.('data-sub-part')
    ) {
      return true;
    }
    cur = cur.parentElement || cur.parentNode || null;
  }
  return false;
}

function releaseWidget(inst) {
  try {
    inst.destroy();
  } catch (error) {
    console.error('Overview widget cleanup failed', error);
  }
}

export const OVERVIEW_WIDGET_KEYS = OVERVIEW_MODULE_KEYS;

export const OVERVIEW_WIDGET_REGISTRY = Object.freeze({
  metrics: {
    key: 'metrics',
    labelKey: 'module.metrics',
    create: ({
      mode,
      isVisibleFn,
      preview,
      singleMetricKey,
      getCtxAgentId,
      onPreviewMetrics,
      onReorderMetrics,
      onPreviewMetricSizes,
      onResizeMetricSizes,
      onClickMetric,
      onClickAddMetric,
      onDragStart,
      onRequestVerticalDrag,
      canDragParentModule,
    }) =>
      MetricMatrixWidget({
        mode,
        isVisibleFn,
        preview,
        singleMetricKey,
        getCtxAgentId,
        onPreviewMetrics,
        onReorderMetrics,
        onPreviewMetricSizes,
        onResizeMetricSizes,
        onClickMetric,
        onClickAddMetric,
        onDragStart,
        onRequestVerticalDrag,
        canDragParentModule,
      }),
  },
  context: {
    key: 'context',
    labelKey: 'module.context',
    create: ({
      mode,
      isVisibleFn,
      preview,
      previewEditable,
      hoverInteractive,
      getCtxAgentId,
      setCtxAgentId,
      onLayoutChange,
      onClickSubElement,
      onRestoreSubElement,
    }) =>
      ContextWindowWidget({
        mode,
        interactiveInspector: mode !== 'hover',
        hoverInteractive,
        isVisibleFn,
        preview,
        previewEditable,
        getCtxAgentId,
        setCtxAgentId,
        onLayoutChange,
        onClickSubElement: onClickSubElement
          ? (partKey, el, extra) => onClickSubElement('context', partKey, el, extra)
          : undefined,
        onRestoreSubElement: onRestoreSubElement
          ? (restoreKey, extra) => onRestoreSubElement('context', restoreKey, extra)
          : undefined,
      }),
  },
  used_quotas: {
    key: 'used_quotas',
    labelKey: 'module.used_quotas',
    create: ({ mode, preview, hoverInteractive }) =>
      SessionUsedQuotaWidget({
        compactHover: mode === 'hover',
        preview,
        hoverInteractive,
      }),
  },
  quotas: {
    key: 'quotas',
    labelKey: 'module.quotas',
    create: ({
      mode,
      preview,
      previewEditable,
      hoverInteractive,
      filterPoolFamily,
      onClickSubElement,
      onRestoreSubElement,
    }) =>
      QuotaPoolsWidget({
        mode,
        compactHover: mode === 'hover',
        hoverInteractive,
        preview,
        previewEditable,
        filterPoolFamily,
        onClickSubElement: onClickSubElement
          ? (partKey, el, extra) => onClickSubElement('quotas', partKey, el, extra)
          : undefined,
        onRestoreSubElement: onRestoreSubElement
          ? (restoreKey, extra) => onRestoreSubElement('quotas', restoreKey, extra)
          : undefined,
      }),
  },
  live_tasks: {
    key: 'live_tasks',
    labelKey: 'module.live_tasks',
    create: ({
      mode,
      isVisibleFn,
      preview,
      previewEditable,
      hoverInteractive,
      getCtxAgentId,
      onClickSubElement,
      onRestoreSubElement,
    }) =>
      LiveActivityWidget({
        mode,
        interactive: mode !== 'hover',
        hoverInteractive,
        isVisibleFn,
        preview,
        previewEditable,
        getCtxAgentId,
        onClickSubElement: onClickSubElement
          ? (partKey, el, extra) => onClickSubElement('live_tasks', partKey, el, extra)
          : undefined,
        onRestoreSubElement: onRestoreSubElement
          ? (restoreKey, extra) => onRestoreSubElement('live_tasks', restoreKey, extra)
          : undefined,
        onSwitchSession: (cascadeId) => {
          uiStore.setState({ selectedAgentScope: 'all', ctxInspectorAgentId: 'auto' });
          void selectConversation(cascadeId);
        },
      }),
  },
});

export function getOverviewModuleOptions() {
  return OVERVIEW_WIDGET_KEYS.map((key) => ({
    value: key,
    label: t(`module.${key}`),
  }));
}

/**
 * Create a dynamic container host that mounts, reorders, updates, and disposes
 * standalone telemetry widgets based on user-configured module keys.
 *
 * @param {{
 *   containerEl: HTMLElement,
 *   mode?: 'overview' | 'hover',
 *   isVisibleFn?: () => boolean,
 *   initialModuleKeys?: string[]
 * }} options
 */
export function createDynamicWidgetHost({
  containerEl,
  mode = 'overview',
  preview = false,
  previewEditable = false,
  hoverInteractive = false,
  isVisibleFn = () => true,
  initialModuleKeys = [],
  getCtxAgentId: customGetCtxAgentId = undefined,
  setCtxAgentId: customSetCtxAgentId = undefined,
  onLayoutChange = undefined,
  onPreviewModules = undefined,
  onReorderModules = undefined,
  onClickModule = undefined,
  onClickSubElement = undefined,
  onRestoreSubElement = undefined,
  onPreviewMetrics = undefined,
  onReorderMetrics = undefined,
  onPreviewMetricSizes = undefined,
  onResizeMetricSizes = undefined,
  onClickMetric = undefined,
  onClickAddMetric = undefined,
  onDragStart = undefined,
}) {
  const instances = new Map();
  const modulePointerCleanups = new Map();
  const moduleMenuBtns = new Map();
  let currentKeys = [];
  let previewCtxAgentId = 'main';
  let latestUpdatePayload = null;
  let pendingUpdateArgs = null;
  let activeModuleDrag = null;
  const settleAnimator = createDropSettleAnimator('is-module-settling', ' scale(1.012)');
  const clickSuppressor = createClickSuppressor();

  const hasModuleReorder =
    typeof onReorderModules === 'function' || typeof onPreviewModules === 'function';
  const hasModuleClick = typeof onClickModule === 'function';
  const canDragParentModule = () => hasModuleReorder && currentKeys.length > 1;

  const getCtxAgentId =
    typeof customGetCtxAgentId === 'function'
      ? customGetCtxAgentId
      : preview
        ? () => previewCtxAgentId
        : () => uiStore.getState().ctxInspectorAgentId;
  const setCtxAgentId =
    typeof customSetCtxAgentId === 'function'
      ? customSetCtxAgentId
      : preview
        ? (nextId) => {
            previewCtxAgentId = String(nextId || 'main');
            if (latestUpdatePayload) {
              for (const key of currentKeys) {
                instances.get(key)?.refs?.update?.(latestUpdatePayload);
              }
            }
          }
        : (nextId) => uiStore.setState({ ctxInspectorAgentId: nextId });

  function resetModuleDragVisuals() {
    patchClasses(containerEl, { 'is-dragging-modules': false });
    for (const inst of instances.values()) {
      const el = inst?.el;
      if (!el) continue;
      patchClasses(el, { 'is-module-dragging': false, 'is-module-drag-sibling': false });
      if (el.style) {
        el.style.transition = '';
        el.style.transform = '';
      }
    }
  }

  function syncModuleDragAffordances(validKeys) {
    if (!hasModuleReorder && !hasModuleClick) return;
    const canDrag = hasModuleReorder && validKeys.length > 1;
    patchClasses(containerEl, {
      'is-modules-reorderable': canDrag,
      'is-modules-clickable': hasModuleClick,
    });
    const moduleHint = canDrag
      ? hasModuleClick
        ? t('settings.str.moduleEditHint')
        : t('settings.str.moduleDragHint')
      : hasModuleClick
        ? t('settings.str.canvasClickSwitchHint')
        : null;
    const moduleMenuAria = hasModuleClick ? t('settings.str.canvasModuleMenuAria') : '';
    for (const key of validKeys) {
      const el = instances.get(key)?.el;
      if (!el) continue;
      patchAttr(el, 'data-module-key', key);
      patchClasses(el, {
        'is-reorderable-module': canDrag,
        'is-clickable-module': hasModuleClick && key !== 'metrics',
        'has-preview-module-menu': hasModuleClick,
      });
      patchAttr(el, 'title', key !== 'metrics' ? moduleHint : null);
      const menuBtn = moduleMenuBtns.get(key);
      if (menuBtn) {
        patchAttr(menuBtn, 'aria-label', moduleMenuAria);
        patchAttr(menuBtn, 'title', moduleMenuAria);
      }
    }
  }

  function teardownActiveModuleDrag({ revert = false, flushPending = true } = {}) {
    if (!activeModuleDrag) return;
    const { startKeys, getWorkingKeys, session } = activeModuleDrag;
    const moved = session.isMoved();
    activeModuleDrag = null;
    session.cancel(true);
    resetModuleDragVisuals();
    if (revert && moved && !areSlotListsEqual(startKeys, getWorkingKeys())) {
      onPreviewModules?.([...startKeys]);
    }
    if (flushPending && pendingUpdateArgs) {
      const queued = pendingUpdateArgs;
      pendingUpdateArgs = null;
      applyUpdateArgs(queued);
    }
  }

  function startModuleDrag(e, startKey, { immediate = false, clientX = null, clientY = null } = {}) {
    if (!hasModuleReorder || (e && e.button != null && e.button !== 0)) return false;
    const startIdx = currentKeys.indexOf(startKey);
    if (startIdx < 0 || currentKeys.length <= 1) return false;
    if (activeModuleDrag) teardownActiveModuleDrag({ revert: false, flushPending: true });
    settleAnimator.clear();

    const startKeys = [...currentKeys];
    const count = startKeys.length;
    const moduleEls = startKeys.map((k) => instances.get(k)?.el || null);
    if (moduleEls.some((el) => !el)) return false;

    const session = startLinearDragReorder(e, {
      axis: 'y',
      items: startKeys,
      startIdx,
      itemEls: moduleEls,
      containerEl,
      fallbackSize: 96,
      fallbackGap: 8,
      threshold: 4,
      immediate,
      initialClientX: clientX,
      initialClientY: clientY,
      autoScroll: true,
      edgeZone: 38,
      rubberBandMax: 24,
      crossMax: 12,
      crossRatio: 0.16,
      dragScale: ' scale(1.012)',
      onStart: () => {
        onDragStart?.();
        patchClasses(containerEl, { 'is-dragging-modules': true });
        for (let k = 0; k < count; k += 1) {
          patchClasses(moduleEls[k], { 'is-module-dragging': k === startIdx, 'is-module-drag-sibling': k !== startIdx });
        }
      },
      onPreview: (working) => onPreviewModules?.(working),
      onCancel: () => teardownActiveModuleDrag({ revert: true, flushPending: true }),
      onFinish: ({ moved, changed, finalItems, residualX, residualY }) => {
        const shouldEmitClick = !moved && hasModuleClick && startKey !== 'metrics';
        if (moved || shouldEmitClick) {
          clickSuppressor.arm();
        }
        teardownActiveModuleDrag({ revert: false, flushPending: !changed });
        if (changed) {
          pendingUpdateArgs = null;
          syncModules(finalItems);
          onReorderModules?.([...finalItems]);
        } else if (shouldEmitClick) {
          const curIdx = currentKeys.indexOf(startKey);
          const targetEl = instances.get(startKey)?.el;
          if (curIdx >= 0 && targetEl) {
            onClickModule(curIdx, startKey, targetEl);
          }
        }
        const landedEl = instances.get(startKey)?.el;
        if (moved && landedEl) {
          settleAnimator.trigger(landedEl, residualX, residualY);
        }
      },
    });

    activeModuleDrag = { startKeys, getWorkingKeys: session.getWorkingItems, session };
    return true;
  }

  function detachModulePointer(key) {
    const cleanup = modulePointerCleanups.get(key);
    if (cleanup) {
      cleanup();
      modulePointerCleanups.delete(key);
    }
    const menuBtn = moduleMenuBtns.get(key);
    if (menuBtn) {
      menuBtn.remove?.();
      moduleMenuBtns.delete(key);
    }
  }

  function attachModulePointer(key, moduleEl) {
    if ((!hasModuleReorder && !hasModuleClick) || !moduleEl) return;
    detachModulePointer(key);
    const cleanups = [];
    if (hasModuleClick) {
      const menuBtn = h(
        'button',
        {
          type: 'button',
          className: 'preview-module-menu-btn',
          'data-module-menu-btn': key,
          'aria-label': t('settings.str.canvasModuleMenuAria'),
          title: t('settings.str.canvasModuleMenuAria'),
          onPointerdown: (e) => {
            e?.stopPropagation?.();
          },
          onClick: (e) => {
            e?.stopPropagation?.();
            const curIdx = currentKeys.indexOf(key);
            if (curIdx >= 0) {
              onClickModule(curIdx, key, menuBtn);
            }
          },
        },
        [createSvgIcon('more-vertical', { size: 12 })]
      );
      moduleEl.appendChild(menuBtn);
      moduleMenuBtns.set(key, menuBtn);
    }
    if (hasModuleReorder) {
      const onPointerDown = (e) => {
        if (currentKeys.length <= 1 || (e && e.button != null && e.button !== 0)) return;
        if (isInteractiveDragTarget(e?.target, moduleEl) || isSubEditableTarget(e?.target, moduleEl)) {
          return;
        }
        e?.preventDefault?.();
        startModuleDrag(e, key);
      };
      moduleEl.addEventListener?.('pointerdown', onPointerDown);
      cleanups.push(() => moduleEl.removeEventListener?.('pointerdown', onPointerDown));
    }
    if (hasModuleClick && key !== 'metrics') {
      const onClick = (e) => {
        if (clickSuppressor.consume()) return;
        if (isInteractiveDragTarget(e?.target, moduleEl) || isSubEditableTarget(e?.target, moduleEl)) {
          return;
        }
        e?.stopPropagation?.();
        const curIdx = currentKeys.indexOf(key);
        if (curIdx >= 0) {
          onClickModule(curIdx, key, moduleEl);
        }
      };
      moduleEl.addEventListener?.('click', onClick);
      cleanups.push(() => moduleEl.removeEventListener?.('click', onClick));
    }
    modulePointerCleanups.set(key, () => {
      for (const fn of cleanups) fn();
    });
  }

  function syncModules(nextKeys) {
    const validKeys = [];
    const seen = new Set();
    for (const rawKey of Array.isArray(nextKeys) ? nextKeys : []) {
      const k = String(rawKey || '').trim();
      if (!k || seen.has(k) || !OVERVIEW_WIDGET_REGISTRY[k]) continue;
      seen.add(k);
      validKeys.push(k);
    }

    // Remove and destroy widgets no longer present
    for (const [existingKey, inst] of [...instances.entries()]) {
      if (!seen.has(existingKey)) {
        detachModulePointer(existingKey);
        releaseWidget(inst);
        instances.delete(existingKey);
      }
    }

    // Instantiate newly added widgets
    for (const key of validKeys) {
      if (!instances.has(key)) {
        const inst = OVERVIEW_WIDGET_REGISTRY[key].create({
          mode,
          preview,
          previewEditable,
          hoverInteractive,
          isVisibleFn,
          getCtxAgentId,
          setCtxAgentId,
          onLayoutChange,
          onClickSubElement,
          onRestoreSubElement,
          onPreviewMetrics,
          onReorderMetrics,
          onPreviewMetricSizes,
          onResizeMetricSizes,
          onClickMetric,
          onClickAddMetric,
          onDragStart,
          onRequestVerticalDrag: hasModuleReorder
            ? (downEv, cx, cy) =>
                startModuleDrag(downEv, 'metrics', {
                  immediate: true,
                  clientX: cx,
                  clientY: cy,
                })
            : undefined,
          canDragParentModule,
        });
        instances.set(key, inst);
        attachModulePointer(key, inst.el);
      }
    }

    // Reorder DOM nodes in containerEl only where needed
    const orderChanged =
      validKeys.length !== currentKeys.length ||
      validKeys.some((k, idx) => currentKeys[idx] !== k) ||
      (containerEl.children && containerEl.children.length !== validKeys.length);

    if (orderChanged) {
      for (let i = 0; i < validKeys.length; i += 1) {
        const targetEl = instances.get(validKeys[i]).el;
        const curChild = containerEl.children ? containerEl.children[i] : null;
        if (curChild !== targetEl) {
          if (curChild && typeof containerEl.insertBefore === 'function') {
            containerEl.insertBefore(targetEl, curChild);
          } else {
            containerEl.appendChild(targetEl);
          }
        }
      }
      currentKeys = [...validKeys];
    }

    syncModuleDragAffordances(validKeys);
    return validKeys;
  }

  function applyUpdateArgs({ moduleKeys = [], data = null, minuteTick = undefined } = {}) {
    latestUpdatePayload = { data, minuteTick };
    const validKeys = syncModules(moduleKeys);
    for (const key of validKeys) {
      const inst = instances.get(key);
      inst?.refs?.update?.({ data, minuteTick });
    }
  }

  function update(args = {}) {
    if (activeModuleDrag) {
      pendingUpdateArgs = args;
      return;
    }
    applyUpdateArgs(args);
  }

  function pauseTickers() {
    for (const inst of instances.values()) {
      inst?.refs?.pauseTicker?.();
    }
  }

  function resumeTickers() {
    for (const inst of instances.values()) {
      inst?.refs?.resumeTicker?.();
    }
  }

  function getInstance(key) {
    return instances.get(key) || null;
  }

  function destroy() {
    teardownActiveModuleDrag({ revert: false, flushPending: false });
    settleAnimator.clear();
    clickSuppressor.clear();
    for (const key of [...modulePointerCleanups.keys()]) {
      detachModulePointer(key);
    }
    for (const inst of instances.values()) {
      releaseWidget(inst);
    }
    instances.clear();
    currentKeys = [];
  }

  if (Array.isArray(initialModuleKeys) && initialModuleKeys.length > 0) {
    syncModules(initialModuleKeys);
  }

  return {
    update,
    pauseTickers,
    resumeTickers,
    getInstance,
    getActiveKeys: () => [...currentKeys],
    destroy,
  };
}
