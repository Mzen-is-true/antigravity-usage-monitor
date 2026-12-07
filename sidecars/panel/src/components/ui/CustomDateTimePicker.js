/**
 * @fileoverview Bespoke CustomDateTimePicker calendar matrix, year/month switcher,
 * range-aware day ribbon, and precision hour/minute selector.
 * Replaces native <input type="datetime-local"> and emits Unix epoch ms.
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
import { formatCompactDateTime } from '../../core/formatters.js';
import { getEffectiveLocale, i18nStore, t } from '../../i18n/index.js';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';

const WEEKDAY_KEYS = [
  'ui.dt.wdayMon',
  'ui.dt.wdayTue',
  'ui.dt.wdayWed',
  'ui.dt.wdayThu',
  'ui.dt.wdayFri',
  'ui.dt.wdaySat',
  'ui.dt.wdaySun',
];

const QUICK_HOURS = Array.from({ length: 24 }, (_, i) => i);
const QUICK_MINUTES = Array.from({ length: 12 }, (_, i) => i * 5);

const monthLabelCache = new Map();

function getLocalizedMonthLabels(locale) {
  const key = String(locale || 'en-US');
  if (monthLabelCache.has(key)) return monthLabelCache.get(key);
  let labels = null;
  if (typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function') {
    try {
      const fmt = new Intl.DateTimeFormat([key], { month: 'short' });
      labels = Array.from({ length: 12 }, (_, m) => fmt.format(new Date(2026, m, 15)));
    } catch {
      labels = null;
    }
  }
  if (!labels || labels.length !== 12) {
    labels = Array.from({ length: 12 }, (_, m) => String(m + 1).padStart(2, '0'));
  }
  monthLabelCache.set(key, labels);
  return labels;
}

function pad2(n) {
  return String(Math.max(0, Math.floor(Number(n) || 0))).padStart(2, '0');
}

function toDayStamp(y, m, d) {
  return new Date(y, m, d).getTime();
}

function dateMsToDayStamp(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return null;
  const d = new Date(num);
  return toDayStamp(d.getFullYear(), d.getMonth(), d.getDate());
}

function buildCalendarDays(viewYear, viewMonth, selectedDate, rangeInfo = {}) {
  const firstDay = new Date(viewYear, viewMonth, 1);
  // Convert Sunday=0..Saturday=6 into Monday=0..Sunday=6
  const startOffset = (firstDay.getDay() + 6) % 7;
  const now = new Date();
  const todayStamp = toDayStamp(now.getFullYear(), now.getMonth(), now.getDate());
  const selectedStamp = selectedDate
    ? toDayStamp(selectedDate.getFullYear(), selectedDate.getMonth(), selectedDate.getDate())
    : null;

  const { rangeMinStamp = null, rangeMaxStamp = null, peerStamp = null, hoverMinStamp = null, hoverMaxStamp = null } =
    rangeInfo;
  const hasRange = rangeMinStamp !== null && rangeMaxStamp !== null;
  const hasHoverRange = hoverMinStamp !== null && hoverMaxStamp !== null;

  const cells = [];
  for (let i = 0; i < 42; i++) {
    const cellDate = new Date(viewYear, viewMonth, 1 - startOffset + i);
    const y = cellDate.getFullYear();
    const m = cellDate.getMonth();
    const d = cellDate.getDate();
    const stamp = toDayStamp(y, m, d);
    const isCurrentMonth = m === viewMonth;
    const isSelected = selectedStamp !== null && stamp === selectedStamp;
    const isToday = stamp === todayStamp;
    const isRangeStart = hasRange && stamp === rangeMinStamp;
    const isRangeEnd = hasRange && stamp === rangeMaxStamp;
    const isInRange = hasRange && stamp > rangeMinStamp && stamp < rangeMaxStamp;
    const isRangePeer = peerStamp !== null && stamp === peerStamp && !isSelected;
    const isHoverInRange =
      hasHoverRange && stamp >= hoverMinStamp && stamp <= hoverMaxStamp && !isSelected;

    cells.push({
      key: `${y}-${m}-${d}`,
      year: y,
      month: m,
      day: d,
      stamp,
      isCurrentMonth,
      isSelected,
      isToday,
      isRangeStart,
      isRangeEnd,
      isRangeSingle: isRangeStart && isRangeEnd,
      isInRange,
      isRangePeer,
      isHoverInRange,
    });
  }
  return cells;
}

export const CustomDateTimePicker = defineComponent({
  name: 'CustomDateTimePicker',
  setup({ getProps, setProps, emit, onCleanup }) {
    let isOpen = false;
    let panelMode = 'calendar'; // 'calendar' | 'month'
    let timeDrawerOpen = false;
    let hoveredDayStamp = null;
    const initialDate = new Date(getProps().modelValue || Date.now());
    let viewYear = initialDate.getFullYear();
    let viewMonth = initialDate.getMonth();

    const triggerIcon = createSvgIcon('calendar', { size: 13, className: 'dt-trigger-icon' });
    const triggerText = h('span', { className: 'dt-trigger-text text-mono' });
    const triggerChevron = createSvgIcon('chevron-down', { size: 12, className: 'dt-trigger-chevron' });
    const triggerBtn = h(
      'button',
      {
        type: 'button',
        className: 'dt-trigger',
        'aria-expanded': 'false',
        'aria-haspopup': 'dialog',
        onClick: (e) => {
          e.stopPropagation();
          togglePopover(!isOpen);
        },
        onKeydown: (e) => {
          if (e.key === 'Escape' && isOpen) {
            e.preventDefault();
            togglePopover(false);
          } else if ((e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') && !isOpen) {
            e.preventDefault();
            togglePopover(true);
          }
        },
      },
      [triggerIcon, triggerText, triggerChevron]
    );

    const monthTitleText = h('span', { className: 'text-mono' });
    const monthToggleChevron = createSvgIcon('chevron-down', { size: 11, className: 'dt-month-chevron' });
    const monthToggleBtn = h(
      'button',
      {
        type: 'button',
        className: 'dt-month-toggle',
        'aria-label': t('ui.dt.toggleMonthView'),
        'aria-pressed': 'false',
        onClick: (e) => {
          e.stopPropagation();
          panelMode = panelMode === 'month' ? 'calendar' : 'month';
          hoveredDayStamp = null;
          renderCalendar();
          positionPopover();
        },
      },
      [monthTitleText, monthToggleChevron]
    );

    const prevYearBtn = h(
      'button',
      {
        type: 'button',
        className: 'icon-btn dt-nav-btn',
        'aria-label': t('ui.dt.prevYear'),
        onClick: (e) => {
          e.stopPropagation();
          viewYear -= 1;
          hoveredDayStamp = null;
          renderCalendar();
        },
      },
      [createSvgIcon('chevrons-left', { size: 12 })]
    );

    const prevMonthBtn = h(
      'button',
      {
        type: 'button',
        className: 'icon-btn dt-nav-btn',
        'aria-label': t('ui.dt.prevMonth'),
        onClick: (e) => {
          e.stopPropagation();
          if (panelMode === 'month') {
            viewYear -= 1;
          } else {
            viewMonth -= 1;
            if (viewMonth < 0) {
              viewMonth = 11;
              viewYear -= 1;
            }
          }
          hoveredDayStamp = null;
          renderCalendar();
        },
      },
      [createSvgIcon('chevron-left', { size: 12 })]
    );

    const nextMonthBtn = h(
      'button',
      {
        type: 'button',
        className: 'icon-btn dt-nav-btn',
        'aria-label': t('ui.dt.nextMonth'),
        onClick: (e) => {
          e.stopPropagation();
          if (panelMode === 'month') {
            viewYear += 1;
          } else {
            viewMonth += 1;
            if (viewMonth > 11) {
              viewMonth = 0;
              viewYear += 1;
            }
          }
          hoveredDayStamp = null;
          renderCalendar();
        },
      },
      [createSvgIcon('chevron-right', { size: 12 })]
    );

    const nextYearBtn = h(
      'button',
      {
        type: 'button',
        className: 'icon-btn dt-nav-btn',
        'aria-label': t('ui.dt.nextYear'),
        onClick: (e) => {
          e.stopPropagation();
          viewYear += 1;
          hoveredDayStamp = null;
          renderCalendar();
        },
      },
      [createSvgIcon('chevrons-right', { size: 12 })]
    );

    const navBar = h('div', { className: 'dt-nav' }, [
      h('div', { className: 'dt-nav-group' }, [prevYearBtn, prevMonthBtn]),
      monthToggleBtn,
      h('div', { className: 'dt-nav-group' }, [nextMonthBtn, nextYearBtn]),
    ]);

    const weekdaySpans = WEEKDAY_KEYS.map((key) =>
      h('span', { className: 'dt-weekday', text: t(key) })
    );
    const weekdayRow = h('div', { className: 'dt-weekdays' }, weekdaySpans);

    const daysGrid = h('div', {
      className: 'dt-days',
      role: 'grid',
      onMouseleave: () => {
        if (hoveredDayStamp !== null) {
          hoveredDayStamp = null;
          renderCalendar();
        }
      },
      onKeydown: (e) => {
        const stepMap = {
          ArrowLeft: -1,
          ArrowRight: 1,
          ArrowUp: -7,
          ArrowDown: 7,
        };
        const delta = stepMap[e.key];
        if (!delta) return;
        e.preventDefault();
        const cur = new Date(getProps().modelValue || Date.now());
        cur.setDate(cur.getDate() + delta);
        commitDateMs(cur.getTime());
      },
    });

    const calendarBody = h('div', { className: 'dt-calendar-body' }, [weekdayRow, daysGrid]);

    const monthButtons = Array.from({ length: 12 }, (_, mIdx) =>
      h('button', {
        type: 'button',
        className: 'dt-month-cell',
        'data-month': String(mIdx),
        onClick: (e) => {
          e.stopPropagation();
          viewMonth = mIdx;
          panelMode = 'calendar';
          renderCalendar();
          positionPopover();
        },
      })
    );
    const monthGrid = h('div', { className: 'dt-month-grid', hidden: true }, monthButtons);

    function commitDateMs(nextMs) {
      const normalized = Number(nextMs);
      if (!Number.isFinite(normalized) || normalized <= 0) return;
      const d = new Date(normalized);
      viewYear = d.getFullYear();
      viewMonth = d.getMonth();
      setProps({ modelValue: normalized });
      emit('update:modelValue', normalized);
    }

    function setTimeParts(hours, minutes) {
      const cur = new Date(getProps().modelValue || Date.now());
      const nextH = Math.min(23, Math.max(0, Math.floor(Number(hours) || 0)));
      const nextM = Math.min(59, Math.max(0, Math.floor(Number(minutes) || 0)));
      cur.setHours(nextH, nextM, 0, 0);
      commitDateMs(cur.getTime());
    }

    function stepTimePart(part, delta) {
      const cur = new Date(getProps().modelValue || Date.now());
      if (part === 'hour') {
        const nextH = (cur.getHours() + delta + 24) % 24;
        cur.setHours(nextH, cur.getMinutes(), 0, 0);
      } else {
        const nextM = (cur.getMinutes() + delta + 60) % 60;
        cur.setHours(cur.getHours(), nextM, 0, 0);
      }
      commitDateMs(cur.getTime());
    }

    function parseAndCommitTimeInput(part, rawText, { clampPartial = false } = {}) {
      const digits = String(rawText ?? '').replace(/\D/g, '').slice(0, 2);
      if (!digits) {
        if (clampPartial) syncTimeInputs();
        return false;
      }
      const num = Number(digits);
      if (!Number.isFinite(num)) return false;
      const cur = new Date(getProps().modelValue || Date.now());
      if (part === 'hour') {
        const clamped = Math.min(23, Math.max(0, num));
        if (digits.length === 2 || clampPartial) {
          cur.setHours(clamped, cur.getMinutes(), 0, 0);
          commitDateMs(cur.getTime());
          return digits.length === 2;
        }
      } else {
        const clamped = Math.min(59, Math.max(0, num));
        if (digits.length === 2 || clampPartial) {
          cur.setHours(cur.getHours(), clamped, 0, 0);
          commitDateMs(cur.getTime());
          return digits.length === 2;
        }
      }
      return false;
    }

    const hourInput = h('input', {
      type: 'text',
      inputMode: 'numeric',
      maxLength: 2,
      className: 'dt-time-input is-hour text-mono',
      'aria-label': t('ui.dt.hourAria'),
      value: '00',
      onFocus: (e) => e.target?.select?.(),
      onClick: (e) => e.stopPropagation(),
      onInput: (e) => {
        const digits = String(e.target?.value || '').replace(/\D/g, '').slice(0, 2);
        if (e.target && e.target.value !== digits) e.target.value = digits;
        if (digits.length === 2) {
          parseAndCommitTimeInput('hour', digits);
          minInput.focus?.();
          minInput.select?.();
        }
      },
      onBlur: () => {
        parseAndCommitTimeInput('hour', hourInput.value, { clampPartial: true });
        syncTimeInputs();
      },
      onKeydown: (e) => {
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          stepTimePart('hour', 1);
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          stepTimePart('hour', -1);
        } else if (e.key === 'ArrowRight' || e.key === ':') {
          e.preventDefault();
          parseAndCommitTimeInput('hour', hourInput.value, { clampPartial: true });
          minInput.focus?.();
          minInput.select?.();
        } else if (e.key === 'Enter') {
          e.preventDefault();
          parseAndCommitTimeInput('hour', hourInput.value, { clampPartial: true });
          confirmAndClose();
        }
      },
    });

    const minInput = h('input', {
      type: 'text',
      inputMode: 'numeric',
      maxLength: 2,
      className: 'dt-time-input is-minute text-mono',
      'aria-label': t('ui.dt.minuteAria'),
      value: '00',
      onFocus: (e) => e.target?.select?.(),
      onClick: (e) => e.stopPropagation(),
      onInput: (e) => {
        const digits = String(e.target?.value || '').replace(/\D/g, '').slice(0, 2);
        if (e.target && e.target.value !== digits) e.target.value = digits;
        if (digits.length === 2) {
          parseAndCommitTimeInput('minute', digits);
        }
      },
      onBlur: () => {
        parseAndCommitTimeInput('minute', minInput.value, { clampPartial: true });
        syncTimeInputs();
      },
      onKeydown: (e) => {
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          stepTimePart('minute', e.shiftKey ? 5 : 1);
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          stepTimePart('minute', e.shiftKey ? -5 : -1);
        } else if (e.key === 'ArrowLeft' && (minInput.selectionStart || 0) === 0) {
          e.preventDefault();
          hourInput.focus?.();
          hourInput.select?.();
        } else if (e.key === 'Enter') {
          e.preventDefault();
          parseAndCommitTimeInput('minute', minInput.value, { clampPartial: true });
          confirmAndClose();
        }
      },
    });

    const handleHourWheel = (e) => {
      e.preventDefault();
      stepTimePart('hour', e.deltaY < 0 ? 1 : -1);
    };
    const handleMinWheel = (e) => {
      e.preventDefault();
      const step = e.shiftKey ? 5 : 1;
      stepTimePart('minute', e.deltaY < 0 ? step : -step);
    };
    hourInput.addEventListener?.('wheel', handleHourWheel, { passive: false });
    minInput.addEventListener?.('wheel', handleMinWheel, { passive: false });
    onCleanup(() => {
      hourInput.removeEventListener?.('wheel', handleHourWheel);
      minInput.removeEventListener?.('wheel', handleMinWheel);
    });

    const timeDrawerToggleChevron = createSvgIcon('chevron-down', { size: 11 });
    const timeDrawerToggleBtn = h(
      'button',
      {
        type: 'button',
        className: 'dt-time-grid-toggle',
        'aria-label': t('ui.dt.toggleTimeGrid'),
        'aria-expanded': 'false',
        onClick: (e) => {
          e.stopPropagation();
          timeDrawerOpen = !timeDrawerOpen;
          syncTimeDrawer();
          positionPopover();
        },
      },
      [timeDrawerToggleChevron]
    );

    const hoursHeadingEl = h('span', {
      className: 'dt-time-grid-heading',
      text: t('ui.dt.hoursHeading'),
    });
    const hourGridBtns = QUICK_HOURS.map((hr) =>
      h('button', {
        type: 'button',
        className: 'dt-time-chip text-mono',
        'data-hour': String(hr),
        text: pad2(hr),
        onClick: (e) => {
          e.stopPropagation();
          const cur = new Date(getProps().modelValue || Date.now());
          setTimeParts(hr, cur.getMinutes());
        },
      })
    );

    const minutesHeadingEl = h('span', {
      className: 'dt-time-grid-heading',
      text: t('ui.dt.minutesHeading'),
    });
    const minGridBtns = QUICK_MINUTES.map((min) =>
      h('button', {
        type: 'button',
        className: 'dt-time-chip text-mono',
        'data-minute': String(min),
        text: pad2(min),
        onClick: (e) => {
          e.stopPropagation();
          const cur = new Date(getProps().modelValue || Date.now());
          setTimeParts(cur.getHours(), min);
        },
      })
    );

    const timeDrawerEl = h('div', { className: 'dt-time-drawer', hidden: true }, [
      h('div', { className: 'dt-time-grid-section' }, [
        hoursHeadingEl,
        h('div', { className: 'dt-time-grid is-hours' }, hourGridBtns),
      ]),
      h('div', { className: 'dt-time-grid-section' }, [
        minutesHeadingEl,
        h('div', { className: 'dt-time-grid is-minutes' }, minGridBtns),
      ]),
    ]);

    const hourMinLabelEl = h('span', { className: 'text-muted', text: t('ui.dt.hourMinute') });
    const timeRow = h('div', { className: 'dt-time-row' }, [
      h('span', { className: 'dt-time-label' }, [
        createSvgIcon('clock', { size: 12, className: 'dt-time-icon' }),
        hourMinLabelEl,
      ]),
      h('div', { className: 'dt-time-controls' }, [
        h('div', { className: 'dt-time-pill' }, [
          hourInput,
          h('span', { className: 'dt-time-colon', text: ':' }),
          minInput,
        ]),
        timeDrawerToggleBtn,
      ]),
    ]);

    const todayBtn = h('button', {
      type: 'button',
      className: 'dt-quick-btn',
      text: t('ui.dt.today'),
      onClick: (e) => {
        e.stopPropagation();
        const now = new Date();
        const cur = new Date(getProps().modelValue || Date.now());
        cur.setFullYear(now.getFullYear(), now.getMonth(), now.getDate());
        panelMode = 'calendar';
        commitDateMs(cur.getTime());
      },
    });
    const startOfDayBtn = h('button', {
      type: 'button',
      className: 'dt-quick-btn text-mono',
      text: '00:00',
      onClick: (e) => {
        e.stopPropagation();
        setTimeParts(0, 0);
      },
    });
    const endOfDayBtn = h('button', {
      type: 'button',
      className: 'dt-quick-btn text-mono',
      text: '23:59',
      onClick: (e) => {
        e.stopPropagation();
        setTimeParts(23, 59);
      },
    });
    const nowBtn = h('button', {
      type: 'button',
      className: 'dt-quick-btn',
      text: t('ui.dt.now'),
      onClick: (e) => {
        e.stopPropagation();
        const now = new Date();
        now.setSeconds(0, 0);
        panelMode = 'calendar';
        commitDateMs(now.getTime());
      },
    });
    const confirmBtn = h('button', {
      type: 'button',
      className: 'dt-confirm-btn',
      text: t('ui.dt.confirm'),
      onClick: (e) => {
        e.stopPropagation();
        confirmAndClose();
      },
    });

    const footerRow = h('div', { className: 'dt-footer' }, [
      h('div', { className: 'dt-quick-group' }, [todayBtn, startOfDayBtn, endOfDayBtn, nowBtn]),
      confirmBtn,
    ]);

    const popoverEl = h(
      'div',
      {
        className: 'dt-popover',
        role: 'dialog',
        hidden: true,
        onClick: (e) => e.stopPropagation(),
        onKeydown: (e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            togglePopover(false);
            triggerBtn.focus?.();
          }
        },
      },
      [navBar, calendarBody, monthGrid, timeRow, timeDrawerEl, footerRow]
    );

    const rootEl = h('div', { className: 'datetime-picker' }, [triggerBtn, popoverEl]);

    function confirmAndClose() {
      const curMs = Number(getProps().modelValue || Date.now());
      togglePopover(false);
      if (typeof getProps().onConfirm === 'function') {
        getProps().onConfirm(curMs);
      }
      emit('confirm', curMs);
    }

    function positionPopover() {
      if (!isOpen) return;
      positionAnchoredPopup(rootEl, triggerBtn, popoverEl, {
        margin: 6,
        gap: 4,
        maxHeight: 0,
        minFlipSpace: 310,
      });
    }

    let boundReposition = false;
    function handleViewportChange() {
      if (!isOpen) return;
      positionPopover();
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

    function togglePopover(nextOpen) {
      isOpen = Boolean(nextOpen);
      patchClasses(rootEl, { 'is-open': isOpen });
      patchAttr(popoverEl, 'hidden', !isOpen);
      patchAttr(triggerBtn, 'aria-expanded', isOpen ? 'true' : 'false');
      patchSvgIcon(triggerChevron, isOpen ? 'chevron-up' : 'chevron-down');
      setRepositionListeners(isOpen);
      if (isOpen) {
        panelMode = 'calendar';
        timeDrawerOpen = false;
        hoveredDayStamp = null;
        const cur = new Date(getProps().modelValue || Date.now());
        viewYear = cur.getFullYear();
        viewMonth = cur.getMonth();
        syncTimeDrawer();
        renderCalendar();
        positionPopover();
      }
    }

    function selectDay(cell) {
      const cur = new Date(getProps().modelValue || Date.now());
      cur.setFullYear(cell.year, cell.month, cell.day);
      hoveredDayStamp = null;
      commitDateMs(cur.getTime());
    }

    function syncTimeInputs() {
      const cur = new Date(getProps().modelValue || Date.now());
      const hh = pad2(cur.getHours());
      const mm = pad2(cur.getMinutes());
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      if (activeEl !== hourInput && hourInput.value !== hh) {
        hourInput.value = hh;
      }
      if (activeEl !== minInput && minInput.value !== mm) {
        minInput.value = mm;
      }
    }

    function syncTimeDrawer() {
      patchAttr(timeDrawerEl, 'hidden', !timeDrawerOpen);
      patchAttr(timeDrawerToggleBtn, 'aria-expanded', timeDrawerOpen ? 'true' : 'false');
      patchClasses(timeDrawerToggleBtn, { 'is-active': timeDrawerOpen });
      patchSvgIcon(timeDrawerToggleChevron, timeDrawerOpen ? 'chevron-up' : 'chevron-down');
      if (!timeDrawerOpen) return;
      const cur = new Date(getProps().modelValue || Date.now());
      const curH = cur.getHours();
      const curM = cur.getMinutes();
      for (let i = 0; i < hourGridBtns.length; i += 1) {
        patchClasses(hourGridBtns[i], { 'is-active': QUICK_HOURS[i] === curH });
      }
      for (let i = 0; i < minGridBtns.length; i += 1) {
        patchClasses(minGridBtns[i], { 'is-active': QUICK_MINUTES[i] === curM });
      }
    }

    function resolveRangeInfo() {
      const { rangeStartMs, rangeEndMs, rangeRole } = getProps();
      const sStamp = dateMsToDayStamp(rangeStartMs);
      const eStamp = dateMsToDayStamp(rangeEndMs);
      let rangeMinStamp = null;
      let rangeMaxStamp = null;
      let peerStamp = null;
      if (sStamp !== null && eStamp !== null) {
        rangeMinStamp = Math.min(sStamp, eStamp);
        rangeMaxStamp = Math.max(sStamp, eStamp);
        if (rangeRole === 'start') peerStamp = eStamp;
        else if (rangeRole === 'end') peerStamp = sStamp;
      }
      let hoverMinStamp = null;
      let hoverMaxStamp = null;
      if (hoveredDayStamp !== null && peerStamp !== null) {
        hoverMinStamp = Math.min(hoveredDayStamp, peerStamp);
        hoverMaxStamp = Math.max(hoveredDayStamp, peerStamp);
      }
      return { rangeMinStamp, rangeMaxStamp, peerStamp, hoverMinStamp, hoverMaxStamp };
    }

    function renderMonthGrid(selectedDate) {
      const labels = getLocalizedMonthLabels(getEffectiveLocale());
      const selYear = selectedDate.getFullYear();
      const selMonth = selectedDate.getMonth();
      const now = new Date();
      const nowYear = now.getFullYear();
      const nowMonth = now.getMonth();
      for (let i = 0; i < monthButtons.length; i += 1) {
        const btn = monthButtons[i];
        patchText(btn, labels[i]);
        patchClasses(btn, {
          'is-active': viewYear === selYear && i === selMonth,
          'is-viewing': i === viewMonth,
          'is-today': viewYear === nowYear && i === nowMonth,
        });
      }
    }

    function renderCalendar() {
      const cur = new Date(getProps().modelValue || Date.now());
      const isMonthMode = panelMode === 'month';
      patchText(monthTitleText, isMonthMode ? String(viewYear) : `${viewYear}-${pad2(viewMonth + 1)}`);
      patchAttr(monthToggleBtn, 'aria-pressed', isMonthMode ? 'true' : 'false');
      patchClasses(monthToggleBtn, { 'is-active': isMonthMode });
      patchSvgIcon(monthToggleChevron, isMonthMode ? 'chevron-up' : 'chevron-down');
      patchAttr(calendarBody, 'hidden', isMonthMode);
      patchAttr(monthGrid, 'hidden', !isMonthMode);

      syncTimeInputs();
      if (timeDrawerOpen) syncTimeDrawer();

      if (isMonthMode) {
        renderMonthGrid(cur);
        return;
      }

      const rangeInfo = resolveRangeInfo();
      const cells = buildCalendarDays(viewYear, viewMonth, cur, rangeInfo);
      patchKeyedList(daysGrid, cells, {
        keyFn: (c) => c.key,
        sigFn: (c) =>
          `${c.key}:${c.isCurrentMonth}:${c.isSelected}:${c.isToday}:${c.isRangeStart}:${c.isRangeEnd}:${c.isRangeSingle}:${c.isInRange}:${c.isRangePeer}:${c.isHoverInRange}`,
        createRow: (cell) => {
          const btn = h('button', {
            type: 'button',
            className: 'dt-day',
            onClick: (e) => {
              e.stopPropagation();
              selectDay(cell);
            },
            onMouseenter: () => {
              const { rangeStartMs, rangeEndMs, rangeRole } = getProps();
              if ((rangeRole === 'start' || rangeRole === 'end') && rangeStartMs && rangeEndMs) {
                if (hoveredDayStamp !== cell.stamp) {
                  hoveredDayStamp = cell.stamp;
                  renderCalendar();
                }
              }
            },
          });
          return { el: btn, refs: {} };
        },
        updateRow: (_refs, cell, _idx, el) => {
          patchText(el, cell.day);
          patchClasses(el, {
            'is-selected': cell.isSelected,
            'is-outside': !cell.isCurrentMonth,
            'is-today': cell.isToday,
            'is-range-start': cell.isRangeStart,
            'is-range-end': cell.isRangeEnd,
            'is-range-single': cell.isRangeSingle,
            'is-in-range': cell.isInRange,
            'is-range-peer': cell.isRangePeer,
            'is-hover-in-range': cell.isHoverInRange,
          });
          patchAttr(el, 'data-date-key', cell.key);
          patchAttr(el, 'aria-selected', cell.isSelected ? 'true' : 'false');
        },
      });
    }

    function syncDisplay() {
      const ms = Number(getProps().modelValue || Date.now());
      patchText(triggerText, formatCompactDateTime(ms));
      syncTimeInputs();
      if (isOpen) {
        renderCalendar();
      }
    }

    const handleDocClick = (e) => {
      if (isOpen && !isEventInside(e, rootEl)) {
        togglePopover(false);
      }
    };

    const handleDocKeydown = (e) => {
      if (isOpen && e.key === 'Escape') {
        e.preventDefault();
        togglePopover(false);
        triggerBtn.focus?.();
      }
    };

    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('click', handleDocClick, true);
      document.addEventListener('keydown', handleDocKeydown);
      onCleanup(() => {
        setRepositionListeners(false);
        document.removeEventListener('click', handleDocClick, true);
        document.removeEventListener('keydown', handleDocKeydown);
      });
    } else {
      onCleanup(() => setRepositionListeners(false));
    }

    function syncI18nLabels() {
      patchAttr(prevYearBtn, 'aria-label', t('ui.dt.prevYear'));
      patchAttr(nextYearBtn, 'aria-label', t('ui.dt.nextYear'));
      patchAttr(prevMonthBtn, 'aria-label', t('ui.dt.prevMonth'));
      patchAttr(nextMonthBtn, 'aria-label', t('ui.dt.nextMonth'));
      patchAttr(monthToggleBtn, 'aria-label', t('ui.dt.toggleMonthView'));
      patchAttr(hourInput, 'aria-label', t('ui.dt.hourAria'));
      patchAttr(minInput, 'aria-label', t('ui.dt.minuteAria'));
      patchAttr(timeDrawerToggleBtn, 'aria-label', t('ui.dt.toggleTimeGrid'));
      patchText(hourMinLabelEl, t('ui.dt.hourMinute'));
      patchText(hoursHeadingEl, t('ui.dt.hoursHeading'));
      patchText(minutesHeadingEl, t('ui.dt.minutesHeading'));
      patchText(todayBtn, t('ui.dt.today'));
      patchText(nowBtn, t('ui.dt.now'));
      patchText(confirmBtn, t('ui.dt.confirm'));
      for (let i = 0; i < WEEKDAY_KEYS.length; i += 1) {
        patchText(weekdaySpans[i], t(WEEKDAY_KEYS[i]));
      }
    }

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => {
        syncI18nLabels();
        syncDisplay();
      },
      { immediate: false }
    );
    onCleanup(unsubI18n);

    syncDisplay();

    return {
      el: rootEl,
      refs: {
        triggerBtn,
        triggerText,
        popoverEl,
        daysGrid,
        monthGrid,
        monthToggleBtn,
        hourInput,
        minInput,
        timeDrawerEl,
        todayBtn,
        startOfDayBtn,
        endOfDayBtn,
        nowBtn,
        confirmBtn,
      },
      onPropsChange: syncDisplay,
      methods: {
        open: () => togglePopover(true),
        close: () => togglePopover(false),
      },
    };
  },
});
