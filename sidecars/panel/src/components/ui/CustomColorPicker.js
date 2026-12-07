/**
 * @fileoverview Lightweight Custom HSV Color Picker (`CustomColorPicker.js`).
 * Pure UI component (zero native `<input type="color">`, zero external deps)
 * providing a smooth 2D Saturation/Brightness pad, Hue slider strip, live swatch
 * preview, and Hex input with throttled live emission + instant commit on release.
 */

import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchStyleVar } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';

export function normalizeHexColor(raw) {
  const s = String(raw || '').trim();
  const full = /^#?([0-9a-f]{6})$/i.exec(s);
  if (full) return `#${full[1].toLowerCase()}`;
  const short = /^#?([0-9a-f]{3})$/i.exec(s);
  if (short) {
    const [r, g, b] = short[1].toLowerCase().split('');
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return '';
}

export function hexToHsv(hex, fallbackHue = 210) {
  const clean = normalizeHexColor(hex);
  if (!clean) return { h: fallbackHue, s: 0.72, v: 0.96 };
  const r = Number.parseInt(clean.slice(1, 3), 16) / 255;
  const g = Number.parseInt(clean.slice(3, 5), 16) / 255;
  const b = Number.parseInt(clean.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let hue = fallbackHue;
  if (d > 0) {
    if (max === r) hue = (((g - b) / d) % 6) * 60;
    else if (max === g) hue = ((b - r) / d + 2) * 60;
    else hue = ((r - g) / d + 4) * 60;
    if (hue < 0) hue += 360;
  }
  const s = max === 0 ? 0 : d / max;
  return { h: hue, s, v: max };
}

export function hsvToHex(hDeg, s, v) {
  const hNorm = ((Number(hDeg) % 360) + 360) % 360;
  const sat = Math.max(0, Math.min(1, Number(s) || 0));
  const val = Math.max(0, Math.min(1, Number(v) || 0));
  const c = val * sat;
  const x = c * (1 - Math.abs(((hNorm / 60) % 2) - 1));
  const m = val - c;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hNorm < 60) [r1, g1, b1] = [c, x, 0];
  else if (hNorm < 120) [r1, g1, b1] = [x, c, 0];
  else if (hNorm < 180) [r1, g1, b1] = [0, c, x];
  else if (hNorm < 240) [r1, g1, b1] = [0, x, c];
  else if (hNorm < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  const toHex = (n) => Math.round((n + m) * 255).toString(16).padStart(2, '0');
  return `#${toHex(r1)}${toHex(g1)}${toHex(b1)}`;
}

function clamp01(val) {
  if (!Number.isFinite(val)) return 0;
  return val < 0 ? 0 : val > 1 ? 1 : val;
}

export const CustomColorPicker = defineComponent({
  name: 'CustomColorPicker',
  setup({ props, onCleanup }) {
    const onChange = typeof props?.onChange === 'function' ? props.onChange : () => {};
    const onPreview = typeof props?.onPreview === 'function' ? props.onPreview : null;
    const initialHex = normalizeHexColor(props?.value) || '#38bdf8';
    let hsv = hexToHsv(initialHex);
    let currentHex = hsvToHex(hsv.h, hsv.s, hsv.v);
    let lastCommittedHex = currentHex;
    let activeDragCleanup = null;
    let dragDirty = false;
    let previewRafId = 0;
    let pendingPreviewHex = '';

    function cancelScheduledPreview() {
      if (previewRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(previewRafId);
      }
      previewRafId = 0;
      pendingPreviewHex = '';
    }

    function emitPreview(hex) {
      if (!onPreview || !hex) return;
      pendingPreviewHex = hex;
      if (typeof requestAnimationFrame !== 'function') {
        const latest = pendingPreviewHex;
        pendingPreviewHex = '';
        onPreview(latest);
        return;
      }
      if (previewRafId) return;
      previewRafId = requestAnimationFrame(() => {
        previewRafId = 0;
        const latest = pendingPreviewHex;
        pendingPreviewHex = '';
        if (latest) onPreview(latest);
      });
    }

    function commitHex(hexToCommit) {
      cancelScheduledPreview();
      dragDirty = false;
      const clean = normalizeHexColor(hexToCommit);
      if (!clean || clean === lastCommittedHex) return;
      lastCommittedHex = clean;
      onChange(clean);
    }

    function handlePadKeydown(e, kind) {
      const step = e?.shiftKey ? 0.1 : 0.03;
      let handled = false;
      if (kind === 'sv') {
        if (e.key === 'ArrowRight') {
          hsv = { h: hsv.h, s: clamp01(hsv.s + step), v: hsv.v };
          handled = true;
        } else if (e.key === 'ArrowLeft') {
          hsv = { h: hsv.h, s: clamp01(hsv.s - step), v: hsv.v };
          handled = true;
        } else if (e.key === 'ArrowUp') {
          hsv = { h: hsv.h, s: hsv.s, v: clamp01(hsv.v + step) };
          handled = true;
        } else if (e.key === 'ArrowDown') {
          hsv = { h: hsv.h, s: hsv.s, v: clamp01(hsv.v - step) };
          handled = true;
        }
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
        hsv = { h: (hsv.h + (e?.shiftKey ? 15 : 5)) % 360, s: hsv.s, v: hsv.v };
        handled = true;
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
        hsv = { h: (hsv.h - (e?.shiftKey ? 15 : 5) + 360) % 360, s: hsv.s, v: hsv.v };
        handled = true;
      }
      if (!handled) return;
      e.preventDefault();
      e.stopPropagation();
      const nextHex = hsvToHex(hsv.h, hsv.s, hsv.v);
      currentHex = nextHex;
      dragDirty = true;
      syncVisuals();
      emitPreview(nextHex);
    }

    const svThumbEl = h('span', { className: 'cp-sv-thumb', 'aria-hidden': 'true' });
    const svPadEl = h(
      'div',
      {
        className: 'cp-sv-pad',
        role: 'slider',
        tabindex: '0',
        'aria-label': t('settings.str.stageCustomHex'),
        onPointerdown: (e) => startTrackDrag(e, 'sv'),
        onKeydown: (e) => handlePadKeydown(e, 'sv'),
        onKeyup: () => {
          if (dragDirty) commitHex(currentHex);
        },
        onBlur: () => {
          if (dragDirty) commitHex(currentHex);
        },
      },
      [svThumbEl]
    );

    const hueThumbEl = h('span', { className: 'cp-hue-thumb', 'aria-hidden': 'true' });
    const hueTrackEl = h(
      'div',
      {
        className: 'cp-hue-track',
        role: 'slider',
        tabindex: '0',
        'aria-label': 'Hue',
        onPointerdown: (e) => startTrackDrag(e, 'hue'),
        onKeydown: (e) => handlePadKeydown(e, 'hue'),
        onKeyup: () => {
          if (dragDirty) commitHex(currentHex);
        },
        onBlur: () => {
          if (dragDirty) commitHex(currentHex);
        },
      },
      [hueThumbEl]
    );

    const previewDotEl = h('span', { className: 'cp-preview-dot', 'aria-hidden': 'true' });
    const hexInputEl = h('input', {
      type: 'text',
      className: 'stage-hex-input cp-hex-input',
      placeholder: '#38bdf8',
      maxlength: '7',
      spellcheck: 'false',
      'aria-label': t('settings.str.stageCustomHex'),
      onClick: (e) => e.stopPropagation(),
      onPointerdown: (e) => e.stopPropagation(),
      onInput: (e) => {
        e.stopPropagation();
        const raw = String(e.target.value || '').trim();
        if (raw.replace(/^#/, '').length !== 6) return;
        const parsed = normalizeHexColor(raw);
        if (!parsed) return;
        hsv = hexToHsv(parsed, hsv.h);
        currentHex = parsed;
        dragDirty = true;
        syncVisuals({ skipInput: true });
        emitPreview(parsed);
      },
      onKeydown: (e) => {
        if (e.key !== 'Enter') return;
        e.stopPropagation();
        const parsed = normalizeHexColor(hexInputEl.value);
        if (!parsed) {
          hexInputEl.value = currentHex;
          return;
        }
        hsv = hexToHsv(parsed, hsv.h);
        currentHex = parsed;
        syncVisuals();
        commitHex(parsed);
      },
      onChange: (e) => {
        e.stopPropagation();
        const parsed = normalizeHexColor(e.target.value);
        if (!parsed) {
          hexInputEl.value = currentHex;
          return;
        }
        hsv = hexToHsv(parsed, hsv.h);
        currentHex = parsed;
        syncVisuals();
        commitHex(parsed);
      },
      onBlur: () => {
        const parsed = normalizeHexColor(hexInputEl.value);
        if (parsed && parsed !== lastCommittedHex) {
          hsv = hexToHsv(parsed, hsv.h);
          currentHex = parsed;
          syncVisuals();
          commitHex(parsed);
        }
      },
    });

    const hexRowEl = h('div', { className: 'cp-hex-row' }, [previewDotEl, hexInputEl]);
    const rootEl = h(
      'div',
      {
        className: 'custom-color-picker',
        hidden: Boolean(props?.hidden),
        onClick: (e) => e.stopPropagation(),
        onPointerdown: (e) => e.stopPropagation(),
      },
      [svPadEl, hueTrackEl, hexRowEl]
    );

    function syncVisuals({ skipInput = false } = {}) {
      const pureHueHex = hsvToHex(hsv.h, 1, 1);
      patchStyleVar(rootEl, '--cp-hue-color', pureHueHex);
      patchStyleVar(rootEl, '--cp-preview-bg', currentHex);
      patchStyleVar(svThumbEl, '--cp-s-pct', `${(hsv.s * 100).toFixed(2)}%`);
      patchStyleVar(svThumbEl, '--cp-v-inv-pct', `${((1 - hsv.v) * 100).toFixed(2)}%`);
      patchStyleVar(hueThumbEl, '--cp-h-pct', `${((hsv.h / 360) * 100).toFixed(2)}%`);
      if (!skipInput && document?.activeElement !== hexInputEl) {
        hexInputEl.value = currentHex;
      }
    }

    function applyPoint(kind, clientX, clientY, commitNow = false) {
      const targetEl = kind === 'sv' ? svPadEl : hueTrackEl;
      const rect = targetEl.getBoundingClientRect?.();
      if (!rect || !(rect.width > 0)) return;
      const xFrac = clamp01((Number(clientX) - rect.left) / rect.width);
      if (kind === 'sv') {
        const yFrac = rect.height > 0 ? clamp01((Number(clientY) - rect.top) / rect.height) : 0;
        hsv = { h: hsv.h, s: xFrac, v: 1 - yFrac };
      } else {
        hsv = { h: xFrac >= 0.999 ? 359.5 : xFrac * 360, s: hsv.s, v: hsv.v };
      }
      const nextHex = hsvToHex(hsv.h, hsv.s, hsv.v);
      const changed = nextHex !== currentHex;
      currentHex = nextHex;
      syncVisuals();
      if (commitNow) {
        commitHex(nextHex);
      } else {
        dragDirty = true;
        if (changed) {
          emitPreview(nextHex);
        }
      }
    }

    function stopActiveDrag() {
      if (typeof activeDragCleanup === 'function') {
        const fn = activeDragCleanup;
        activeDragCleanup = null;
        fn();
      }
    }

    function startTrackDrag(e, kind) {
      if (e && e.button != null && e.button !== 0) return;
      e?.preventDefault?.();
      e?.stopPropagation?.();
      stopActiveDrag();
      dragDirty = true;
      applyPoint(kind, e?.clientX, e?.clientY, false);

      const onMove = (ev) => {
        ev?.preventDefault?.();
        applyPoint(kind, ev?.clientX, ev?.clientY, false);
      };
      const onUp = (ev) => {
        stopActiveDrag();
        if (ev && Number.isFinite(Number(ev.clientX))) {
          applyPoint(kind, ev.clientX, ev.clientY, true);
        } else {
          commitHex(currentHex);
        }
      };

      const docTarget = typeof document !== 'undefined' ? document : null;
      docTarget?.addEventListener?.('pointermove', onMove);
      docTarget?.addEventListener?.('pointerup', onUp);
      docTarget?.addEventListener?.('pointercancel', onUp);
      activeDragCleanup = () => {
        docTarget?.removeEventListener?.('pointermove', onMove);
        docTarget?.removeEventListener?.('pointerup', onUp);
        docTarget?.removeEventListener?.('pointercancel', onUp);
      };
    }

    function setValue(nextHex) {
      const clean = normalizeHexColor(nextHex);
      if (!clean) return;
      if (activeDragCleanup || dragDirty) return;
      lastCommittedHex = clean;
      if (clean === currentHex) {
        syncVisuals();
        return;
      }
      hsv = hexToHsv(clean, hsv.h);
      currentHex = clean;
      syncVisuals();
    }

    function setHidden(hidden) {
      if (hidden) {
        stopActiveDrag();
        if (dragDirty) {
          commitHex(currentHex);
        }
      }
      patchAttr(rootEl, 'hidden', Boolean(hidden));
    }

    syncVisuals();

    onCleanup(() => {
      stopActiveDrag();
      if (dragDirty) {
        commitHex(currentHex);
      }
      cancelScheduledPreview();
    });

    return {
      el: rootEl,
      refs: { svPadEl, hueTrackEl, hexInputEl, previewDotEl },
      methods: { setValue, setHidden, getValue: () => currentHex },
    };
  },
});
