import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_QUOTA_PACE_MARKER,
  QUOTA_PACE_MARKER_MODES,
  normalizeFullSettings,
  normalizeQuotaPaceMarker,
} from '../backend/settings/schema.mjs';
import {
  buildExportableSettingsJson,
  parseImportedSettingsJson,
} from '../src/core/settingsBackup.js';
import { createMockDom } from './mock-dom.mjs';

test('quotaPaceMarker defaults to off, normalizes 4 modes and legacy booleans, and round-trips through backup', () => {
  assert.deepEqual([...QUOTA_PACE_MARKER_MODES], ['off', 'overpace', 'weekly', 'all']);
  assert.equal(DEFAULT_QUOTA_PACE_MARKER, 'off');
  assert.equal(normalizeQuotaPaceMarker(undefined), 'off');
  assert.equal(normalizeQuotaPaceMarker(null), 'off');
  assert.equal(normalizeQuotaPaceMarker('invalid'), 'off');
  assert.equal(normalizeQuotaPaceMarker(false), 'off');
  assert.equal(normalizeQuotaPaceMarker(true), 'all');
  assert.equal(normalizeQuotaPaceMarker(' OVERPACE '), 'overpace');
  assert.equal(normalizeQuotaPaceMarker(' WEEKLY '), 'weekly');
  assert.equal(normalizeQuotaPaceMarker('all'), 'all');

  const def = normalizeFullSettings({});
  assert.equal(def.quotaPaceMarker, 'off');

  const over = normalizeFullSettings({ quotaPaceMarker: 'overpace' });
  assert.equal(over.quotaPaceMarker, 'overpace');

  const legacyBool = normalizeFullSettings({ showQuotaPaceMarker: true });
  assert.equal(legacyBool.quotaPaceMarker, 'all');

  const exportedOver = buildExportableSettingsJson(over);
  const parsedOver = parseImportedSettingsJson(exportedOver);
  assert.equal(parsedOver.ok, true);
  assert.equal(parsedOver.patch.quotaPaceMarker, 'overpace');

  const exportedWk = buildExportableSettingsJson({ quotaPaceMarker: 'weekly' });
  const parsedWk = parseImportedSettingsJson(exportedWk);
  assert.equal(parsedWk.ok, true);
  assert.equal(parsedWk.patch.quotaPaceMarker, 'weekly');
});

test('computeQuotaPaceInfo produces dynamic burn-rate forecasts, flags over-pace early depletion, and hides idle/invalid windows', async () => {
  const [{ setI18nLanguage }, {
    QUOTA_5H_WINDOW_MS,
    QUOTA_WEEKLY_WINDOW_MS,
    QUOTA_PACE_WINDOW_TOLERANCE_MS,
    computeQuotaPaceInfo,
  }] = await Promise.all([
    import('../src/i18n/index.js'),
    import('../src/components/widgets/QuotaPoolsWidget.js'),
  ]);

  setI18nLanguage('en-US');
  const nowMs = Date.parse('2026-12-03T12:00:00.000Z');

  // 1. Over-pace 5h window: 2h left => 60% elapsed (3h), 72% used => projected 120%, depletes in 1h 10m (50m early)
  const reset5hOver = new Date(nowMs + 2 * 3600_000).toISOString();
  const overUsed = computeQuotaPaceInfo({
    hasData: true,
    resetTime: reset5hOver,
    windowMs: QUOTA_5H_WINDOW_MS,
    isRemaining: false,
    remVal: 28,
    usedVal: 72,
    nowMs,
  });
  assert.equal(overUsed.markerPct, 60);
  assert.equal(overUsed.isOverPace, true);
  assert.match(overUsed.tipText, /60\.0% of cycle elapsed \(72\.0% used\) · At current pace, depletes in ~1h 10m \(50m early\)/);

  const overRem = computeQuotaPaceInfo({
    hasData: true,
    resetTime: reset5hOver,
    windowMs: QUOTA_5H_WINDOW_MS,
    isRemaining: true,
    remVal: 28,
    usedVal: 72,
    nowMs,
  });
  assert.equal(overRem.markerPct, 40);
  assert.equal(overRem.isOverPace, true);
  assert.match(overRem.tipText, /40\.0% of cycle left \(28\.0% remaining\) · At current pace, depletes in ~1h 10m \(50m early\)/);

  // 2. Sustainable / safe pace: 5h with 30m left (90% elapsed), 36% used => projected 40.0%
  const reset5hSafe = new Date(nowMs + 30 * 60_000).toISOString();
  const safeUsed = computeQuotaPaceInfo({
    hasData: true,
    resetTime: reset5hSafe,
    windowMs: QUOTA_5H_WINDOW_MS,
    isRemaining: false,
    remVal: 64,
    usedVal: 36,
    nowMs,
  });
  assert.equal(safeUsed.markerPct, 90);
  assert.equal(safeUsed.isOverPace, false);
  assert.match(safeUsed.tipText, /90\.0% of cycle elapsed \(36\.0% used\) · Projected ~40\.0% used by reset/);

  const safeRem = computeQuotaPaceInfo({
    hasData: true,
    resetTime: reset5hSafe,
    windowMs: QUOTA_5H_WINDOW_MS,
    isRemaining: true,
    remVal: 64,
    usedVal: 36,
    nowMs,
  });
  assert.equal(safeRem.markerPct, 10);
  assert.equal(safeRem.isOverPace, false);
  assert.match(safeRem.tipText, /10\.0% of cycle left \(64\.0% remaining\) · Projected ~60\.0% left at reset/);

  // 3. Cold-start noise guard: 2% elapsed (6m into 5h) with 1% used => no noisy forecast yet
  const earlyReset = new Date(nowMs + QUOTA_5H_WINDOW_MS - 6 * 60_000).toISOString();
  const earlyInfo = computeQuotaPaceInfo({
    hasData: true,
    resetTime: earlyReset,
    windowMs: QUOTA_5H_WINDOW_MS,
    isRemaining: false,
    remVal: 99,
    usedVal: 1,
    nowMs,
  });
  assert.equal(earlyInfo.isOverPace, false);
  assert.equal(earlyInfo.projectedEndUsedPct, null);
  assert.match(earlyInfo.tipText, /^2\.0% of cycle elapsed \(1\.0% used\)$/);

  // 4. Idle/unstarted sliding pool (0% used, reset ≈ now + windowMs) hides cleanly
  const idleReset = new Date(nowMs + QUOTA_5H_WINDOW_MS - 30_000).toISOString();
  assert.equal(
    computeQuotaPaceInfo({
      hasData: true,
      resetTime: idleReset,
      windowMs: QUOTA_5H_WINDOW_MS,
      isRemaining: false,
      remVal: 100,
      usedVal: 0,
      nowMs,
    }),
    null
  );

  // 5. Clock-skew tolerance within 5m still works when usage > 0
  const skewReset = new Date(nowMs + QUOTA_5H_WINDOW_MS + QUOTA_PACE_WINDOW_TOLERANCE_MS - 10_000).toISOString();
  const skewInfo = computeQuotaPaceInfo({
    hasData: true,
    resetTime: skewReset,
    windowMs: QUOTA_5H_WINDOW_MS,
    isRemaining: false,
    remVal: 95,
    usedVal: 5,
    nowMs,
  });
  assert.equal(skewInfo.markerPct, 0);

  // 6. Beyond window + tolerance (e.g. monthly window) or past reset hides cleanly
  const outOfWindowReset = new Date(nowMs + QUOTA_WEEKLY_WINDOW_MS + QUOTA_PACE_WINDOW_TOLERANCE_MS + 60_000).toISOString();
  assert.equal(
    computeQuotaPaceInfo({
      hasData: true,
      resetTime: outOfWindowReset,
      windowMs: QUOTA_WEEKLY_WINDOW_MS,
      isRemaining: false,
      remVal: 50,
      usedVal: 50,
      nowMs,
    }),
    null
  );
  assert.equal(
    computeQuotaPaceInfo({
      hasData: true,
      resetTime: new Date(nowMs - 1000).toISOString(),
      windowMs: QUOTA_5H_WINDOW_MS,
      isRemaining: false,
      remVal: 50,
      usedVal: 50,
      nowMs,
    }),
    null
  );
});

test('QuotaPoolsWidget supports off/overpace/weekly/all modes with over-pace highlight and 9-locale tooltips', async () => {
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
    const [{ setI18nLanguage }, {
      QuotaPoolsWidget,
      buildQuotaPoolItems,
      createPoolQuotaRow,
      syncPoolQuotaRow,
    }] = await Promise.all([
      import('../src/i18n/index.js'),
      import('../src/components/widgets/QuotaPoolsWidget.js'),
    ]);

    const widget = QuotaPoolsWidget();
    const now = Date.now();
    // 5h: 2h left => 60% elapsed, 75% used => OVER-PACE (projected 125%), sits ON fill
    // Weekly: 5d left => 28.6% elapsed, 15% used => SAFE (projected 52.5%), sits ON empty track
    const baseData = {
      account: { tierName: 'Google AI Pro', planName: 'Pro' },
      quotas: {
        pools: [
          {
            poolKey: 'Gemini',
            poolLabel: 'Gemini',
            family: 'Gemini',
            usedPct: 75,
            remainingPct: 25,
            resetTime: new Date(now + 2 * 3600_000).toISOString(),
            weeklyUsedPct: 15,
            weeklyRemainingPct: 85,
            weeklyResetTime: new Date(now + 5 * 86400_000).toISOString(),
          },
        ],
        weekly: { isOfficial: true },
      },
    };

    // 1. Default 'off': all markers hidden, zero extra legend row
    setI18nLanguage('zh-CN');
    widget.refs.update({
      data: {
        ...baseData,
        settings: {
          experimentalQuotaReservation: false,
          quotaDisplayMode: 'used',
          quotaPaceMarker: 'off',
        },
      },
      minuteTick: 1,
    });
    const markers = widget.el.querySelectorAll('.progress-pace-marker');
    const tracks = widget.el.querySelectorAll('.progress-track');
    const metas = widget.el.querySelectorAll('.quota-win-meta');
    assert.equal(markers.length, 2);
    assert.equal(markers[0].hidden, true);
    assert.equal(markers[1].hidden, true);
    assert.equal(widget.el.querySelector('.quota-reserve-legend').hidden, true);

    // 2. 'overpace': ONLY over-pace 5h bar shows amber marker; safe weekly bar stays spotless while keeping hover forecast
    widget.refs.update({
      data: {
        ...baseData,
        settings: {
          experimentalQuotaReservation: false,
          quotaDisplayMode: 'used',
          quotaPaceMarker: 'overpace',
        },
      },
      minuteTick: 2,
    });
    assert.equal(markers[0].hidden, false, 'over-pace 5h shows marker');
    assert.equal(markers[0].classList.contains('is-over-pace'), true);
    assert.equal(markers[0].classList.contains('is-on-fill'), true);
    assert.equal(markers[1].hidden, true, 'safe weekly bar stays clean in overpace mode');
    const hoverPop = widget.refs.hoverPopoverEl;
    const hoverMetaText = (el) => {
      el.dispatchEvent({ type: 'mouseenter', target: el });
      const text = hoverPop.hidden ? '' : hoverPop.textContent;
      el.dispatchEvent({ type: 'mouseleave', target: el });
      return text;
    };
    assert.equal(tracks[0].getAttribute('title'), null);
    assert.equal(metas[0].getAttribute('title'), null);
    assert.match(hoverMetaText(metas[0]), /按当前速率约 .* 后耗尽/);
    assert.match(hoverMetaText(metas[1]), /按当前速率预计周期末消耗/);

    // 3. 'weekly': only weekly marker visible (calm neutral), 5h hidden
    widget.refs.update({
      data: {
        ...baseData,
        settings: {
          experimentalQuotaReservation: false,
          quotaDisplayMode: 'used',
          quotaPaceMarker: 'weekly',
        },
      },
      minuteTick: 3,
    });
    assert.equal(markers[0].hidden, true);
    assert.equal(markers[1].hidden, false);
    assert.equal(markers[1].classList.contains('is-over-pace'), false);
    assert.equal(markers[1].classList.contains('is-on-fill'), false);

    // 4. 'all' in remaining mode: 5h over-pace on empty track, weekly safe on fill
    widget.refs.update({
      data: {
        ...baseData,
        settings: {
          experimentalQuotaReservation: false,
          quotaDisplayMode: 'remaining',
          quotaResetTimeFormat: 'exact',
          quotaPaceMarker: 'all',
        },
      },
      minuteTick: 4,
    });
    assert.equal(markers[0].hidden, false);
    assert.equal(markers[0].classList.contains('is-over-pace'), true);
    assert.equal(markers[0].classList.contains('is-on-fill'), false);
    assert.equal(markers[1].hidden, false);
    assert.equal(markers[1].classList.contains('is-over-pace'), false);
    assert.equal(markers[1].classList.contains('is-on-fill'), true);
    assert.equal(metas[0].getAttribute('title'), null);
    assert.match(hoverMetaText(metas[0]), /周期余时/);

    // 5. isPending always hides markers
    const pendingItem = buildQuotaPoolItems(baseData.quotas, 5, {
      isPending: true,
      quotaPaceMarker: 'all',
    })[0];
    const pendingRow = createPoolQuotaRow();
    syncPoolQuotaRow(pendingRow.refs, pendingItem, 0, pendingRow.el);
    assert.equal(pendingRow.refs.pace5h.hidden, true);
    assert.equal(pendingRow.refs.paceWk.hidden, true);

    // 6. All 9 locales render localized over-pace and safe tooltips cleanly
    const localeChecks = [
      ['zh-CN', /后耗尽/, /预计周期末剩余/],
      ['zh-TW', /後耗盡/, /預計週期末剩餘/],
      ['en-US', /depletes in ~/, /Projected ~.*left at reset/],
      ['ja-JP', /後に枯渇/, /期末予想/],
      ['ko-KR', /후 소진/, /잔여 예상/],
      ['de-DE', /leer in ~/, /Prognose bei Reset/],
      ['fr-FR', /épuisé dans ~/, /Projection au reset/],
      ['vi-VN', /sẽ hết sau ~/, /Dự kiến lúc đặt lại/],
      ['ru-RU', /хватит на ~/, /Прогноз к сбросу/],
      ['it-IT', /si esaurisce tra ~/, /Stima ~.*rim\. al reset/],
    ];
    for (let i = 0; i < localeChecks.length; i += 1) {
      const [locale, overRe, safeRe] = localeChecks[i];
      setI18nLanguage(locale);
      widget.refs.update({
        data: {
          ...baseData,
          settings: {
            experimentalQuotaReservation: false,
            quotaDisplayMode: 'remaining',
            quotaPaceMarker: 'all',
          },
        },
        minuteTick: 10 + i,
      });
      assert.equal(tracks[0].getAttribute('title'), null);
      assert.match(hoverMetaText(metas[0]), overRe, `${locale} over-pace tooltip`);
      assert.match(hoverMetaText(metas[1]), safeRe, `${locale} safe tooltip`);
    }

    widget.destroy();
  } finally {
    globalThis.document = origDocument;
    globalThis.window = origWindow;
  }
});

test('SettingsStructureTab quotaPaceMarker 4-mode segmented control updates Overview & Hover previews and resets cleanly', async () => {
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
    setI18nLanguage('en-US');
    uiStore.setState({
      activeView: 'settings',
      settingsSubTab: 'structure',
      settingsStructureTab: 'overview',
    });

    tab = SettingsStructureTab({ onLayoutChange: () => {} });
    tab.refs.renderSettings({ quotaPaceMarker: 'off' });

    const ovBefore = tab.refs.overviewSection.el.querySelectorAll('.progress-pace-marker');
    assert.ok(ovBefore.length > 0 && ovBefore.every((m) => m.hidden === true));

    const paceBtns = tab.refs.quotaPaceMarkerToggle.el.querySelectorAll('.seg-btn');
    assert.deepEqual(
      paceBtns.map((b) => b.textContent),
      ['Off', 'Over-Pace', 'Weekly', 'All']
    );

    // 1. Switch to Over-Pace: only over-pace bar (Gemini weekly) shows amber marker
    paceBtns[1].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(savedPatches[0], { quotaPaceMarker: 'overpace' });
    const ovOver = tab.refs.overviewSection.el.querySelectorAll('.progress-pace-marker');
    const visibleOver = ovOver.filter((m) => m.hidden === false);
    assert.ok(visibleOver.length >= 1 && visibleOver.every((m) => m.classList.contains('is-over-pace')));
    assert.ok(visibleOver.length < ovOver.length, 'safe bars stay spotless in overpace mode');

    // 2. Switch to Weekly
    paceBtns[2].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(savedPatches[1], { quotaPaceMarker: 'weekly' });
    const ovWeekly = tab.refs.overviewSection.el.querySelectorAll('.progress-pace-marker');
    const visibleWeekly = ovWeekly.filter((m) => m.hidden === false);
    assert.ok(visibleWeekly.length > visibleOver.length);

    // 3. Switch to All and verify Hover preview syncs too
    paceBtns[3].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(savedPatches[2], { quotaPaceMarker: 'all' });
    const ovAll = tab.refs.overviewSection.el.querySelectorAll('.progress-pace-marker');
    assert.ok(ovAll.filter((m) => m.hidden === false).length > visibleWeekly.length);

    uiStore.setState({ settingsStructureTab: 'hover' });
    await new Promise((r) => setTimeout(r, 15));
    const hoverAll = tab.refs.hoverSection.el.querySelectorAll('.progress-pace-marker');
    assert.ok(hoverAll.some((m) => m.hidden === false));

    // 4. Reset Overview section restores quotaPaceMarker: 'off'
    uiStore.setState({ settingsStructureTab: 'overview' });
    await new Promise((r) => setTimeout(r, 15));
    tab.refs.overviewSection.el
      .querySelector('.btn-ghost-sm')
      .dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(savedPatches[3]?.quotaPaceMarker, 'off');
    const ovReset = tab.refs.overviewSection.el.querySelectorAll('.progress-pace-marker');
    assert.ok(ovReset.length > 0 && ovReset.every((m) => m.hidden === true));
  } finally {
    tab?.destroy?.();
    globalThis.document = origDocument;
    globalThis.window = origWindow;
    globalThis.fetch = origFetch;
  }
});
