/**
 * @fileoverview Smooth geometry morph, cross-surface handoff, directional content swap,
 * and retract fade-out transitions for floating overlay hover cards.
 */

import { patchAttr, patchClasses } from '../../../core/domPatch.js';

const MORPH_DURATION_MS = 200;
const MORPH_FALLBACK_MS = 245;
const CONTENT_SWAP_FALLBACK_MS = 225;
const RETRACT_FALLBACK_MS = 175;
const HANDOFF_WINDOW_MS = 200;
const CONTENT_SHIFT_PX = 8;

/**
 * Shared coordinator for cross-surface handoff between sibling floating hover panels
 * (e.g. `.wm-multi-panel` <-> `.wm-hover-tip`).
 */
export function createHoverMotionCoordinator() {
  let recentClosed = null;

  function recordClosed({ source, rect, anchorX, finishImmediate }) {
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) return;
    recentClosed = {
      source: String(source || ''),
      rect: {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      },
      anchorX: Number.isFinite(anchorX) ? anchorX : rect.left + rect.width / 2,
      closedAt: Date.now(),
      finishImmediate: typeof finishImmediate === 'function' ? finishImmediate : null,
    };
  }

  function consumeHandoff(targetSource) {
    if (!recentClosed) return null;
    const entry = recentClosed;
    recentClosed = null;
    if (entry.source === targetSource) return null;
    if (Date.now() - entry.closedAt > HANDOFF_WINDOW_MS) return null;
    entry.finishImmediate?.();
    return entry;
  }

  function clear() {
    recentClosed = null;
  }

  return {
    recordClosed,
    consumeHandoff,
    clear,
  };
}

/**
 * Resolve horizontal transition direction (`+1` right, `-1` left, `0` same/unknown)
 * from two anchor X coordinates or rects.
 */
export function resolveHorizontalDirection(prevX, nextX) {
  if (!Number.isFinite(prevX) || !Number.isFinite(nextX)) return 0;
  const delta = nextX - prevX;
  if (Math.abs(delta) < 2) return 0;
  return delta > 0 ? 1 : -1;
}

export function getElementCenterX(el) {
  const r = el?.getBoundingClientRect?.();
  if (!r || !(r.width > 0)) return NaN;
  return r.left + r.width / 2;
}

/**
 * Per-surface transition controller for a fixed floating hover card.
 *
 * @param {{
 *   el: HTMLElement,
 *   isDisposed: () => boolean,
 *   onMorphSettled?: () => void,
 * }} options
 */
export function createHoverSurfaceMotion({ el, isDisposed, onMorphSettled = null }) {
  let morphTimer = null;
  let morphRaf = 0;
  let contentTimer = null;
  let retractTimer = null;
  let morphing = false;
  let closing = false;
  let pendingRelayout = false;
  let pendingMorphProps = new Set();
  let lockedContentEls = [];
  let animatedContentEls = [];
  let lastStableRect = null;

  function canAnimate() {
    if (typeof window === 'undefined') return false;
    if (
      typeof window.requestAnimationFrame !== 'function' ||
      typeof window.getComputedStyle !== 'function' ||
      typeof el.getBoundingClientRect !== 'function'
    ) {
      return false;
    }
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
      return false;
    }
    return true;
  }

  function clearLockedContentStyles() {
    for (let i = 0; i < lockedContentEls.length; i += 1) {
      const node = lockedContentEls[i];
      if (!node?.style) continue;
      node.style.width = '';
      node.style.flexShrink = '';
    }
    lockedContentEls = [];
  }

  function clearContentSwapClasses() {
    if (contentTimer) {
      clearTimeout(contentTimer);
      contentTimer = null;
    }
    for (let i = 0; i < animatedContentEls.length; i += 1) {
      const node = animatedContentEls[i];
      if (!node) continue;
      patchClasses(node, {
        'is-content-enter-from': false,
        'is-content-entering': false,
      });
      node.style?.removeProperty?.('--wm-swap-x');
    }
    animatedContentEls = [];
  }

  function clearMorphTimers() {
    if (morphRaf && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(morphRaf);
    }
    morphRaf = 0;
    if (morphTimer) {
      clearTimeout(morphTimer);
      morphTimer = null;
    }
    pendingMorphProps.clear();
  }

  function clearRetractTimer() {
    if (retractTimer) {
      clearTimeout(retractTimer);
      retractTimer = null;
    }
  }

  function captureRect() {
    if (!el || el.hasAttribute?.('hidden') || typeof el.getBoundingClientRect !== 'function') {
      return null;
    }
    const r = el.getBoundingClientRect();
    if (!r || !(r.width > 0) || !(r.height > 0)) return null;
    return {
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
    };
  }

  function syncStableRect() {
    if (morphing || closing) return;
    const rect = captureRect();
    if (rect) {
      lastStableRect = rect;
    }
  }

  function unlockMorphGeometry() {
    clearMorphTimers();
    morphing = false;
    patchClasses(el, { 'is-morphing': false });
    if (el.style) {
      el.style.width = '';
      el.style.height = '';
    }
    clearLockedContentStyles();
  }

  function finishMorph() {
    if (!morphing) return;
    unlockMorphGeometry();
    if (isDisposed()) {
      pendingRelayout = false;
      return;
    }
    const shouldRelayout = pendingRelayout;
    pendingRelayout = false;
    if (shouldRelayout) {
      onMorphSettled?.();
    }
    syncStableRect();
  }

  function cancelMorph() {
    pendingRelayout = false;
    unlockMorphGeometry();
    clearContentSwapClasses();
  }

  function finalizeHidden() {
    clearRetractTimer();
    closing = false;
    lastStableRect = null;
    cancelMorph();
    patchClasses(el, { 'is-closing': false, 'is-instant': false });
    patchAttr(el, 'hidden', true);
  }

  function cancelRetract() {
    clearRetractTimer();
    if (!closing) return;
    closing = false;
    patchClasses(el, { 'is-closing': false });
  }

  function prepareFreshOpen({ instant = false } = {}) {
    clearRetractTimer();
    closing = false;
    cancelMorph();
    patchClasses(el, {
      'is-closing': false,
      'is-morphing': false,
      'is-instant': Boolean(instant),
    });
    patchAttr(el, 'hidden', false);
  }

  function morphFrom(
    fromRect,
    { contentEls = [], direction = 0, animateContent = true, onMeasureAndPosition } = {}
  ) {
    clearRetractTimer();
    closing = false;
    cancelMorph();
    patchClasses(el, {
      'is-closing': false,
      'is-morphing': false,
      'is-instant': true,
    });
    patchAttr(el, 'hidden', false);

    onMeasureAndPosition?.();

    const visibleContentEls = (Array.isArray(contentEls) ? contentEls : [contentEls]).filter(
      (node) => node && !node.hasAttribute?.('hidden')
    );

    if (!canAnimate()) {
      syncStableRect();
      return false;
    }

    const parsedLeft = parseFloat(el.style?.left);
    const parsedTop = parseFloat(el.style?.top);
    const measuredRect = captureRect();
    const targetLeft = Number.isFinite(parsedLeft) ? parsedLeft : measuredRect?.left ?? 0;
    const targetTop = Number.isFinite(parsedTop) ? parsedTop : measuredRect?.top ?? 0;
    const targetW = Number(el.offsetWidth) || measuredRect?.width || 0;
    const targetH = Number(el.offsetHeight) || measuredRect?.height || 0;

    if (!(targetW > 0) || !(targetH > 0)) {
      syncStableRect();
      return false;
    }

    const validFrom =
      fromRect &&
      Number.isFinite(fromRect.left) &&
      Number.isFinite(fromRect.top) &&
      fromRect.width > 0 &&
      fromRect.height > 0;

    const dx = validFrom ? targetLeft - fromRect.left : 0;
    const dy = validFrom ? targetTop - fromRect.top : 0;
    const dw = validFrom ? targetW - fromRect.width : 0;
    const dh = validFrom ? targetH - fromRect.height : 0;

    const changedProps = [];
    if (Math.abs(dx) >= 1) changedProps.push('left');
    if (Math.abs(dy) >= 1) changedProps.push('top');
    if (Math.abs(dw) >= 1) changedProps.push('width');
    if (Math.abs(dh) >= 1) changedProps.push('height');

    const shouldMorphFrame = validFrom && changedProps.length > 0;
    const shouldSwapContent = Boolean(animateContent && visibleContentEls.length > 0);

    if (!shouldMorphFrame && !shouldSwapContent) {
      syncStableRect();
      return false;
    }

    const contentWidths = [];
    if (shouldMorphFrame && Math.abs(dw) >= 2 && visibleContentEls.length > 0) {
      for (let i = 0; i < visibleContentEls.length; i += 1) {
        const node = visibleContentEls[i];
        const cw = Number(node.offsetWidth) || Number(node.getBoundingClientRect?.().width) || 0;
        if (cw > 0) {
          contentWidths.push([node, cw]);
        }
      }
    }

    // 1. Apply starting frame with transitions disabled.
    if (shouldMorphFrame) {
      el.style.left = `${fromRect.left}px`;
      el.style.top = `${fromRect.top}px`;
      el.style.width = `${fromRect.width}px`;
      el.style.height = `${fromRect.height}px`;
      for (let i = 0; i < contentWidths.length; i += 1) {
        const [node, cw] = contentWidths[i];
        if (node.style) {
          node.style.width = `${cw}px`;
          node.style.flexShrink = '0';
          lockedContentEls.push(node);
        }
      }
    }

    if (shouldSwapContent) {
      const shiftX = direction > 0 ? CONTENT_SHIFT_PX : direction < 0 ? -CONTENT_SHIFT_PX : 0;
      for (let i = 0; i < visibleContentEls.length; i += 1) {
        const node = visibleContentEls[i];
        node.style?.setProperty?.('--wm-swap-x', `${shiftX}px`);
        patchClasses(node, {
          'is-content-enter-from': true,
          'is-content-entering': false,
        });
        animatedContentEls.push(node);
      }
    }

    // 2. Commit the starting geometry/content styles in a single synchronous reflow.
    void el.offsetWidth;

    if (shouldMorphFrame) {
      morphing = true;
      pendingRelayout = false;
      pendingMorphProps = new Set(changedProps);
    }

    lastStableRect = {
      left: targetLeft,
      top: targetTop,
      width: targetW,
      height: targetH,
    };

    // 3. Launch transitions on the next animation frame so Chromium reliably animates
    // both already-visible cards and cards freshly un-hidden during cross-surface handoff.
    const launchTransition = () => {
      morphRaf = 0;
      if (isDisposed() || closing) return;
      if (shouldMorphFrame) {
        patchClasses(el, { 'is-morphing': true });
        el.style.left = `${targetLeft}px`;
        el.style.top = `${targetTop}px`;
        el.style.width = `${targetW}px`;
        el.style.height = `${targetH}px`;
        morphTimer = setTimeout(() => {
          morphTimer = null;
          finishMorph();
        }, MORPH_FALLBACK_MS);
      }

      if (shouldSwapContent) {
        for (let i = 0; i < animatedContentEls.length; i += 1) {
          patchClasses(animatedContentEls[i], {
            'is-content-enter-from': false,
            'is-content-entering': true,
          });
        }
        contentTimer = setTimeout(() => {
          contentTimer = null;
          clearContentSwapClasses();
        }, CONTENT_SWAP_FALLBACK_MS);
      }
    };

    morphRaf = window.requestAnimationFrame(launchTransition);

    return true;
  }

  function close({ immediate = false } = {}) {
    if (el.hasAttribute?.('hidden') && !closing) {
      cancelMorph();
      return;
    }
    if (immediate || !canAnimate()) {
      finalizeHidden();
      return;
    }
    const visualRect = captureRect();
    const wasMorphing = morphing;
    unlockMorphGeometry();
    if (wasMorphing && visualRect && el.style) {
      el.style.left = `${visualRect.left}px`;
      el.style.top = `${visualRect.top}px`;
      el.style.width = `${visualRect.width}px`;
      el.style.height = `${visualRect.height}px`;
    }
    clearContentSwapClasses();
    clearRetractTimer();
    closing = true;
    patchClasses(el, { 'is-instant': false, 'is-closing': true });
    retractTimer = setTimeout(() => {
      retractTimer = null;
      if (closing) finalizeHidden();
    }, RETRACT_FALLBACK_MS);
  }

  function onTransitionEnd(e) {
    if (e?.target !== el) return;
    if (closing && (e.propertyName === 'opacity' || e.propertyName === 'transform')) {
      finalizeHidden();
      return;
    }
    if (morphing && pendingMorphProps.has(e.propertyName)) {
      pendingMorphProps.delete(e.propertyName);
      if (pendingMorphProps.size === 0) {
        finishMorph();
      }
    }
  }

  el.addEventListener?.('transitionend', onTransitionEnd);

  function destroy() {
    el.removeEventListener?.('transitionend', onTransitionEnd);
    finalizeHidden();
  }

  return {
    captureRect,
    getLastStableRect: () => lastStableRect,
    syncStableRect,
    isMorphing: () => morphing,
    isClosing: () => closing,
    markPendingRelayout: () => {
      if (morphing) pendingRelayout = true;
    },
    prepareFreshOpen,
    morphFrom,
    close,
    hideImmediate: finalizeHidden,
    cancelRetract,
    cancelMorph,
    destroy,
  };
}

export const OVERLAY_HOVER_MORPH_MS = MORPH_DURATION_MS;
