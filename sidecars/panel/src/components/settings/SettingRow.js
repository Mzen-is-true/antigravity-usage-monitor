/**
 * @fileoverview Shared settings row supporting stacked or horizontal inline label/control layout.
 */
import { h } from '../../core/domPatch.js';

export function SettingRow({
  label,
  control,
  subtitle = null,
  description = null,
  inline = false,
  wrapNarrow = false,
  hidden = false,
  className = '',
}) {
  if (inline) {
    const inlineClass = `settings-inline-row${wrapNarrow ? ' is-wrap-narrow' : ''}${subtitle ? ' has-subtitle' : ''}`;
    const leftNode = subtitle
      ? h('div', { className: 'settings-inline-info' }, [label, subtitle])
      : label;
    if (description) {
      return {
        el: h(
          'div',
          { className: ('form-row ' + className).trim(), ...(hidden ? { hidden: true } : {}) },
          [h('div', { className: inlineClass }, [leftNode, control]), description]
        ),
      };
    }
    return {
      el: h(
        'div',
        { className: (inlineClass + ' ' + className).trim(), ...(hidden ? { hidden: true } : {}) },
        [leftNode, control]
      ),
    };
  }
  return {
    el: h(
      'div',
      { className: ('form-row ' + className).trim(), ...(hidden ? { hidden: true } : {}) },
      [label, subtitle, control, description]
    ),
  };
}
