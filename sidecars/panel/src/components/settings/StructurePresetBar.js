/**
 * @fileoverview Structure Layout Preset Dropdown (`StructurePresetBar.js`).
 * Renders as a compact pill dropdown inside SettingsGeneralTab's Appearance card,
 * matching CustomSelect rows while supporting one-click preset apply, inline
 * save-as-preset naming, custom preset deletion, and auto-matched active state.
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
import { positionAnchoredPopup } from '../../core/geometry.js';
import { i18nStore, t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import {
  BUILT_IN_STRUCTURE_PRESETS,
  MAX_CUSTOM_STRUCTURE_PRESETS,
  normalizeStructurePresetSnapshot,
} from '../../../shared/settings-normalization.mjs';

const BUILTIN_PRESET_LABEL_KEYS = Object.freeze({
  default_full: 'settings.str.presetDefaultFull',
  compact_focus: 'settings.str.presetCompactFocus',
});

const BUILTIN_PRESET_SIGNATURES = Object.freeze(
  Object.entries(BUILT_IN_STRUCTURE_PRESETS).map(([id, snapshot]) => ({
    id,
    sig: JSON.stringify(snapshot),
  }))
);

/**
 * Resolves which built-in or custom preset matches the current settings snapshot.
 * Returns `''` when the user has customized structure settings away from all presets.
 */
export function resolveMatchingStructurePresetId(settings, customPresets = [], preferredId = '') {
  if (!settings || typeof settings !== 'object') return '';
  const currentSig = JSON.stringify(normalizeStructurePresetSnapshot(settings));
  const customs = Array.isArray(customPresets) ? customPresets : [];

  if (preferredId) {
    const prefBuiltin = BUILTIN_PRESET_SIGNATURES.find((b) => b.id === preferredId);
    if (prefBuiltin && prefBuiltin.sig === currentSig) return prefBuiltin.id;
    const prefCustom = customs.find((p) => p?.id === preferredId);
    if (prefCustom && JSON.stringify(normalizeStructurePresetSnapshot(prefCustom.snapshot)) === currentSig) {
      return prefCustom.id;
    }
  }

  for (let i = 0; i < BUILTIN_PRESET_SIGNATURES.length; i += 1) {
    if (BUILTIN_PRESET_SIGNATURES[i].sig === currentSig) {
      return BUILTIN_PRESET_SIGNATURES[i].id;
    }
  }
  for (let i = 0; i < customs.length; i += 1) {
    const p = customs[i];
    if (p?.id && JSON.stringify(normalizeStructurePresetSnapshot(p.snapshot)) === currentSig) {
      return p.id;
    }
  }
  return '';
}

export const StructurePresetBar = defineComponent({
  name: 'StructurePresetBar',
  setup({ getProps, onCleanup }) {
    let isOpen = false;
    let isSaving = false;
    let boundReposition = false;

    const leadIcon = createSvgIcon('sparkles', { size: 13 });
    const triggerLabelEl = h('span', { className: 'select-label' });
    const chevronIcon = createSvgIcon('chevron-down', { size: 13 });

    const triggerBtn = h(
      'button',
      {
        type: 'button',
        className: 'select-trigger structure-preset-trigger',
        role: 'combobox',
        'aria-haspopup': 'listbox',
        'aria-expanded': 'false',
        'aria-label': t('settings.str.presetLabel'),
        onClick: (e) => {
          e.stopPropagation();
          toggleOpen(!isOpen);
        },
        onKeydown: (e) => {
          if (e.key === 'Escape' && isOpen) {
            e.preventDefault();
            toggleOpen(false);
          } else if ((e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') && !isOpen) {
            e.preventDefault();
            toggleOpen(true);
          }
        },
      },
      [leadIcon, triggerLabelEl, chevronIcon]
    );

    const chipsContainerEl = h('div', { className: 'select-options-list structure-preset-list' });

    const saveBtnLabelEl = h('span', { text: t('settings.str.presetSaveBtn') });
    const saveBtn = h(
      'button',
      {
        type: 'button',
        className: 'structure-preset-save-btn',
        onClick: (e) => {
          e.stopPropagation();
          openSaveForm();
        },
      },
      [createSvgIcon('plus', { size: 12 }), saveBtnLabelEl]
    );

    const nameInput = h('input', {
      type: 'text',
      className: 'structure-preset-input',
      maxlength: '32',
      placeholder: t('settings.str.presetNamePlaceholder'),
      onClick: (e) => e.stopPropagation(),
      onKeydown: (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commitSaveForm();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeSaveForm();
        }
      },
    });

    const confirmBtn = h(
      'button',
      {
        type: 'button',
        className: 'structure-preset-form-btn is-confirm',
        title: t('settings.str.presetConfirmSave'),
        'aria-label': t('settings.str.presetConfirmSave'),
        onClick: (e) => {
          e.stopPropagation();
          commitSaveForm();
        },
      },
      [createSvgIcon('check', { size: 12 })]
    );

    const cancelBtn = h(
      'button',
      {
        type: 'button',
        className: 'structure-preset-form-btn',
        title: t('ui.action.cancel'),
        'aria-label': t('ui.action.cancel'),
        onClick: (e) => {
          e.stopPropagation();
          closeSaveForm();
        },
      },
      [createSvgIcon('close', { size: 12 })]
    );

    const saveFormEl = h(
      'div',
      { className: 'structure-preset-save-form', hidden: true },
      [nameInput, confirmBtn, cancelBtn]
    );

    const saveWrapEl = h('div', { className: 'structure-preset-menu-footer' }, [saveBtn, saveFormEl]);

    const menuEl = h(
      'div',
      {
        className: 'select-menu structure-preset-menu',
        role: 'listbox',
        hidden: true,
        onMousedown: (e) => e.stopPropagation(),
      },
      [chipsContainerEl, saveWrapEl]
    );

    const rootEl = h('div', { className: 'structure-preset-select' }, [triggerBtn, menuEl]);

    function positionMenu() {
      if (!isOpen) return;
      positionAnchoredPopup(rootEl, triggerBtn, menuEl, {
        margin: 6,
        gap: 4,
        maxHeight: 268,
        minFlipSpace: 140,
      });
    }

    function handleViewportChange(e) {
      if (!isOpen) return;
      if (e?.type === 'scroll' && (e.target === menuEl || e.target === chipsContainerEl)) return;
      positionMenu();
    }

    function setRepositionListeners(active) {
      if (active === boundReposition) return;
      boundReposition = active;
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

    function handleOutsideMousedown(e) {
      if (!isOpen) return;
      if (!isEventInside(e, rootEl)) {
        toggleOpen(false);
      }
    }

    function handleGlobalKeydown(e) {
      if (!isOpen) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        toggleOpen(false);
        triggerBtn.focus?.();
      }
    }

    function toggleOpen(nextOpen) {
      const target = Boolean(nextOpen);
      if (target === isOpen) return;
      isOpen = target;
      patchClasses(rootEl, { 'is-open': isOpen });
      patchAttr(triggerBtn, 'aria-expanded', isOpen ? 'true' : 'false');
      patchAttr(menuEl, 'hidden', !isOpen);
      if (isOpen) {
        syncView();
        positionMenu();
        setRepositionListeners(true);
      } else {
        if (isSaving) closeSaveForm();
        setRepositionListeners(false);
      }
    }

    function openSaveForm() {
      isSaving = true;
      nameInput.value = '';
      syncSaveControls();
      if (isOpen) positionMenu();
      nameInput.focus?.();
    }

    function closeSaveForm() {
      isSaving = false;
      nameInput.value = '';
      syncSaveControls();
      if (isOpen) positionMenu();
    }

    function commitSaveForm() {
      const name = String(nameInput.value || '').trim();
      if (!name) {
        nameInput.focus?.();
        return;
      }
      const { onSavePreset } = getProps();
      closeSaveForm();
      onSavePreset?.(name);
    }

    function syncSaveControls() {
      const customPresets = Array.isArray(getProps().customPresets) ? getProps().customPresets : [];
      const canSaveMore = customPresets.length < MAX_CUSTOM_STRUCTURE_PRESETS;
      patchAttr(saveBtn, 'hidden', isSaving || !canSaveMore);
      patchAttr(saveFormEl, 'hidden', !isSaving);
      patchAttr(saveWrapEl, 'hidden', !isSaving && !canSaveMore);
    }

    function syncView() {
      const props = getProps();
      const activeId = String(props.activePresetId || '');
      const customPresets = Array.isArray(props.customPresets) ? props.customPresets : [];

      patchAttr(triggerBtn, 'aria-label', t('settings.str.presetLabel'));
      patchText(saveBtnLabelEl, t('settings.str.presetSaveBtn'));
      patchAttr(nameInput, 'placeholder', t('settings.str.presetNamePlaceholder'));
      patchAttr(confirmBtn, 'title', t('settings.str.presetConfirmSave'));
      patchAttr(confirmBtn, 'aria-label', t('settings.str.presetConfirmSave'));
      patchAttr(cancelBtn, 'title', t('ui.action.cancel'));
      patchAttr(cancelBtn, 'aria-label', t('ui.action.cancel'));

      const builtinEntries = Object.entries(BUILT_IN_STRUCTURE_PRESETS).map(([id, snapshot], idx, arr) => ({
        id,
        name: t(BUILTIN_PRESET_LABEL_KEYS[id] || 'settings.str.presetDefaultFull'),
        builtin: true,
        dividerAfter: customPresets.length > 0 && idx === arr.length - 1,
        preset: { id, snapshot },
      }));

      const customEntries = customPresets.map((p) => ({
        id: p.id,
        name: p.name,
        builtin: false,
        dividerAfter: false,
        preset: p,
      }));

      const allItems = [...builtinEntries, ...customEntries];
      const activeItem = allItems.find((item) => item.id === activeId);
      const triggerText = activeItem ? activeItem.name : t('cons.rangeCustom');
      patchText(triggerLabelEl, triggerText);
      patchAttr(triggerBtn, 'title', triggerText);

      patchKeyedList(chipsContainerEl, allItems, {
        keyFn: (item) => item.id,
        sigFn: (item) =>
          `${item.id}::${item.name}::${item.builtin}::${item.id === activeId}::${item.dividerAfter}`,
        createRow: (item) => {
          const textSpan = h('span', { className: 'select-option-text structure-preset-chip-text' });
          const checkIcon = createSvgIcon('check', {
            size: 12,
            className: 'structure-preset-option-check',
          });
          patchAttr(checkIcon, 'hidden', true);
          const delBtn = h(
            'button',
            {
              type: 'button',
              className: 'structure-preset-del',
              'aria-label': t('settings.str.presetDeleteAria'),
              hidden: true,
              onClick: (e) => {
                e.stopPropagation();
                getProps().onDeletePreset?.(item.id);
              },
            },
            [createSvgIcon('close', { size: 11 })]
          );
          const rightWrap = h('span', { className: 'structure-preset-option-actions' }, [
            checkIcon,
            delBtn,
          ]);
          const applyItem = () => {
            getProps().onApplyPreset?.(item.preset);
            toggleOpen(false);
          };
          const rowEl = h(
            'div',
            {
              className: 'select-option structure-preset-option structure-preset-chip',
              role: 'option',
              tabindex: '0',
              onClick: (e) => {
                e.stopPropagation();
                applyItem();
              },
              onKeydown: (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  e.stopPropagation();
                  applyItem();
                }
              },
            },
            [textSpan, rightWrap]
          );
          return { el: rowEl, refs: { textSpan, checkIcon, delBtn } };
        },
        updateRow: (refs, item, _idx, el) => {
          const isSelected = item.id === activeId;
          patchText(refs.textSpan, item.name);
          patchClasses(el, {
            'is-selected': isSelected,
            'is-active': isSelected,
            'has-divider': item.dividerAfter,
          });
          patchAttr(el, 'aria-selected', isSelected ? 'true' : 'false');
          patchAttr(el, 'data-preset-id', item.id);
          patchAttr(refs.checkIcon, 'hidden', !isSelected);
          patchAttr(refs.delBtn, 'hidden', item.builtin);
          patchAttr(refs.delBtn, 'aria-label', t('settings.str.presetDeleteAria'));
        },
      });

      syncSaveControls();
      if (isOpen) positionMenu();
    }

    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('mousedown', handleOutsideMousedown);
      document.addEventListener('keydown', handleGlobalKeydown);
    }

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => syncView(),
      { immediate: false }
    );
    onCleanup(() => {
      setRepositionListeners(false);
      if (typeof document !== 'undefined' && document.removeEventListener) {
        document.removeEventListener('mousedown', handleOutsideMousedown);
        document.removeEventListener('keydown', handleGlobalKeydown);
      }
      unsubI18n();
    });

    syncView();

    return {
      el: rootEl,
      refs: {
        triggerBtn,
        menuEl,
        saveBtn,
        nameInput,
        confirmBtn,
        cancelBtn,
        chipsContainerEl,
        open: () => toggleOpen(true),
        close: () => toggleOpen(false),
      },
      onPropsChange: syncView,
    };
  },
});
