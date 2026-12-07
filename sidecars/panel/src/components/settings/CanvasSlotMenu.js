/**
 * @fileoverview Shared Floating Switcher / Picker Menu (`CanvasSlotMenu.js`)
 * for pure-canvas structure editing in `SettingsStructureTab.js`.
 * Supports:
 * - Light-click replacement & in-place swap when picking an already-added item;
 * - Dashed `+` slot item addition (showing only unused options);
 * - Integrated danger "Remove" footer with min-item guard;
 * - ShadowRoot-safe viewport clamping, keyboard navigation, and deterministic cleanup.
 */

import { defineComponent } from '../../core/component.js';
import {
  h,
  isEventInside,
  patchAttr,
  patchClasses,
  patchKeyedList,
  patchText,
} from '../../core/domPatch.js';
import { positionFloatingPopup } from '../../core/geometry.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';

/**
 * Pure list mutation for canvas slot click-to-replace / click-to-swap:
 * - Selecting the same item already at `index` returns `null` (no-op).
 * - Selecting an item already present at another slot swaps the two slots in-place.
 * - Otherwise replaces `items[index]` with `nextValue`.
 *
 * @param {string[]} items
 * @param {number} index
 * @param {string} nextValue
 * @returns {string[] | null}
 */
export function applyCanvasSlotSelection(items, index, nextValue) {
  if (!Array.isArray(items) || index < 0 || index >= items.length || !nextValue) {
    return null;
  }
  if (items[index] === nextValue) return null;
  const next = [...items];
  const existingIdx = next.indexOf(nextValue);
  if (existingIdx >= 0 && existingIdx !== index) {
    const prev = next[index];
    next[index] = nextValue;
    next[existingIdx] = prev;
    return next;
  }
  next[index] = nextValue;
  return next;
}

export const CanvasSlotMenu = defineComponent({
  name: 'CanvasSlotMenu',
  setup({ props, onCleanup }) {
    const getHostEl =
      typeof props?.getHostEl === 'function' ? props.getHostEl : () => menuEl.parentNode;

    let isOpen = false;
    let focusedIndex = -1;
    let activeConfig = null;
    let visibleOptions = [];
    let boundListeners = false;
    let activeCloseCleanup = null;

    const headerTitleEl = h('span', { className: 'canvas-menu-title', text: '' });
    const headerEl = h('div', { className: 'canvas-menu-header', hidden: true }, [headerTitleEl]);
    const beforeSlotEl = h('div', { className: 'canvas-menu-before', hidden: true });
    const optionsListEl = h('div', {
      className: 'select-options-list canvas-menu-options',
      onMouseleave: () => activeConfig?.onHoverOption?.(null),
    });
    const afterSlotEl = h('div', { className: 'canvas-menu-after', hidden: true });
    const bodyScrollEl = h('div', { className: 'canvas-menu-body-scroll' }, [
      beforeSlotEl,
      optionsListEl,
      afterSlotEl,
    ]);

    const removeLabelEl = h('span', { className: 'canvas-menu-remove-label', text: '' });
    const removeMetaEl = h('span', {
      className: 'canvas-menu-remove-meta text-muted',
      hidden: true,
      text: '',
    });
    const removeBtn = h(
      'button',
      {
        type: 'button',
        className: 'select-option canvas-menu-remove-btn',
        onClick: (e) => {
          e.stopPropagation();
          if (!activeConfig || activeConfig.canRemove === false) return;
          const cb = activeConfig.onRemove;
          close();
          cb?.();
        },
      },
      [createSvgIcon('trash', { size: 12 }), removeLabelEl, removeMetaEl]
    );
    const footerEl = h('div', { className: 'canvas-menu-footer', hidden: true }, [removeBtn]);

    const menuEl = h(
      'div',
      {
        className: 'select-menu canvas-slot-menu',
        role: 'menu',
        tabindex: '-1',
        hidden: true,
        onKeydown: handleKeydown,
      },
      [headerEl, bodyScrollEl, footerEl]
    );

    function syncActiveAnchorClass(nextActive) {
      const anchor = activeConfig?.anchorEl;
      if (anchor?.classList) {
        patchClasses(anchor, { 'is-canvas-menu-open': Boolean(nextActive) });
      }
    }

    function clearCustomSlots() {
      if (typeof activeCloseCleanup === 'function') {
        const cleanupFn = activeCloseCleanup;
        activeCloseCleanup = null;
        try {
          cleanupFn();
        } catch {
          // ignore cleanup errors
        }
      }
      beforeSlotEl.textContent = '';
      afterSlotEl.textContent = '';
      patchAttr(beforeSlotEl, 'hidden', true);
      patchAttr(afterSlotEl, 'hidden', true);
    }

    function appendSlotContent(container, content) {
      if (!content) return false;
      const nodes = Array.isArray(content) ? content : [content];
      let added = false;
      for (const node of nodes) {
        if (!node) continue;
        container.appendChild(node);
        added = true;
      }
      return added;
    }

    function positionMenu() {
      if (!isOpen || !activeConfig?.anchorEl) return;
      const hostEl = getHostEl?.();
      if (!hostEl) return;
      positionFloatingPopup(hostEl, activeConfig.anchorEl, menuEl, {
        margin: 6,
        gap: 5,
        maxHeight: activeConfig.wide ? 440 : 272,
        minFlipSpace: 140,
        align: activeConfig.align || 'left',
      });
      activeConfig?.onLayout?.(menuEl);
    }

    function handleViewportChange(e) {
      if (!isOpen) return;
      if (
        e?.type === 'scroll' &&
        (e.target === menuEl ||
          e.target === optionsListEl ||
          e.target === bodyScrollEl ||
          isEventInside(e, menuEl))
      ) {
        return;
      }
      positionMenu();
    }

    function handleDocPointerDown(e) {
      if (!isOpen) return;
      if (isEventInside(e, menuEl)) return;
      if (activeConfig?.anchorEl && isEventInside(e, activeConfig.anchorEl)) return;
      if (
        Array.isArray(activeConfig?.ignoreOutsideEls) &&
        activeConfig.ignoreOutsideEls.some((el) => el && isEventInside(e, el))
      ) {
        return;
      }
      close();
    }

    function handleDocKeydown(e) {
      if (!isOpen) return;
      if (e?.key === 'Escape') {
        e.preventDefault?.();
        e.stopPropagation?.();
        const prevAnchor = activeConfig?.anchorEl;
        close();
        prevAnchor?.focus?.();
      }
    }

    function setGlobalListeners(active) {
      if (active === boundListeners) return;
      boundListeners = active;
      if (typeof document !== 'undefined' && document.addEventListener) {
        if (active) {
          document.addEventListener('pointerdown', handleDocPointerDown, true);
          document.addEventListener('keydown', handleDocKeydown, true);
        } else {
          document.removeEventListener('pointerdown', handleDocPointerDown, true);
          document.removeEventListener('keydown', handleDocKeydown, true);
        }
      }
      if (typeof window !== 'undefined' && window.addEventListener) {
        if (active) {
          window.addEventListener('resize', handleViewportChange, { passive: true });
          window.addEventListener('scroll', handleViewportChange, true);
        } else {
          window.removeEventListener('resize', handleViewportChange);
          window.removeEventListener('scroll', handleViewportChange, true);
        }
      }
    }

    function renderOptions() {
      if (!activeConfig) return;
      const mode =
        activeConfig.mode === 'add'
          ? 'add'
          : activeConfig.mode === 'inspect'
            ? 'inspect'
            : 'replace';
      const currentValue = activeConfig.currentValue ?? null;
      const usedSet = new Set(Array.isArray(activeConfig.items) ? activeConfig.items : []);
      const rawOptions = Array.isArray(activeConfig.options) ? activeConfig.options : [];
      const swapTag = t('settings.str.canvasSwapMeta');

      if (mode === 'inspect' && rawOptions.length === 0) {
        visibleOptions = [];
        patchAttr(optionsListEl, 'hidden', true);
        return;
      }
      patchAttr(optionsListEl, 'hidden', false);

      visibleOptions =
        mode === 'add'
          ? rawOptions.filter((opt) => !usedSet.has(opt.value) && !opt.disabled)
          : rawOptions.map((opt) => {
              const isCurrent = opt.value === currentValue;
              const isInOtherSlot = !isCurrent && usedSet.has(opt.value);
              return {
                ...opt,
                isCurrent,
                isSwap: isInOtherSlot,
                meta: isInOtherSlot ? swapTag : opt.meta || '',
                dimMeta: isInOtherSlot ? true : Boolean(opt.dimMeta),
              };
            });

      if (focusedIndex >= visibleOptions.length) {
        focusedIndex = visibleOptions.length > 0 ? 0 : -1;
      }

      patchKeyedList(optionsListEl, visibleOptions, {
        keyFn: (opt) => opt.value,
        sigFn: (opt, idx) =>
          `${mode}::${opt.value}::${opt.label}::${opt.meta || ''}::${Boolean(opt.isCurrent)}::${Boolean(opt.isSwap)}::${Boolean(opt.disabled)}::${idx === focusedIndex}`,
        createRow: (opt) => {
          const textSpan = h('span', { className: 'select-option-text' });
          const bodyWrap = h('span', { className: 'select-option-body' }, [textSpan]);
          const metaSpan = h('span', { className: 'text-muted select-option-meta' });
          const checkIcon = createSvgIcon('check', { size: 12, className: 'select-option-check' });
          const btn = h(
            'button',
            {
              type: 'button',
              role: 'menuitem',
              className: 'select-option',
              onClick: (e) => {
                e.stopPropagation();
                const latestOpt = visibleOptions.find((o) => o.value === opt.value) || opt;
                if (latestOpt.disabled && !latestOpt.isCurrent) return;
                selectOption(latestOpt);
              },
              onMouseenter: () => {
                const val = btn.getAttribute('data-value');
                if (val) activeConfig?.onHoverOption?.(val);
              },
            },
            [bodyWrap, metaSpan, checkIcon]
          );
          return { el: btn, refs: { textSpan, metaSpan, checkIcon } };
        },
        updateRow: (refs, opt, idx, el) => {
          const isCurrent = Boolean(opt.isCurrent);
          const isDisabled = Boolean(opt.disabled && !isCurrent);
          patchText(refs.textSpan, opt.label);
          patchText(refs.metaSpan, opt.meta || '');
          patchAttr(refs.metaSpan, 'hidden', !opt.meta);
          patchClasses(refs.metaSpan, {
            'is-dim': Boolean(opt.dimMeta),
            'is-swap-meta': Boolean(opt.isSwap),
          });
          patchAttr(refs.checkIcon, 'hidden', !isCurrent);
          patchClasses(el, {
            'is-selected': isCurrent,
            'is-focused': idx === focusedIndex,
            'is-disabled': isDisabled,
            'is-swap-option': Boolean(opt.isSwap),
          });
          patchAttr(el, 'disabled', isDisabled);
          patchAttr(el, 'aria-disabled', isDisabled ? 'true' : null);
          patchAttr(el, 'data-value', opt.value);
        },
      });
    }

    function selectOption(opt) {
      if (!activeConfig || !opt) return;
      const cb = activeConfig.onSelect;
      close();
      cb?.(opt.value, { isSwap: Boolean(opt.isSwap), isCurrent: Boolean(opt.isCurrent) });
    }

    function handleKeydown(e) {
      if (!isOpen) return;
      const targetTag = String(e?.target?.tagName || '').toLowerCase();
      const isTextControl = targetTag === 'input' || targetTag === 'textarea';
      if (isTextControl && e.key !== 'Escape') {
        return;
      }
      if (e.key === 'ArrowDown') {
        if (!visibleOptions.length) return;
        e.preventDefault();
        focusedIndex = (focusedIndex + 1) % visibleOptions.length;
        renderOptions();
        optionsListEl.children[focusedIndex]?.scrollIntoView?.({ block: 'nearest' });
      } else if (e.key === 'ArrowUp') {
        if (!visibleOptions.length) return;
        e.preventDefault();
        focusedIndex = (focusedIndex - 1 + visibleOptions.length) % visibleOptions.length;
        renderOptions();
        optionsListEl.children[focusedIndex]?.scrollIntoView?.({ block: 'nearest' });
      } else if (e.key === 'Enter' || e.key === ' ') {
        if (!visibleOptions.length) return;
        e.preventDefault();
        const target = visibleOptions[focusedIndex] || visibleOptions[0];
        if (target && !(target.disabled && !target.isCurrent)) {
          selectOption(target);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        const prevAnchor = activeConfig?.anchorEl;
        close();
        prevAnchor?.focus?.();
      }
    }

    function open(config = {}) {
      if (!config?.anchorEl) return false;
      // Toggle off when clicking the exact same anchor while already open
      if (isOpen && activeConfig?.anchorEl === config.anchorEl) {
        close();
        return false;
      }
      if (isOpen) {
        syncActiveAnchorClass(false);
        clearCustomSlots();
      }

      activeConfig = { ...config };
      isOpen = true;
      const mode =
        activeConfig.mode === 'add'
          ? 'add'
          : activeConfig.mode === 'inspect'
            ? 'inspect'
            : 'replace';

      const title = String(activeConfig.title || '');
      patchText(headerTitleEl, title);
      patchAttr(headerEl, 'hidden', !title);

      const hasBefore = appendSlotContent(beforeSlotEl, activeConfig.beforeContent);
      const hasAfter = appendSlotContent(afterSlotEl, activeConfig.afterContent);
      patchAttr(beforeSlotEl, 'hidden', !hasBefore);
      patchAttr(afterSlotEl, 'hidden', !hasAfter);
      activeCloseCleanup =
        typeof activeConfig.onCloseCleanup === 'function' ? activeConfig.onCloseCleanup : null;

      const showRemove =
        (mode === 'replace' || mode === 'inspect') && typeof activeConfig.onRemove === 'function';
      const canRemove = activeConfig.canRemove !== false;
      patchAttr(footerEl, 'hidden', !showRemove);
      if (showRemove) {
        patchText(removeLabelEl, activeConfig.removeLabel || t('settings.slot.remove'));
        const hint = !canRemove ? String(activeConfig.minRemoveHint || '') : '';
        patchText(removeMetaEl, hint);
        patchAttr(removeMetaEl, 'hidden', !hint);
        patchAttr(removeBtn, 'disabled', !canRemove);
        patchAttr(removeBtn, 'aria-disabled', !canRemove ? 'true' : null);
        patchClasses(removeBtn, { 'is-disabled': !canRemove });
      }

      focusedIndex = -1;
      renderOptions();
      if (mode === 'replace' && activeConfig.currentValue != null && visibleOptions.length > 0) {
        focusedIndex = Math.max(
          0,
          visibleOptions.findIndex((o) => o.value === activeConfig.currentValue)
        );
        renderOptions();
      } else if (visibleOptions.length > 0) {
        focusedIndex = 0;
        renderOptions();
      }

      patchAttr(menuEl, 'data-menu-mode', mode);
      patchAttr(menuEl, 'hidden', false);
      patchClasses(menuEl, {
        'is-open': true,
        'is-wide-menu': Boolean(activeConfig.wide || hasBefore || hasAfter),
      });
      syncActiveAnchorClass(true);
      setGlobalListeners(true);
      positionMenu();
      return true;
    }

    function close() {
      if (!isOpen) return;
      syncActiveAnchorClass(false);
      clearCustomSlots();
      isOpen = false;
      activeConfig = null;
      visibleOptions = [];
      focusedIndex = -1;
      patchAttr(menuEl, 'hidden', true);
      patchClasses(menuEl, { 'is-open': false, 'is-above': false, 'is-wide-menu': false });
      setGlobalListeners(false);
    }

    onCleanup(() => {
      close();
    });

    return {
      el: menuEl,
      refs: {
        menuEl,
        optionsListEl,
        beforeSlotEl,
        afterSlotEl,
        removeBtn,
        footerEl,
        headerEl,
      },
      methods: {
        open,
        close,
        refreshLayout: positionMenu,
        isOpen: () => isOpen,
        getAnchor: () => activeConfig?.anchorEl || null,
      },
    };
  },
});
