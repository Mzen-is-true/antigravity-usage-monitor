import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  DEFAULT_QUOTA_DISPLAY_MODE,
  DEFAULT_QUOTA_RESET_TIME_FORMAT,
  QUOTA_DISPLAY_MODES,
  QUOTA_RESET_TIME_FORMATS,
  normalizeFullSettings,
  normalizeQuotaDisplayMode,
  normalizeQuotaResetTimeFormat,
} from '../backend/settings/schema.mjs';
import {
  buildExportableSettingsJson,
  parseImportedSettingsJson,
} from '../src/core/settingsBackup.js';
import { createMockDom } from './mock-dom.mjs';
import { SUPPORTED_LOCALES } from '../shared/settings-normalization.mjs';

test('quotaDisplayMode defaults to used, normalizes valid/invalid inputs, re-exports from config, and round-trips through backup', () => {
  assert.deepEqual([...QUOTA_DISPLAY_MODES], ['used', 'remaining']);
  assert.equal(DEFAULT_QUOTA_DISPLAY_MODE, 'used');
  assert.equal(normalizeQuotaDisplayMode(undefined), 'used');
  assert.equal(normalizeQuotaDisplayMode('invalid'), 'used');
  assert.equal(normalizeQuotaDisplayMode('remaining'), 'remaining');
  assert.equal(normalizeQuotaDisplayMode(' REMAINING '), 'remaining');

  const def = normalizeFullSettings({});
  assert.equal(def.quotaDisplayMode, 'used');

  const rem = normalizeFullSettings({ quotaDisplayMode: 'remaining' });
  assert.equal(rem.quotaDisplayMode, 'remaining');

  const exportedRem = buildExportableSettingsJson(rem);
  const parsedRem = parseImportedSettingsJson(exportedRem);
  assert.equal(parsedRem.ok, true);
  assert.equal(parsedRem.patch.quotaDisplayMode, 'remaining');

  const exportedUsed = buildExportableSettingsJson(def);
  const parsedUsed = parseImportedSettingsJson(exportedUsed);
  assert.equal(parsedUsed.ok, true);
  assert.equal(parsedUsed.patch.quotaDisplayMode, 'used');
});

test('QuotaPoolsWidget renders remaining percentage, remaining bar fill, warning tones, and legend across all supported locales', async () => {
  const { document } = createMockDom();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    addEventListener() {},
    removeEventListener() {},
    location: { origin: 'http://127.0.0.1:0', href: 'http://127.0.0.1:0/' },
  };

  try {
    const [{ setI18nLanguage, t }, { QuotaPoolsWidget }] = await Promise.all([
      import('../src/i18n/index.js'),
      import('../src/components/widgets/QuotaPoolsWidget.js'),
    ]);

    const widget = QuotaPoolsWidget();
    const basePools = [
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini',
        family: 'Gemini',
        usedPct: 7.6,
        remainingPct: 92.4,
        reservedPct: 1.5,
        reservedLeaseCount: 1,
        resetTime: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
        weeklyUsedPct: 86.0,
        weeklyRemainingPct: 14.0,
        weeklyReservedPct: 0.5,
        weeklyReservedLeaseCount: 1,
        weeklyResetTime: new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString(),
      },
    ];
    const baseData = {
      account: { tierName: 'Google AI Pro', planName: 'Pro' },
      quotas: { pools: basePools, weekly: { isOfficial: true } },
    };

    // zh-CN remaining mode with reservation OFF
    setI18nLanguage('zh-CN');
    widget.refs.update({
      data: {
        ...baseData,
        settings: { experimentalQuotaReservation: false, quotaDisplayMode: 'remaining' },
      },
      minuteTick: 1,
    });
    const metas = widget.el.querySelectorAll('.quota-win-meta');
    assert.equal(metas.length, 2);
    assert.match(metas[0].textContent, /· 剩余 92\.4%$/);
    assert.match(metas[1].textContent, /· 剩余 14\.0%$/);

    const fills = widget.el.querySelectorAll('.progress-fill');
    assert.equal(fills[0].style.getPropertyValue('--fill-w'), '92.4%');
    assert.equal(fills[0].classList.contains('tone-warn'), false);
    assert.equal(fills[0].classList.contains('tone-danger'), false);
    assert.equal(fills[1].style.getPropertyValue('--fill-w'), '14%');
    assert.equal(fills[1].classList.contains('tone-danger'), true);

    // Reservation ON: legend switches to 剩余 / 预占, reserved bar sits next to remaining
    widget.refs.update({
      data: {
        ...baseData,
        settings: { experimentalQuotaReservation: true, quotaDisplayMode: 'remaining' },
      },
      minuteTick: 1,
    });
    const legendEl = widget.el.querySelector('.quota-reserve-legend');
    assert.equal(legendEl.hidden, false);
    assert.match(legendEl.textContent, /剩余/);
    assert.match(legendEl.textContent, /预占/);
    const rsvBars = widget.el.querySelectorAll('.progress-fill-reserved');
    assert.equal(fills[0].style.getPropertyValue('--fill-w'), '92.4%');
    assert.equal(rsvBars[0].style.getPropertyValue('--reserved-w'), '1.5%');
    assert.equal(rsvBars[0].classList.contains('is-active'), true);

    // Spot-check curated wording on core locales, and verify every registered locale renders remaining mode cleanly
    const localeChecks = new Map([
      ['zh-CN', [/· 剩余 92\.4%$/, /剩余/]],
      ['zh-TW', [/· 剩餘 92\.4%$/, /剩餘/]],
      ['en-US', [/· 92\.4% left$/, /Remaining/]],
      ['ja-JP', [/· 残り 92\.4%$/, /残り/]],
      ['ko-KR', [/· 잔여 92\.4%$/, /잔여/]],
      ['de-DE', [/· 92\.4% frei$/, /Verbleibend/]],
      ['fr-FR', [/· 92\.4% restant$/, /Restant/]],
      ['it-IT', [/· 92\.4% rim\.$/, /Rimanente/]],
    ]);
    for (let i = 0; i < SUPPORTED_LOCALES.length; i += 1) {
      const locale = SUPPORTED_LOCALES[i];
      setI18nLanguage(locale);
      widget.refs.update({
        data: {
          ...baseData,
          settings: { experimentalQuotaReservation: true, quotaDisplayMode: 'remaining' },
        },
        minuteTick: 2 + i,
      });
      const expected = localeChecks.get(locale);
      if (expected) {
        assert.match(metas[0].textContent, expected[0], `${locale} remaining text`);
        assert.match(legendEl.textContent, expected[1], `${locale} remaining legend`);
      } else {
        assert.ok(metas[0].textContent.includes('92.4%'), `${locale} remaining pct`);
        assert.ok(legendEl.textContent.includes(t('quota.legendRemaining')), `${locale} remaining legend`);
      }
    }

    // Switch back to used mode restores original display
    setI18nLanguage('zh-CN');
    widget.refs.update({
      data: {
        ...baseData,
        settings: { experimentalQuotaReservation: false, quotaDisplayMode: 'used' },
      },
      minuteTick: 20,
    });
    assert.match(metas[0].textContent, /· 已用 7\.6%$/);
    assert.equal(fills[0].style.getPropertyValue('--fill-w'), '7.6%');
    assert.equal(legendEl.hidden, true, 'solo pool with reservation off hides legend');
    assert.equal(
      legendEl.querySelector('.quota-legend-item.is-external-item').hidden,
      true,
      'solo pool hides non-self legend item'
    );

    // Shared account externalUsedPct renders dashed theme-colored segment, legend item, and tooltips ONLY when detectExternalQuotaUsage is enabled
    const sharedPools = [
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini',
        family: 'Gemini',
        usedPct: 24.0,
        remainingPct: 76.0,
        externalUsedPct: 14.0,
        reservedPct: 2.0,
        reservedLeaseCount: 1,
        resetTime: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
        weeklyUsedPct: 40.0,
        weeklyRemainingPct: 60.0,
        weeklyExternalUsedPct: 25.0,
        weeklyReservedPct: 0,
        weeklyReservedLeaseCount: 0,
        weeklyResetTime: new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString(),
        rateEstimate: {
          rate5hPctPerUsd: 2.0,
          eqFull5hUsd: 50,
          samples5h: 8,
          models: [],
          externalUsage: {
            detected: true,
            activeRecently: true,
            used5hPct: 14.0,
            usedWeeklyPct: 25.0,
            events: 3,
            lastSeenAtMs: Date.now(),
          },
        },
      },
    ];
    const sharedData = {
      account: { tierName: 'Google AI Ultra', planName: '20x' },
      quotas: { pools: sharedPools, weekly: { isOfficial: true } },
    };

    // Default OFF (detectExternalQuotaUsage omitted/false): hides external dashed segment, legend, tooltip, and rate-popover external banner
    widget.refs.update({
      data: {
        ...sharedData,
        settings: {
          experimentalQuotaReservation: true,
          detectExternalQuotaUsage: false,
          quotaDisplayMode: 'used',
        },
      },
      minuteTick: 20,
    });
    const extBars = widget.el.querySelectorAll('.progress-fill-external');
    const rsvBarsShared = widget.el.querySelectorAll('.progress-fill-reserved');
    const tracksShared = widget.el.querySelectorAll('.progress-track');
    assert.equal(extBars.length, 2);
    assert.equal(fills[0].style.getPropertyValue('--fill-w'), '22%');
    assert.equal(extBars[0].style.getPropertyValue('--external-w'), '0%');
    assert.equal(extBars[0].classList.contains('is-active'), false);
    assert.equal(rsvBarsShared[0].style.getPropertyValue('--reserved-w'), '2%');
    assert.equal(fills[1].style.getPropertyValue('--fill-w'), '40%');
    assert.equal(extBars[1].style.getPropertyValue('--external-w'), '0%');
    assert.equal(extBars[1].classList.contains('is-active'), false);
    assert.equal(legendEl.querySelector('.quota-legend-item.is-external-item').hidden, true);
    const hoverPop = widget.refs.hoverPopoverEl;
    const hoverTextOf = (el) => {
      el.dispatchEvent({ type: 'mouseenter', target: el, clientX: 120 });
      const text = hoverPop.hidden ? '' : hoverPop.textContent;
      el.dispatchEvent({ type: 'mouseleave', target: el });
      return text;
    };
    assert.equal(tracksShared[0].getAttribute('title'), null);
    assert.equal(metas[0].getAttribute('title'), null);
    assert.equal(hoverTextOf(extBars[0]), '');
    assert.equal(widget.refs.ratePopoverEl.querySelector('.quota-rate-shared-badge'), null);
    assert.equal(widget.refs.ratePopoverEl.querySelector('.quota-rate-ext-banner'), null);

    // Used mode with both external + reserved when detectExternalQuotaUsage is enabled
    widget.refs.update({
      data: {
        ...sharedData,
        settings: {
          experimentalQuotaReservation: true,
          detectExternalQuotaUsage: true,
          quotaDisplayMode: 'used',
        },
      },
      minuteTick: 21,
    });
    assert.equal(tracksShared[0].classList.contains('is-remaining-mode'), false);
    // 5h: self = 24 - 14 - 2 = 8%, ext = 14%, rsv = 2% (sum = 24%)
    assert.equal(fills[0].style.getPropertyValue('--fill-w'), '8%');
    assert.equal(extBars[0].style.getPropertyValue('--external-w'), '14%');
    assert.equal(extBars[0].classList.contains('is-active'), true);
    assert.equal(extBars[0].classList.contains('has-sep'), true);
    assert.equal(rsvBarsShared[0].style.getPropertyValue('--reserved-w'), '2%');
    assert.equal(rsvBarsShared[0].classList.contains('is-active'), true);
    assert.equal(rsvBarsShared[0].classList.contains('has-sep'), true);
    assert.equal(tracksShared[0].getAttribute('title'), null);
    assert.equal(metas[0].getAttribute('title'), null);
    assert.match(hoverTextOf(fills[0]), /实占.*8\.0%/);
    assert.match(hoverTextOf(extBars[0]), /非自用.*14\.0%/);
    assert.match(hoverTextOf(rsvBarsShared[0]), /预占.*2\.0%/);
    assert.ok(widget.refs.ratePopoverEl.querySelector('.quota-rate-shared-badge'));
    assert.ok(widget.refs.ratePopoverEl.querySelector('.quota-rate-ext-banner'));
    // weekly: self = 40 - 25 = 15%, ext = 25%, rsv = 0%
    assert.equal(fills[1].style.getPropertyValue('--fill-w'), '15%');
    assert.equal(extBars[1].style.getPropertyValue('--external-w'), '25%');
    assert.equal(rsvBarsShared[1].classList.contains('is-active'), false);
    assert.match(hoverTextOf(fills[1]), /实占.*15\.0%/);
    assert.match(hoverTextOf(extBars[1]), /非自用.*25\.0%/);

    // Legend shows 实占 + 非自用 + 预占
    assert.equal(legendEl.hidden, false);
    assert.equal(legendEl.querySelector('.quota-legend-item.is-external-item').hidden, false);
    assert.equal(legendEl.querySelector('.quota-legend-item.is-reserved-item').hidden, false);
    assert.ok(legendEl.querySelector('.quota-legend-line.is-external'));
    assert.match(legendEl.textContent, /非自用/);

    // Reservation OFF with external usage present: legend stays visible with 实占 + 非自用, hiding 预占
    widget.refs.update({
      data: {
        ...sharedData,
        settings: {
          experimentalQuotaReservation: false,
          detectExternalQuotaUsage: true,
          quotaDisplayMode: 'used',
        },
      },
      minuteTick: 22,
    });
    assert.equal(legendEl.hidden, false);
    assert.equal(legendEl.querySelector('.quota-legend-item.is-external-item').hidden, false);
    assert.equal(legendEl.querySelector('.quota-legend-item.is-reserved-item').hidden, true);
    assert.equal(fills[0].style.getPropertyValue('--fill-w'), '10%');
    assert.equal(extBars[0].style.getPropertyValue('--external-w'), '14%');
    assert.equal(rsvBarsShared[0].classList.contains('is-active'), false);

    // Remaining mode with external + reserved: non-overlapping widths summing <= 100%
    widget.refs.update({
      data: {
        ...sharedData,
        settings: {
          experimentalQuotaReservation: true,
          detectExternalQuotaUsage: true,
          quotaDisplayMode: 'remaining',
        },
      },
      minuteTick: 23,
    });
    assert.equal(tracksShared[0].classList.contains('is-remaining-mode'), true);
    assert.equal(fills[0].style.getPropertyValue('--fill-w'), '76%');
    assert.equal(rsvBarsShared[0].style.getPropertyValue('--reserved-w'), '2%');
    assert.equal(extBars[0].style.getPropertyValue('--external-w'), '14%');
    assert.equal(extBars[0].classList.contains('is-active'), true);
    const totalRemWidths =
      parseFloat(fills[0].style.getPropertyValue('--fill-w')) +
      parseFloat(rsvBarsShared[0].style.getPropertyValue('--reserved-w')) +
      parseFloat(extBars[0].style.getPropertyValue('--external-w'));
    assert.ok(totalRemWidths <= 100, `remaining mode widths must not exceed 100% (got ${totalRemWidths})`);

    // English locale check for 非自用 -> Non-self
    setI18nLanguage('en-US');
    widget.refs.update({
      data: {
        ...sharedData,
        settings: {
          experimentalQuotaReservation: true,
          detectExternalQuotaUsage: true,
          quotaDisplayMode: 'used',
        },
      },
      minuteTick: 24,
    });
    assert.match(legendEl.querySelector('.quota-legend-item.is-external-item').textContent, /Non-self/);
    assert.match(hoverTextOf(fills[0]), /Actual.*8\.0%/);
    assert.match(hoverTextOf(extBars[0]), /Non-self.*14\.0%/);
    assert.match(hoverTextOf(rsvBarsShared[0]), /Reserved.*2\.0%/);

    // Built styles.css renders monochrome vertical-grate safety, soft translucent external, diagonal-striped reserved, 1px separators, and matching 14x5px legend bars
    const builtStyles = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    assert.doesNotMatch(builtStyles, /\.progress-track\.quota-segment-meter/);
    assert.match(builtStyles, /--quota-safety:\s*var\(--accent-primary\)/);
    assert.match(builtStyles, /\.progress-fill-safety\s*\{[^}]*repeating-linear-gradient\(\s*90deg,[^}]*var\(--quota-safety\)/);
    assert.match(builtStyles, /\.progress-fill\.tone-warn\s*~\s*\.progress-fill-safety\s*\{[^}]*--quota-safety:\s*var\(--metric-warn\)/);
    assert.match(builtStyles, /\.progress-fill\.tone-danger\s*~\s*\.progress-fill-safety\s*\{[^}]*--quota-safety:\s*var\(--metric-danger\)/);
    assert.match(builtStyles, /\.progress-fill-safety\.is-active\.has-sep\s*\{[^}]*margin-left:\s*1px/);
    assert.match(builtStyles, /\.progress-fill-external\s*\{[^}]*color-mix\(in srgb,\s*var\(--accent-primary\) 34%,\s*transparent\)/);
    assert.match(builtStyles, /\.progress-fill-external\.is-active\.has-sep\s*\{[^}]*margin-left:\s*1px/);
    assert.match(builtStyles, /\.progress-fill-reserved\s*\{[^}]*repeating-linear-gradient\(\s*-45deg/);
    assert.match(builtStyles, /\.progress-fill-reserved\.is-active\.has-sep\s*\{[^}]*margin-left:\s*1px/);
    assert.match(builtStyles, /\.quota-legend-line\s*\{[^}]*width:\s*14px[^}]*height:\s*4px/);
    assert.match(builtStyles, /\.quota-legend-line\.is-safety\s*\{[^}]*repeating-linear-gradient\(\s*90deg,[^}]*var\(--quota-safety\)/);
    assert.match(builtStyles, /\.quota-legend-line\.is-external\s*\{[^}]*color-mix\(in srgb,\s*var\(--accent-primary\) 34%,\s*transparent\)/);
    assert.match(builtStyles, /\.quota-legend-line\.is-reserved\s*\{[^}]*repeating-linear-gradient\(\s*-45deg,[^}]*var\(--quota-reserved\)/);

    // Safety review segment: standalone (used mode), all 4 segments combined (used + remaining modes), and locale switch
    setI18nLanguage('zh-CN');
    const safetyOnlyPools = [
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini',
        family: 'Gemini',
        usedPct: 24.0,
        remainingPct: 76.0,
        safetyReviewUsedPct: 1.5,
        resetTime: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
        weeklyUsedPct: 40.0,
        weeklyRemainingPct: 60.0,
        weeklySafetyReviewUsedPct: 0.8,
        weeklyResetTime: new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString(),
      },
    ];
    widget.refs.update({
      data: {
        account: { tierName: 'Google AI Pro', planName: 'Pro' },
        quotas: { pools: safetyOnlyPools, weekly: { isOfficial: true } },
        settings: {
          experimentalQuotaReservation: false,
          detectExternalQuotaUsage: false,
          quotaDisplayMode: 'used',
        },
      },
      minuteTick: 25,
    });
    const safetyBars = widget.el.querySelectorAll('.progress-fill-safety');
    assert.equal(safetyBars.length, 2);
    assert.equal(fills[0].style.getPropertyValue('--fill-w'), '22.5%');
    assert.equal(safetyBars[0].style.getPropertyValue('--safety-w'), '1.5%');
    assert.equal(safetyBars[0].classList.contains('is-active'), true);
    assert.equal(safetyBars[0].classList.contains('has-sep'), true);
    assert.equal(fills[1].style.getPropertyValue('--fill-w'), '39.2%');
    assert.equal(safetyBars[1].style.getPropertyValue('--safety-w'), '0.8%');
    assert.equal(legendEl.hidden, false);
    assert.equal(legendEl.querySelector('.quota-legend-item.is-safety-item').hidden, false);
    assert.equal(legendEl.querySelector('.quota-legend-item.is-external-item').hidden, true);
    assert.equal(legendEl.querySelector('.quota-legend-item.is-reserved-item').hidden, true);
    assert.match(legendEl.textContent, /实占.*安全审查/);
    assert.match(hoverTextOf(fills[0]), /实占.*22\.5%/);
    assert.match(hoverTextOf(safetyBars[0]), /安全审查.*1\.5%/);

    // All 4 segments combined in used mode: self 10% + safety 1.5% + external 10.5% + reserved 2% = 24%
    const quadPools = [
      {
        ...safetyOnlyPools[0],
        externalUsedPct: 10.5,
        reservedPct: 2.0,
        reservedLeaseCount: 1,
      },
    ];
    widget.refs.update({
      data: {
        account: { tierName: 'Google AI Ultra', planName: '20x' },
        quotas: { pools: quadPools, weekly: { isOfficial: true } },
        settings: {
          experimentalQuotaReservation: true,
          detectExternalQuotaUsage: true,
          quotaDisplayMode: 'used',
        },
      },
      minuteTick: 26,
    });
    assert.equal(fills[0].style.getPropertyValue('--fill-w'), '10%');
    assert.equal(safetyBars[0].style.getPropertyValue('--safety-w'), '1.5%');
    assert.equal(extBars[0].style.getPropertyValue('--external-w'), '10.5%');
    assert.equal(rsvBarsShared[0].style.getPropertyValue('--reserved-w'), '2%');
    assert.equal(legendEl.querySelector('.quota-legend-item.is-safety-item').hidden, false);
    assert.equal(legendEl.querySelector('.quota-legend-item.is-external-item').hidden, false);
    assert.equal(legendEl.querySelector('.quota-legend-item.is-reserved-item').hidden, false);
    assert.match(hoverTextOf(fills[0]), /实占.*10\.0%/);
    assert.match(hoverTextOf(safetyBars[0]), /安全审查.*1\.5%/);
    assert.match(hoverTextOf(extBars[0]), /非自用.*10\.5%/);
    assert.match(hoverTextOf(rsvBarsShared[0]), /预占.*2\.0%/);

    // All 4 segments combined in remaining mode: non-overlapping widths <= 100%
    widget.refs.update({
      data: {
        account: { tierName: 'Google AI Ultra', planName: '20x' },
        quotas: { pools: quadPools, weekly: { isOfficial: true } },
        settings: {
          experimentalQuotaReservation: true,
          detectExternalQuotaUsage: true,
          quotaDisplayMode: 'remaining',
        },
      },
      minuteTick: 27,
    });
    assert.equal(fills[0].style.getPropertyValue('--fill-w'), '76%');
    assert.equal(rsvBarsShared[0].style.getPropertyValue('--reserved-w'), '2%');
    assert.equal(safetyBars[0].style.getPropertyValue('--safety-w'), '1.5%');
    assert.equal(extBars[0].style.getPropertyValue('--external-w'), '10.5%');
    assert.equal(extBars[0].classList.contains('has-sep'), true);
    const totalQuadRemWidths =
      parseFloat(fills[0].style.getPropertyValue('--fill-w')) +
      parseFloat(rsvBarsShared[0].style.getPropertyValue('--reserved-w')) +
      parseFloat(safetyBars[0].style.getPropertyValue('--safety-w')) +
      parseFloat(extBars[0].style.getPropertyValue('--external-w'));
    assert.ok(
      totalQuadRemWidths <= 100,
      `remaining mode quad widths must not exceed 100% (got ${totalQuadRemWidths})`
    );

    // English locale check for 安全审查 -> Safety review
    setI18nLanguage('en-US');
    widget.refs.update({
      data: {
        account: { tierName: 'Google AI Pro', planName: 'Pro' },
        quotas: { pools: safetyOnlyPools, weekly: { isOfficial: true } },
        settings: {
          experimentalQuotaReservation: false,
          detectExternalQuotaUsage: false,
          quotaDisplayMode: 'used',
        },
      },
      minuteTick: 28,
    });
    assert.match(legendEl.querySelector('.quota-legend-item.is-safety-item').textContent, /Safety review/);
    assert.match(hoverTextOf(fills[0]), /Actual.*22\.5%/);
    assert.match(hoverTextOf(safetyBars[0]), /Safety review.*1\.5%/);

    // Per-segment currency hover: exact cycleCostUsd for Actual, rate-calibrated ~USD + secondary CNY for Safety/External/Reserved/Remaining
    setI18nLanguage('zh-CN');
    const pricedQuadPools = [
      {
        ...quadPools[0],
        reservedLeaseCount: 2,
        cycle5h: { tokens: 1_200_000, costUsd: 3.42, calls: 18 },
        rateEstimate: {
          rate5hPctPerUsd: 2.5,
          eqFull5hUsd: 40,
          models: [],
        },
      },
    ];
    widget.refs.update({
      data: {
        account: { tierName: 'Google AI Ultra', planName: '20x' },
        quotas: { pools: pricedQuadPools, weekly: { isOfficial: true } },
        settings: {
          experimentalQuotaReservation: true,
          detectExternalQuotaUsage: true,
          quotaDisplayMode: 'used',
          displayCurrency: 'CNY',
        },
        fxStatus: { source: 'builtin', rates: { CNY: 7.2 } },
      },
      minuteTick: 29,
    });
    const actualTipCny = hoverTextOf(fills[0]);
    assert.match(actualTipCny, /实占.*10\.0%/);
    assert.match(actualTipCny, /\$3\.42/);
    assert.match(actualTipCny, /≈ ¥25/);
    const safetyTipCny = hoverTextOf(safetyBars[0]);
    assert.match(safetyTipCny, /安全审查.*1\.5%/);
    assert.match(safetyTipCny, /~\$0\.60/);
    assert.match(safetyTipCny, /≈ ¥4\.3/);
    const extTipCny = hoverTextOf(extBars[0]);
    assert.match(extTipCny, /非自用.*10\.5%/);
    assert.match(extTipCny, /~\$4\.20/);
    const rsvTipCny = hoverTextOf(rsvBarsShared[0]);
    assert.match(rsvTipCny, /预占.*2\.0%/);
    assert.match(rsvTipCny, /~\$0\.80/);
    assert.match(rsvTipCny, /2 笔并发中/);

    // USD-only mode hides secondary currency; remaining mode shows estimated remaining currency
    widget.refs.update({
      data: {
        account: { tierName: 'Google AI Ultra', planName: '20x' },
        quotas: { pools: pricedQuadPools, weekly: { isOfficial: true } },
        settings: {
          experimentalQuotaReservation: true,
          detectExternalQuotaUsage: true,
          quotaDisplayMode: 'remaining',
          displayCurrency: 'USD',
        },
      },
      minuteTick: 30,
    });
    const remTipUsd = hoverTextOf(fills[0]);
    assert.match(remTipUsd, /剩余.*76\.0%/);
    assert.match(remTipUsd, /~\$30\.40/);
    assert.doesNotMatch(remTipUsd, /¥/);
    setI18nLanguage('zh-CN');

    widget.destroy();
  } finally {
    globalThis.document = origDocument;
    globalThis.window = origWindow;
  }
});

test('SettingsStructureTab quotaDisplayMode toggle updates both Overview and Hover previews and resets cleanly', async () => {
  const { document } = createMockDom();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;
  const savedPatches = [];

  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/api/settings') && init.method === 'POST') {
      const patch = JSON.parse(init.body || '{}');
      savedPatches.push(patch);
      return { ok: true, json: async () => ({ ...patch }) };
    }
    return { ok: true, json: async () => ({}) };
  };

  let tab = null;
  try {
    const [{ setI18nLanguage }, { uiStore }, { SettingsStructureTab }] = await Promise.all([
      import('../src/i18n/index.js'),
      import('../src/store/uiStore.js'),
      import('../src/views/settings/SettingsStructureTab.js'),
    ]);
    setI18nLanguage('zh-CN');
    uiStore.setState({
      activeView: 'settings',
      settingsSubTab: 'structure',
      settingsStructureTab: 'overview',
    });

    tab = SettingsStructureTab({ onLayoutChange: () => {} });
    tab.refs.renderSettings({ quotaDisplayMode: 'used' });

    const ovBefore = tab.refs.overviewSection.el.querySelectorAll('[data-module-key="quotas"] .quota-win-meta');
    assert.ok(ovBefore.length > 0 && /已用/.test(ovBefore[0].textContent));

    // Switch to Remaining
    const quotaBtns = tab.refs.quotaDisplayModeToggle.el.querySelectorAll('.seg-btn');
    assert.deepEqual(
      quotaBtns.map((b) => b.textContent),
      ['已用', '剩余']
    );
    quotaBtns[1].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(savedPatches[0], { quotaDisplayMode: 'remaining' });

    const ovAfter = tab.refs.overviewSection.el.querySelectorAll('[data-module-key="quotas"] .quota-win-meta');
    assert.ok(ovAfter.length > 0 && /剩余/.test(ovAfter[0].textContent));

    // Switching to Hover preview pane also reflects remaining mode
    uiStore.setState({ settingsStructureTab: 'hover' });
    await new Promise((r) => setTimeout(r, 15));
    const hoverAfter = tab.refs.hoverSection.el.querySelectorAll('.quota-win-meta');
    assert.ok(hoverAfter.length > 0 && /剩余/.test(hoverAfter[0].textContent));

    // Reset Overview section restores used mode
    uiStore.setState({ settingsStructureTab: 'overview' });
    await new Promise((r) => setTimeout(r, 15));
    tab.refs.overviewSection.el
      .querySelector('.btn-ghost-sm')
      .dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(savedPatches[1]?.quotaDisplayMode, 'used');
    const ovReset = tab.refs.overviewSection.el.querySelectorAll('[data-module-key="quotas"] .quota-win-meta');
    assert.ok(ovReset.length > 0 && /已用/.test(ovReset[0].textContent));
  } finally {
    tab?.destroy?.();
    globalThis.document = origDocument;
    globalThis.window = origWindow;
    globalThis.fetch = origFetch;
  }
});

test('detectExternalQuotaUsage defaults to false, round-trips through backup, and SettingsOtherTab renders renamed Runtime Settings card with toggle', async () => {
  const def = normalizeFullSettings({});
  assert.equal(def.detectExternalQuotaUsage, false);

  const enabled = normalizeFullSettings({ detectExternalQuotaUsage: true });
  assert.equal(enabled.detectExternalQuotaUsage, true);
  assert.equal(normalizeFullSettings({ detectExternalQuotaUsage: 'yes' }).detectExternalQuotaUsage, false);

  const parsedDef = parseImportedSettingsJson(buildExportableSettingsJson(def));
  assert.equal(parsedDef.ok, true);
  assert.equal(parsedDef.patch.detectExternalQuotaUsage, false);

  const parsedEn = parseImportedSettingsJson(buildExportableSettingsJson(enabled));
  assert.equal(parsedEn.ok, true);
  assert.equal(parsedEn.patch.detectExternalQuotaUsage, true);

  const { document } = createMockDom();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;
  const savedPatches = [];

  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/api/settings') && init.method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      savedPatches.push(body);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, settings: normalizeFullSettings(body) }),
        json: async () => ({ ok: true, settings: normalizeFullSettings(body) }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => '{}',
      json: async () => ({}),
    };
  };

  let tab = null;
  try {
    const { setI18nLanguage } = await import('../src/i18n/index.js');
    const { SettingsOtherTab } = await import('../src/views/settings/SettingsOtherTab.js');

    setI18nLanguage('zh-CN');
    tab = SettingsOtherTab();
    tab.refs.renderSettings(def);

    assert.match(tab.el.textContent, /运行设置/);
    assert.doesNotMatch(tab.el.textContent, /宿主启动与远端连接/);
    assert.match(tab.el.textContent, /检测非自用额度/);

    const toggleBtns = tab.refs.detectExternalQuotaToggle.el.querySelectorAll('.seg-btn');
    assert.equal(toggleBtns.length, 2);
    assert.equal(toggleBtns[0].classList.contains('is-active'), false);
    assert.equal(toggleBtns[1].classList.contains('is-active'), true);

    toggleBtns[0].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(savedPatches[0], { detectExternalQuotaUsage: true });
    assert.equal(toggleBtns[0].classList.contains('is-active'), true);
    assert.equal(toggleBtns[1].classList.contains('is-active'), false);

    setI18nLanguage('en-US');
    tab.refs.refreshLabels();
    assert.match(tab.el.textContent, /Runtime Settings/);
    assert.match(tab.el.textContent, /Detect Non-Self Quota Usage/);
    setI18nLanguage('zh-CN');
  } finally {
    tab?.destroy?.();
    globalThis.document = origDocument;
    globalThis.window = origWindow;
    globalThis.fetch = origFetch;
  }
});

test('quotaResetTimeFormat defaults to relative, normalizes inputs, round-trips through backup, and formats exact local timestamps across all 9 locales (#95)', async () => {
  assert.deepEqual([...QUOTA_RESET_TIME_FORMATS], ['relative', 'exact']);
  assert.equal(DEFAULT_QUOTA_RESET_TIME_FORMAT, 'relative');
  assert.equal(normalizeQuotaResetTimeFormat(undefined), 'relative');
  assert.equal(normalizeQuotaResetTimeFormat('invalid'), 'relative');
  assert.equal(normalizeQuotaResetTimeFormat('exact'), 'exact');
  assert.equal(normalizeQuotaResetTimeFormat(' EXACT '), 'exact');

  const def = normalizeFullSettings({});
  assert.equal(def.quotaResetTimeFormat, 'relative');
  const exact = normalizeFullSettings({ quotaResetTimeFormat: 'exact' });
  assert.equal(exact.quotaResetTimeFormat, 'exact');

  const parsedExact = parseImportedSettingsJson(buildExportableSettingsJson(exact));
  assert.equal(parsedExact.ok, true);
  assert.equal(parsedExact.patch.quotaResetTimeFormat, 'exact');
  const parsedRel = parseImportedSettingsJson(buildExportableSettingsJson(def));
  assert.equal(parsedRel.ok, true);
  assert.equal(parsedRel.patch.quotaResetTimeFormat, 'relative');

  const [{ setI18nLanguage }, { formatAlternateResetTime, formatCountdown }] = await Promise.all([
    import('../src/i18n/index.js'),
    import('../src/core/formatters.js'),
  ]);

  // Local wall-clock anchor so assertions are timezone-independent across Windows/macOS/Linux CI runners
  const nowLocal = new Date(2026, 11, 3, 10, 0, 0, 0); // Dec 3, 10:00 local
  const sameDayIso = new Date(2026, 11, 3, 14, 40, 0, 0).toISOString(); // Dec 3, 14:40 local
  const multiDayIso = new Date(2026, 11, 6, 15, 10, 0, 0).toISOString(); // Dec 6, 15:10 local
  const under1mIso = new Date(2026, 11, 3, 10, 0, 45, 0).toISOString(); // +45s local
  const pastIso = new Date(2026, 11, 3, 9, 59, 0, 0).toISOString();

  setI18nLanguage('en-US');
  assert.equal(formatCountdown(sameDayIso, nowLocal.getTime(), { format: 'relative' }), 'Resets in 4h 40m');
  assert.equal(formatCountdown(sameDayIso, nowLocal.getTime(), { format: 'exact' }), 'Resets at 14:40');
  assert.equal(formatCountdown(multiDayIso, nowLocal.getTime(), { format: 'exact' }), 'Resets Dec 6 15:10');
  assert.equal(formatCountdown(under1mIso, nowLocal.getTime(), { format: 'relative' }), 'Resets in <1m');
  assert.equal(formatCountdown(under1mIso, nowLocal.getTime(), { format: 'exact' }), 'Resets at 10:00');
  assert.equal(formatCountdown(pastIso, nowLocal.getTime(), { format: 'exact' }), 'Resetting soon');
  assert.equal(formatAlternateResetTime(sameDayIso, 'relative', nowLocal.getTime()), 'Resets at 14:40');
  assert.equal(formatAlternateResetTime(sameDayIso, 'exact', nowLocal.getTime()), 'Resets in 4h 40m');
  assert.equal(formatAlternateResetTime(pastIso, 'exact', nowLocal.getTime()), '');

  setI18nLanguage('zh-CN');
  assert.equal(formatCountdown(sameDayIso, nowLocal.getTime(), { format: 'exact' }), '14:40 重置');
  assert.equal(formatCountdown(multiDayIso, nowLocal.getTime(), { format: 'exact' }), '12/06 15:10 重置');

  // Verify every supported locale renders cleanly without leaking placeholder tokens
  for (const loc of SUPPORTED_LOCALES) {
    const sSame = formatCountdown(sameDayIso, nowLocal.getTime(), { format: 'exact', locale: loc });
    const sMulti = formatCountdown(multiDayIso, nowLocal.getTime(), { format: 'exact', locale: loc });
    assert.ok(sSame.includes('14:40'), `${loc} same-day must contain 14:40, got: ${sSame}`);
    assert.ok(sMulti.includes('15:10'), `${loc} multi-day must contain 15:10, got: ${sMulti}`);
    assert.doesNotMatch(sSame, /\{(?:time|date)\}/);
    assert.doesNotMatch(sMulti, /\{(?:time|date)\}/);
  }
  setI18nLanguage('zh-CN');
});

test('QuotaPoolsWidget, AccountList, and SettingsStructureTab quotaResetTimeFormat toggle switch between countdown and exact local time (#95)', async () => {
  const { document } = createMockDom();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;
  const savedPatches = [];

  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/api/settings') && init.method === 'POST') {
      const patch = JSON.parse(init.body || '{}');
      savedPatches.push(patch);
      return { ok: true, json: async () => ({ ...patch }) };
    }
    return { ok: true, json: async () => ({}) };
  };

  let widget = null;
  let tab = null;
  try {
    const [
      { setI18nLanguage },
      { uiStore },
      { QuotaPoolsWidget },
      { createAccountList },
      { SettingsStructureTab },
    ] = await Promise.all([
      import('../src/i18n/index.js'),
      import('../src/store/uiStore.js'),
      import('../src/components/widgets/QuotaPoolsWidget.js'),
      import('../src/features/accounts/AccountList.js'),
      import('../src/views/settings/SettingsStructureTab.js'),
    ]);

    setI18nLanguage('en-US');
    const reset5hIso = new Date(Date.now() + 90 * 60_000).toISOString();
    const resetWkIso = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString();
    const pools = [
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini',
        family: 'Gemini',
        usedPct: 40,
        remainingPct: 60,
        resetTime: reset5hIso,
        weeklyUsedPct: 25,
        weeklyRemainingPct: 75,
        weeklyResetTime: resetWkIso,
      },
    ];

    // 1. QuotaPoolsWidget renders exact local timestamp & complementary hover tooltip
    widget = QuotaPoolsWidget({ compactHover: false });
    widget.refs.update({
      data: {
        settings: { quotaDisplayMode: 'used', quotaResetTimeFormat: 'exact', experimentalQuotaReservation: false },
        quotas: { pools, weekly: { isOfficial: true } },
      },
      minuteTick: 1,
    });
    const metasExact = widget.refs.poolsListEl.querySelectorAll('.quota-win-meta');
    assert.equal(metasExact.length, 2);
    assert.match(metasExact[0].textContent, /\d{2}:\d{2}/);
    assert.doesNotMatch(metasExact[0].textContent, /Resets in/);
    assert.equal(metasExact[0].getAttribute('title'), null);
    metasExact[0].dispatchEvent({ type: 'mouseenter', target: metasExact[0] });
    assert.equal(widget.refs.hoverPopoverEl.hidden, false);
    assert.match(widget.refs.hoverPopoverEl.textContent, /Resets in/);
    metasExact[0].dispatchEvent({ type: 'mouseleave', target: metasExact[0] });
    assert.match(metasExact[1].textContent, /\d{2}:\d{2}/);

    // 2. AccountList renders exact local timestamp on account quota rows
    const acctList = createAccountList({
      getState: () => ({
        selectedEmail: '',
        switchState: null,
        savedQuotas: new Map(),
        quotaVisibleLoading: new Set(),
        confirmTarget: null,
        supported: true,
        quotas: { pools },
        quotaErrors: new Map(),
        quotaResetTimeFormat: 'exact',
      }),
      clearConfirmTarget() {},
      armOrRunConfirm() {},
      request: async () => {},
      resolveActiveEmail: () => 'dev@example.com',
    });
    const acctRow = acctList.createRow({ email: 'dev@example.com', isActive: true, isSaved: true });
    acctList.updateRow(
      acctRow.refs,
      { email: 'dev@example.com', isActive: true, isSaved: true },
      { riskAccepted: true, canWrite: true, activeTierBadge: '' }
    );
    const acctMetas = acctRow.refs.poolsWrap.querySelectorAll('.quota-win-meta');
    assert.equal(acctMetas.length, 2);
    assert.match(acctMetas[0].textContent, /\d{2}:\d{2}/);
    assert.match(acctMetas[0].getAttribute('title') || '', /Resets in/);

    // 3. SettingsStructureTab quotaResetTimeFormatToggle updates Overview & Hover previews and resets cleanly
    setI18nLanguage('zh-CN');
    uiStore.setState({
      activeView: 'settings',
      settingsSubTab: 'structure',
      settingsStructureTab: 'overview',
    });
    tab = SettingsStructureTab({ onLayoutChange: () => {} });
    tab.refs.renderSettings({ quotaResetTimeFormat: 'relative' });

    const ovBefore = tab.refs.overviewSection.el.querySelectorAll('[data-module-key="quotas"] .quota-win-meta');
    assert.ok(ovBefore.length > 0 && /后重置/.test(ovBefore[0].textContent));

    const resetBtns = tab.refs.quotaResetTimeFormatToggle.el.querySelectorAll('.seg-btn');
    assert.deepEqual(
      resetBtns.map((b) => b.textContent),
      ['倒计时', '具体时间']
    );
    resetBtns[1].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(savedPatches[0], { quotaResetTimeFormat: 'exact' });

    const ovAfter = tab.refs.overviewSection.el.querySelectorAll('[data-module-key="quotas"] .quota-win-meta');
    assert.ok(ovAfter.length > 0 && /\d{2}:\d{2}\s*重置/.test(ovAfter[0].textContent));

    uiStore.setState({ settingsStructureTab: 'hover' });
    await new Promise((r) => setTimeout(r, 15));
    const hoverAfter = tab.refs.hoverSection.el.querySelectorAll('.quota-win-meta');
    assert.ok(hoverAfter.length > 0 && /\d{2}:\d{2}\s*重置/.test(hoverAfter[0].textContent));

    uiStore.setState({ settingsStructureTab: 'overview' });
    await new Promise((r) => setTimeout(r, 15));
    tab.refs.overviewSection.el
      .querySelector('.btn-ghost-sm')
      .dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(savedPatches[1]?.quotaResetTimeFormat, 'relative');
    const ovReset = tab.refs.overviewSection.el.querySelectorAll('[data-module-key="quotas"] .quota-win-meta');
    assert.ok(ovReset.length > 0 && /后重置/.test(ovReset[0].textContent));
  } finally {
    widget?.destroy?.();
    tab?.destroy?.();
    globalThis.document = origDocument;
    globalThis.window = origWindow;
    globalThis.fetch = origFetch;
  }
});
