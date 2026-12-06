/**
 * @fileoverview Opt-in metric resize/reorder gestures, previews and animation ownership.
 */

import { applyRubberBand, areSlotListsEqual, buildReorderedItems, createClickSuppressor, createDropSettleAnimator, setTranslate3d, startPointerDragSession } from '../../core/drag.js';
import { h, patchAttr, patchClasses } from '../../core/domPatch.js';
import { SVG_NS } from '../../icons/SvgIcon.js';
import { t } from '../../i18n/index.js';
import { prefersReducedMotion, readMatrixGridGaps, computePlacementPixelRect } from './metricGridLayout.js';
import {
  METRIC_GRID_COLS as CLIENT_METRIC_GRID_COLS,
  normalizeMetricCardSize as normalizeClientMetricCardSize,
  normalizeMetricCardSizes as normalizeClientMetricCardSizes,
  packMetricBentoLayout as packClientMetricBentoLayout,
} from '../../../shared/settings-normalization.mjs';

const EDGE_HIT_PX = 7;

function detectCellResizeEdge(cellEl, clientX, clientY, layoutRows) {
  if (!cellEl || !Number.isFinite(Number(clientX)) || !Number.isFinite(Number(clientY))) {
    return null;
  }
  const rect = cellEl.getBoundingClientRect?.();
  if (!rect || !(rect.width > 0 && rect.height > 0)) return null;
  const x = Number(clientX);
  const y = Number(clientY);
  if (x < rect.left - 2 || x > rect.right + 2 || y < rect.top - 2 || y > rect.bottom + 2) {
    return null;
  }
  const hitX = Math.min(EDGE_HIT_PX, Math.max(4, Math.floor((rect.width - 16) / 2)));
  const hitY = Math.min(EDGE_HIT_PX, Math.max(4, Math.floor((rect.height - 16) / 2)));
  const nearLeft = x - rect.left <= hitX;
  const nearRight = rect.right - x <= hitX;
  const nearTop = layoutRows === 2 && y - rect.top <= hitY;
  const nearBottom = layoutRows === 2 && rect.bottom - y <= hitY;
  const vert = nearTop ? 'n' : nearBottom ? 's' : '';
  const horiz = nearLeft ? 'w' : nearRight ? 'e' : '';
  return vert || horiz ? `${vert}${horiz}` : null;
}

function resizeDirToCursorAxis(dir) {
  if (dir === 'e' || dir === 'w') return 'ew';
  if (dir === 'n' || dir === 's') return 'ns';
  if (dir === 'ne' || dir === 'sw') return 'nesw';
  return 'nwse';
}

function sameSizeMap(a, b) {
  const keysA = Object.keys(a || {});
  const keysB = Object.keys(b || {});
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

function buildNextSizesMap(baseSizes, key, nextSize) {
  const out = { ...(baseSizes || {}) };
  const cleanSize = normalizeClientMetricCardSize(nextSize);
  if (cleanSize === 'sm') {
    delete out[key];
  } else {
    out[key] = cleanSize;
  }
  return out;
}

function cycleMetricCardSize(currentEffSize, rows) {
  if (rows === 2) {
    if (currentEffSize === 'sm') return 'third';
    if (currentEffSize === 'third') return 'wide';
    if (currentEffSize === 'wide') return 'narrow';
    if (currentEffSize === 'narrow') return 'tall';
    return 'sm';
  }
  if (currentEffSize === 'sm') return 'third';
  if (currentEffSize === 'third') return 'wide';
  return 'sm';
}

function createCornerGripSvg() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'matrix-resize-grip-svg');
  svg.setAttribute('viewBox', '0 0 10 10');
  svg.setAttribute('width', '9');
  svg.setAttribute('height', '9');
  svg.setAttribute('aria-hidden', 'true');

  const line1 = document.createElementNS(SVG_NS, 'path');
  line1.setAttribute('d', 'M8.5 2.5L2.5 8.5');
  line1.setAttribute('stroke', 'currentColor');
  line1.setAttribute('stroke-width', '1.35');
  line1.setAttribute('stroke-linecap', 'round');

  const line2 = document.createElementNS(SVG_NS, 'path');
  line2.setAttribute('d', 'M8.5 6.2L6.2 8.5');
  line2.setAttribute('stroke', 'currentColor');
  line2.setAttribute('stroke-width', '1.35');
  line2.setAttribute('stroke-linecap', 'round');

  svg.appendChild(line1);
  svg.appendChild(line2);
  return svg;
}

export function createMetricGridEditor({ props, widgetMode, matrixEl, getPayload, setPayload, applyUpdatePayload, scheduleAdaptiveSparklineRepaint }) {
  const hasMetricReorder =
    typeof props?.onReorderMetrics === 'function' || typeof props?.onPreviewMetrics === 'function';
  const hasMetricResize =
    typeof props?.onResizeMetricSizes === 'function' ||
    typeof props?.onPreviewMetricSizes === 'function';
  const hasMetricClick = typeof props?.onClickMetric === 'function';
  const onDragStart = typeof props?.onDragStart === 'function' ? props.onDragStart : null;
  const onRequestVerticalDrag =
    typeof props?.onRequestVerticalDrag === 'function' ? props.onRequestVerticalDrag : null;
  const canParentDragModule =
    typeof props?.canDragParentModule === 'function' ? props.canDragParentModule : () => false;
  let currentVisibleKeys = [];
  let currentOverflowKeys = [];
  let currentLayoutRows = 1;
  let currentEffectiveRows = 1;
  let currentGridCols = 4;
  let currentSizesMap = {};
  let currentPlacementsByKey = new Map();
  let draggingSizesOverride = null;
  let resizingKey = null;
  let pendingUpdatePayload = null;
  let activeDrag = null;
  let activeResize = null;
  let suppressResizeClick = false;
  let suppressResizeClickTimer = null;
  let skipNextFlip = false;
  let flipRafId = 0;
  let flipCleanupTimer = null;
  let activeFlipEls = [];
  let resizePullEl = null;
  const clickSuppressor = createClickSuppressor();
  const dropPreviewEl = hasMetricReorder
    ? h('div', {
        className: 'matrix-drop-preview',
        'aria-hidden': 'true',
        hidden: true,
      })
    : null;
  const settleAnimator = createDropSettleAnimator('is-settling', ' scale(1.02)');

  function getMetricCellEls() {
    return Array.from(matrixEl.children || []).filter((child) =>
      child?.classList?.contains?.('matrix-cell')
    );
  }

  function getMetricCellByKey(key) {
    if (!key) return null;
    return getMetricCellEls().find((el) => el?.getAttribute?.('data-metric-key') === key) || null;
  }

  function clearResizePullVisual() {
    if (!resizePullEl) return;
    const el = resizePullEl;
    resizePullEl = null;
    if (el?.style && !el.classList?.contains?.('is-bento-flipping')) {
      el.style.transformOrigin = '';
      el.style.transform = '';
    }
  }

  function clearFlipAnimation() {
    if (flipRafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(flipRafId);
      flipRafId = 0;
    }
    if (flipCleanupTimer) {
      clearTimeout(flipCleanupTimer);
      flipCleanupTimer = null;
    }
    patchClasses(matrixEl, { 'is-bento-animating': false });
    if (activeFlipEls.length > 0) {
      for (const el of activeFlipEls) {
        patchClasses(el, { 'is-bento-flipping': false });
        if (el?.style && !el.classList?.contains?.('is-cell-dragging')) {
          el.style.transition = '';
          el.style.transformOrigin = '';
          el.style.transform = '';
        }
      }
      activeFlipEls = [];
    }
  }

  function captureFlipRects() {
    const map = new Map();
    for (const el of getMetricCellEls()) {
      const key = el?.getAttribute?.('data-metric-key');
      const r = el?.getBoundingClientRect?.();
      if (key && r && Number.isFinite(r.width) && r.width > 0 && Number.isFinite(r.height) && r.height > 0) {
        map.set(key, { left: r.left, top: r.top, width: r.width, height: r.height });
      }
    }
    clearFlipAnimation();
    clearResizePullVisual();
    return map;
  }

  function playFlipFrom(beforeRects) {
    if (!beforeRects || beforeRects.size === 0) return;
    if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') return;
    const animated = [];
    for (const el of getMetricCellEls()) {
      const key = el?.getAttribute?.('data-metric-key');
      if (!key || !beforeRects.has(key)) continue;
      const prev = beforeRects.get(key);
      const next = el?.getBoundingClientRect?.();
      if (!next || !Number.isFinite(next.width) || next.width <= 0 || !Number.isFinite(next.height) || next.height <= 0) {
        continue;
      }
      const dx = prev.left - next.left;
      const dy = prev.top - next.top;
      const sx = prev.width / next.width;
      const sy = prev.height / next.height;
      if (
        Math.abs(dx) > 0.5 ||
        Math.abs(dy) > 0.5 ||
        Math.abs(sx - 1) > 0.015 ||
        Math.abs(sy - 1) > 0.015
      ) {
        animated.push({ el, dx, dy, sx, sy });
      }
    }
    if (animated.length === 0) return;
    clearFlipAnimation();
    activeFlipEls = animated.map((item) => item.el);
    patchClasses(matrixEl, { 'is-bento-animating': true });
    for (const item of animated) {
      if (!item.el?.style) continue;
      item.el.style.transition = 'none';
      item.el.style.transformOrigin = '0 0';
      item.el.style.transform = `translate3d(${item.dx.toFixed(2)}px, ${item.dy.toFixed(2)}px, 0) scale(${item.sx.toFixed(4)}, ${item.sy.toFixed(4)})`;
      patchClasses(item.el, { 'is-bento-flipping': true });
    }
    void matrixEl.offsetWidth;
    const batchEls = activeFlipEls;
    flipRafId = requestAnimationFrame(() => {
      flipRafId = 0;
      if (activeFlipEls !== batchEls) return;
      for (const item of animated) {
        if (!item.el?.style) continue;
        item.el.style.transition = '';
        item.el.style.transform = 'translate3d(0px, 0px, 0) scale(1, 1)';
      }
    });
    flipCleanupTimer = setTimeout(() => {
      if (activeFlipEls === batchEls) {
        clearFlipAnimation();
      }
    }, 250);
  }

  function clearResizeClickSuppression() {
    if (suppressResizeClickTimer) {
      clearTimeout(suppressResizeClickTimer);
      suppressResizeClickTimer = null;
    }
    suppressResizeClick = false;
  }

  function armResizeClickSuppression() {
    clearResizeClickSuppression();
    suppressResizeClick = true;
    suppressResizeClickTimer = setTimeout(() => {
      suppressResizeClickTimer = null;
      suppressResizeClick = false;
    }, 120);
  }

  function persistOptimisticMetricSizes(nextSizes) {
    const clean = normalizeClientMetricCardSizes(nextSizes);
    currentSizesMap = clean;
    if (getPayload()?.data) {
      const prevSettings = getPayload().data.settings || {};
      const syncOverview =
        widgetMode !== 'hover' || prevSettings.hoverSyncOverviewMetrics !== false;
      setPayload({
        data: {
          ...getPayload().data,
          settings: {
            ...prevSettings,
            ...(syncOverview
              ? { overviewMetricSizes: clean }
              : { hoverMetricSizes: clean }),
          },
        },
      });
    }
  }

  function clearAllCellEdgeHover() {
    for (const cellEl of getMetricCellEls()) {
      patchAttr(cellEl, 'data-resize-edge', null);
    }
  }

  function detectEdgeResizeDir(cellEl, e) {
    if (!hasMetricResize || activeDrag || activeResize) return null;
    return detectCellResizeEdge(cellEl, e?.clientX, e?.clientY, currentLayoutRows);
  }

  function updateCellEdgeHover(cellEl, e) {
    if (!cellEl) return;
    if (!hasMetricResize || activeDrag || activeResize) {
      patchAttr(cellEl, 'data-resize-edge', null);
      return;
    }
    const dir = detectCellResizeEdge(cellEl, e?.clientX, e?.clientY, currentLayoutRows);
    patchAttr(cellEl, 'data-resize-edge', dir);
  }

  function clearCellEdgeHover(cellEl) {
    if (!cellEl) return;
    patchAttr(cellEl, 'data-resize-edge', null);
  }

  function teardownActiveResize({ revert = false } = {}) {
    if (!activeResize) return;
    const { startSizes, getWorkingSizes, session } = activeResize;
    const moved = session.isMoved();
    activeResize = null;
    draggingSizesOverride = null;
    resizingKey = null;
    clearResizePullVisual();
    session.cancel(true);
    patchClasses(matrixEl, { 'is-resizing-metric': false });
    patchAttr(matrixEl, 'data-resize-axis', null);
    clearAllCellEdgeHover();
    if (revert && moved && !sameSizeMap(startSizes, getWorkingSizes())) {
      props?.onPreviewMetricSizes?.({ ...startSizes });
    }
    if (revert && getPayload()) {
      applyUpdatePayload(getPayload());
    }
  }

  function commitMetricCardSizeImmediate(cellKey, nextSize) {
    if (!hasMetricResize || !cellKey) return;
    const nextSizes = buildNextSizesMap(currentSizesMap, cellKey, nextSize);
    if (sameSizeMap(currentSizesMap, nextSizes)) return;
    persistOptimisticMetricSizes(nextSizes);
    applyUpdatePayload(getPayload());
    props?.onPreviewMetricSizes?.({ ...nextSizes });
    props?.onResizeMetricSizes?.({ ...nextSizes });
    scheduleAdaptiveSparklineRepaint();
  }

  function startMetricCardResize(e, cellKey, { dir = 'se', fromEdge = false } = {}) {
    if (!hasMetricResize || activeDrag || !cellKey) return;
    if (e && e.button != null && e.button !== 0) return;
    const placement = currentPlacementsByKey.get(cellKey);
    if (!placement) return;
    e?.preventDefault?.();
    e?.stopPropagation?.();
    if (activeResize) teardownActiveResize({ revert: false });

    const startSizes = { ...currentSizesMap };
    const startEffSize = placement.size;
    const rowsAtStart = currentLayoutRows;
    const effectiveRowsAtStart = Math.max(1, currentEffectiveRows);
    const rawDir = String(dir || 'se');
    const effectiveDir =
      rowsAtStart === 2 ? rawDir : rawDir.replace(/[ns]/g, '') || 'e';
    const xSign = effectiveDir.includes('e') ? 1 : effectiveDir.includes('w') ? -1 : 0;
    const ySign =
      rowsAtStart === 2
        ? effectiveDir.includes('s')
          ? 1
          : effectiveDir.includes('n')
            ? -1
            : 0
        : 0;
    const cursorAxis = resizeDirToCursorAxis(effectiveDir);
    const originX = xSign === -1 ? '100%' : xSign === 1 ? '0%' : '50%';
    const originY = ySign === -1 ? '100%' : ySign === 1 ? '0%' : '50%';
    const startLogicalCols =
      startEffSize === 'wide' || startEffSize === 'tall'
        ? 6
        : startEffSize === 'third'
          ? 4
          : 3;
    const startLogicalRows = startEffSize === 'narrow' || startEffSize === 'tall' ? 2 : 1;

    const matrixRect = matrixEl.getBoundingClientRect?.();
    const rawMatrixW = Number(matrixRect?.width || 0);
    const rawMatrixH = Number(matrixRect?.height || 0);
    const gridColsAtStart = Math.max(1, currentGridCols || CLIENT_METRIC_GRID_COLS);
    const unitW =
      Number.isFinite(rawMatrixW) && rawMatrixW > 0 ? rawMatrixW / gridColsAtStart : 32;
    const unitH =
      Number.isFinite(rawMatrixH) && rawMatrixH > 0
        ? rawMatrixH / effectiveRowsAtStart
        : 62;

    let workingSize = startEffSize;
    let workingSizes = { ...startSizes };

    function resolveSnappedSize(clientX, clientY, startX, startY) {
      const deltaCols =
        xSign === 0 ? 0 : (xSign * (Number(clientX) - Number(startX))) / Math.max(8, unitW);
      const deltaRows =
        ySign === 0 ? 0 : (ySign * (Number(clientY) - Number(startY))) / Math.max(24, unitH);
      const spanCols = startLogicalCols + deltaCols;
      const spanRows = startLogicalRows + deltaRows;
      const curIsTall = workingSize === 'narrow' || workingSize === 'tall';
      const nextIsTall =
        rowsAtStart === 2 ? (curIsTall ? spanRows > 1.28 : spanRows >= 1.45) : false;
      if (nextIsTall) {
        const curIsWide = workingSize === 'wide' || workingSize === 'tall';
        const nextIsWide = curIsWide ? spanCols > 4.25 : spanCols >= 4.65;
        return nextIsWide ? 'tall' : 'narrow';
      }
      if (workingSize === 'wide' || workingSize === 'tall') {
        if (spanCols <= 3.35) return 'sm';
        if (spanCols <= 4.75) return 'third';
        return 'wide';
      }
      if (workingSize === 'third') {
        if (spanCols >= 5.15) return 'wide';
        if (spanCols <= 3.35) return 'sm';
        return 'third';
      }
      if (spanCols >= 5.15) return 'wide';
      if (spanCols >= 3.55) return 'third';
      return 'sm';
    }

    const session = startPointerDragSession(e, {
      threshold: 4,
      onStart: () => {
        onDragStart?.();
        resizingKey = cellKey;
        draggingSizesOverride = { ...startSizes };
        clearAllCellEdgeHover();
        patchClasses(matrixEl, { 'is-resizing-metric': true });
        patchAttr(matrixEl, 'data-resize-axis', cursorAxis);
        if (getPayload()) {
          applyUpdatePayload(getPayload());
        }
      },
      onMove: ({ clientX, clientY, startX, startY }) => {
        const nextSize = resolveSnappedSize(clientX, clientY, startX, startY);
        if (nextSize !== workingSize) {
          workingSize = nextSize;
          workingSizes = buildNextSizesMap(startSizes, cellKey, nextSize);
          draggingSizesOverride = { ...workingSizes };
          if (getPayload()) {
            applyUpdatePayload(getPayload());
          }
          props?.onPreviewMetricSizes?.({ ...workingSizes });
        } else if (!prefersReducedMotion()) {
          const targetCell = getMetricCellByKey(cellKey);
          if (targetCell?.style && !targetCell.classList?.contains?.('is-bento-flipping')) {
            const targetLogicalCols =
              workingSize === 'wide' || workingSize === 'tall'
                ? 6
                : workingSize === 'third'
                  ? 4
                  : 3;
            const targetLogicalRows = workingSize === 'narrow' || workingSize === 'tall' ? 2 : 1;
            const remCols =
              xSign === 0
                ? 0
                : (startLogicalCols -
                    targetLogicalCols +
                    (xSign * (Number(clientX) - Number(startX))) / Math.max(8, unitW)) /
                  3;
            const remRows =
              ySign === 0
                ? 0
                : startLogicalRows -
                  targetLogicalRows +
                  (ySign * (Number(clientY) - Number(startY))) / Math.max(24, unitH);
            const pullX =
              xSign === 0 ? 0 : Math.max(-0.045, Math.min(0.055, remCols * 0.06));
            const pullY =
              ySign === 0 ? 0 : Math.max(-0.045, Math.min(0.055, remRows * 0.06));
            resizePullEl = targetCell;
            targetCell.style.transformOrigin = `${originX} ${originY}`;
            targetCell.style.transform = `scale(${(1 + pullX).toFixed(4)}, ${(1 + pullY).toFixed(4)})`;
          }
        }
      },
      onEnd: ({ moved, cancelled }) => {
        if (fromEdge) {
          clickSuppressor.arm();
        } else {
          armResizeClickSuppression();
        }
        if (cancelled) {
          teardownActiveResize({ revert: true });
          return;
        }
        if (!moved) {
          teardownActiveResize({ revert: false });
          if (fromEdge) {
            if (hasMetricClick) {
              const targetCell = getMetricCellByKey(cellKey);
              const idx = currentVisibleKeys.indexOf(cellKey);
              if (targetCell && idx >= 0) {
                props?.onClickMetric?.(idx, cellKey, targetCell);
              }
            }
          } else {
            commitMetricCardSizeImmediate(
              cellKey,
              cycleMetricCardSize(startEffSize, rowsAtStart)
            );
          }
          return;
        }
        const finalSizes = { ...workingSizes };
        const changed = !sameSizeMap(startSizes, finalSizes);
        teardownActiveResize({ revert: false });
        if (changed) {
          persistOptimisticMetricSizes(finalSizes);
          if (getPayload()) {
            applyUpdatePayload(getPayload());
          }
          props?.onResizeMetricSizes?.({ ...finalSizes });
          scheduleAdaptiveSparklineRepaint();
        } else if (getPayload()) {
          applyUpdatePayload(getPayload());
        }
      },
    });

    activeResize = {
      startSizes,
      getWorkingSizes: () => workingSizes,
      session,
    };
  }

  function hideDropPreview() {
    if (!dropPreviewEl) return;
    patchAttr(dropPreviewEl, 'hidden', true);
    if (dropPreviewEl.style) {
      dropPreviewEl.style.transform = '';
      dropPreviewEl.style.width = '';
      dropPreviewEl.style.height = '';
    }
  }

  function updateDropPreview(rect, matrixLeft, matrixTop, { instant = false } = {}) {
    if (!dropPreviewEl || !rect) return;
    const wasHidden = dropPreviewEl.hasAttribute?.('hidden') || dropPreviewEl.parentNode !== matrixEl;
    if (dropPreviewEl.parentNode !== matrixEl) {
      matrixEl.appendChild(dropPreviewEl);
    }
    if ((instant || wasHidden) && dropPreviewEl.style) {
      dropPreviewEl.style.transition = 'none';
    }
    patchAttr(dropPreviewEl, 'hidden', false);
    if (dropPreviewEl.style) {
      dropPreviewEl.style.width = `${Math.max(12, rect.width).toFixed(2)}px`;
      dropPreviewEl.style.height = `${Math.max(12, rect.height).toFixed(2)}px`;
      setTranslate3d(dropPreviewEl, rect.left - matrixLeft, rect.top - matrixTop);
      if (instant || wasHidden) {
        void dropPreviewEl.offsetWidth;
        dropPreviewEl.style.transition = '';
      }
    }
  }

  function resetDragVisuals() {
    hideDropPreview();
    patchClasses(matrixEl, { 'is-dragging-matrix': false });
    for (const cellEl of getMetricCellEls()) {
      patchClasses(cellEl, { 'is-cell-dragging': false, 'is-cell-drag-sibling': false });
      if (cellEl?.style) {
        cellEl.style.transition = '';
        cellEl.style.transformOrigin = '';
        cellEl.style.transform = '';
      }
    }
  }

  function teardownActiveDrag({ revert = false, flushPending = true } = {}) {
    if (!activeDrag) return;
    const { startVisible, overflowTail, getWorkingVisible, session } = activeDrag;
    const moved = session.isMoved();
    activeDrag = null;
    session.cancel(true);
    resetDragVisuals();
    if (revert && moved && !areSlotListsEqual(startVisible, getWorkingVisible())) {
      props?.onPreviewMetrics?.([...startVisible, ...overflowTail]);
    }
    if (flushPending && pendingUpdatePayload) {
      const queued = pendingUpdatePayload;
      pendingUpdatePayload = null;
      applyUpdatePayload(queued);
    }
  }

  function startMetricCellDrag(e, startIdx) {
    if (!hasMetricReorder || activeResize || (e && e.button != null && e.button !== 0)) return;
    if (currentVisibleKeys.length <= 1 || startIdx < 0 || startIdx >= currentVisibleKeys.length) {
      return;
    }
    e?.preventDefault?.();
    e?.stopPropagation?.();
    if (activeDrag) teardownActiveDrag({ revert: false, flushPending: true });
    clearFlipAnimation();
    settleAnimator.clear();

    const startVisible = [...currentVisibleKeys];
    const overflowTail = [...currentOverflowKeys];
    const dragKey = startVisible[startIdx];
    const count = startVisible.length;
    const cellEls = getMetricCellEls().slice(0, count);
    if (cellEls.length !== count) return;
    const draggedEl = cellEls[startIdx];
    const cellElByKey = new Map();
    for (let i = 0; i < count; i += 1) {
      cellElByKey.set(startVisible[i], cellEls[i]);
    }

    const dragRows = currentLayoutRows;
    const dragSizes = { ...currentSizesMap };
    let workingVisible = [...startVisible];
    let candidates = [];
    let activeCandidate = null;
    let origRectsByKey = new Map();
    let origDraggedRect = null;
    let baseMatrixRect = { left: 0, top: 0, width: 400, height: 72, right: 400, bottom: 72 };
    let isMultiRow = false;
    let hasMatrixRect = false;
    let lastDragOffsetX = 0;
    let lastDragOffsetY = 0;

    function applyCandidateTransforms(cand) {
      if (!cand) return;
      updateDropPreview(cand.draggedRect, baseMatrixRect.left, baseMatrixRect.top);
      for (let i = 0; i < count; i += 1) {
        const key = startVisible[i];
        if (key === dragKey) continue;
        const el = cellElByKey.get(key);
        const fromRect = origRectsByKey.get(key);
        const toRect = cand.rectsByKey.get(key);
        if (!el || !fromRect || !toRect) continue;
        const dx = toRect.left - fromRect.left;
        const dy = toRect.top - fromRect.top;
        const sx = fromRect.width > 0 ? toRect.width / fromRect.width : 1;
        const sy = fromRect.height > 0 ? toRect.height / fromRect.height : 1;
        if (Math.abs(sx - 1) > 0.015 || Math.abs(sy - 1) > 0.015) {
          if (el.style) el.style.transformOrigin = '0 0';
          setTranslate3d(el, dx, dy, ` scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`);
        } else {
          if (el.style) el.style.transformOrigin = '';
          setTranslate3d(el, dx, dy);
        }
      }
    }

    const session = startPointerDragSession(e, {
      threshold: 4,
      onStart: ({ startX, startY, clientX, clientY }) => {
        const measuredRects = [];
        for (let i = 0; i < count; i += 1) {
          const key = startVisible[i];
          const r = cellEls[i]?.getBoundingClientRect?.();
          const ok = Boolean(r && Number.isFinite(r.width) && r.width > 0 && Number.isFinite(r.height) && r.height > 0);
          const width = ok ? r.width : 110;
          const height = ok ? r.height : 64;
          const left = ok ? r.left : i * 116;
          const top = ok ? r.top : 0;
          const rectObj = {
            left,
            top,
            width,
            height,
            right: left + width,
            bottom: top + height,
            centerX: left + width * 0.5,
            centerY: top + height * 0.5,
          };
          measuredRects.push(rectObj);
          origRectsByKey.set(key, rectObj);
        }
        origDraggedRect = origRectsByKey.get(dragKey);
        isMultiRow =
          currentEffectiveRows > 1 ||
          measuredRects.some((r) => Math.abs(r.top - measuredRects[0].top) > 10);
        if (
          !isMultiRow &&
          onRequestVerticalDrag &&
          canParentDragModule() &&
          Math.abs(clientY - startY) > Math.abs(clientX - startX) * 1.15
        ) {
          activeDrag = null;
          onRequestVerticalDrag(e, clientX, clientY);
          return false;
        }

        const mr = matrixEl?.getBoundingClientRect?.();
        hasMatrixRect = Boolean(mr && Number.isFinite(mr.width) && mr.width > 0 && Number.isFinite(mr.height) && mr.height > 0);
        if (hasMatrixRect) {
          baseMatrixRect = {
            left: mr.left,
            top: mr.top,
            width: mr.width,
            height: mr.height,
            right: mr.left + mr.width,
            bottom: mr.top + mr.height,
          };
        } else {
          const minLeft = Math.min(...measuredRects.map((r) => r.left));
          const minTop = Math.min(...measuredRects.map((r) => r.top));
          const maxRight = Math.max(...measuredRects.map((r) => r.right));
          const maxBottom = Math.max(...measuredRects.map((r) => r.bottom));
          baseMatrixRect = {
            left: minLeft,
            top: minTop,
            width: Math.max(100, maxRight - minLeft),
            height: Math.max(64, maxBottom - minTop),
            right: maxRight,
            bottom: maxBottom,
          };
        }

        const { colGap, rowGap } = readMatrixGridGaps(matrixEl, cellEls);
        const bySlotKey = new Map();
        for (let candIdx = 0; candIdx < count; candIdx += 1) {
          const candOrder = buildReorderedItems(startVisible, startIdx, candIdx);
          const candLayout = packClientMetricBentoLayout({
            rows: dragRows,
            metrics: candOrder,
            sizes: dragSizes,
            includeGhostCells: hasMetricResize,
          });
          if (candLayout.placements.length !== count) continue;
          const draggedPlacement = candLayout.placements.find((p) => p.key === dragKey);
          if (!draggedPlacement) continue;
          const rectsByKey = new Map();
          for (const p of candLayout.placements) {
            rectsByKey.set(
              p.key,
              candIdx === startIdx && origRectsByKey.has(p.key)
                ? origRectsByKey.get(p.key)
                : computePlacementPixelRect(p, candLayout, baseMatrixRect, colGap, rowGap)
            );
          }
          const draggedRect = rectsByKey.get(dragKey);
          const slotKey = `${draggedPlacement.colStart}:${draggedPlacement.colSpan}:${draggedPlacement.rowStart}:${draggedPlacement.rowSpan}`;
          const candObj = {
            candIdx,
            order: candOrder,
            layout: candLayout,
            rectsByKey,
            draggedRect,
            distFromStart: Math.abs(candIdx - startIdx),
          };
          const existing = bySlotKey.get(slotKey);
          if (!existing || candObj.distFromStart < existing.distFromStart) {
            bySlotKey.set(slotKey, candObj);
          }
        }
        candidates = Array.from(bySlotKey.values());
        activeCandidate =
          candidates.find((c) => c.candIdx === startIdx) ||
          candidates[0] || {
            candIdx: startIdx,
            order: [...startVisible],
            rectsByKey: origRectsByKey,
            draggedRect: origDraggedRect,
          };
        if (candidates.length === 0) {
          candidates = [activeCandidate];
        }

        clearAllCellEdgeHover();
        patchClasses(matrixEl, { 'is-dragging-matrix': true });
        onDragStart?.();
        for (let k = 0; k < count; k += 1) {
          patchClasses(cellEls[k], {
            'is-cell-dragging': k === startIdx,
            'is-cell-drag-sibling': k !== startIdx,
          });
        }
        applyCandidateTransforms(activeCandidate);
      },
      onMove: ({ clientX, clientY, startX, startY }) => {
        const mr = hasMatrixRect ? matrixEl?.getBoundingClientRect?.() : null;
        const rawDeltaX = clientX - startX - (mr && mr.width > 0 ? mr.left - baseMatrixRect.left : 0);
        const rawDeltaY = clientY - startY - (mr && mr.width > 0 ? mr.top - baseMatrixRect.top : 0);

        const clampedX = applyRubberBand(
          rawDeltaX,
          baseMatrixRect.left - origDraggedRect.left,
          baseMatrixRect.right - origDraggedRect.right,
          14,
          0.25
        );
        const clampedY = isMultiRow
          ? applyRubberBand(
              rawDeltaY,
              baseMatrixRect.top - origDraggedRect.top,
              baseMatrixRect.bottom - origDraggedRect.bottom,
              14,
              0.25
            )
          : rawDeltaY === 0
            ? 0
            : Math.sign(rawDeltaY) * Math.min(8, Math.abs(rawDeltaY) * 0.18);

        lastDragOffsetX = clampedX;
        lastDragOffsetY = clampedY;
        setTranslate3d(draggedEl, clampedX, clampedY, ' scale(1.02)');

        const cx = origDraggedRect.centerX + rawDeltaX;
        const cy = origDraggedRect.centerY + rawDeltaY;
        let bestCand = activeCandidate;
        let bestScore = Infinity;
        for (let i = 0; i < candidates.length; i += 1) {
          const cand = candidates[i];
          const dist = isMultiRow
            ? Math.hypot(cx - cand.draggedRect.centerX, cy - cand.draggedRect.centerY)
            : Math.abs(cx - cand.draggedRect.centerX);
          const score = cand === activeCandidate ? dist - 6 : dist;
          if (score < bestScore) {
            bestScore = score;
            bestCand = cand;
          }
        }
        if (bestCand && bestCand !== activeCandidate) {
          activeCandidate = bestCand;
          workingVisible = [...bestCand.order];
          applyCandidateTransforms(activeCandidate);
          props?.onPreviewMetrics?.([...workingVisible, ...overflowTail]);
        }
      },
      onEnd: ({ moved, cancelled }) => {
        if (cancelled) {
          teardownActiveDrag({ revert: true, flushPending: true });
          return;
        }
        const shouldEmitClick = !moved && hasMetricClick;
        if (moved || shouldEmitClick) {
          clickSuppressor.arm();
        }
        const finalCand = activeCandidate;
        const finalVisible = [...workingVisible];
        const finalFull = [...finalVisible, ...overflowTail];
        const targetOffsetX =
          moved && finalCand?.draggedRect && origDraggedRect
            ? finalCand.draggedRect.left - origDraggedRect.left
            : 0;
        const targetOffsetY =
          moved && finalCand?.draggedRect && origDraggedRect
            ? finalCand.draggedRect.top - origDraggedRect.top
            : 0;
        const residualX = moved ? lastDragOffsetX - targetOffsetX : 0;
        const residualY = moved ? lastDragOffsetY - targetOffsetY : 0;
        const changed = moved && !areSlotListsEqual(startVisible, finalVisible);

        teardownActiveDrag({ revert: false, flushPending: !changed });
        if (changed) {
          pendingUpdatePayload = null;
          currentVisibleKeys = finalVisible;
          if (getPayload()?.data) {
            const prevSettings = getPayload().data.settings || {};
            const syncOverview =
              widgetMode !== 'hover' || prevSettings.hoverSyncOverviewMetrics !== false;
            skipNextFlip = true;
            applyUpdatePayload({
              data: {
                ...getPayload().data,
                settings: {
                  ...prevSettings,
                  ...(syncOverview ? { overviewMetrics: finalFull } : { hoverMetrics: finalFull }),
                },
              },
            });
          }
          props?.onReorderMetrics?.(finalFull);
        } else if (shouldEmitClick) {
          const targetCell = getMetricCellByKey(dragKey) || cellEls[startIdx];
          if (targetCell) {
            props?.onClickMetric?.(startIdx, dragKey, targetCell);
          }
        }
        const landedCell = getMetricCellByKey(dragKey);
        if (moved && landedCell) {
          settleAnimator.trigger(landedCell, residualX, residualY);
        }
      },
    });

    activeDrag = { startVisible, overflowTail, getWorkingVisible: () => workingVisible, session };
  }

  function syncLayout({ visibleKeys, overflowKeys, rows, effectiveRows, gridCols, sizes, placements }) {
    currentVisibleKeys = [...visibleKeys];
    currentOverflowKeys = [...overflowKeys];
    currentLayoutRows = rows;
    currentEffectiveRows = effectiveRows;
    currentGridCols = gridCols;
    currentSizesMap = { ...sizes };
    currentPlacementsByKey = new Map(placements.map(p => [p.key, p]));
  }
  function shouldAnimateLayout(previous, next) {
    const animate = (hasMetricResize || hasMetricReorder) && !activeDrag && !skipNextFlip && previous !== '' && previous !== next;
    skipNextFlip = false;
    return animate;
  }
  function queueWhileDragging(payload) {
    if (!activeDrag) return false;
    pendingUpdatePayload = payload;
    return true;
  }
  function hideIdleDropPreview() { if (dropPreviewEl?.parentNode === matrixEl && !activeDrag) hideDropPreview(); }
  function createResizeHandle(getBoundKey) {
    return hasMetricResize
      ? h(
          'button',
          {
            type: 'button',
            className: 'matrix-cell-resize-handle',
            'aria-label': t('settings.str.metricResizeHandleAria'),
            title: t('settings.str.metricResizeHandleHint'),
            onPointerdown: (e) => startMetricCardResize(e, getBoundKey()),
            onClick: (e) => {
              e?.preventDefault?.();
              e?.stopPropagation?.();
              if (suppressResizeClick) {
                clearResizeClickSuppression();
                return;
              }
              const placement = currentPlacementsByKey.get(getBoundKey());
              if (!placement) return;
              commitMetricCardSizeImmediate(
                getBoundKey(),
                cycleMetricCardSize(placement.size, currentLayoutRows)
              );
            },
            onKeydown: (e) => {
              if (!hasMetricResize || !getBoundKey()) return;
              const placement = currentPlacementsByKey.get(getBoundKey());
              if (!placement) return;
              if (e?.key === 'Enter' || e?.key === ' ') {
                e.preventDefault?.();
                e.stopPropagation?.();
                commitMetricCardSizeImmediate(
                  getBoundKey(),
                  cycleMetricCardSize(placement.size, currentLayoutRows)
                );
              } else if (e?.key === 'ArrowRight') {
                e.preventDefault?.();
                e.stopPropagation?.();
                if (placement.size === 'sm') {
                  commitMetricCardSizeImmediate(getBoundKey(), 'third');
                } else if (placement.size === 'third') {
                  commitMetricCardSizeImmediate(getBoundKey(), 'wide');
                } else if (placement.size === 'narrow') {
                  commitMetricCardSizeImmediate(getBoundKey(), 'tall');
                }
              } else if (e?.key === 'ArrowLeft') {
                e.preventDefault?.();
                e.stopPropagation?.();
                if (placement.size === 'wide') {
                  commitMetricCardSizeImmediate(getBoundKey(), 'third');
                } else if (placement.size === 'third') {
                  commitMetricCardSizeImmediate(getBoundKey(), 'sm');
                } else if (placement.size === 'tall') {
                  commitMetricCardSizeImmediate(getBoundKey(), 'narrow');
                }
              } else if (e?.key === 'ArrowDown' && currentLayoutRows === 2) {
                e.preventDefault?.();
                e.stopPropagation?.();
                if (placement.size === 'sm') {
                  commitMetricCardSizeImmediate(getBoundKey(), 'narrow');
                } else if (placement.size === 'third' || placement.size === 'wide') {
                  commitMetricCardSizeImmediate(getBoundKey(), 'tall');
                }
              } else if (e?.key === 'ArrowUp') {
                e.preventDefault?.();
                e.stopPropagation?.();
                if (placement.size === 'narrow') {
                  commitMetricCardSizeImmediate(getBoundKey(), 'sm');
                } else if (placement.size === 'tall') {
                  commitMetricCardSizeImmediate(getBoundKey(), 'wide');
                }
              }
            },
          },
          [createCornerGripSvg()]
        )
      : null;


  }
  function destroy() {
    teardownActiveResize({ revert: false });
    teardownActiveDrag({ revert: false, flushPending: false });
    clearFlipAnimation();
    clearResizePullVisual();
    clearResizeClickSuppression();
    settleAnimator.clear();
    clickSuppressor.clear();
    hideDropPreview();
  }

  return { hasMetricReorder, hasMetricResize, hasMetricClick, canParentDragModule, syncLayout, createResizeHandle, getMetricCellEls, startMetricCellDrag, startMetricCardResize, detectEdgeResizeDir, updateCellEdgeHover, clearCellEdgeHover, captureFlipRects, playFlipFrom, shouldAnimateLayout, queueWhileDragging, hideIdleDropPreview, destroy, isDragging: () => Boolean(activeDrag), getSizeOverride: () => draggingSizesOverride, getResizingKey: () => resizingKey, consumeClick: () => clickSuppressor.consume() };
}
