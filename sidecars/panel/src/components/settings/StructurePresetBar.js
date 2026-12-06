/**
 * @fileoverview Structure Layout Preset Bar (`StructurePresetBar.js`).
 * Displays built-in presets (`default_full`, `compact_focus`) and user-saved custom presets,
 * with one-click apply, inline save-as-preset naming, and delete controls.
 */

import { defineComponent } from '../../core/component.js';
import {
  h,
  patchAttr,
  patchClasses,
  patchKeyedList,
  patchText,
} from '../../core/domPatch.js';
import { i18nStore, t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import {
  BUILT_IN_STRUCTURE_PRESETS,
  MAX_CUSTOM_STRUCTURE_PRESETS,
} from '../../../shared/settings-normalization.mjs';

const BUILTIN_PRESET_LABEL_KEYS = Object.freeze({
  default_full: 'settings.str.presetDefaultFull',
  compact_focus: 'settings.str.presetCompactFocus',
});

export const StructurePresetBar = defineComponent({
  name: 'StructurePresetBar',
  setup({ getProps, onCleanup }) {
    let isSaving = false;

    const labelTextEl = h('span', { text: t('settings.str.presetLabel') });
    const labelEl = h('span', { className: 'structure-preset-label' }, [
      createSvgIcon('sparkles', { size: 12 }),
      labelTextEl,
    ]);
    const chipsHostEl = h('div', { className: 'structure-preset-left' });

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
      [createSvgIcon('plus', { size: 11 }), saveBtnLabelEl]
    );

    const nameInput = h('input', {
      type: 'text',
      className: 'structure-preset-input',
      maxlength: '32',
      placeholder: t('settings.str.presetNamePlaceholder'),
      onKeydown: (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commitSaveForm();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closeSaveForm();
        }
      },
    });

    const confirmBtn = h(
      'button',
      {
        type: 'button',
        className: 'structure-preset-chip is-active',
        title: t('settings.str.presetConfirmSave'),
        onClick: (e) => {
          e.stopPropagation();
          commitSaveForm();
        },
      },
      [createSvgIcon('check', { size: 11 })]
    );

    const cancelBtn = h(
      'button',
      {
        type: 'button',
        className: 'structure-preset-chip',
        title: t('ui.action.cancel'),
        onClick: (e) => {
          e.stopPropagation();
          closeSaveForm();
        },
      },
      [createSvgIcon('close', { size: 11 })]
    );

    const saveFormEl = h(
      'div',
      { className: 'structure-preset-save-form', hidden: true },
      [nameInput, confirmBtn, cancelBtn]
    );

    const saveWrapEl = h('div', { className: 'structure-preset-save-wrap' }, [saveBtn, saveFormEl]);
    const rootEl = h('div', { className: 'structure-preset-bar' }, [chipsHostEl, saveWrapEl]);

    function openSaveForm() {
      isSaving = true;
      nameInput.value = '';
      syncSaveControls();
      nameInput.focus?.();
    }

    function closeSaveForm() {
      isSaving = false;
      nameInput.value = '';
      syncSaveControls();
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
    }

    function syncView() {
      const props = getProps();
      const activeId = String(props.activePresetId || '');
      const customPresets = Array.isArray(props.customPresets) ? props.customPresets : [];

      patchText(labelTextEl, t('settings.str.presetLabel'));
      patchText(saveBtnLabelEl, t('settings.str.presetSaveBtn'));
      patchAttr(nameInput, 'placeholder', t('settings.str.presetNamePlaceholder'));
      patchAttr(confirmBtn, 'title', t('settings.str.presetConfirmSave'));
      patchAttr(cancelBtn, 'title', t('ui.action.cancel'));

      const allItems = [
        ...Object.entries(BUILT_IN_STRUCTURE_PRESETS).map(([id, snapshot]) => ({
          id,
          name: t(BUILTIN_PRESET_LABEL_KEYS[id] || 'settings.str.presetDefaultFull'),
          builtin: true,
          preset: { id, snapshot },
        })),
        ...customPresets.map((p) => ({
          id: p.id,
          name: p.name,
          builtin: false,
          preset: p,
        })),
      ];

      if (chipsHostEl.firstChild !== labelEl) {
        chipsHostEl.insertBefore(labelEl, chipsHostEl.firstChild);
      }

      // Mount chips into a dedicated inner wrapper so labelEl stays index 0 cleanly
      patchKeyedList(chipsContainerEl, allItems, {
        keyFn: (item) => item.id,
        sigFn: (item) => `${item.id}::${item.name}::${item.builtin}::${item.id === activeId}`,
        createRow: (item) => {
          const textSpan = h('span', { className: 'structure-preset-chip-text' });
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
            [createSvgIcon('close', { size: 10 })]
          );
          const chipBtn = h(
            'button',
            {
              type: 'button',
              className: 'structure-preset-chip',
              onClick: (e) => {
                e.stopPropagation();
                getProps().onApplyPreset?.(item.preset);
              },
            },
            [textSpan, delBtn]
          );
          return { el: chipBtn, refs: { textSpan, delBtn } };
        },
        updateRow: (refs, item, _idx, el) => {
          patchText(refs.textSpan, item.name);
          patchClasses(el, { 'is-active': item.id === activeId });
          patchAttr(el, 'data-preset-id', item.id);
          patchAttr(refs.delBtn, 'hidden', item.builtin);
          patchAttr(refs.delBtn, 'aria-label', t('settings.str.presetDeleteAria'));
        },
      });

      syncSaveControls();
    }

    const chipsContainerEl = h('div', { className: 'structure-preset-left' });
    chipsHostEl.appendChild(labelEl);
    chipsHostEl.appendChild(chipsContainerEl);

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => syncView(),
      { immediate: false }
    );
    onCleanup(unsubI18n);

    syncView();

    return {
      el: rootEl,
      refs: { saveBtn, nameInput, chipsContainerEl },
      onPropsChange: syncView,
    };
  },
});
