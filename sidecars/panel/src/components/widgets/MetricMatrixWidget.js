/**
 * @fileoverview Standalone decoupled Metric Matrix Widget (`MetricMatrixWidget.js`).
 * Renders user-selected telemetry cards dynamically via `metricRegistry.js` inside
 * a deterministic 4-column × (1 or 2)-row Bento grid supporting per-card discrete
 * sizes: Compact (`sm`, 1×1), Wide Trend (`wide`, 2×1), and Tall Hero Trend (`tall`, 2×2).
 *
 * Drag-to-resize and drag-to-reorder affordances are strictly opt-in via callbacks
 * (`onPreviewMetricSizes` / `onResizeMetricSizes` / `onReorderMetrics`) so live
 * overview and hover display surfaces stay 100% read-only.
 */

import { createMetricGridEditor } from '../../features/metrics/metricGridEditor.js';
import { extractToneClass, formatMetricSizeBadge } from '../../features/metrics/metricGridLayout.js';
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
import { createSvgIcon, SVG_NS } from '../../icons/SvgIcon.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import {
  buildSparklineGeometry,
  extractOverviewMetricSeries,
  resolveAdaptiveSparklineSpec,
  resolveOverviewMetricCell,
  splitMetricValueAndUnit,
} from '../../registries/metricRegistry.js';
import {
  METRIC_GRID_COLS as CLIENT_METRIC_GRID_COLS,
  MAX_OVERVIEW_METRICS as MAX_CLIENT_OVERVIEW_METRICS,
  resolveEffectiveMetricMatrixConfig as resolveEffectiveClientMetricMatrixConfig,
  resolveEffectiveModuleConfigs,
} from '../../../shared/settings-normalization.mjs';
import { resolveScopedConversation } from '../../domain/telemetrySelectors.js';

let sparklineGradSeq = 0;

function isNodeWithin(target, container) {
  let cur = target;
  while (cur) {
    if (cur === container) return true;
    cur = cur.parentNode || cur.host || null;
  }
  return false;
}

function createSparklineSvg(gradId) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'cell-sparkline-svg');
  svg.setAttribute('viewBox', '0 0 108 34');
  svg.setAttribute('preserveAspectRatio', 'xMaxYMid meet');
  svg.setAttribute('aria-hidden', 'true');

  const defs = document.createElementNS(SVG_NS, 'defs');
  const grad = document.createElementNS(SVG_NS, 'linearGradient');
  grad.setAttribute('id', gradId);
  grad.setAttribute('x1', '0');
  grad.setAttribute('y1', '0');
  grad.setAttribute('x2', '0');
  grad.setAttribute('y2', '1');
  const stopTop = document.createElementNS(SVG_NS, 'stop');
  stopTop.setAttribute('offset', '0%');
  stopTop.setAttribute('stop-color', 'currentColor');
  stopTop.setAttribute('stop-opacity', '0.22');
  const stopBot = document.createElementNS(SVG_NS, 'stop');
  stopBot.setAttribute('offset', '100%');
  stopBot.setAttribute('stop-color', 'currentColor');
  stopBot.setAttribute('stop-opacity', '0');
  grad.appendChild(stopTop);
  grad.appendChild(stopBot);
  defs.appendChild(grad);

  const areaPath = document.createElementNS(SVG_NS, 'path');
  areaPath.setAttribute('class', 'cell-sparkline-area');
  areaPath.setAttribute('fill', `url(#${gradId})`);

  const polyline = document.createElementNS(SVG_NS, 'polyline');
  polyline.setAttribute('class', 'cell-sparkline-line');
  polyline.setAttribute('fill', 'none');
  polyline.setAttribute('stroke', 'currentColor');
  polyline.setAttribute('stroke-width', '1.65');
  polyline.setAttribute('stroke-linecap', 'round');
  polyline.setAttribute('stroke-linejoin', 'round');

  const dot = document.createElementNS(SVG_NS, 'circle');
  dot.setAttribute('class', 'cell-sparkline-dot');
  dot.setAttribute('r', '2.75');
  dot.setAttribute('fill', 'currentColor');

  svg.appendChild(defs);
  svg.appendChild(areaPath);
  svg.appendChild(polyline);
  svg.appendChild(dot);

  return { svg, areaPath, polyline, dot };
}

export const MetricMatrixWidget = defineComponent({
  name: 'MetricMatrixWidget',
  setup({ props, onCleanup }) {
    const widgetMode = props?.mode === 'hover' ? 'hover' : 'overview';
    let singleMetricKey = props?.singleMetricKey ? String(props.singleMetricKey) : '';
    const hasMetricAdd = typeof props?.onClickAddMetric === 'function';
    const getCtxAgentId =
      typeof props?.getCtxAgentId === 'function'
        ? props.getCtxAgentId
        : () => 'main';

    const matrixEl = h('section', {
      className: 'telemetry-matrix',
      'aria-label': t('module.metrics'),
      'data-cols': '4',
      'data-rows': '1',
    });
    patchStyleVar(matrixEl, '--matrix-cols', '4');
    patchStyleVar(matrixEl, '--matrix-rows', '1');

    let lastUpdatePayload = null;
    let canAddMoreGhostMetrics = false;
    let lastLayoutGeomSig = '';
    let lastSparkGeomSig = '';
    let pendingSparkResizeRafId = 0;
    let pendingSparkResizeMicrotask = false;
    let disposed = false;
    const measuredWrapSizeByKey = new Map();
    const observedWrapToKey = new Map();
    const ghostElPool = [];
    const editor = createMetricGridEditor({
      props, widgetMode, matrixEl, getPayload: () => lastUpdatePayload,
      setPayload: payload => { lastUpdatePayload = payload; },
      applyUpdatePayload, scheduleAdaptiveSparklineRepaint,
    });
    const { hasMetricReorder, hasMetricResize, hasMetricClick, canParentDragModule, getMetricCellEls } = editor;

    function scheduleAdaptiveSparklineRepaint() {
      if (disposed || editor.isDragging() || !lastUpdatePayload) return;
      if (typeof requestAnimationFrame === 'function') {
        if (pendingSparkResizeRafId) return;
        pendingSparkResizeRafId = requestAnimationFrame(() => {
          pendingSparkResizeRafId = 0;
          if (!disposed && !editor.isDragging() && lastUpdatePayload) {
            applyUpdatePayload(lastUpdatePayload);
          }
        });
        return;
      }
      if (pendingSparkResizeMicrotask) return;
      pendingSparkResizeMicrotask = true;
      queueMicrotask(() => {
        pendingSparkResizeMicrotask = false;
        if (!disposed && !editor.isDragging() && lastUpdatePayload) {
          applyUpdatePayload(lastUpdatePayload);
        }
      });
    }

    const sparkResizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver((entries) => {
            if (disposed) return;
            if (!Array.isArray(entries) || entries.length === 0) return;
            let changed = false;
            for (const entry of entries) {
              const wrapEl = entry?.target;
              if (!wrapEl) continue;
              const key = observedWrapToKey.get(wrapEl);
              if (!key) continue;
              const rawW = Number(entry?.contentRect?.width || wrapEl.clientWidth || 0);
              const rawH = Number(entry?.contentRect?.height || wrapEl.clientHeight || 0);
              if (!Number.isFinite(rawW) || rawW <= 0) continue;
              const nextW = Math.round(rawW);
              const nextH = Number.isFinite(rawH) && rawH > 0 ? Math.round(rawH) : 0;
              const prev = measuredWrapSizeByKey.get(key);
              const prevW = prev?.width || 0;
              const prevH = prev?.height || 0;
              if (Math.abs(nextW - prevW) >= 2 || (nextH > 0 && Math.abs(nextH - prevH) >= 2)) {
                measuredWrapSizeByKey.set(key, {
                  width: nextW,
                  height: nextH > 0 ? nextH : prevH,
                });
                changed = true;
              }
            }
            if (changed) {
              scheduleAdaptiveSparklineRepaint();
            }
          })
        : null;

    function syncObservedSparklineWraps(activeKeys) {
      if (!sparkResizeObserver) return;
      const activeKeySet = new Set(activeKeys);
      for (const [wrapEl, key] of observedWrapToKey.entries()) {
        if (!activeKeySet.has(key) || !matrixEl.contains?.(wrapEl)) {
          sparkResizeObserver.unobserve(wrapEl);
          observedWrapToKey.delete(wrapEl);
        }
      }
    }

    function readLiveSparklineSizes(sparkGeomSig, trendKeys) {
      if (trendKeys.length === 0) {
        measuredWrapSizeByKey.clear();
        return;
      }
      if (sparkGeomSig !== lastSparkGeomSig) {
        measuredWrapSizeByKey.clear();
        return;
      }
      const keySet = new Set(trendKeys);
      for (const key of Array.from(measuredWrapSizeByKey.keys())) {
        if (!keySet.has(key)) measuredWrapSizeByKey.delete(key);
      }
      for (const cellEl of getMetricCellEls()) {
        const key = cellEl?.getAttribute?.('data-metric-key');
        if (!key || !keySet.has(key)) continue;
        const wrapEl = cellEl.querySelector?.('.cell-sparkline-wrap');
        const liveW = Math.round(Number(wrapEl?.clientWidth || 0));
        const liveH = Math.round(Number(wrapEl?.clientHeight || 0));
        if (Number.isFinite(liveW) && liveW > 0) {
          const prev = measuredWrapSizeByKey.get(key);
          const prevW = prev?.width || 0;
          const prevH = prev?.height || 0;
          if (
            Math.abs(liveW - prevW) >= 2 ||
            prevW === 0 ||
            (Number.isFinite(liveH) && liveH > 0 && (Math.abs(liveH - prevH) >= 2 || prevH === 0))
          ) {
            measuredWrapSizeByKey.set(key, {
              width: liveW,
              height: Number.isFinite(liveH) && liveH > 0 ? liveH : prevH,
            });
          }
        }
      }
    }

    const inlineAddBtn = hasMetricAdd
      ? h(
          'button',
          {
            type: 'button',
            className: 'canvas-add-slot matrix-inline-add-slot',
            'data-canvas-add': 'metric',
            hidden: true,
            onPointerdown: (e) => {
              e?.stopPropagation?.();
            },
            onClick: (e) => {
              e?.stopPropagation?.();
              if (!canAddMoreGhostMetrics) return;
              props?.onClickAddMetric?.(inlineAddBtn);
            },
          },
          [createSvgIcon('plus', { size: 13, className: 'canvas-add-plus' })]
        )
      : null;

    function syncGhostCells(ghostSpecs, canAddMore = false, showInlineAdd = false) {
      canAddMoreGhostMetrics = Boolean(hasMetricAdd && canAddMore);
      const targetCount = Array.isArray(ghostSpecs) ? ghostSpecs.length : 0;
      const addAria = canAddMoreGhostMetrics ? t('settings.str.canvasAddMetricAria') : '';
      while (ghostElPool.length < targetCount) {
        if (hasMetricAdd) {
          const plusIcon = createSvgIcon('plus', { size: 13, className: 'matrix-ghost-plus' });
          const ghostBtn = h(
            'button',
            {
              type: 'button',
              className: 'matrix-ghost-cell',
              'data-canvas-add': 'metric',
              onPointerdown: (e) => {
                e?.stopPropagation?.();
              },
              onClick: (e) => {
                e?.stopPropagation?.();
                if (!canAddMoreGhostMetrics) return;
                props?.onClickAddMetric?.(ghostBtn);
              },
            },
            [plusIcon]
          );
          ghostElPool.push({ el: ghostBtn, plusIcon });
        } else {
          ghostElPool.push({
            el: h('div', {
              className: 'matrix-ghost-cell',
              'aria-hidden': 'true',
            }),
            plusIcon: null,
          });
        }
      }
      for (let i = 0; i < ghostElPool.length; i += 1) {
        const entry = ghostElPool[i];
        const ghostEl = entry.el;
        if (i < targetCount) {
          const spec = ghostSpecs[i];
          patchStyleVar(ghostEl, '--ghost-col-start', String(spec.colStart));
          patchStyleVar(ghostEl, '--ghost-col-span', String(spec.colSpan || 3));
          patchStyleVar(ghostEl, '--ghost-row-start', String(spec.rowStart));
          if (hasMetricAdd) {
            patchClasses(ghostEl, { 'is-add-slot': canAddMoreGhostMetrics });
            patchAttr(ghostEl, 'disabled', !canAddMoreGhostMetrics);
            patchAttr(ghostEl, 'aria-hidden', canAddMoreGhostMetrics ? null : 'true');
            patchAttr(ghostEl, 'aria-label', canAddMoreGhostMetrics ? addAria : null);
            patchAttr(ghostEl, 'title', canAddMoreGhostMetrics ? addAria : null);
            if (entry.plusIcon) {
              patchAttr(entry.plusIcon, 'hidden', !canAddMoreGhostMetrics);
            }
          }
          if (ghostEl.parentNode !== matrixEl) {
            matrixEl.appendChild(ghostEl);
          }
        } else if (ghostEl.parentNode === matrixEl) {
          matrixEl.removeChild(ghostEl);
        }
      }
      if (inlineAddBtn) {
        const show = Boolean(canAddMoreGhostMetrics && showInlineAdd && targetCount === 0);
        patchAttr(inlineAddBtn, 'hidden', !show);
        patchAttr(inlineAddBtn, 'aria-label', show ? addAria : null);
        patchAttr(inlineAddBtn, 'title', show ? addAria : null);
        patchClasses(matrixEl, { 'has-inline-add-slot': show });
        if (show) {
          if (inlineAddBtn.parentNode !== matrixEl) {
            matrixEl.appendChild(inlineAddBtn);
          }
        } else if (inlineAddBtn.parentNode === matrixEl) {
          matrixEl.removeChild(inlineAddBtn);
        }
      }
    }

    function createMetricCellNode() {
      let boundMetricKey = '';
      const gradId = `wm-spark-grad-${++sparklineGradSeq}`;
      const labelSpan = h('span', { text: '—' });
      const valueMainEl = h('span', { className: 'cell-value-main', text: '—' });
      const valueUnitEl = h('span', { className: 'cell-value-unit', hidden: true, text: '' });
      const valueEl = h('strong', { className: 'cell-value' }, [valueMainEl, valueUnitEl]);
      const subEl = h('span', { className: 'cell-sub', text: '—' });

      const trendNumEl = h('strong', { className: 'cell-trend-num', text: '—' });
      const trendUnitEl = h('span', { className: 'cell-trend-unit', text: '' });
      const trendMetricEl = h('div', { className: 'cell-trend-metric', hidden: true }, [
        trendNumEl,
        trendUnitEl,
      ]);
      const trendSubEl = h('span', { className: 'cell-trend-sub', hidden: true, text: '—' });
      const spark = createSparklineSvg(gradId);
      const sparkWrapEl = h('div', { className: 'cell-sparkline-wrap', hidden: true }, [
        spark.svg,
      ]);

      const sizeBadgeEl = hasMetricResize
        ? h('span', {
            className: 'matrix-cell-size-badge text-mono',
            'aria-hidden': 'true',
            hidden: true,
            text: '',
          })
        : null;

      const resizeHandleEl = editor.createResizeHandle(() => boundMetricKey);

      const labelRowEl = h('div', { className: 'cell-label' }, [labelSpan]);
      const children = [
        labelRowEl,
        valueEl,
        subEl,
        trendMetricEl,
        trendSubEl,
        sparkWrapEl,
      ];
      if (sizeBadgeEl) children.push(sizeBadgeEl);
      if (resizeHandleEl) children.push(resizeHandleEl);

      const el = h(
        'div',
        {
          className: 'matrix-cell',
          ...(hasMetricResize
            ? {
                onPointermove: (e) => {
                  editor.updateCellEdgeHover(el, e);
                },
                onPointerleave: () => {
                  editor.clearCellEdgeHover(el);
                },
              }
            : {}),
          ...(hasMetricReorder || hasMetricResize
            ? {
                onPointerdown: (e) => {
                  if (resizeHandleEl && isNodeWithin(e?.target, resizeHandleEl)) return;
                  const edgeDir = hasMetricResize ? editor.detectEdgeResizeDir(el, e) : null;
                  if (edgeDir && boundMetricKey) {
                    editor.startMetricCardResize(e, boundMetricKey, { dir: edgeDir, fromEdge: true });
                    return;
                  }
                  if (!hasMetricReorder) return;
                  const idx = getMetricCellEls().indexOf(el);
                  if (idx >= 0) editor.startMetricCellDrag(e, idx);
                },
              }
            : {}),
          ...(hasMetricClick
            ? {
                onClick: (e) => {
                  if (resizeHandleEl && isNodeWithin(e?.target, resizeHandleEl)) return;
                  if (editor.consumeClick()) return;
                  e?.stopPropagation?.();
                  const idx = getMetricCellEls().indexOf(el);
                  if (idx >= 0 && boundMetricKey) {
                    props?.onClickMetric?.(idx, boundMetricKey, el);
                  }
                },
              }
            : {}),
        },
        children
      );

      return {
        el,
        refs: {
          el,
          labelRowEl,
          labelSpan,
          valueEl,
          valueMainEl,
          valueUnitEl,
          subEl,
          trendMetricEl,
          trendNumEl,
          trendUnitEl,
          trendSubEl,
          sparkWrapEl,
          spark,
          sizeBadgeEl,
          resizeHandleEl,
          setBoundKey(key) {
            boundMetricKey = key;
          },
        },
      };
    }

    function applyUpdatePayload({ data } = {}) {
      lastUpdatePayload = { data };
      patchAttr(matrixEl, 'aria-label', t('module.metrics'));
      const baseSettings = data?.settings || {};
      const syncOverviewSetting =
        widgetMode !== 'hover' || baseSettings.hoverSyncOverviewMetrics !== false;
      const effectiveSettings =
        editor.getSizeOverride() != null
          ? {
              ...baseSettings,
              ...(syncOverviewSetting
                ? { overviewMetricSizes: editor.getSizeOverride() }
                : { hoverMetricSizes: editor.getSizeOverride() }),
            }
          : baseSettings;

      const effectiveModCfg = resolveEffectiveModuleConfigs(widgetMode, effectiveSettings);
      const cardOverrides = effectiveModCfg?.metrics?.cardOverrides || {};

      let {
        rows: configuredRows,
        sizes: resolvedSizes,
        textMode,
        showTitle,
        showSub,
        allMetrics,
        layout,
      } = resolveEffectiveClientMetricMatrixConfig(widgetMode, effectiveSettings, {
        includeGhostCells: hasMetricResize && !singleMetricKey,
      });

      const isSingleFocus = Boolean(singleMetricKey);
      if (isSingleFocus) {
        configuredRows = 1;
        textMode = 'both';
        showTitle = true;
        showSub = true;
        layout = {
          effectiveRows: 1,
          gridCols: 1,
          displayCols: 1,
          isThreeUpTrend: true,
          overflowKeys: [],
          ghostCells: [],
          placements: [
            {
              key: singleMetricKey,
              size: 'wide',
              isTrend: true,
              isWide: true,
              isThird: false,
              isTall: false,
              isNarrow: false,
              colStart: 1,
              colSpan: 1,
              rowStart: 1,
              rowSpan: 1,
            },
          ],
        };
      }

      const placements = layout.placements;
      const metricKeys = placements.map((p) => p.key);
      const canAddMoreMetrics =
        !isSingleFocus &&
        hasMetricAdd &&
        Array.isArray(allMetrics) &&
        allMetrics.length < MAX_CLIENT_OVERVIEW_METRICS;
      editor.syncLayout({ visibleKeys: metricKeys, overflowKeys: layout.overflowKeys, rows: configuredRows, effectiveRows: layout.effectiveRows, gridCols: layout.gridCols, sizes: resolvedSizes, placements });

      const canDragCells = !isSingleFocus && hasMetricReorder && metricKeys.length > 1;
      const dragHint = canDragCells
        ? hasMetricClick
          ? canParentDragModule()
            ? t('settings.str.metricOrModuleEditHint')
            : t('settings.str.metricEditHint')
          : canParentDragModule()
            ? t('settings.str.metricOrModuleDragHint')
            : t('settings.str.metricDragHint')
        : hasMetricClick
          ? t('settings.str.canvasClickSwitchHint')
          : null;
      const trendPlacements = placements.filter((p) => p.isTrend);
      const trendKeys = trendPlacements.map((p) => p.key);
      const needsSparkline = trendKeys.length > 0;
      const geomSig = `${isSingleFocus ? '1F:' : ''}${layout.effectiveRows}:${layout.gridCols}:${layout.isThreeUpTrend ? '3up' : 'bento'}:${placements
        .map((p) => `${p.key}=${p.size}:${p.isTrend ? 'T' : 'C'}@${p.colStart},${p.colSpan},${p.rowStart},${p.rowSpan}`)
        .join('|')}`;
      const cellTextSig = placements
        .map((p) => {
          const cardOv = !isSingleFocus ? cardOverrides[p.key] || null : null;
          return cardOv?.textMode || textMode;
        })
        .join(',');
      const sparkGeomSig = `${geomSig}:${textMode}:${cellTextSig}`;
      const shouldFlip = editor.shouldAnimateLayout(lastLayoutGeomSig, geomSig);
      const beforeFlipRects = shouldFlip ? editor.captureFlipRects() : null;
      readLiveSparklineSizes(sparkGeomSig, trendKeys);
      lastLayoutGeomSig = geomSig;
      lastSparkGeomSig = sparkGeomSig;

      patchClasses(matrixEl, {
        'is-bento': !isSingleFocus,
        'is-single-focus': isSingleFocus,
        'is-large-trend': layout.isThreeUpTrend,
        'is-two-row': layout.effectiveRows === 2,
        'is-metrics-reorderable': canDragCells,
        'is-metrics-clickable': hasMetricClick && !isSingleFocus,
        'is-metrics-resizable': hasMetricResize && !isSingleFocus,
      });
      patchAttr(matrixEl, 'data-cols', String(layout.displayCols || 4));
      patchAttr(matrixEl, 'data-rows', String(layout.effectiveRows));
      patchAttr(matrixEl, 'data-metric-text', textMode);
      patchStyleVar(matrixEl, '--matrix-cols', String(layout.gridCols));
      patchStyleVar(matrixEl, '--matrix-rows', String(layout.effectiveRows));

      const { hasSubagents, scopedConv, ctxAgent } = resolveScopedConversation(
        data,
        'all',
        getCtxAgentId(),
        needsSparkline
      );
      const active = scopedConv || data?.activeConversation || {};
      const ctx = ctxAgent?.context || active.context || {};
      const quotas = data?.quotas || {};
      const locale = getEffectiveLocale();
      const limitTokens = Number(ctx.compactionLimitTokens || ctx.limitTokens || 256000);
      const seriesSteps = needsSparkline
        ? active.sparklineSteps ||
          active.recentSteps ||
          data?.activeConversation?.sparklineSteps ||
          data?.activeConversation?.recentSteps ||
          []
        : [];
      const resizeHandleAria = hasMetricResize ? t('settings.str.metricResizeHandleAria') : '';
      const resizeHandleHint = hasMetricResize ? t('settings.str.metricResizeHandleHint') : '';

      const cells = placements.map((p) => {
        const cardOv = !isSingleFocus ? cardOverrides[p.key] || null : null;
        const cardTextMode = cardOv?.textMode || textMode;
        const cardShowTitle = cardTextMode === 'both' || cardTextMode === 'title';
        const cardShowSub = cardTextMode === 'both' || cardTextMode === 'sub';
        const cardUnitMode = cardOv?.unitMode === 'compact' ? 'compact' : 'full';
        const base = resolveOverviewMetricCell(p.key, {
          active,
          ctx,
          quotas,
          settings: effectiveSettings,
          hasSubagents,
          unitMode: cardUnitMode,
        });
        const split = splitMetricValueAndUnit(base.valueText);
        const isResizingThis = !isSingleFocus && hasMetricResize && editor.getResizingKey() === p.key;
        const sizeBadgeText = !isSingleFocus && hasMetricResize ? formatMetricSizeBadge(p.size) : '';
        if (!p.isTrend) {
          return {
            ...base,
            placement: p,
            textMode: cardTextMode,
            showTitle: cardShowTitle,
            showSub: cardShowSub,
            unitMode: cardUnitMode,
            valueMain: split.main,
            valueUnit: cardUnitMode === 'compact' ? '' : split.unit,
            isTrend: false,
            isTall: false,
            isNarrow: false,
            isThird: false,
            isWide: false,
            isResizingThis,
            sizeBadgeText,
            resizeHandleAria,
            resizeHandleHint,
            sparkSig: '',
          };
        }
        const isNarrow = Boolean(p.isNarrow);
        const isTall = Boolean(p.isTall);
        const isThird = Boolean(p.isThird);
        const isWide = Boolean(p.isWide);
        const widthFrac = p.colSpan / Math.max(1, layout.gridCols);
        const fallbackSparkCols = widthFrac >= 0.75 ? 1 : widthFrac >= 0.45 ? 2 : 3;
        const fallbackSparkHeight = isTall
          ? cardTextMode === 'none'
            ? 76
            : cardTextMode === 'both'
              ? 54
              : 64
          : isNarrow
            ? cardTextMode === 'both'
              ? 34
              : 42
            : cardTextMode === 'both'
              ? 24
              : 26;
        const measuredSize = measuredWrapSizeByKey.get(p.key);
        const spec = resolveAdaptiveSparklineSpec(
          measuredSize?.width,
          fallbackSparkCols,
          measuredSize?.height || fallbackSparkHeight
        );
        const series = extractOverviewMetricSeries(p.key, seriesSteps, {
          maxPoints: spec.maxPoints,
          limitTokens,
        });
        const geom = buildSparklineGeometry(series, { width: spec.width, height: spec.height });
        const tone = extractToneClass(base.valueClass);
        const sparkSig = `${spec.width}x${spec.height}:${spec.maxPoints}:${geom.linePoints}:${geom.lastX},${geom.lastY}`;
        return {
          ...base,
          placement: p,
          textMode: cardTextMode,
          showTitle: cardShowTitle,
          showSub: cardShowSub,
          unitMode: cardUnitMode,
          valueMain: split.main,
          valueUnit: cardUnitMode === 'compact' ? '' : split.unit,
          isTrend: true,
          isTall,
          isNarrow,
          isThird,
          isWide,
          isResizingThis,
          sizeBadgeText,
          resizeHandleAria,
          resizeHandleHint,
          tone,
          trendMain: split.main,
          trendUnit: cardUnitMode === 'compact' ? '' : split.unit,
          sparkWidth: spec.width,
          sparkHeight: spec.height,
          sparkStrokeWidth: spec.strokeWidth,
          sparkDotRadius: spec.dotRadius,
          geom,
          sparkSig,
        };
      });

      patchKeyedList(matrixEl, cells, {
        keyFn: (cell) => cell.key,
        sigFn: (cell) => {
          const p = cell.placement;
          return `${locale}:${cell.textMode}:${cell.unitMode}:${cell.customHex || ''}:${p.size}:${p.isTrend ? 'T' : 'C'}:${p.isTall ? 'H' : p.isNarrow ? 'V' : p.isThird ? 'M' : ''}:${p.colStart}:${p.colSpan}:${p.rowStart}:${p.rowSpan}:${cell.isResizingThis ? 'R' : ''}:${cell.sizeBadgeText}:${cell.key}:${cell.label}:${cell.valueClass}:${cell.valueText}:${cell.subClass}:${cell.subText}:${cell.tooltip || ''}:${cell.sparkSig}:${dragHint || ''}`;
        },
        createRow: createMetricCellNode,
        updateRow: (refs, cell) => {
          const p = cell.placement;
          refs.setBoundKey(cell.key);
          patchAttr(refs.el, 'data-metric-key', cell.key);
          patchAttr(refs.el, 'data-metric-text', cell.textMode);
          patchAttr(refs.el, 'data-card-size', p.size);
          patchAttr(refs.el, 'data-col-span', String(p.colSpan));
          patchAttr(refs.el, 'data-row-span', String(p.rowSpan));
          patchAttr(refs.el, 'title', dragHint || cell.tooltip || (!cell.showTitle ? cell.label : null));
          patchStyleVar(refs.el, '--cell-col-start', String(p.colStart));
          patchStyleVar(refs.el, '--cell-col-span', String(p.colSpan));
          patchStyleVar(refs.el, '--cell-row-start', String(p.rowStart));
          patchStyleVar(refs.el, '--cell-row-span', String(p.rowSpan));
          patchClasses(refs.el, {
            'is-trend-card': cell.isTrend,
            'is-third-card': cell.isThird,
            'is-wide-card': cell.isWide,
            'is-narrow-card': cell.isNarrow,
            'is-tall-card': cell.isTall,
            'is-cell-resizing': cell.isResizingThis,
          });
          patchAttr(refs.labelRowEl, 'hidden', !cell.showTitle);
          patchText(refs.labelSpan, cell.label);

          if (refs.sizeBadgeEl) {
            patchText(refs.sizeBadgeEl, cell.sizeBadgeText);
            patchAttr(refs.sizeBadgeEl, 'hidden', !cell.isResizingThis);
          }
          if (refs.resizeHandleEl) {
            patchAttr(refs.resizeHandleEl, 'aria-label', cell.resizeHandleAria);
            patchAttr(refs.resizeHandleEl, 'title', cell.resizeHandleHint);
            patchAttr(refs.resizeHandleEl, 'data-card-size', p.size);
          }

          patchAttr(refs.valueEl, 'hidden', cell.isTrend);
          patchAttr(refs.subEl, 'hidden', cell.isTrend || !cell.showSub);
          patchAttr(refs.trendMetricEl, 'hidden', !cell.isTrend);
          patchAttr(refs.trendSubEl, 'hidden', !cell.isTrend || !cell.showSub);
          patchAttr(refs.sparkWrapEl, 'hidden', !cell.isTrend);

          if (!cell.isTrend) {
            const isWordUnit = cell.valueUnit === 'tok/s' || cell.valueUnit === 't/s';
            patchAttr(refs.valueEl, 'class', cell.valueClass);
            applyStageColorVars(refs.valueEl, cell.customHex);
            patchText(refs.valueMainEl, cell.valueMain);
            patchText(refs.valueUnitEl, cell.valueUnit);
            patchAttr(refs.valueUnitEl, 'hidden', !cell.valueUnit);
            patchAttr(refs.valueUnitEl, 'data-unit-spaced', isWordUnit ? 'true' : null);
            patchAttr(refs.subEl, 'class', cell.subClass);
            patchText(refs.subEl, cell.subText);
            return;
          }

          patchAttr(
            refs.trendNumEl,
            'class',
            cell.tone ? `cell-trend-num ${cell.tone}` : 'cell-trend-num'
          );
          applyStageColorVars(refs.trendNumEl, cell.customHex);
          patchText(refs.trendNumEl, cell.trendMain);
          patchText(refs.trendUnitEl, cell.trendUnit);
          patchAttr(refs.trendUnitEl, 'hidden', !cell.trendUnit);
          patchText(refs.trendSubEl, cell.subText);

          patchAttr(
            refs.sparkWrapEl,
            'class',
            cell.tone ? `cell-sparkline-wrap ${cell.tone}` : 'cell-sparkline-wrap'
          );
          applyStageColorVars(refs.sparkWrapEl, cell.customHex);
          if (sparkResizeObserver) {
            if (!observedWrapToKey.has(refs.sparkWrapEl)) {
              sparkResizeObserver.observe(refs.sparkWrapEl);
            }
            observedWrapToKey.set(refs.sparkWrapEl, cell.key);
          }
          refs.spark.svg.setAttribute('viewBox', `0 0 ${cell.sparkWidth} ${cell.sparkHeight}`);
          refs.spark.polyline.setAttribute('stroke-width', cell.sparkStrokeWidth);
          refs.spark.dot.setAttribute('r', cell.sparkDotRadius);

          if (cell.geom.hasLine) {
            refs.spark.areaPath.setAttribute('d', cell.geom.areaPath);
            refs.spark.polyline.setAttribute('points', cell.geom.linePoints);
            patchAttr(refs.spark.areaPath, 'hidden', false);
            patchAttr(refs.spark.polyline, 'hidden', false);
          } else {
            refs.spark.areaPath.setAttribute('d', '');
            refs.spark.polyline.setAttribute('points', '');
            patchAttr(refs.spark.areaPath, 'hidden', true);
            patchAttr(refs.spark.polyline, 'hidden', true);
          }

          if (cell.geom.hasDot) {
            refs.spark.dot.setAttribute('cx', String(cell.geom.lastX));
            refs.spark.dot.setAttribute('cy', String(cell.geom.lastY));
            patchAttr(refs.spark.dot, 'hidden', false);
          } else {
            patchAttr(refs.spark.dot, 'hidden', true);
          }
        },
      });

      const usedColsRow1 =
        configuredRows === 1
          ? placements.reduce((sum, item) => sum + Number(item.colSpan || 0), 0)
          : CLIENT_METRIC_GRID_COLS;
      const showInlineRow1Add =
        configuredRows === 1 &&
        layout.overflowKeys.length === 0 &&
        usedColsRow1 <= CLIENT_METRIC_GRID_COLS - 3;
      syncGhostCells(
        hasMetricResize ? layout.ghostCells : [],
        canAddMoreMetrics,
        showInlineRow1Add
      );
      editor.hideIdleDropPreview();
      if (beforeFlipRects && beforeFlipRects.size > 0) {
        editor.playFlipFrom(beforeFlipRects);
      }
      syncObservedSparklineWraps(trendKeys);
    }

    function setSingleMetricKey(nextKey) {
      singleMetricKey = nextKey ? String(nextKey) : '';
      if (lastUpdatePayload) {
        applyUpdatePayload(lastUpdatePayload);
      }
    }

    function update(payload = {}) {
      if (editor.queueWhileDragging(payload)) return;
      applyUpdatePayload(payload);
    }

    onCleanup(() => {
      disposed = true;
      editor.destroy();
      if (pendingSparkResizeRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingSparkResizeRafId);
        pendingSparkResizeRafId = 0;
      }
      sparkResizeObserver?.disconnect();
      observedWrapToKey.clear();
      measuredWrapSizeByKey.clear();
      ghostElPool.length = 0;
    });

    // Initialize default 4-cell skeleton so hover/overview has zero initial height jump
    update({ data: null });

    return {
      el: matrixEl,
      refs: { update, setSingleMetricKey },
    };
  },
});
